import { useDeferredValue, useEffect, useMemo, useState } from 'react';
import type { SearchResult } from '../lib/tmdb';

/** A movie and a TV show can have the same TMDB id. Never share ownership across them. */
export function useCatalogLibrary<T extends { kind: SearchResult['kind']; tmdbId?: number | null }>(items: T[]) {
  return useMemo(() => {
    const titles = new Map<string, T>();
    for (const item of items) if (item.tmdbId != null) titles.set(item.kind + ':' + item.tmdbId, item);
    return titles;
  }, [items]);
}

type LibraryTitle = Pick<SearchResult, 'title' | 'year' | 'genres' | 'overview'> & {
  cast?: { name: string }[];
};
const fold = (s: string) => s.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();

// The local index includes credits and summaries. Brief queries should not match
// every story, so only search these longer fields with three or more characters.
function metadataScore(item: LibraryTitle, q: string) {
  const title = item.title.toLowerCase();
  if (title === q) return 100;
  if (title.startsWith(q)) return 80;
  if (title.includes(q)) return 60;
  if (q.length >= 3 && item.cast?.some(c => c.name.toLowerCase().includes(q))) return 40;
  if (item.genres?.some(g => g.toLowerCase().includes(q))) return 30;
  if (String(item.year ?? '') === q) return 20;
  return q.length >= 3 && item.overview.toLowerCase().includes(q) ? 10 : 0;
}

/** Match only the current profile's library. Servers expose a compact index,
 * ordered by the host, where words can span title, year and genre ("amelie 2001"). */
export function useLibraryResults<T extends LibraryTitle>(typed: string | null, items: T[] | undefined, index: 'full' | 'compact') {
  const query = useDeferredValue(typed);
  const results = useMemo(() => {
    const q = query?.trim().toLowerCase();
    if (!q || !items) return [];
    if (index === 'compact') {
      const words = fold(q).split(/\s+/).filter(Boolean);
      if (!words.length) return [];
      const titles: T[] = [];
      const related: T[] = [];
      for (const item of items) {
        const title = fold(item.title);
        if (words.every(word => title.includes(word))) titles.push(item);
        else {
          const fields = title + ' ' + (item.year ?? '') + ' ' + fold(item.genres?.join(' ') ?? '');
          if (words.every(word => fields.includes(word))) related.push(item);
        }
      }
      return titles.concat(related);
    }
    return items
      .map(item => [item, metadataScore(item, q)] as const)
      .filter(([, score]) => score > 0)
      .sort((a, b) => b[1] - a[1] || a[0].title.localeCompare(b[0].title))
      .map(([item]) => item);
  }, [query, items, index]);
  return { query, results };
}

/** People are an optional search section. Never replace another query's
 * matches with a late response, including adapters without abort support. */
export function usePeopleSearch<T>(query: string | undefined, request: (query: string, signal: AbortSignal) => Promise<T[]>, delay: number) {
  const [matches, setMatches] = useState<{ query: string; request: typeof request; people: T[] }>();
  useEffect(() => {
    setMatches(undefined);
    if (!query || query.trim().length < 2) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void request(query, controller.signal).then(people => {
        if (!controller.signal.aborted) setMatches({ query, request, people });
      }).catch(() => {});
    }, delay);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [query, request, delay]);
  return matches && matches.query === query && matches.request === request ? matches.people : [];
}
