import { useCallback, useEffect, useRef, useState } from 'react';
import { errorMessage } from '../lib/errors';
import type { CatalogPage, SearchResult } from '../lib/tmdb';

interface Pages extends CatalogPage {
  page: number;
  emptyPage?: boolean;
}
interface Feed extends Pages {
  scope: string;
  loading: boolean;
  error: string;
  /** The visible items belong to the previous query until this list arrives. */
  stale: boolean;
}

interface Options {
  scope: string;
  enabled: boolean;
  delay: number;
  request: (page: number, signal: AbortSignal, retry: boolean) => Promise<CatalogPage>;
  restore?: () => Pages | undefined;
  skipEmpty: boolean;
}

function merge(previous: SearchResult[], additions: SearchResult[], keepExisting: boolean) {
  const items = new Map<string, SearchResult>();
  for (const item of previous) items.set(item.kind + ':' + item.id, item);
  for (const item of additions) {
    const key = item.kind + ':' + item.id;
    if (!keepExisting || !items.has(key)) items.set(key, item);
  }
  return [...items.values()];
}

const empty = { items: [], page: 0, pages: 1, error: '', stale: false };

/** One in-flight page per query. Only the desktop adapter supplies a local page cache.
 * Never show a previous viewer's results while a server request is in flight. */
export default function useCatalogPages({ scope, enabled, delay, request, restore, skipEmpty }: Options) {
  const cursor = useRef<{ scope: string; request: Options['request']; signal: AbortSignal; page: number; pending: boolean; failedPage: number }>();
  const [feed, setFeed] = useState<Feed>({ ...empty, scope, loading: enabled });

  const load = useCallback(async (page: number, retry = false) => {
    const current = cursor.current;
    // An observer from a removed grid can deliver one last notification.
    if (!current || current.scope !== scope || current.request !== request || current.signal.aborted || current.pending) return;
    current.pending = true;
    setFeed(f => ({ ...f, loading: true, error: '' }));
    try {
      const result = await request(page, current.signal, retry);
      if (current.signal.aborted) return;
      current.page = page;
      current.failedPage = 0;
      setFeed(f => ({
        scope, page, pages: result.pages, emptyPage: !result.items.length, loading: false, stale: false, error: '',
        items: merge(page === 1 ? [] : f.items, result.items, !restore),
      }));
    } catch (e) {
      if (current.signal.aborted) return;
      current.failedPage = page;
      setFeed(f => ({ ...f, items: f.stale ? [] : f.items, loading: false, error: errorMessage(e), stale: false }));
    } finally { current.pending = false; }
  }, [request, scope, restore]);

  useEffect(() => {
    if (!enabled) {
      setFeed({ ...empty, scope, loading: false });
      return;
    }
    const controller = new AbortController();
    const saved = restore?.();
    const page = saved?.page ?? 0;
    cursor.current = { scope, request, signal: controller.signal, page, pending: false, failedPage: 0 };
    setFeed(f => {
      if (saved) return { ...saved, scope, items: merge([], saved.items, false), loading: !page, stale: false, error: '' };
      if (!restore && f.scope === scope && f.page) return { ...f, loading: true, error: '' };
      const items = restore ? f.items : [];
      return { ...empty, scope, items, stale: !!items.length, loading: true };
    });
    const timer = page ? undefined : window.setTimeout(() => void load(1), delay);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [load, scope, delay, enabled, restore, request]);

  // Local score filters can change without resetting a cursor or discarding its in-flight request.
  const pages = feed.emptyPage && !skipEmpty ? feed.page : feed.pages;
  const loadMore = useCallback(() => {
    const current = cursor.current;
    if (feed.scope !== scope || !current || current.failedPage || current.page !== feed.page) return;
    if (current.page > 0 && current.page < pages) void load(current.page + 1);
  }, [scope, feed.scope, feed.page, pages, load]);
  const retry = useCallback(() => {
    const current = cursor.current;
    if (current?.failedPage) void load(current.failedPage, true);
  }, [load]);
  if (feed.scope !== scope || !enabled) {
    const items = enabled && restore ? feed.items : [];
    return { ...empty, scope, items, stale: !!items.length, loading: enabled, loadMore, retry };
  }
  return { ...feed, pages, loadMore, retry };
}
