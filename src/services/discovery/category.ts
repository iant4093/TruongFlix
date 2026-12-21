import { genreIds } from '../../lib/catalogGenres';
import { getCatalog, getPersonTitles, getRecommendations, type CatalogPage, type CatalogFilters, type SearchResult } from '../tmdb';
import { poolKey, rankCategory, rankMore, type Pool, type RankInput, type Shelf } from './rank';

type Kind = SearchResult['kind'];
type Source = Pick<Pool, 'source' | 'param'>;

export interface DiscoveryShelf extends Shelf {
  loadPage?: (page: number) => Promise<CatalogPage>;
}

// A source query belongs to the category, independent of the label presented
// to the user. Preview and continuation must use exactly the same filters.
export function sourcePage(kind: Kind, { source, param }: Source, page: number): Promise<CatalogPage> {
  switch (source) {
    case 'related': return getRecommendations(kind, Number(param), page);
    case 'genre': return getCatalog(kind, 'discover', page, '', { genre: param, rating: 6.5 });
    case 'limited': return getCatalog(kind, 'discover', page, '', { limited: true });
    case 'gems': return getCatalog(kind, 'discover', page, '', { rating: 7, minVotes: 40, maxVotes: 1499 });
    case 'person': case 'returning': throw new Error('This category has no paged source.');
    default: return getCatalog(kind, source, page);
  }
}

// Preserve cursors for live previews without changing the shared on-disk cache.
// TMDB sends all credits at once. Keep the rest off the feed worker's hot path.
interface Cursor { offset: number; total?: number; credits?: SearchResult[] }
const cursors = new WeakMap<SearchResult[], Cursor>();
const CREDIT_PAGE = 60;

export function previewCursor(pool: Pool): Cursor {
  // Disk snapshots store titles only. Reread the last partial page so
  // filtering individual titles cannot cause a whole page to be skipped.
  return cursors.get(pool.items) ?? { offset: pool.source === 'person' ? 0 : Math.floor(pool.items.length / 20) };
}

export async function preview(kind: Kind, pool: Source, valid: () => boolean) {
  if (pool.source === 'person') {
    const credits = await getPersonTitles(kind, pool.param!);
    const items = credits.slice(0, CREDIT_PAGE);
    cursors.set(items, { credits, offset: 1, total: Math.ceil(credits.length / CREDIT_PAGE) });
    return items;
  }
  const first = await sourcePage(kind, pool, 1);
  const items = [...first.items];
  const cursor = { offset: 1, total: first.pages };
  const limit = pool.source === 'gems' ? 3 : 2;
  // Sequential per worker. A failed continuation can be retried in See all.
  while (valid() && cursor.offset < Math.min(limit, cursor.total)) {
    try {
      const next = await sourcePage(kind, pool, cursor.offset + 1);
      items.push(...next.items);
      cursor.offset++;
      cursor.total = next.pages;
    } catch { break; }
  }
  cursors.set(items, cursor);
  return items;
}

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
