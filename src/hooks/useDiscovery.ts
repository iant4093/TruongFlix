import { useEffect, useState } from 'react';
import { localDateKey } from '../services/airdates';
import { recommendationFeedback, recommendationHistory } from '../services/db';
import { discover } from '../services/discovery/feed';
import { rank, taste, type RankInput, type Shelf } from '../services/discovery/rank';
import type { SearchResult } from '../services/tmdb';
import type { MediaItem, Profile } from '../types/media';
import { useLibraryStore } from '../store/useLibraryStore';

export function libraryTitle(item: MediaItem): SearchResult {
  return { kind: item.kind, id: item.tmdbId!, title: item.title, year: item.year, genres: item.genres,
    overview: item.overview, voteAverage: item.voteAverage, poster: item.poster, backdrop: item.backdrop,
    people: item.cast?.map(c => c.name) };
}

export const tasteChanged = 'truongflix:taste';
interface Result { scope: string; rows: Shelf[]; failed: boolean }
const previous = new WeakMap<Profile, Map<string, Result>>();

export function invalidateDiscovery(profile: Profile) {
  previous.delete(profile);
  window.dispatchEvent(new CustomEvent(tasteChanged, { detail: profile.id }));
}

export function useDiscovery(kind: SearchResult['kind'], enabled: boolean, saved: SearchResult[] | null) {
  const profile = useLibraryStore(s => s.activeProfile)!;
  // items changes on every local, cast and browser playback update. A full
  // library revision covers changes to ownership and My List.
  const libraryVersion = useLibraryStore(s => s.libraryVersion);
  const key = useLibraryStore(s => s.settings.tmdb_api_key);
  const [version, setVersion] = useState(0);
  const retry = () => setVersion(v => v + 1);
  const scope = profile.id + ':' + kind;
  const [result, setResult] = useState<Result>();
  useEffect(() => {
    const update = (event: Event) => {
      const id = (event as CustomEvent<number>).detail;
      if (id && id !== profile.id) return;
      setResult(undefined);
      setVersion(v => v + 1);
    };
    window.addEventListener(tasteChanged, update);
    return () => window.removeEventListener(tasteChanged, update);
  }, [profile.id]);
  useEffect(() => {
    if (!enabled || !key || !saved) return;
    let active = true;
    let worker: Worker | undefined;
    let timeout: number | undefined;
    function stopWorker() {
      window.clearTimeout(timeout);
      worker?.terminate();
      worker = undefined;
    }
    const valid = () => {
      const current = useLibraryStore.getState();
      return active && current.activeProfile === profile && !current.profileGate && current.settings.tmdb_api_key === key;
    };
    function show(rows: Shelf[], failed: boolean) {
      if (!valid()) return;
      const value = { scope, rows, failed };
      const cache = previous.get(profile) ?? new Map();
      cache.set(kind, value);
      previous.set(profile, cache);
      setResult(value);
    }
    async function run() {
      const [history, feedback] = await Promise.all([
        Promise.resolve(recommendationHistory(profile.id)).catch(() => []),
        recommendationFeedback(profile.id),
      ]);
      if (!valid()) return;
      const library = useLibraryStore.getState().items;
      const listed = library.filter(i => i.myList && i.tmdbId).map(libraryTitle);
      const seeds = taste(kind, history ?? [], feedback ?? [], [...saved!, ...listed]);
      const owned = library.filter(i => i.tmdbId && i.kind === kind).map(i => i.kind + ':' + i.tmdbId);
      // Keep historical exclusions even for large profiles, without sending
      // thousands of plot descriptions to the worker on every refresh.
      const suppressed: number[] = [];
      for (const s of seeds.slice(256)) {
        if (s.item.kind !== kind || !s.item.id) continue;
        if (s.weight < -0.3) suppressed.push(s.item.id);
        if (s.watched || s.weight >= 1.3) owned.push(kind + ':' + s.item.id);
      }
      const training = seeds.slice(0, 256);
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
              show(e.data, failed);
            };
            const fallback = () => {
              if (worker !== job) return;
              stopWorker();
              if (valid()) show(rank(input), failed);
            };
            job.onerror = job.onmessageerror = fallback;
            // A stalled module load can leave the webview waiting without an error.
            timeout = window.setTimeout(fallback, 2500);
            job.postMessage(input);
            return;
          } catch { stopWorker(); }
        }
        show(rank(input), failed);
      });
    }
    void run().catch(() => show([], true));
    return () => { active = false; stopWorker(); };
  }, [scope, kind, enabled, key, profile, saved, version, libraryVersion]);
  const current = result?.scope === scope ? result : previous.get(profile)?.get(kind);
  return { rows: current?.rows ?? [], loading: !current, failed: !!current?.failed, retry };
}
