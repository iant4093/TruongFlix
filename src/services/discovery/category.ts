import { discoverySources, CREDIT_PAGE } from './discoverySources';
import { genreIds } from '../../lib/catalogGenres';
import { getCatalog, getPersonTitles, getRecommendations, type CatalogPage, type CatalogFilters, type SearchResult } from '../tmdb';
import { poolKey, rankCategory, rankMore, type Pool, type RankInput, type Shelf } from './rank';

type Kind = SearchResult['kind'];

export interface DiscoveryShelf extends Shelf {
  loadPage?: (page: number) => Promise<CatalogPage>;
}

export const { sourcePage, preview, previewCursor, homeContinuation: continueHome } = discoverySources({
  getCatalog: (...args) => getCatalog(...args),
  getRecommendations: (...args) => getRecommendations(...args),
  getPersonTitles: (...args) => getPersonTitles(...args),
});

// Keep the profile and library exclusions in one worker while paging through
// a snapshot. Each subsequent page only transfers the new candidates.
export function pageRanker({ pools: _preview, ...profile }: RankInput) {
  let worker: Worker | undefined;
  let idle: ReturnType<typeof setTimeout>;
  let queue = Promise.resolve();
  const stop = () => {
    worker?.terminate();
    worker = undefined;
  };
  function run<T>(pools: Pool[], key: string | string[], fallback: () => T) {
    const result = queue.then(async () => {
      if (typeof Worker === 'undefined' || (!profile.seeds.length && profile.owned.length < 1000)) return fallback();
      clearTimeout(idle);
      try {
        return await new Promise<T>((resolve, reject) => {
          const initial = !worker;
          const job = worker ??= new Worker(new URL('./rank.worker.ts', import.meta.url), { type: 'module' });
          idle = setTimeout(() => reject(new Error('Ranking timed out')), 2500);
          job.onmessage = event => resolve(event.data);
          job.onerror = job.onmessageerror = reject;
          job.postMessage({ key, pools, profile: initial ? profile : undefined });
        });
      } catch {
        stop();
        return fallback();
      } finally {
        clearTimeout(idle);
        if (worker) {
          worker.onmessage = worker.onerror = worker.onmessageerror = null;
          idle = setTimeout(stop, 15000);
        }
      }
    });
    queue = result.then(() => {}, () => {});
    return result;
  }
  return {
    category: (pools: Pool[], key: string) => run(pools, key, () => rankCategory({ ...profile, pools }, key)),
    more: (pools: Pool[], keys: string[]) => run(pools, keys, () => rankMore({ ...profile, pools }, keys)),
  };
}

// Personalized categories continue across several independent sources. Each
// source stops at its own last page. Public preview results are shared between
// shelves, while their ranking and exclusions stay scoped to this profile.
export function categoryShelves(input: RankInput, rows: Shelf[], valid: () => boolean): DiscoveryShelf[] {
  return categoryBuilder(input, valid)(rows);
}

// A deep row may come from a genre absent from the initial Home response.
// Narrow See all at the catalog, then enforce the full theme locally.
function themeQuery(kind: Kind, key: string): CatalogFilters | undefined {
  const [prefix, family, value] = key.split(':');
  if (prefix !== 'theme' || family === 'story') return;
  if (family === 'year') return { year: Number(value) };
  const genre = value ?? family.split('+')[0];
  if (Object.hasOwn(genreIds[kind], genre)) {
    return value && /^[a-z]{2,3}$/.test(family) ? { genre, language: family } : { genre };
  }
}

export function categoryBuilder(input: RankInput, valid: () => boolean, ranker = pageRanker(input)) {
  const pageCache = new Map<string, Promise<CatalogPage>>();
  function stream(pool: Pool, filters?: CatalogFilters) {
    const key = filters ? JSON.stringify(filters) : poolKey(pool);
    const cursor = previewCursor(pool);
    async function read(page: number): Promise<CatalogPage> {
      if (filters) return getCatalog(input.kind, 'discover', page, '', filters);
      if (pool.source === 'person') {
        const credits = cursor.credits ??= await getPersonTitles(input.kind, pool.param!);
        return { items: credits.slice((page - 1) * CREDIT_PAGE, page * CREDIT_PAGE), pages: Math.ceil(credits.length / CREDIT_PAGE) };
      }
      return sourcePage(input.kind, pool, page);
    }
    async function more(page: number) {
      const index = cursor.offset + page;
      if (cursor.total != null && index > cursor.total) return { pool, items: [], pages: cursor.total - cursor.offset };
      const id = key + ':' + index;
      let request = pageCache.get(id);
      if (!request) {
        request = read(index);
        pageCache.set(id, request);
        if (pageCache.size > 36) pageCache.delete(pageCache.keys().next().value!);
        request.catch(() => { if (pageCache.get(id) === request) pageCache.delete(id); });
      }
      const { items, pages } = await request;
      cursor.total = pages;
      return { pool, items, pages: pages - cursor.offset };
    }
    return { key, more };
  }
  const sources = input.pools.map(pool => stream(pool));
  return (rows: Shelf[]): DiscoveryShelf[] => rows.map(row => {
    if (row.key === 'returning') return row;
    // Continue the blend with two broad sources. A single related title
    // and the daily genre spotlight shouldn't control the entire grid.
    const query = themeQuery(input.kind, row.key);
    const streams = query ? [stream({ source: 'genre', title: row.title, items: [] }, query)] : row.key === 'picks'
      ? [sources.find(s => s.key.startsWith('related:')) ?? sources.find(s => s.key === 'top'),
        ...sources.filter(s => s.key === 'popular' || s.key === 'trending')]
      : row.key === 'different' || row.key.startsWith('theme:') ? sources.filter(s => s.key === 'popular' || s.key === 'top')
      : sources.filter(s => s.key === (row.key === 'explore' ? 'popular' : row.key));
    const selected = streams.filter(s => s !== undefined);
    if (!selected.length) return row;
    const previewIds = new Set(row.items.map(i => i.id));
    return { ...row, async loadPage(page: number) {
      if (!valid()) throw new DOMException('Discovery changed', 'AbortError');
      const results = await Promise.all(selected.map(s => s.more(page)));
      if (!valid()) throw new DOMException('Discovery changed', 'AbortError');
      const pools = results.map(({ pool, items }) => ({
        ...pool, items: page === 1 ? [...pool.items, ...items] : items,
      }));
      const ranked = await ranker.category(pools, row.key);
      if (!valid()) throw new DOMException('Discovery changed', 'AbortError');
      const items = ranked.filter(i => !previewIds.has(i.id));
      return { items, pages: Math.max(1, ...results.map(r => r.pages)) };
    } };
  });
}
