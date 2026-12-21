import { catalogGenres } from '../../lib/catalogGenres';
import type { SearchResult } from '../tmdb';
import { pageRanker, previewCursor, sourcePage } from './category';
import { poolKey, type Pool, type RankInput, type Shelf } from './rank';

export interface HomeBatch { rows: Shelf[]; more: boolean }

// The request order depends on the day and media kind only. Training data,
// exclusions and recently seen titles never become catalog query parameters.
function sources(input: RankInput) {
  const genres = catalogGenres(input.kind).filter(g => !['News', 'Talk', 'Soap', 'TV Movie'].includes(g));
  const start = Math.floor(Date.parse(input.today) / 86400000) % genres.length;
  const order: Pick<Pool, 'source' | 'param'>[] = [...genres.slice(start), ...genres.slice(0, start)]
    .map(param => ({ source: 'genre', param }));
  order.splice(Math.floor(order.length / 2), 0, { source: 'top' });
  order.push({ source: 'popular' });
  return order.map(source => {
    const preview = input.pools.find(p => poolKey(p) === poolKey(source));
    const { offset, total } = preview ? previewCursor(preview) : { offset: 0 };
    return { source, page: offset + 1, total };
  }).filter(s => s.total == null || s.page <= s.total);
}

// A Home snapshot owns its cursors. Keep just IDs for earlier cards and a
// sliding window of leftovers so themes can form across catalog pages.
export function homeContinuation(input: RankInput, initial: Shelf[], valid: () => boolean, ranker = pageRanker(input)) {
  const kind = input.kind;
  const queue = sources(input);
  const previous = new Set(initial.flatMap(row => [row.key, row.title]));
  const seen = new Set(initial.flatMap(row => row.items.map(i => i.id)));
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
    const rows = await ranker.more([{ source: 'popular', title: '', items: [...candidates.values()] }], [...previous]);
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
    const pages = await Promise.all(pair.map(s => sourcePage(kind, s.source, s.page)));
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
  return () => pending ??= read().finally(() => { pending = undefined; });
}
