import { useCallback, useEffect } from 'react';
import { getCatalog, type CatalogFilters, type CatalogList, type CatalogPage } from '../services/tmdb';
import useCatalogPages from './useCatalogPages';

const cache = new Map<string, CatalogPage & { time: number }>();
let cacheKey = '';
const FRESH_MS = 15 * 60_000;

// Desktop catalog pages can be restored when returning to Browse. The server
// client uses the same pager with authenticated requests and no shared cache.
export default function useCatalogFeed(kind: 'movie' | 'tv', list: CatalogList, query: string, apiKey: string, profileId: number | undefined, allowed: boolean, filters?: CatalogFilters, ratingFilter = false) {
  const manual = !!(query.trim() && (filters?.genre || filters?.rating || filters?.language));
  const filterKey = JSON.stringify(filters);
  const scope = JSON.stringify([kind, list, query.trim().toLowerCase(), profileId, allowed, filterKey]);
  const pageKey = useCallback((page: number) => JSON.stringify([kind, list, query.trim().toLowerCase(), page, filterKey]), [kind, list, query, filterKey]);
  useEffect(() => {
    if (cacheKey !== apiKey) { cache.clear(); cacheKey = apiKey; }
  }, [apiKey]);
  const request = useCallback(async (page: number, signal: AbortSignal, force: boolean) => {
    const key = pageKey(page);
    const saved = cache.get(key);
    if (!force && saved && Date.now() - saved.time < FRESH_MS) return saved;
    const result = filters ? await getCatalog(kind, list, page, query, filters) : await getCatalog(kind, list, page, query);
    if (!signal.aborted && cacheKey === apiKey) {
      cache.set(key, { ...result, time: Date.now() });
      if (cache.size > 30) cache.delete(cache.keys().next().value!);
    }
    return result;
  }, [kind, list, query, apiKey, pageKey, filters]);
  const restore = useCallback(() => {
    const first = cache.get(pageKey(1));
    if (!first) return;
    if (Date.now() - first.time >= FRESH_MS) return { items: first.items, page: 0, pages: first.pages };
    // Restore contiguous pages together so the grid and scroll position match.
    const items = [...first.items];
    let page = 1;
    let last = first;
    while (page < last.pages) {
      const next = cache.get(pageKey(page + 1));
      if (!next || Date.now() - next.time >= FRESH_MS) break;
      items.push(...next.items);
      page += 1;
      last = next;
    }
    return { items, page, pages: last.pages, emptyPage: !last.items.length };
  }, [pageKey]);
  const feed = useCatalogPages({ scope, enabled: allowed && !!apiKey, delay: query.trim() ? 300 : 0,
    request, restore, skipEmpty: manual || ratingFilter });
  return { ...feed, manual };
}
