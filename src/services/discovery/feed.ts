import { readDiscoveryCache, writeDiscoveryCache, enrichDiscoveryHistory } from '../db';
import { getCatalog, getCatalogDetail, getPersonTitles, getRecommendations, type CatalogFilters, type SearchResult } from '../tmdb';
import { preferences, type Pool, type Seed } from './rank';

type Kind = SearchResult['kind'];
interface Task extends Omit<Pool, 'items'> { key: string; load: () => Promise<SearchResult[]> }
const pending = new Map<string, Promise<SearchResult[]>>();
const FRESH = 6 * 3600_000;

async function fetchItems(key: string, load: Task['load'], valid: () => boolean) {
  const underway = pending.get(key);
  if (underway) return underway;
  const request = Promise.resolve().then(load).then(async items => {
    if (!Array.isArray(items)) throw new Error('No catalog data');
    if (!valid()) return items;
    try { await writeDiscoveryCache(key, items); } catch { /* A full cache must not block discovery. */ }
    return items;
  }).finally(() => pending.delete(key));
  pending.set(key, request);
  return request;
}

function tasksFor(kind: Kind, seeds: Seed[], valid: () => boolean): Task[] {
  const movie = kind === 'movie';
  const jobs: Task[] = [];
  // Fetch sequentially inside each of the three workers. Cache a source as a
  // unit and keep earlier pages usable if a follow-up request fails.
  function pages(load: (page: number) => ReturnType<typeof getCatalog>, limit = 2) {
    return async () => {
      const first = await load(1);
      const items = [...first.items];
      for (let page = 2; valid() && page <= Math.min(limit, first.pages); page++) {
        try { items.push(...(await load(page)).items); }
        catch { break; }
      }
      return items;
    };
  }
  function list(source: 'trending' | 'popular' | 'top' | 'new' | 'upcoming', title: string) {
    jobs.push({ source, title, key: source, load: pages(page => getCatalog(kind, source, page)) });
  }
  const filtered = (filters: CatalogFilters, limit?: number) =>
    pages(page => getCatalog(kind, 'discover', page, '', filters), limit);
  list('trending', 'Trending This Week');
  list('new', movie ? 'Now in Theaters' : 'Airing This Week');
  const favorites = seeds.filter(s => s.item.kind === kind && s.weight > 0 && s.item.id > 0);
  for (const { item, reason } of favorites.slice(0, 2)) {
    jobs.push({ source: 'related', title: 'Because you ' + reason + ' ' + item.title,
      key: 'related:' + item.id, load: pages(async page => {
        const items = await getRecommendations(kind, item.id, page);
        return { items, pages: items.length === 20 ? 2 : 1 };
      }) });
  }
  list('top', 'Top Rated');
  jobs.push({ source: 'gems', title: 'Hidden Gems', key: 'gems',
    load: filtered({ rating: 7, minVotes: 40, maxVotes: 1499 }, 3) });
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
    load: filtered({ genre, rating: 6.5 }) });
  const person = preferences(favorites.slice(0, 40), 'people').find(([, weight]) => weight > 0)?.[0];
  if (person) jobs.push({ source: 'person', title: 'More from ' + person, key: 'person:' + person,
    load: () => getPersonTitles(kind, person, 1, 60) });
  if (!movie) {
    jobs.push({ source: 'limited', title: 'Limited Series', key: 'limited',
      load: filtered({ limited: true }) });
  }
  list('upcoming', 'Coming Soon');
  return jobs;
}

export async function discover(profileId: number, kind: Kind, seeds: Seed[], valid: () => boolean, publish: (pools: Pool[], failed: boolean) => void) {
  const tasks = tasksFor(kind, seeds, valid);
  const key = (id: string) => (id.startsWith('detail:') ? 'browse:1:' : 'browse:2:') + kind + ':' + id;
  const read = async (id: string) => {
    try {
      const current = await readDiscoveryCache(key(id));
      if (current || id.startsWith('detail:') || id === 'gems') return current;
      // Previous versions cached a single page. Keep it available offline,
      // but refresh immediately so existing users get longer rows on upgrade.
      const old = await readDiscoveryCache('browse:1:' + kind + ':' + id);
      return old ? { ...old, time: 0 } : null;
    } catch { return null; }
  };
  const favorites = seeds.filter(s => s.item.id > 0 && s.item.kind === kind && s.weight > 0);
  const recent = kind === 'tv' ? favorites.filter(s => s.season)
    .sort((a, b) => (b.lastWatchedDay ?? '').localeCompare(a.lastWatchedDay ?? '')).slice(0, 2) : [];
  const best = [...new Set([...recent, ...favorites])].slice(0, 4);
  const [cached, details] = await Promise.all([
    Promise.all(tasks.map(t => read(t.key))),
    Promise.all(best.map(s => read('detail:' + s.item.id))),
  ]);
  if (!valid()) return;
  const pools: Pool[] = tasks.map(({ source, title }, i) => ({ source, title, items: cached[i]?.items ?? [] }));
  type Detail = SearchResult & { lastSeason?: number | null };
  // Whitelist public metadata on both sides of the shared cache, including
  // old entries written from a profile's saved episode.
  function publicDetail(d: Detail): Detail {
    const { id, kind, title, overview, year, genres, people, language, keywords, poster, backdrop,
      lastSeason, voteAverage, releaseDate, votes, popularity } = d;
    return { id, kind, title, overview, year, genres, people, language, keywords, poster, backdrop,
      lastSeason, voteAverage, releaseDate, votes, popularity };
  }
  const needsTags = best.map(s => s.watched && !s.item.keywords);
  const enriched = details.map(d => d?.items[0] && publicDetail(d.items[0]));
  best.forEach((s, i) => { if (enriched[i]) s.item = enriched[i]; });
  const snapshot = () => {
    const result = pools.map(pool => ({ ...pool }));
    const returning = enriched.filter((d, i): d is Detail =>
      !!d && kind === 'tv' && !!best[i].season && (d.lastSeason ?? 0) > best[i].season!);
    if (returning.length) result.push({ source: 'returning', title: 'New Seasons of Shows You Watched', items: returning });
    return result;
  };
  const hasCache = snapshot().some(pool => pool.items.length);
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
        pools[i].items = await fetchItems(key(tasks[i].key), tasks[i].load, valid);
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
  let changed = false;
  async function enrich(s: Seed, i: number) {
    if (!valid()) return;
    const saved = details[i];
    if (!offline && (!saved || !enriched[i] || Date.now() - saved.time > 86400000)) {
      try {
        const [detail] = await fetchItems(key('detail:' + s.item.id), async () =>
          [publicDetail(await getCatalogDetail(s.item))], valid);
        if (!valid()) return;
        if (detail) {
          s.item = enriched[i] = publicDetail(detail);
          changed = true;
        }
      } catch { /* The recorded snapshot still works. */ }
    }
    if (needsTags[i] && enriched[i]?.keywords) {
      try { await enrichDiscoveryHistory(profileId, s.item); } catch { /* A history entry may be gone. */ }
    }
  }
  for (let i = 0; i < best.length && valid(); i += 2) {
    await Promise.all(best.slice(i, i + 2).map((seed, offset) => enrich(seed, i + offset)));
  }
  if (valid() && (changed || offline || (!received && !hasCache))) publish(snapshot(), offline);
}
