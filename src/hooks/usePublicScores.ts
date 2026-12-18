import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { getWikidataId, type SearchResult } from '../services/tmdb';
import { useLibraryStore } from '../store/useLibraryStore';

type Kind = SearchResult['kind'];
type Scores = { rt: number | null; metacritic: number | null; letterboxd: number | null };
const cache = new Map<string, { time: number; scores: Scores | null }>();
const pending = new Map<string, Promise<Scores | null>>();
// Only bounded, public numeric scores are reusable between launches.
const storageKey = 'tf:public-scores:v1';
const freshFor = 6 * 3600_000;
let flush: ReturnType<typeof setTimeout> | undefined;
try {
  for (const [id, entry] of JSON.parse(localStorage.getItem(storageKey) ?? '[]').slice(-500)) {
    const age = Date.now() - entry.time;
    if (!/^(movie|tv):\d+$/.test(id) || age < 0 || age >= freshFor || !entry.scores) continue;
    const { rt, metacritic, letterboxd } = entry.scores;
    if ([rt, metacritic, letterboxd].every(n => n === null || (Number.isFinite(n) && n >= 0 && n <= 100)) && (letterboxd === null || letterboxd <= 5))
      cache.set(id, entry);
  }
} catch { /* Storage is optional. */ }

const identity = (kind: Kind, id: number) => kind + ':' + id;

function lookup(kind: Kind, id: number) {
  const key = identity(kind, id);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.time < (hit.scores ? freshFor : 300_000)) return Promise.resolve(hit.scores);
  const existing = pending.get(key);
  if (existing) return existing;
  const task = Promise.resolve().then(async () => {
    const entity = await getWikidataId(kind, id);
    if (!entity || !useLibraryStore.getState().settings.public_scores) return null;
    return invoke<Scores | null>('public_scores', { entity, tmdb: id, movie: kind === 'movie' });
  }).catch(() => null).then(scores => {
    cache.set(key, { time: Date.now(), scores });
    if (cache.size > 500) cache.delete(cache.keys().next().value!);
    if (scores && !flush) {
      flush = setTimeout(() => {
        flush = undefined;
        try { localStorage.setItem(storageKey, JSON.stringify([...cache].filter(([, row]) => row.scores))); } catch { /* Optional. */ }
      }, 900);
    }
    pending.delete(key);
    return scores;
  });
  pending.set(key, task);
  return task;
}

export function usePublicScores(kind: Kind, id: number | null) {
  const enabled = useLibraryStore(s => s.settings.public_scores);
  const [result, setResult] = useState<{ key: string; scores: Scores | null }>();
  useEffect(() => {
    if (!enabled || !id || id <= 0) return;
    let alive = true;
    const timer = setTimeout(() => {
      void lookup(kind, id).then(scores => { if (alive) setResult({ key: identity(kind, id), scores }); });
    }, 250);
    return () => { alive = false; clearTimeout(timer); };
  }, [enabled, kind, id]);
  if (!enabled || !id) return null;
  const key = identity(kind, id);
  const cached = cache.get(key);
  if (cached && Date.now() - cached.time < freshFor) return cached.scores;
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
        const result = await lookup(item.kind, item.id);
        if (!alive) return;
        scores.set(identity(item.kind, item.id), result);
        setResults(new Map(scores));
      }
    }
    const timer = setTimeout(() => { void lane(); void lane(); }, 200);
    return () => { alive = false; clearTimeout(timer); };
  }, [items, active]);
  if (!active) return { matches: items, checking: false, missing: 0 };
  const [metric, min] = filter.split(':');
  let checking = false, missing = 0;
  const matches = items.filter(item => {
    const key = identity(item.kind, item.id);
    if (!results.has(key)) { checking = true; return false; }
    const score = results.get(key)?.[metric as keyof Scores];
    if (score == null) { missing++; return false; }
    return score >= Number(min);
  });
  return { matches, checking, missing };
}
