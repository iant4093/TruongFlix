import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { getWikidataId, type SearchResult } from '../services/tmdb';
import { useLibraryStore } from '../store/useLibraryStore';

type Kind = SearchResult['kind'];
type Scores = { rt: number | null; metacritic: number | null; letterboxd: number | null };
const cache = new Map<string, { time: number; retry?: number; scores: Scores | null }>();
const pending = new Map<string, Promise<Scores | null>>();
// Only bounded, public numeric scores are reusable between launches.
const storageKey = 'tf:public-scores:v1';
const maxAge = 7 * 86400_000;
const complete = (kind: Kind, scores: Scores) =>
  scores.rt != null && scores.metacritic != null && (kind === 'tv' || scores.letterboxd != null);
let flush: ReturnType<typeof setTimeout> | undefined;
try {
  for (const [id, entry] of JSON.parse(localStorage.getItem(storageKey) ?? '[]').slice(-500)) {
    const age = Date.now() - entry.time;
    if (!/^(movie|tv):\d+$/.test(id) || age < 0 || age >= maxAge || !entry.scores) continue;
    const { rt, metacritic, letterboxd } = entry.scores;
    if ([rt, metacritic, letterboxd].every(n => n === null || (Number.isFinite(n) && n >= 0 && n <= 100)) && (letterboxd === null || letterboxd <= 5))
      cache.set(id, { ...entry, retry: Math.min(entry.retry ?? 0, entry.time + 12 * 3600_000) });
  }
} catch { /* Storage is optional. */ }

const identity = (kind: Kind, id: number) => kind + ':' + id;

export function lookupPublicScores(kind: Kind, id: number) {
  if (!useLibraryStore.getState().settings.public_scores) return Promise.resolve(null);
  const key = identity(kind, id);
  const hit = cache.get(key);
  if (hit && Date.now() < (hit.retry ?? 0) && Date.now() - hit.time < maxAge) return Promise.resolve(hit.scores);
  const existing = pending.get(key);
  if (existing) return existing;
  const task = Promise.resolve().then(async () => {
    const entity = await getWikidataId(kind, id);
    if (!entity || !useLibraryStore.getState().settings.public_scores) return null;
    return invoke<Scores | null>('public_scores', { entity, tmdb: id, movie: kind === 'movie' });
  }).catch(() => null).then(scores => {
    const now = Date.now();
    const old = hit && now - hit.time < maxAge ? hit.scores : null;
    const full = scores && complete(kind, scores);
    const any = scores && Object.values(scores).some(n => n != null);
    // A partial response must not erase a still-usable score or extend its lifetime.
    const merged = any || old ? {
      rt: scores?.rt ?? old?.rt ?? null,
      metacritic: scores?.metacritic ?? old?.metacritic ?? null,
      letterboxd: scores?.letterboxd ?? old?.letterboxd ?? null,
    } : null;
    const retry = now + (full ? 720 : any ? 30 : 5) * 60_000;
    cache.delete(key);
    cache.set(key, { time: old && !full ? hit!.time : now, retry, scores: merged });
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
  const cached = cache.get(key);
  if (cached && Date.now() - cached.time < maxAge) return cached.scores;
  return result?.key === key ? result.scores : null;
}

// Score filters work through the requested results only, in two lanes.
// Never auto-page through an entire provider looking for rare scores.
export function useScoreFilter(items: SearchResult[], filter: string) {
  const enabled = useLibraryStore(s => s.settings.public_scores);
  const [results, setResults] = useState<Map<string, Scores | null>>(new Map());
  const active = !!filter && enabled;
  useEffect(() => {
    if (!active) return;
    let alive = true;
    let cursor = 0;
    const scores = new Map<string, Scores | null>();
    async function lane() {
      while (alive && cursor < items.length) {
        const item = items[cursor++];
        const result = await lookupPublicScores(item.kind, item.id);
        if (!alive) return;
        scores.set(identity(item.kind, item.id), result);
        setResults(new Map(scores));
      }
    }
    const timer = setTimeout(() => { void lane(); void lane(); }, 200);
    return () => { alive = false; clearTimeout(timer); };
  }, [items, active]);
  if (!active) return { matches: items, checking: false, missing: 0 };
  const criteria = filter.split(',').map(pair => pair.split(':'));
  let checking = false, missing = 0;
  const matches = items.filter(item => {
    const key = identity(item.kind, item.id);
    if (!results.has(key)) { checking = true; return false; }
    const scores = results.get(key);
    for (const [metric, min] of criteria) {
      const score = scores?.[metric as keyof Scores];
      if (score == null) { missing++; return false; }
      if (score < Number(min)) return false;
    }
    return true;
  });
  return { matches, checking, missing };
}
