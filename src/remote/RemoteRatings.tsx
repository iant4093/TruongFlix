import { createContext, useContext, useEffect, useRef, useState } from 'react';
import RatingMenu from '../components/common/RatingMenu';
import { api, qs } from './api';
import type { RemoteWho } from './RemoteBits';
import type { Feedback, FeedbackSignal } from '../types/recommendations';
import type { SearchResult } from '../services/tmdb';

export const Ratings = createContext<ReturnType<typeof useRatings> | null>(null);

export function useRatings(who: RemoteWho, enabled: boolean, onAuthError: (e: unknown) => void) {
  const [rows, update] = useState<FeedbackSignal[]>();
  const [error, fail] = useState(false);
  const [version, retry] = useState(0);
  const [revision, refresh] = useState(0);
  const writes = useRef(0);
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    const current = writes.current;
    api<FeedbackSignal[]>('/catalog/ratings' + qs({ profile: who.id, key: who.key }), { signal: controller.signal })
      .then(data => {
        if (controller.signal.aborted || current !== writes.current) return;
        if (!Array.isArray(data)) throw new Error('Missing ratings');
        update(data);
        fail(false);
      }).catch(e => {
        if (!controller.signal.aborted) { fail(true); onAuthError(e); }
      });
    return () => controller.abort();
  }, [enabled, who, onAuthError, version]);

  async function rate(item: SearchResult, value: Feedback | null) {
    try {
      await api('/catalog/ratings', { body: { profile: who.id, key: who.key, kind: item.kind, id: item.id, value } });
      writes.current++;
      update(prev => {
        const others = (prev ?? []).filter(r => r.item.id !== item.id || r.item.kind !== item.kind);
        return value ? [{ item, value }, ...others] : others;
      });
      refresh(n => n + 1);
    } catch (e) { onAuthError(e); throw e; }
  }
  return { rows, error, retry: () => retry(n => n + 1), rate, revision };
}

export function RemoteRating({ item }: { item: SearchResult }) {
  const ratings = useContext(Ratings);
  const [busy, wait] = useState(false);
  const [error, fail] = useState(false);
  if (!ratings?.rows || !item.id) return null;
  const value = ratings.rows.find(r => r.item.id === item.id && r.item.kind === item.kind)?.value ?? null;
  async function rate(choice: Feedback) {
    wait(true);
    fail(false);
    try { await ratings!.rate(item, choice === value ? null : choice); }
    catch { fail(true); }
    finally { wait(false); }
  }
  return <>
    <RatingMenu compact value={value} busy={busy} rate={rate} />
    {error && <span role="alert" className="text-sm text-red-200">Couldn’t save your rating. Try again.</span>}
  </>;
}
