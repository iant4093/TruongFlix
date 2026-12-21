import { homeScope, rotateSuggestions } from '../services/discovery/rotation';
import { useEffect, useMemo, useState } from 'react';
import { localDateKey } from '../services/airdates';
import { recommendationFeedback, recommendationHistory } from '../services/db';
import { discover } from '../services/discovery/feed';
import { homeContinuation } from '../services/discovery/continuation';
import { categoryBuilder, pageRanker, type DiscoveryShelf } from '../services/discovery/category';
export type { DiscoveryShelf } from '../services/discovery/category';
import { rank, type RankInput, type Shelf } from '../services/discovery/rank';
import type { SearchResult } from '../services/tmdb';
import type { Profile } from '../types/media';
import { useLibraryStore } from '../store/useLibraryStore';
import { trainingFor } from '../services/discovery/profile';
export { libraryTitle } from '../services/discovery/profile';

export const tasteChanged = 'truongflix:taste';
interface Result {
  apiKey: string; rows: DiscoveryShelf[]; failed: boolean;
  revision: string; libraryVersion: number; input?: RankInput; expanded?: boolean;
  next?: () => Promise<{ rows: DiscoveryShelf[]; more: boolean }>;
}
const previous = new WeakMap<Profile, Map<string, Result>>();

// A background artwork/analysis scan also increments libraryVersion. Recheck
// history and ownership, but preserve deep scroll when the signals are equal.
function sameSignals(input: RankInput, { training, owned, suppressed }: ReturnType<typeof trainingFor>) {
  return owned.length === input.owned.length && owned.every((id, i) => id === input.owned[i]) &&
    suppressed.length === input.suppressed?.length && suppressed.every((id, i) => id === input.suppressed![i]) &&
    training.length === input.seeds.length && training.every((seed, i) => {
      const old = input.seeds[i];
      return seed.item.kind === old.item.kind && seed.item.id === old.item.id && seed.item.title === old.item.title &&
        seed.reason === old.reason && seed.watched === old.watched && seed.season === old.season &&
        // Time decay changes weights fractionally even between consecutive reads.
        seed.lastWatchedDay === old.lastWatchedDay && Math.abs(seed.weight - old.weight) < 0.0001;
    });
}

export function invalidateDiscovery(profile: Profile) {
  previous.delete(profile);
  window.dispatchEvent(new CustomEvent(tasteChanged, { detail: profile.id }));
}

export function useDiscovery(kind: SearchResult['kind'], enabled: boolean, saved: SearchResult[] | null, categoryOpen = false) {
  const profile = useLibraryStore(s => s.activeProfile)!;
  // items changes on every local, cast and browser playback update. A full
  // library revision covers changes to ownership and My List.
  const libraryVersion = useLibraryStore(s => s.libraryVersion);
  const key = useLibraryStore(s => s.settings.tmdb_api_key);
  const [version, setVersion] = useState(0);
  const retry = () => setVersion(v => v + 1);
  const scope = homeScope(profile.id, kind, profile.created_at);
  const [, render] = useState(0);
  const [refreshing, setRefreshing] = useState(true);
  const today = localDateKey();
  const revision = useMemo(() => JSON.stringify([today, saved?.map(s => [s.kind, s.id])]), [today, saved]);
  useEffect(() => {
    const update = (event: Event) => {
      const id = (event as CustomEvent<number>).detail;
      if (id && id !== profile.id) return;
      previous.delete(profile);
      setVersion(v => v + 1);
    };
    window.addEventListener(tasteChanged, update);
    return () => window.removeEventListener(tasteChanged, update);
  }, [profile]);
  useEffect(() => {
    if (!enabled || !key || !saved) return;
    // A new ranking would replace the category's page cursors and collapse
    // its scroll height on return. Refresh once the viewer leaves the grid.
    const snapshot = previous.get(profile)?.get(kind);
    if (snapshot?.apiKey === key && snapshot.rows.length &&
        (categoryOpen || (snapshot.expanded && snapshot.revision === revision && !snapshot.failed && snapshot.libraryVersion === libraryVersion))) {
      setRefreshing(false);
      return;
    }
    setRefreshing(true);
    let active = true;
    let finished = false;
    let worker: Worker | undefined;
    let timeout: number | undefined;
    function stopWorker() {
      window.clearTimeout(timeout);
      worker?.terminate();
      worker = undefined;
    }
    const sameProfile = () => {
      const current = useLibraryStore.getState();
      return current.activeProfile === profile && !current.profileGate && current.settings.tmdb_api_key === key;
    };
    const valid = () => active && sameProfile();
    function show(rows: Shelf[], failed: boolean, input?: RankInput) {
      if (!valid()) return;
      const value: Result = { apiKey: key, rows, failed, revision, libraryVersion, input };
      if (input && rows.length) {
        const ranker = pageRanker(input);
        const categories = categoryBuilder(input, sameProfile, ranker);
        value.rows = categories(rotateSuggestions(scope, rows));
        let next: ReturnType<typeof homeContinuation> | undefined;
        value.next = async () => {
          next ??= homeContinuation(input, rows, sameProfile, ranker);
          const batch = await next();
          return { rows: categories(rotateSuggestions(scope, batch.rows)), more: batch.more };
        };
      }
      const cache = previous.get(profile) ?? new Map();
      cache.set(kind, value);
      previous.set(profile, cache);
      render(n => n + 1);
      if (finished) setRefreshing(false);
    }
    async function run() {
      const [history, feedback] = await Promise.all([
        Promise.resolve(recommendationHistory(profile.id)).catch(() => []),
        recommendationFeedback(profile.id),
      ]);
      if (!valid()) return;
      const library = useLibraryStore.getState().items;
      const signals = trainingFor(kind, history, feedback, saved!, library);
      const latest = previous.get(profile)?.get(kind);
      if (latest?.expanded && !latest.failed && latest.apiKey === key && latest.revision === revision &&
          latest.input && sameSignals(latest.input, signals)) {
        latest.libraryVersion = libraryVersion;
        return;
      }
      const { training, suppressed, owned } = signals;
      await discover(profile.id, kind, training, valid, (pools, failed) => {
        const input: RankInput = { kind, seeds: training, suppressed, pools, name: profile.name, owned, today: localDateKey() };
        stopWorker();
        if (typeof Worker !== 'undefined') {
          try {
            const job = new Worker(new URL('../services/discovery/rank.worker.ts', import.meta.url), { type: 'module' });
            worker = job;
            job.onmessage = (e: MessageEvent<Shelf[]>) => {
              if (worker !== job) return;
              stopWorker();
              show(e.data, failed, input);
            };
            const fallback = () => {
              if (worker !== job) return;
              stopWorker();
              if (valid()) show(rank(input), failed, input);
            };
            job.onerror = job.onmessageerror = fallback;
            // A stalled module load can leave the webview waiting without an error.
            timeout = window.setTimeout(fallback, 2500);
            job.postMessage(input);
            return;
          } catch { stopWorker(); }
        }
        show(rank(input), failed, input);
      });
    }
    void run().catch(() => show([], true)).finally(() => {
      finished = true;
      if (valid() && !worker) setRefreshing(false);
    });
    return () => { active = false; stopWorker(); };
  }, [scope, kind, enabled, key, profile, saved, version, revision, categoryOpen, libraryVersion]);
  const cached = previous.get(profile)?.get(kind);
  const current = cached?.apiKey === key ? cached : undefined;
  const loadMore = enabled && saved && !refreshing && !categoryOpen && current?.revision === revision && current.next ? async () => {
    const batch = await current.next!();
    // A profile change, refreshed ranking or second observer may have
    // replaced this exact snapshot while the request was in flight.
    if (previous.get(profile)?.get(kind) !== current) return false;
    previous.get(profile)!.set(kind, { ...current, expanded: true,
      rows: [...current.rows, ...batch.rows], next: batch.more ? current.next : undefined });
    render(n => n + 1);
    return !!batch.rows.length;
  } : undefined;
  return { scope, rows: current?.rows ?? [], loading: !current, failed: !!current?.failed, retry, loadMore };
}
