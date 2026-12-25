import type { NextEpisode } from '../types/media';
import { timeoutSignal } from '../lib/timeout.ts';

/**
 * Episode release dates from TVmaze (free, keyless), merged with TMDB's. TMDB often lists the
 * linear broadcast date while the streaming release comes days earlier, so each episode uses
 * whichever release is earliest.
 */

const API = 'https://api.tvmaze.com';
const REFRESH_MS = 6 * 3600_000;
export const FAILURE_RETRY_MS = 5 * 60_000;
const MAX_STALE_MS = 7 * 86400_000;
/** A TVmaze date this much earlier than TMDB's most likely belongs to a differently numbered episode. */
const MAX_EARLIER_DAYS = 14;
/** Seasons with nothing newer than this are settled history; TVmaze isn't consulted for them. */
const RECENT_DAYS = 30;

const pad = (n: number) => String(n).padStart(2, '0');

/** The local calendar date (YYYY-MM-DD) of an instant; `toISOString` would give the UTC date. */
export function localDateKey(d: Date = new Date()): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** A YYYY-MM-DD date as local noon (`new Date('2026-11-13')` is UTC midnight, the 12th in the Americas). */
export function parseLocalDate(date: string): Date {
  const [y, m, d] = date.slice(0, 10).split('-').map(Number);
  return new Date(y, (m || 1) - 1, d || 1, 12);
}

/** Whole calendar days from today to `date` (0 = today, 1 = tomorrow, -1 = yesterday). */
export function daysUntil(date: string, now: Date = new Date()): number {
  return Math.round((parseLocalDate(date).getTime() - parseLocalDate(localDateKey(now)).getTime()) / 864e5);
}

/** "Today", "Tomorrow", a weekday within the coming week, otherwise "Nov 13". */
export function airDayLabel(date: string, now: Date = new Date()): string {
  const days = daysUntil(date, now);
  const d = parseLocalDate(date);
  if (days === 0) return 'Today';
  if (days === 1) return 'Tomorrow';
  if (days > 1 && days < 7) return d.toLocaleDateString(undefined, { weekday: 'long' });
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

export interface TvmazeEpisode {
  season: number;
  number: number | null;
  name?: string;
  airdate?: string | null;
  airstamp?: string | null;
}

/** The release as a local date: the exact airing instant when known, else the listed date. */
export function tvmazeLocalDate(ep: Pick<TvmazeEpisode, 'airdate' | 'airstamp'>): string | null {
  if (ep.airstamp) {
    const t = new Date(ep.airstamp);
    if (!Number.isNaN(t.getTime())) return localDateKey(t);
  }
  return ep.airdate && /^\d{4}-\d{2}-\d{2}$/.test(ep.airdate) ? ep.airdate : null;
}

/** The earlier of TMDB's and TVmaze's dates (TVmaze is ignored when implausibly far ahead of TMDB). */
export function earliestAirDate(tmdb: string | null | undefined, other: string | null | undefined): string | null {
  if (!tmdb) return other ?? null;
  if (!other || other >= tmdb) return tmdb;
  return daysUntil(tmdb, parseLocalDate(other)) <= MAX_EARLIER_DAYS ? other : tmdb;
}

/** Automatic season packs still require a confirmed release for every episode. */
export function allEpisodesAired(episodes: { air_date: string | null; airTime?: number }[], now = Date.now()): boolean {
  const today = localDateKey(new Date(now));
  return episodes.length > 0 && episodes.every(e => e.air_date && (e.airTime != null ? e.airTime <= now : e.air_date <= today));
}

export interface ScheduleEpisode {
  season: number;
  episode: number;
  name: string;
  date: string;
  instant?: number;
}

export interface AirSchedule {
  episodes: ScheduleEpisode[];
  byKey: Map<string, ScheduleEpisode>;
}

const key = (season: number, episode: number) => `${season}:${episode}`;

export function buildSchedule(raw: TvmazeEpisode[]): AirSchedule {
  const episodes: ScheduleEpisode[] = [];
  for (const e of raw) {
    if (!e || e.number == null || !Number.isSafeInteger(e.number) || e.number < 1 || !Number.isSafeInteger(e.season) || e.season < 1) continue;
    const date = tvmazeLocalDate(e);
    if (!date || localDateKey(parseLocalDate(date)) !== date) continue;
    episodes.push({ season: e.season, episode: e.number, name: typeof e.name === 'string' ? e.name : '', date, ...(e.airstamp && Number.isFinite(Date.parse(e.airstamp)) ? { instant: Date.parse(e.airstamp) } : {}) });
  }
  return { episodes, byKey: new Map(episodes.map((e) => [key(e.season, e.episode), e])) };
}

/** Applies the earliest release to each episode of one season. */
export function mergeSeasonAirDates<T extends { episode_number: number; air_date: string | null }>(season: number, episodes: T[], schedule: AirSchedule | null): T[] {
  if (!schedule) return episodes;
  return episodes.map((e) => {
    const air_date = earliestAirDate(e.air_date, schedule.byKey.get(key(season, e.episode_number))?.date);
    const airing = schedule.byKey.get(key(season, e.episode_number));
    return { ...e, air_date, ...(airing?.instant && airing.date === air_date ? { airTime: airing.instant } : {}) };
  });
}

/**
 * The next episode by earliest release. TMDB's pick can already be out on streaming (its date being
 * the later broadcast), in which case the next upcoming episode on TVmaze takes over.
 */
export function mergeNextEpisode(tmdbNext: NextEpisode | null, schedule: AirSchedule | null, today = localDateKey()): NextEpisode | null {
  if (!schedule) return tmdbNext;
  const candidates: NextEpisode[] = [];
  let released: NextEpisode | null = null;
  if (tmdbNext) {
    const date = earliestAirDate(tmdbNext.air_date, schedule.byKey.get(key(tmdbNext.season, tmdbNext.episode))?.date) ?? tmdbNext.air_date;
    const merged = { ...tmdbNext, air_date: date };
    if (date >= today) candidates.push(merged);
    else released = merged;
  }
  const upcoming = schedule.episodes
    .filter((e) => e.date >= today)
    .sort((a, b) => a.date.localeCompare(b.date) || a.season - b.season || a.episode - b.episode)[0];
  if (upcoming) {
    const same = tmdbNext && tmdbNext.season === upcoming.season && tmdbNext.episode === upcoming.episode;
    candidates.push({
      season: upcoming.season,
      episode: upcoming.episode,
      name: (same ? tmdbNext.name : upcoming.name) || `Episode ${upcoming.episode}`,
      air_date: same ? (earliestAirDate(tmdbNext.air_date, upcoming.date) ?? upcoming.date) : upcoming.date,
    });
  }
  candidates.sort((a, b) => a.air_date.localeCompare(b.air_date) || a.season - b.season || a.episode - b.episode);
  return candidates[0] ?? released;
}

/** Whether a season has episodes recent or unscheduled enough for release dates to matter. */
export function seasonNeedsSchedule(dates: (string | null)[], today = localDateKey()): boolean {
  return dates.some((d) => !d || daysUntil(d, parseLocalDate(today)) >= -RECENT_DAYS);
}

// ---------------------------------------------------------------------------
// TVmaze client (paced requests and bounded, per-show schedule storage)
// ---------------------------------------------------------------------------

export interface ShowIds {
  imdb?: string | null;
  tvdb?: number | null;
}

/** The scanner can reuse a guide without making network requests. The cache
 * contains only public episode metadata, never credentials or playback state. */
export interface GuideStorage {
  read(id: number): Promise<{ time: number; items: TvmazeEpisode[] } | null>;
  write(id: number, episodes: TvmazeEpisode[]): Promise<void>;
}

interface CachedGuide {
  schedule: AirSchedule | null;
  verified: number;
  retry: number;
}

const cache = new Map<number, CachedGuide>();
const listeners = new Map<number, Set<() => void>>();

export function currentGuide(id: number) {
  const hit = cache.get(id);
  return hit && hit.verified <= Date.now() && Date.now() - hit.verified <= MAX_STALE_MS ? hit.schedule : null;
}

export function subscribeGuide(id: number, update: () => void) {
  const list = listeners.get(id) ?? new Set();
  list.add(update);
  listeners.set(id, list);
  return () => {
    list.delete(update);
    if (!list.size) listeners.delete(id);
  };
}
const pending = new Map<number, Promise<AirSchedule | null>>();
let queue: Promise<unknown> = Promise.resolve();
let retryProviderAt = 0;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function remember(id: number, guide: CachedGuide) {
  const changed = cache.get(id)?.schedule !== guide.schedule;
  cache.delete(id);
  cache.set(id, guide);
  if (cache.size > 150) cache.delete(cache.keys().next().value!);
  if (changed) listeners.get(id)?.forEach(update => update());
}

async function previous(id: number, storage?: GuideStorage) {
  const saved = cache.get(id);
  if (saved && saved.verified <= Date.now() && Date.now() - saved.verified <= MAX_STALE_MS) return saved;
  try {
    const row = await storage?.read(id);
    if (row && row.time <= Date.now() && Date.now() - row.time <= MAX_STALE_MS) {
      const schedule = buildSchedule(row.items);
      if (schedule.episodes.length) return { schedule, verified: row.time, retry: row.time + REFRESH_MS };
    }
  } catch { /* A corrupt or missing cache must not block a fresh lookup. */ }
  return null;
}

export async function cachedAirSchedule(id: number, storage?: GuideStorage) {
  const saved = await previous(id, storage);
  if (saved && !cache.has(id)) remember(id, saved);
  return saved?.schedule ?? null;
}

/** Only a provider rate limit should delay lookups for other shows. */
function tvmaze<T>(path: string): Promise<T | null> {
  const run = queue.then(async () => {
    if (Date.now() < retryProviderAt) throw new Error('TVmaze is temporarily unavailable');
    try {
      const res = await fetch(API + path, { headers: { Accept: 'application/json' }, signal: timeoutSignal(5000) });
      if (res.status === 404) return null;
      if (res.status === 429) retryProviderAt = Date.now() + 60_000;
      if (!res.ok) throw new Error(`TVmaze ${res.status}`);
      return (await res.json()) as T;
    } finally {
      await sleep(550);
    }
  });
  queue = run.catch(() => {});
  return run;
}

async function loadSchedule(ids: ShowIds): Promise<AirSchedule | null> {
  let show: { id: number } | null = null;
  if (ids.imdb) show = await tvmaze<{ id: number }>(`/lookup/shows?imdb=${encodeURIComponent(ids.imdb)}`);
  if (!show?.id && ids.tvdb) show = await tvmaze<{ id: number }>(`/lookup/shows?thetvdb=${ids.tvdb}`);
  if (!show?.id || !Number.isSafeInteger(show.id) || show.id < 1) return null;
  const episodes = await tvmaze<TvmazeEpisode[]>(`/shows/${show.id}/episodes`);
  return episodes ? buildSchedule(episodes) : null;
}

export function getAirSchedule(tmdbId: number, resolveIds: () => Promise<ShowIds> | ShowIds, storage?: GuideStorage): Promise<AirSchedule | null> {
  const inFlight = pending.get(tmdbId);
  if (inFlight) return inFlight;
  const result = (async () => {
    const saved = await previous(tmdbId, storage);
    if (saved && Date.now() < saved.retry) {
      remember(tmdbId, saved);
      return saved.schedule;
    }
    if (Date.now() < retryProviderAt) {
      if (saved) remember(tmdbId, saved);
      return saved?.schedule ?? null;
    }
    const schedule = await Promise.resolve().then(resolveIds).then(loadSchedule).catch(() => null);
    if (schedule?.episodes.length) {
      const verified = Date.now();
      remember(tmdbId, { schedule, verified, retry: verified + REFRESH_MS });
      if (storage) {
        const items = schedule.episodes.slice(-512).map(({ season, episode, date, name, instant }) => ({
          season, number: episode, name: name.slice(0, 200), airdate: date,
          airstamp: instant == null ? null : new Date(instant).toISOString(),
        }));
        try { await storage.write(tmdbId, items); } catch { /* Keep the fresh in-memory result. */ }
      }
      return schedule;
    }
    // A timeout or an empty response is not a new schedule. Don't extend
    // the lifetime of old release dates on repeated failures.
    const fallback = saved?.schedule ?? null;
    remember(tmdbId, { schedule: fallback, verified: saved?.verified ?? Date.now(), retry: Date.now() + FAILURE_RETRY_MS });
    return fallback;
  })().finally(() => pending.delete(tmdbId));
  pending.set(tmdbId, result);
  return result;
}

export function clearAirScheduleCache() {
  cache.clear();
  retryProviderAt = 0;
}
