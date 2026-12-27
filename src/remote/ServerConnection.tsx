import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Download, RefreshCw } from 'lucide-react';
import { Wordmark } from '../components/layout/Navigation';
import { SERVER_RECOVERED, SERVER_UNREACHABLE } from './api';
import { useOfflineItems } from './offline';

/** Internet connectivity says little about reachability on a LAN. Check only
 * this origin's public endpoint, without credentials or a cached response. */
export function useServerConnection(enabled: boolean) {
  const [unavailable, setUnavailable] = useState(false);
  const [checking, setChecking] = useState(false);
  const probe = useRef<() => void>();
  const retry = useCallback(() => probe.current?.(), []);

  useEffect(() => {
    if (!enabled) return;
    let timer: number | undefined;
    let flight: AbortController | undefined;
    let delay = 2000;
    let lost = false;
    const check = async () => {
      if (document.hidden || flight) return;
      window.clearTimeout(timer);
      timer = undefined;
      const current = new AbortController();
      flight = current;
      const timeout = window.setTimeout(() => current.abort(), 3500);
      setChecking(true);
      let connected = false;
      try {
        const response = await fetch('/api/server/info', {
          cache: 'no-store', credentials: 'omit', redirect: 'error', signal: current.signal,
        });
        connected = response.ok && (await response.json()).type === 'truongflix';
      } catch { /* asleep, offline or between networks */ }
      finally { window.clearTimeout(timeout); }
      if (current !== flight) return;
      flight = undefined;
      setChecking(false);
      setUnavailable(!connected);
      if (connected) {
        delay = 2000;
        if (lost) window.dispatchEvent(new Event(SERVER_RECOVERED));
        lost = false;
      } else {
        lost = true;
        timer = window.setTimeout(check, delay);
        delay = Math.min(delay * 2, 30_000);
      }
    };
    const pause = () => {
      window.clearTimeout(timer);
      timer = undefined;
      flight?.abort();
      flight = undefined;
    };
    const wake = () => {
      pause();
      delay = 2000;
      if (!document.hidden) void check();
    };
    const suspect = () => {
      if (timer === undefined) void check();
    };
    probe.current = wake;
    window.addEventListener(SERVER_UNREACHABLE, suspect);
    window.addEventListener('online', wake);
    window.addEventListener('offline', wake);
    document.addEventListener('visibilitychange', wake);
    // A worker can open the cached interface with no network, even at login.
    if (navigator.serviceWorker?.controller || !navigator.onLine) void check();
    return () => {
      probe.current = undefined;
      pause();
      window.removeEventListener(SERVER_UNREACHABLE, suspect);
      window.removeEventListener('online', wake);
      window.removeEventListener('offline', wake);
      document.removeEventListener('visibilitychange', wake);
    };
  }, [enabled]);
  return { unavailable, checking, retry };
}

/** Keep the signed-in viewer's existing search, filters and loaded pages
 * in memory only. Switching profiles or signing out still unmounts them. */
export function ReconnectingLibrary({ fallback, children }: { fallback?: ReactNode; children: ReactNode }) {
  const content = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = content.current;
    if (!el || !fallback) return;
    const top = window.scrollY;
    const active = document.activeElement;
    el.style.display = 'none';
    window.scrollTo({ top: 0, behavior: 'instant' });
    return () => {
      el.style.display = 'contents';
      if (active instanceof HTMLElement && el.contains(active)) active.focus({ preventScroll: true });
      window.scrollTo({ top, behavior: 'instant' });
    };
  }, [!!fallback]);
  return <><div className="contents" ref={content}>{children}</div>{fallback}</>;
}

export function ServerUnavailable({ checking, retry, viewer, openDownloads }: {
  checking: boolean;
  retry: () => void;
  viewer?: { id: number; profile: { generation?: string } } | null;
  openDownloads: () => void;
}) {
  const saved = useOfflineItems().some(item => viewer?.profile.generation && item.generation === viewer.profile.generation &&
    item.profile === viewer.id && item.state === 'done');
  return (
    <main className="nf-fade flex min-h-[100dvh] flex-col items-center justify-center px-6 py-12 text-center">
      <Wordmark className="text-5xl" />
      <h1 className="mt-8 text-2xl font-semibold">Server unavailable</h1>
      <p role="status" className="mt-3 max-w-sm text-nf-secondary">
        Check that your server is running and you’re connected to its network. We’ll reconnect automatically.
      </p>
      <button className="nf-btn-red mt-6 w-56 py-3" onClick={retry} aria-busy={checking}>
        <RefreshCw className={`h-4 w-4 ${checking ? 'animate-spin' : ''}`} /> Try again
      </button>
      {saved && <button className="nf-btn-ghost mt-3 w-56" onClick={openDownloads}>
        <Download className="h-4 w-4" /> Open downloads
      </button>}
    </main>
  );
}
