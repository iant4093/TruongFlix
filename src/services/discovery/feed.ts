import { readDiscoveryCache, writeDiscoveryCache, enrichDiscoveryHistory } from '../db';
import { getCatalog, getCatalogDetail, getPersonTitles, getRecommendations, type SearchResult } from '../tmdb';
import { preferences, type Pool, type Seed } from './rank';

type Kind = SearchResult['kind'];
interface Task extends Omit<Pool, 'items'> { key: string; load: () => Promise<SearchResult[]> }
const pending = new Map<string, Promise<SearchResult[]>>();
const FRESH = 6 * 3600_000;

async function fetchItems(key: string, load: Task['load']) {
  const underway = pending.get(key);
  if (underway) return underway;
  const request = Promise.resolve().then(load).then(async items => {
    if (!Array.isArray(items)) throw new Error('No catalog data');
    try { await writeDiscoveryCache(key, items); } catch { /* A full cache must not block discovery. */ }
    return items;
  }).finally(() => pending.delete(key));
  pending.set(key, request);
  return request;
}

function tasksFor(kind: Kind, seeds: Seed[]): Task[] {
  const movie = kind === 'movie';
  const jobs: Task[] = [];
  function list(source: 'trending' | 'popular' | 'top' | 'new' | 'upcoming', title: string) {
    jobs.push({ source, title, key: source, load: async () => (await getCatalog(kind, source)).items });
  }
  list('trending', 'Trending This Week');
  list('new', movie ? 'Now in Theaters' : 'Airing This Week');
  const favorites = seeds.filter(s => s.item.kind === kind && s.weight > 0 && s.item.id > 0);
  for (const { item, reason } of favorites.slice(0, 2)) {
    jobs.push({ source: 'related', title: 'Because you ' + reason + ' ' + item.title,
      key: 'related:' + item.id, load: () => getRecommendations(kind, item.id) });
  }
  list('top', 'Top Rated');
  list('popular', movie ? 'Popular Movies' : 'Popular Series');
  const genres = new Set<string>();
  for (const [g, score] of preferences(seeds.slice(0, 256), 'genres')) {
    if (score <= 0 || genres.size === 2) break;
    const genre = movie ? ({ 'Sci-Fi & Fantasy': 'Science Fiction', 'Action & Adventure': 'Action', 'War & Politics': 'War' } as Record<string,string>)[g] ?? g
      : ({ 'Science Fiction': 'Sci-Fi & Fantasy', Fantasy: 'Sci-Fi & Fantasy', Action: 'Action & Adventure', Adventure: 'Action & Adventure', War: 'War & Politics' } as Record<string,string>)[g] ?? g;
    if ((movie && ['Kids', 'News', 'Reality', 'Soap', 'Talk'].includes(genre)) ||
      (!movie && ['History', 'Horror', 'Music', 'Romance', 'TV Movie', 'Thriller'].includes(genre))) continue;
    genres.add(genre);
  }
  if (!genres.size) genres.add(movie ? 'Thriller' : 'Mystery');
  for (const genre of genres) jobs.push({ source: 'genre', title: genre + ' Favorites', key: 'genre:' + genre,
    load: async () => (await getCatalog(kind, 'discover', 1, '', { genre, rating: 6.5 })).items });
  const person = preferences(favorites.slice(0, 40), 'people').find(([, weight]) => weight > 0)?.[0];
  if (person) jobs.push({ source: 'person', title: 'More from ' + person, key: 'person:' + person,
    load: () => getPersonTitles(kind, person) });
  if (!movie) {
    jobs.push({ source: 'limited', title: 'Limited Series', key: 'limited',
      load: async () => (await getCatalog(kind, 'discover', 1, '', { limited: true })).items });
  }
  list('upcoming', 'Coming Soon');
  return jobs;
}

export async function discover(profileId: number, kind: Kind, seeds: Seed[], valid: () => boolean, publish: (pools: Pool[], failed: boolean) => void) {
  const tasks = tasksFor(kind, seeds);
  const key = (id: string) => 'browse:1:' + kind + ':' + id;
  const read = async (id: string) => {
    try { return await readDiscoveryCache(key(id)); } catch { return null; }
  };
  const cached = await Promise.all(tasks.map(t => read(t.key)));
  if (!valid()) return;
  const pools: Pool[] = tasks.map(({ source, title }, i) => ({ source, title, items: cached[i]?.items ?? [] }));
  const snapshot = () => pools.map(pool => ({ ...pool }));
  const hasCache = pools.some(pool => pool.items.length);
  if (hasCache) publish(snapshot(), false);
  // Bound concurrent discovery traffic so a library scan or a title detail
  // opened during refresh can still use the shared TMDB request queue.
  let next = 0;
  let failed = 0;
  let received = false;
  async function refresh() {
    while (valid() && next < tasks.length) {
      const i = next++;
      if (cached[i] && Date.now() - cached[i]!.time < FRESH) continue;
      try {
        pools[i].items = await fetchItems(key(tasks[i].key), tasks[i].load);
        if (!valid()) return;
        if (!received && !hasCache && pools[i].items.length) publish(snapshot(), false);
        received = true;
      } catch {
        failed++;
        if (failed >= 3 && !received) return;
      }
    }
  }
  await Promise.all([refresh(), refresh(), refresh()]);
  if (!valid()) return;
  const offline = failed > 0 && !received;
  if (received) publish(snapshot(), false);
  // Only the strongest seeds need detail calls. Fetch keywords, credits and
  // season counts once a day, including for titles removed from the library.
  const returning: SearchResult[] = [];
  const best = seeds.filter(s => s.item.id > 0 && s.item.kind === kind && s.weight > 0).slice(0, 4);
  const enrich = async (s: Seed) => {
    if (!valid()) return;
    const id = 'detail:' + s.item.id;
    const saved = await read(id);
    let detail: (SearchResult & { lastSeason?: number | null }) | undefined = saved?.items[0];
    if (!offline && valid() && (!saved || Date.now() - saved.time > 86400000)) {
      try {
        [detail] = await fetchItems(key(id), async () => {
          const d = await getCatalogDetail(s.item);
          return [{ ...s.item, overview: d.overview, genres: d.genres, people: d.people, language: d.language,
            keywords: d.keywords, poster: d.poster, backdrop: d.backdrop, lastSeason: d.lastSeason }];
        });
      } catch { /* The recorded snapshot still works. */ }
    }
    if (detail) {
      if (valid() && s.watched && !s.item.keywords && detail.keywords) {
        try { await enrichDiscoveryHistory(profileId, detail); } catch { /* A history entry may be gone. */ }
      }
      s.item = detail;
      if (kind === 'tv' && s.season && (detail.lastSeason ?? 0) > s.season) returning.push(detail);
    }
  };
  for (let i = 0; i < best.length && valid(); i += 2) await Promise.all(best.slice(i, i + 2).map(enrich));
  returning.sort((a, b) => a.id - b.id);
  if (returning.length) pools.push({ source: 'returning', title: 'New Seasons of Shows You Watched', items: returning });
  if (valid() && (best.length || offline || (!received && !hasCache))) publish(snapshot(), offline);
}
