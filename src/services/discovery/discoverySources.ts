import type { CatalogPage, SearchResult } from '../tmdb';
import { catalogGenres } from '../../lib/catalogGenres.ts';
import { poolKey, type Pool, type RankInput, type Shelf } from './rank.ts';

export const CREDIT_PAGE = 60;
type Kind = SearchResult['kind'];
type Source = Pick<Pool, 'source' | 'param'>;
export interface HomeBatch {
  rows: Shelf[];
  more: boolean;
}
type SourceClient = Pick<typeof import('../tmdb'), 'getCatalog' | 'getRecommendations' | 'getPersonTitles'>;
type Ranker = { more(pools: Pool[], previous: string[]): Promise<Shelf[]> };

export function discoverySources({ getCatalog, getRecommendations, getPersonTitles }: SourceClient) {
  // A source query belongs to the category, independent of the label presented
  // to the user. Preview and continuation must use exactly the same filters.
  function sourcePage(kind: Kind, { source, param }: Source, page: number): Promise<CatalogPage> {
    switch (source) {
      case 'related':
        return getRecommendations(kind, Number(param), page);
      case 'genre':
        return getCatalog(kind, 'discover', page, '', { genre: param, rating: 6.5 });
      case 'limited':
        return getCatalog(kind, 'discover', page, '', { limited: true });
      case 'gems':
        return getCatalog(kind, 'discover', page, '', { rating: 7, minVotes: 40, maxVotes: 1499 });
      case 'person':
      case 'returning':
        throw new Error('This category has no paged source.');
      default:
        return getCatalog(kind, source, page);
    }
  }

  // Preserve cursors for live previews without changing the shared on-disk cache.
  // TMDB sends all credits at once. Keep the rest off the feed worker's hot path.
  interface Cursor {
    offset: number;
    total?: number;
    credits?: SearchResult[];
  }
  const cursors = new WeakMap<SearchResult[], Cursor>();

  function previewCursor(pool: Pool): Cursor {
    // Disk snapshots store titles only. Reread the last partial page so
    // filtering individual titles cannot cause a whole page to be skipped.
    return cursors.get(pool.items) ?? { offset: pool.source === 'person' ? 0 : Math.floor(pool.items.length / 20) };
  }

  async function preview(kind: Kind, pool: Source, valid: () => boolean) {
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
      } catch {
        break;
      }
    }
    cursors.set(items, cursor);
    return items;
  }

  // The request order depends on the day and media kind only. Training data,
  // exclusions and recently seen titles never become catalog query parameters.
  function sources(input: RankInput) {
    const genres = catalogGenres(input.kind).filter((g) => !['News', 'Talk', 'Soap', 'TV Movie'].includes(g));
    const start = Math.floor(Date.parse(input.today) / 86400000) % genres.length;
    const order: Pick<Pool, 'source' | 'param'>[] = [...genres.slice(start), ...genres.slice(0, start)].map(
      (param) => ({ source: 'genre', param })
    );
    order.splice(Math.floor(order.length / 2), 0, { source: 'top' });
    order.push({ source: 'popular' });
    return order
      .map((source) => {
        const preview = input.pools.find((p) => poolKey(p) === poolKey(source));
        const { offset, total } = preview ? previewCursor(preview) : { offset: 0 };
        return { source, page: offset + 1, total };
      })
      .filter((s) => s.total == null || s.page <= s.total);
  }

  // A Home snapshot owns its cursors. Keep just IDs for earlier cards and a
  // sliding window of leftovers so themes can form across catalog pages.
  function homeContinuation(input: RankInput, initial: Shelf[], valid: () => boolean, ranker: Ranker) {
    const kind = input.kind;
    const queue = sources(input);
    const previous = new Set(initial.flatMap((row) => [row.key, row.title]));
    const seen = new Set(initial.flatMap((row) => row.items.map((i) => i.id)));
    const candidates = new Map<number, SearchResult>();
    function add(items: SearchResult[]) {
      for (const item of items) {
        if (seen.has(item.id) || item.kind !== kind || !item.poster || !item.year) continue;
        candidates.set(item.id, item);
        if (candidates.size > 160) candidates.delete(candidates.keys().next().value!);
      }
    }
    for (const pool of input.pools) {
      if (!['related', 'person', 'returning', 'upcoming'].includes(pool.source)) add(pool.items);
    }
    function check() {
      if (!valid()) throw new DOMException('Discovery changed', 'AbortError');
    }
    async function choose() {
      if (candidates.size < 5) return [];
      const rows = await ranker.more(
        [{ source: 'popular', title: '', items: [...candidates.values()] }],
        [...previous]
      );
      check();
      for (const row of rows) {
        previous.add(row.key);
        previous.add(row.title);
        for (const item of row.items) {
          seen.add(item.id);
          candidates.delete(item.id);
        }
      }
      return rows;
    }
    let buffered = true;
    async function read(): Promise<HomeBatch> {
      check();
      if (buffered) {
        const rows = await choose();
        if (rows.length) return { rows, more: !!queue.length || candidates.size >= 5 };
        buffered = false;
      }
      // Commit the cursors only after both reads succeed. Retrying a network
      // failure cannot skip the failed page or append a partial batch twice.
      const pair = queue.slice(0, 2);
      const pages = await Promise.all(pair.map((s) => sourcePage(kind, s.source, s.page)));
      check();
      queue.splice(0, pair.length);
      pages.forEach(({ items, pages }, i) => {
        add(items);
        const cursor = pair[i];
        if (cursor.page < pages) queue.push({ ...cursor, page: cursor.page + 1, total: pages });
      });
      const rows = await choose();
      buffered = rows.length === 3 && candidates.size >= 5;
      return { rows, more: !!queue.length || buffered };
    }
    let pending: Promise<HomeBatch> | undefined;
    return () =>
      (pending ??= read().finally(() => {
        pending = undefined;
      }));
  }

  return { sourcePage, previewCursor, preview, homeContinuation };
}
