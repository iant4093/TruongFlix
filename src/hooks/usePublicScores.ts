import { useEffect, useMemo, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { getWikidataId, type SearchResult } from '../services/tmdb';
import { useLibraryStore } from '../store/useLibraryStore';
import { safeSlug, type RatingSlugs, type RatingSource } from '../lib/ratingLinks';
import type { MediaItem } from '../types/media';

type Kind = SearchResult['kind'];
type Scores = RatingSlugs & Record<RatingSource, number | null>;
type Entry = { time: number; retry: number; scores: Scores | null; checked: RatingSource[] };
const cache = new Map<string, Entry>();
const pending = new Map<string, Promise<Scores | null>>();
const storageKey = 'tf:public-scores:v1';
const maxAge = 7 * 86400_000;
const sources: RatingSource[] = ['rt', 'metacritic', 'letterboxd'];
const sites = (kind: Kind) => kind === 'tv' ? sources.slice(0, 2) : sources;
const identity = (kind: Kind, id: number) => kind + ':' + id;
let flush: ReturnType<typeof setTimeout> | undefined;

function normalize(scores?: Scores | null, old?: Scores | null): Scores | null {
  const value = (key: RatingSource) => {
    const n = scores?.[key];
    return n != null && Number.isFinite(n) && n >= 0 && n <= (key === 'letterboxd' ? 5 : 100) ? n : old?.[key] ?? null;
  };
  const result = {
    rt: value('rt'), metacritic: value('metacritic'), letterboxd: value('letterboxd'),
    rtSlug: safeSlug(scores?.rtSlug) ?? old?.rtSlug,
    metacriticSlug: safeSlug(scores?.metacriticSlug) ?? old?.metacriticSlug,
    letterboxdSlug: safeSlug(scores?.letterboxdSlug) ?? old?.letterboxdSlug,
  };
  return Object.values(result).some(v => v != null) ? result : null;
}

try {
  for (const [id, entry] of JSON.parse(localStorage.getItem(storageKey) ?? '[]').slice(-500)) {
    const age = Date.now() - entry.time;
    if (!/^(movie|tv):\d+$/.test(id) || !(age >= 0 && age < maxAge)) continue;
    const scores = normalize(entry.scores);
    if (scores) cache.set(id, { scores, time: entry.time, retry: Math.min(entry.retry ?? 0, entry.time + 12 * 3600_000),
      checked: sources.filter(key => entry.checked?.includes(key)) });
  }
} catch { /* Storage is optional. */ }

function recent(key: string) {
  const hit = cache.get(key);
  return hit && Date.now() - hit.time < maxAge ? hit : undefined;
}

// A fast single-site filter must not prevent a later detail card from
// fetching the rest. Coalesce overlapping reads, including hover and detail.
export function lookupPublicScores(kind: Kind, id: number, required = sites(kind)): Promise<Scores | null> {
  if (!useLibraryStore.getState().settings.public_scores) return Promise.resolve(null);
  const key = identity(kind, id);
  const hit = recent(key);
  const only = required.filter(site => !hit || Date.now() >= hit.retry ||
    (hit.scores?.[site] == null && !hit.checked.includes(site)));
  if (!only.length) return Promise.resolve(hit?.scores ?? null);
  const existing = pending.get(key);
  if (existing) return existing.then(() => lookupPublicScores(kind, id, required));
  const task = Promise.resolve().then(async () => {
    const entity = await getWikidataId(kind, id);
    if (!entity || !useLibraryStore.getState().settings.public_scores) return null;
    return invoke<Scores | null>('public_scores', { entity, tmdb: id, movie: kind === 'movie', only });
  }).catch(() => null).then(scores => {
    const now = Date.now();
    const previous = recent(key);
    const merged = normalize(scores, previous?.scores);
    const complete = sites(kind).every(site => scores?.[site] != null);
    const any = only.some(site => scores?.[site] != null);
    const retry = now + (complete ? 720 : any ? 30 : 5) * 60_000;
    const checked = previous && previous.retry > now ? [...new Set([...previous.checked, ...only])] : only;
    cache.delete(key);
    cache.set(key, { time: previous?.scores && !complete ? previous.time : now, retry, scores: merged, checked });
    if (cache.size > 500) cache.delete(cache.keys().next().value!);
    if (merged && !flush) {
      flush = setTimeout(() => {
        flush = undefined;
        try { localStorage.setItem(storageKey, JSON.stringify([...cache].filter(([, row]) => row.scores))); } catch { /* Optional. */ }
      }, 900);
    }
    pending.delete(key);
    return merged;
  });
  pending.set(key, task);
  return task;
}

export function warmScores(kind: Kind, id: number | null) {
  if (id && id > 0 && useLibraryStore.getState().settings.public_scores) void lookupPublicScores(kind, id);
}

export function usePublicScores(kind: Kind, id: number | null) {
  const enabled = useLibraryStore(s => s.settings.public_scores);
  const [result, setResult] = useState<{ key: string; scores: Scores | null }>();
  useEffect(() => {
    if (!enabled || !id || id <= 0) return;
    let alive = true;
    void lookupPublicScores(kind, id).then(scores => { if (alive) setResult({ key: identity(kind, id), scores }); });
    return () => { alive = false; };
  }, [enabled, kind, id]);
  if (!enabled || !id) return null;
  const key = identity(kind, id);
  const cached = recent(key);
  return cached ? cached.scores : result?.key === key ? result.scores : null;
}

type LocalScores = Pick<MediaItem, 'rtScore' | 'metacritic'>;
export function useScoreFilter(items: SearchResult[], filter: string, owned: ReadonlyMap<string, LocalScores>, paused = false) {
  const enabled = useLibraryStore(s => s.settings.public_scores);
  const active = !!filter && enabled;
  const criteria = useMemo(() => filter.split(',').flatMap(pair => {
    const [name, min] = pair.split(':');
    const site = sources.find(s => s === name);
    return site ? [{ site, min: Number(min) }] : [];
  }), [filter]);

  // Hold the answers for this feed even if a long scroll evicts them from
  // the shared cache. Always prefer the same library values as the title card.
  const [done, setDone] = useState(new Map<string, Entry>());
  // Keep a negative answer settled for this pass, even if its retry time
  // elapses while the grid is open. Reassess on new pages or filter changes.
  const started = useMemo(() => Date.now(), [items, criteria]);
  const assess = useMemo(() => (item: SearchResult, hit?: Entry) => {
    const local = owned.get(identity(item.kind, item.id));
    const only: RatingSource[] = [];
    for (const { site, min } of criteria) {
      const saved = site === 'rt' ? local?.rtScore : site === 'metacritic' ? local?.metacritic : null;
      const score = saved ?? hit?.scores?.[site];
      if (score != null && score < min) return 'below';
      if (score == null) {
        if (hit && hit.retry > started && hit.checked.includes(site)) return 'missing';
        only.push(site);
      }
    }
    return only.length ? only : 'match';
  }, [criteria, owned, started]);

  useEffect(() => {
    if (!active || paused) return;
    let live = true, cursor = 0;
    const keys = new Set(items.map(i => identity(i.kind, i.id)));
    setDone(old => old.size && [...old.keys()].some(k => !keys.has(k))
      ? new Map([...old].filter(([key]) => keys.has(key))) : old);
    async function lane() {
      while (live && cursor < items.length) {
        const item = items[cursor++];
        const key = identity(item.kind, item.id);
        const only = assess(item, recent(key) ?? done.get(key));
        if (!Array.isArray(only)) continue;
        await lookupPublicScores(item.kind, item.id, only);
        const entry = recent(key);
        if (live && entry) setDone(old => old.get(key) === entry ? old : new Map(old).set(key, entry));
      }
    }
    for (let i = 0; i < 4; i++) void lane();
    return () => { live = false; };
    // A completion should update the grid without restarting its own queue.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, items, assess, paused]);

  if (!active) return { matches: items, checking: false, missing: 0, checked: 0 };
  let pendingCount = 0, missing = 0;
  const matches = items.filter(item => {
    const key = identity(item.kind, item.id);
    const state = assess(item, recent(key) ?? done.get(key));
    if (Array.isArray(state)) pendingCount++;
    if (state === 'missing') missing++;
    return state === 'match';
  });
  return { matches, checking: pendingCount > 0, checked: items.length - pendingCount, missing };
}
