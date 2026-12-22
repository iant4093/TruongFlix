import type { SearchResult } from '../tmdb';
import { enrichCard, poolKey, type Pool, type Seed } from './rank.ts';
import { interests, spotlight } from './interests.ts';
import { localDateKey } from '../airdates.ts';
import { genreIds } from '../../lib/catalogGenres.ts';

type Kind = SearchResult['kind'];
type Task = Omit<Pool, 'items'>;
type Dependencies = Pick<
  typeof import('../db'),
  'readDiscoveryCache' | 'writeDiscoveryCache' | 'enrichDiscoveryHistory'
> &
  Pick<typeof import('../tmdb'), 'getCatalogDetail'> &
  Pick<typeof import('./category'), 'preview'>;

export function createFeed({
  readDiscoveryCache,
  writeDiscoveryCache,
  enrichDiscoveryHistory,
  getCatalogDetail,
  preview,
}: Dependencies) {
  const pending = new Map<string, Promise<SearchResult[]>>();
  const FRESH = 6 * 3600_000;

  async function fetchItems(key: string, load: () => Promise<SearchResult[]>, valid: () => boolean) {
    const underway = pending.get(key);
    if (underway) return underway;
    const request = Promise.resolve()
      .then(load)
      .then(async (items) => {
        if (!Array.isArray(items)) throw new Error('No catalog data');
        if (!valid()) return items;
        try {
          await writeDiscoveryCache(key, items);
        } catch {
          /* A full cache must not block discovery. */
        }
        return items;
      })
      .finally(() => pending.delete(key));
    pending.set(key, request);
    return request;
  }

  function tasksFor(kind: Kind, seeds: Seed[]): Task[] {
    const movie = kind === 'movie';
    const jobs: Task[] = [];
    function list(source: 'trending' | 'popular' | 'top' | 'new' | 'upcoming', title: string) {
      jobs.push({ source, title });
    }
    list('trending', 'Trending This Week');
    if (!movie) list('new', 'Airing This Week');
    const { anchors, genres, groups, people, confidence } = interests(kind, seeds);
    const day = Math.floor(Date.parse(localDateKey()) / 86400000);
    // Rotate established interests within the same two source requests. Two
    // distinct tastes can still share broad tags like Drama.
    const offset = groups.length ? day % groups.length : 0;
    const rotation = [...groups.slice(offset), ...groups.slice(0, offset)];
    const first = (rotation.length && anchors.find((s) => s.item.genres?.includes(rotation[0]))) || anchors[0];
    let other: Seed | undefined;
    for (const genre of rotation.slice(1)) {
      other = anchors.find(
        (s) => s !== first && s.item.genres?.includes(genre) && !s.item.genres.includes(rotation[0])
      );
      if (other) break;
    }
    if (!other && first && confidence >= 1 / 3) {
      other = anchors.find((s) => s.item.genres?.length && !s.item.genres.some((g) => first.item.genres?.includes(g)));
    }
    for (const seed of [first, other]) {
      if (seed)
        jobs.push({
          source: 'related',
          title: 'Because you ' + seed.reason + ' ' + seed.item.title,
          param: String(seed.item.id),
        });
    }
    list('top', 'Top Rated');
    jobs.push({ source: 'gems', title: 'Hidden Gems' });
    list('popular', movie ? 'Popular Movies' : 'Popular Series');
    const favorite = [...rotation, ...genres.repeated].find((g) => Object.hasOwn(genreIds[kind], g));
    if (favorite) jobs.push({ source: 'genre', title: favorite + ' Favorites', param: favorite });
    const explore = spotlight(kind, day, genres.totals, favorite);
    if (explore) jobs.push({ source: 'genre', title: 'Spotlight on ' + explore, param: explore });
    const person = people.repeated[0];
    if (person) jobs.push({ source: 'person', title: 'More from ' + person, param: person });
    if (!movie) jobs.push({ source: 'limited', title: 'Limited Series' });
    list('upcoming', 'Coming Soon');
    return jobs;
  }

  async function discover(
    profileId: number,
    kind: Kind,
    seeds: Seed[],
    valid: () => boolean,
    publish: (pools: Pool[], failed: boolean) => void
  ) {
    const tasks = tasksFor(kind, seeds);
    const key = (id: string) => (id.startsWith('detail:') ? 'browse:1:' : 'browse:2:') + kind + ':' + id;
    const read = async (id: string) => {
      try {
        const current = await readDiscoveryCache(key(id));
        if (current || id.startsWith('detail:') || id === 'gems') return current;
        // Previous versions cached a single page. Keep it available offline,
        // but refresh immediately so existing users get longer rows on upgrade.
        const old = await readDiscoveryCache('browse:1:' + kind + ':' + id);
        return old ? { ...old, time: 0 } : null;
      } catch {
        return null;
      }
    };
    const favorites = seeds.filter((s) => s.item.id > 0 && s.item.kind === kind && s.weight > 0);
    const recent =
      kind === 'tv'
        ? favorites
            .filter((s) => s.season)
            .sort((a, b) => (b.lastWatchedDay ?? '').localeCompare(a.lastWatchedDay ?? ''))
            .slice(0, 2)
        : [];
    const best = [...new Set([...recent, ...favorites])].slice(0, 4);
    const [cached, details] = await Promise.all([
      Promise.all(tasks.map((t) => read(poolKey(t)))),
      Promise.all(best.map((s) => read('detail:' + s.item.id))),
    ]);
    if (!valid()) return;
    const pools: Pool[] = tasks.map((task, i) => ({ ...task, items: cached[i]?.items ?? [] }));
    type Detail = SearchResult & { lastSeason?: number | null };
    // Whitelist public metadata on both sides of the shared cache, including
    // old entries written from a profile's saved episode.
    function publicDetail(d: Detail): Detail {
      const {
        id,
        kind,
        title,
        overview,
        year,
        genres,
        people,
        language,
        keywords,
        poster,
        backdrop,
        lastSeason,
        voteAverage,
        releaseDate,
        votes,
        popularity,
      } = d;
      return {
        id,
        kind,
        title,
        overview,
        year,
        genres,
        people,
        language,
        keywords,
        poster,
        backdrop,
        lastSeason,
        voteAverage,
        releaseDate,
        votes,
        popularity,
      };
    }
    const needsTags = best.map((s) => s.watched && !s.item.keywords);
    const enriched = details.map((d) => d?.items[0] && publicDetail(d.items[0]));
    best.forEach((s, i) => {
      if (enriched[i]) s.item = enrichCard(s.item, enriched[i]);
    });
    const snapshot = () => {
      const result = pools.map((pool) => ({ ...pool }));
      const returning = enriched.filter(
        (d, i): d is Detail => !!d && kind === 'tv' && !!best[i].season && (d.lastSeason ?? 0) > best[i].season!
      );
      if (returning.length)
        result.push({ source: 'returning', title: 'New Seasons of Shows You Watched', items: returning });
      return result;
    };
    const hasCache = snapshot().some((pool) => pool.items.length);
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
          pools[i].items = await fetchItems(key(poolKey(tasks[i])), () => preview(kind, tasks[i], valid), valid);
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
          const [detail] = await fetchItems(
            key('detail:' + s.item.id),
            async () => [publicDetail(await getCatalogDetail(s.item))],
            valid
          );
          if (!valid()) return;
          if (detail) {
            enriched[i] = publicDetail(detail);
            s.item = enrichCard(s.item, enriched[i]);
            changed = true;
          }
        } catch {
          /* The recorded snapshot still works. */
        }
      }
      if (needsTags[i] && enriched[i]?.keywords) {
        try {
          await enrichDiscoveryHistory(profileId, s.item);
        } catch {
          /* A history entry may be gone. */
        }
      }
    }
    for (let i = 0; i < best.length && valid(); i += 2) {
      await Promise.all(best.slice(i, i + 2).map((seed, offset) => enrich(seed, i + offset)));
    }
    if (valid() && (changed || offline || (!received && !hasCache))) publish(snapshot(), offline);
  }

  return discover;
}
