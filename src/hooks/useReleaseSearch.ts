import { useEffect, useRef, useState } from 'react';
import { searchTorrentReleases } from '../services/browse';
import type { BrowseTarget, SourceRelease } from '../types/browse';
import { errorMessage } from '../lib/errors';

interface Result {
  key: string;
  releases?: SourceRelease[];
  verification?: string | null;
  error?: string;
  searching: boolean;
  slow?: boolean;
}

// Automatic comparisons may be interrupted by a different episode, manual
// browsing or a direct Play. Only the current request may publish its results.
export default function useReleaseSearch(target: BrowseTarget | null, sourceUrl: string, autoQuality: boolean, paused: boolean) {
  const [version, setVersion] = useState(0);
  const [state, setState] = useState<Result>();
  const current = useRef<AbortController | null>(null);
  const key = target && sourceUrl ? JSON.stringify({ target, sourceUrl, autoQuality, version }) : '';
  useEffect(() => {
    if (!key || paused) {
      setState(undefined);
      return;
    }
    setState({ key, searching: true });
    const controller = new AbortController();
    current.current = controller;
    const { signal } = controller;
    const timer = window.setTimeout(async () => {
      if (signal.aborted) return;
      try {
        const releases = await searchTorrentReleases({
          target: target!, autoQuality, sourceUrl, signal, progress: () => {},
          onSlow: () => { if (!signal.aborted) setState({ key, searching: true, slow: true }); },
          verification: verification => { if (!signal.aborted) setState({ key, searching: true, verification }); },
        });
        if (!signal.aborted) setState({ key, releases, searching: false });
      } catch (e) {
        if (!signal.aborted) setState({ key, error: errorMessage(e), searching: false });
      }
    }, 250);
    return () => { clearTimeout(timer); controller.abort(); current.current = null; };
    // The key includes all target fields, including the verified episode list.
  }, [key]);
  function cancel() {
    current.current?.abort();
    if (key) setState(prev => prev?.key === key && !prev.searching ? prev : { key, searching: false });
  }
  function refresh() {
    // Invalidate the old browser immediately, before a late result can win.
    current.current?.abort();
    setVersion(v => v + 1);
  }
  return { ...(state?.key === key ? state : { key, searching: !!key && !paused }), cancel, refresh };
}
