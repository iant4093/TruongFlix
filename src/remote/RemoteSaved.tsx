import { useEffect, useRef, useState } from 'react';
import { Bookmark, Loader2 } from 'lucide-react';
import type { SearchResult } from '../services/tmdb';
import { api, qs } from './api';
import type { RemoteWho } from './RemoteBits';

const same = (a: SearchResult, b: SearchResult) => a.kind === b.kind && a.id === b.id;

export function useSaved(who: RemoteWho, enabled: boolean, inList: boolean, onAuthError: (e: unknown) => void) {
  const [items, setItems] = useState<SearchResult[]>([]);
  const [error, setError] = useState(false);
  const [revision, refresh] = useState(0);
  const writes = useRef(0);
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    const version = writes.current;
    api<SearchResult[]>('/catalog/saved' + qs({ profile: who.id, key: who.key }), { signal: controller.signal })
      .then(rows => {
        if (controller.signal.aborted || version !== writes.current) return;
        if (!Array.isArray(rows)) throw new Error('Missing saved titles');
        setItems(rows);
        setError(false);
      }).catch(e => {
        if (!controller.signal.aborted) { onAuthError(e); setError(true); }
      });
    return () => controller.abort();
  }, [who, enabled, inList, onAuthError, revision]);

  function changed(item: SearchResult, added: boolean) {
    writes.current++;
    setItems(prev => {
      const others = prev.filter(i => !same(i, item));
      return added ? [item, ...others] : others;
    });
  }
  async function toggle(item: SearchResult, value: boolean) {
    try {
      await api('/catalog/saved', { body: { profile: who.id, key: who.key, kind: item.kind, id: item.id, value } });
      changed(item, value);
    } catch (e) { onAuthError(e); throw e; }
  }
  return { items, toggle, error, retry: () => refresh(n => n + 1), changed };
}

export type Saved = ReturnType<typeof useSaved>;

export function SaveButton({ saved, item }: { saved: Saved; item: SearchResult }) {
  const [busy, wait] = useState(false);
  const [error, fail] = useState(false);
  const on = saved.items.some(i => same(i, item));
  const label = on ? 'Remove from My List' : 'Add to My List';
  return <>
    <button data-tv-secondary="" className="nf-circle-btn size-12 aria-disabled:cursor-not-allowed aria-disabled:opacity-50" aria-label={label} title={label} aria-pressed={on}
      aria-disabled={busy || undefined} onClick={async () => {
        if (busy) return;
        wait(true);
        fail(false);
        try { await saved.toggle(item, !on); }
        catch { fail(true); }
        finally { wait(false); }
      }}>
      {busy ? <Loader2 className="animate-spin" size={20} /> : <Bookmark size={21} fill={on ? 'currentColor' : 'none'} />}
    </button>
    {error && <span role="alert" className="text-sm text-red-200">Couldn’t update My List. Try again.</span>}
  </>;
}
