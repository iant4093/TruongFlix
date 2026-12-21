import { useEffect, useRef } from 'react';

// Fill a useful grid even when few titles have the requested rating. Limit
// each pass to three catalogue pages, including the first one, then wait
// for the viewer to request another batch. Never relax a minimum.
export function useRatingPages(scope: string, page: number, count: number, ready: boolean, load: () => void) {
  const start = useRef({ scope: '', page: 0, count: 0 });
  useEffect(() => {
    if (!scope) { start.current.scope = ''; return; }
    if (!ready) return;
    if (start.current.scope !== scope || page < start.current.page) {
      start.current = { scope, page: 1, count: 0 };
    }
    if (count - start.current.count < 12 && page - start.current.page < 2) load();
  }, [scope, ready, page, count, load]);
  return () => {
    start.current = { scope, page: page + 1, count };
    load();
  };
}
