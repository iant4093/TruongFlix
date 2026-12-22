import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { useLibraryStore } from '../store/useLibraryStore';
import type { EpisodeRow, MediaInfo, MovieRow } from '../types/media';
import * as db from './db';
import { INTRO_CHECK_VERSION, mergeChapterSegments, parseMediaInfo, parseSegments, sameSegments, segmentsFromChapters, techFromInfo, withAudioIntro } from './mediainfo';
import * as tmdb from './tmdb';
import { fetchCriticScores, OmdbError } from './omdb';
import { runAutoSubtitles } from './autosubs';

const PROBE_CHUNK = 6;
const PROBE_RETRY_MS = 60_000;
const PROBE_ERROR_RECHECK_MS = 30 * 60_000;
const probeBackoff = new Map<string, { mtime: number; retry: number; failures: number }>();
/** How much of each episode's audio is compared when looking for the intro (room for a recap and a cold open first). */
const INTRO_WINDOW_SECONDS = 600;
const SERIES_REFRESH_DAYS = 3;
const AIRING_REFRESH_DAYS = 0.5;
const COLLECTION_REFRESH_DAYS = 30;
const OMDB_REFRESH_DAYS = 30;
/** Stay well inside OMDb's free 1,000 requests a day. */
const OMDB_PER_RUN = 300;

let running = false;
let again = false;
let metadataRetryAt = 0;

function metadataUnavailable(error: unknown) {
  if (!(error instanceof tmdb.TmdbError)) return false;
  if (!error.network && error.status !== 401 && error.status !== 429 && (error.status ?? 0) < 500) return false;
  metadataRetryAt = Date.now() + 60_000;
  return true;
}

const status = (message: string) => useLibraryStore.getState().setAnalysis({ running: true, message });

/** Set whenever a step writes to the DB; reloads are skipped while nothing has changed. */
let changed = false;
const touched = <T,>(value: T): T => {
  changed = true;
  return value;
};
/**
 * Shows analysis results in the library. A reload reads and rebuilds the whole library, so during a
 * long analysis it happens at most every 30 s (it used to run after every 30 files, which made big
 * libraries stutter for the whole analysis); the end of a run always shows everything.
 */
let lastReload = 0;
const RELOAD_EVERY_MS = 30_000;
async function reloadIfChanged(final = false) {
  if (!changed || (!final && Date.now() - lastReload < RELOAD_EVERY_MS)) return;
  changed = false;
  lastReload = Date.now();
  await useLibraryStore.getState().reload();
}

/**
 * Background library analysis, run after scans and at launch:
 *  1. read real stream info (badges, chapters, Dolby Vision) for new/changed files, and work out
 *     the markers again from chapters read before (once per launch)
 *  2. detect intros for seasons with new episodes and fetch their subtitles
 *  3. check providers for ratings, trailers, collections, series status and the next episode
 * Each step only touches what's missing, so repeat runs are cheap.
 */
let retryProbes = false;
export async function startBackgroundAnalysis(retryFailedProbes = false) {
  retryProbes ||= retryFailedProbes;
  if (running) {
    again = true;
    return;
  }
  running = true;
  try {
    do {
      again = false;
      const retry = retryProbes;
      retryProbes = false;
      await probeFiles(retry);
      await refreshChapterMarkers();
      if (useLibraryStore.getState().settings.intro_detection) await detectIntros();
      if (useLibraryStore.getState().settings.subtitles_auto) await runAutoSubtitles();
      if (Date.now() >= metadataRetryAt) await fetchExtras();
      if (Date.now() >= metadataRetryAt) await fetchCollections();
      await fetchCriticRatings();
    } while (again);
  } catch (e) {
    console.warn('[analysis]', e);
  } finally {
    running = false;
    useLibraryStore.getState().setAnalysis({ running: false, message: '' });
    await reloadIfChanged(true);
  }
}

// ---------------------------------------------------------------------------

type ProbeTarget = { table: 'movies' | 'episodes'; row: MovieRow | EpisodeRow };

async function probeFiles(retry: boolean) {
  const { movies, episodes } = useLibraryStore.getState();
  const incompletePaths = await db.getIncompleteTorrentPaths();
  // Changed files, plus files probed before the truncation check existed (skipping active downloads).
  const stale = (r: MovieRow | EpisodeRow) => {
    if (incompletePaths.has(r.file_path)) return false;
    const failure = probeBackoff.get(r.file_path);
    if (!retry && failure?.mtime === r.file_mtime && failure.retry > Date.now()) return false;
    return r.probed_mtime !== r.file_mtime || (!!r.media_info && !r.media_info.includes('"tail_ok"'))
      || (!!r.probe_error && r.file_size !== 0);
  };
  const targets: ProbeTarget[] = [
    ...movies.filter(stale).map((row) => ({ table: 'movies' as const, row })),
    ...episodes.filter(stale).map((row) => ({ table: 'episodes' as const, row })),
  ];
  if (!targets.length) return;
  const status0 = await invoke<{ available: boolean }>('player_status').catch(() => ({ available: false }));
  if (!status0.available) return; // the probe uses the bundled player engine

  for (let i = 0; i < targets.length; i += PROBE_CHUNK) {
    const chunk = targets.slice(i, i + PROBE_CHUNK);
    status(`Reading media info · ${Math.min(i + PROBE_CHUNK, targets.length)} of ${targets.length}`);
    const infos = await invoke<(MediaInfo | null)[]>('media_probe', { paths: chunk.map((t) => t.row.file_path) }).catch(() => []);
    for (let k = 0; k < chunk.length; k++) {
      const info = infos[k];
      const { table, row } = chunk[k];
      if (!info) continue; // missing (offline drive): try again later
      if (info.error) {
        const previous = probeBackoff.get(row.file_path);
        const failures = previous?.mtime === row.file_mtime ? previous.failures + 1 : 1;
        const confirmed = info.size === 0 || failures >= 2;
        probeBackoff.set(row.file_path, { mtime: row.file_mtime, failures,
          retry: Date.now() + (confirmed ? PROBE_ERROR_RECHECK_MS : PROBE_RETRY_MS),
        });
        if (!confirmed) continue;
        touched(await db.markProbeFailed(table, row, info.error, info.size ?? null));
        continue;
      }
      probeBackoff.delete(row.file_path);
      const now = await db.currentSegments(table, row.id).catch(() => undefined);
      if (now === undefined) continue;
      const existing = parseSegments(now);
      const segments = mergeChapterSegments(existing, segmentsFromChapters(info));
      touched(await db.saveMediaInfo(table, row, info, techFromInfo(info, row), segments, now));
    }
    if ((i / PROBE_CHUNK) % 5 === 4) await reloadIfChanged();
  }
  await reloadIfChanged();
}

let chaptersRefreshed = false;

/**
 * Markers from chapters are worked out from the stored chapters again, so files read by an
 * earlier version get today's rules (e.g. a recap also named "Intro") without being read again.
 */
async function refreshChapterMarkers() {
  if (chaptersRefreshed) return;
  chaptersRefreshed = true;
  const { movies, episodes } = useLibraryStore.getState();
  const refresh = async (table: 'movies' | 'episodes', row: MovieRow | EpisodeRow) => {
    if (row.probed_mtime !== row.file_mtime) return; // read again anyway
    const info = parseMediaInfo(row.media_info);
    if (!info?.chapters?.length) return;
    const fromChapters = segmentsFromChapters(info);
    const stored = parseSegments(row.segments);
    if (sameSegments(stored, mergeChapterSegments(stored, fromChapters))) return;
    const now = await db.currentSegments(table, row.id).catch(() => undefined);
    if (now === undefined) return;
    const existing = parseSegments(now);
    const next = mergeChapterSegments(existing, fromChapters);
    if (!sameSegments(existing, next)) touched(await db.saveChapterSegments(table, row, next, now));
  };
  for (const row of movies) await refresh('movies', row);
  for (const row of episodes) await refresh('episodes', row);
  await reloadIfChanged();
}

async function fetchExtras() {
  const { movies, series } = useLibraryStore.getState();
  // `stinger` arrived later: movies enriched before it are fetched once more.
  const movieIds = [...new Set(movies.filter((m) => m.tmdb_id && (!m.enriched_at || m.stinger == null)).map((m) => m.tmdb_id!))];
  const stale = (at: string | null, days = SERIES_REFRESH_DAYS) => !at || Date.now() - Date.parse(at.replace(' ', 'T') + 'Z') > days * 864e5;
  // Shows that are airing refresh twice a day so the next episode and its release date stay current.
  const shows = series.filter((s) => s.tmdb_id > 0 && (!s.enriched_at || (s.tmdb_status !== 'Ended' && s.tmdb_status !== 'Canceled'
    && stale(s.enriched_at, s.next_episode ? AIRING_REFRESH_DAYS : SERIES_REFRESH_DAYS))));
  const total = movieIds.length + shows.length;
  if (!total) return;
  let done = 0;
  for (const id of movieIds) {
    status(`Fetching ratings & trailers · ${++done} of ${total}`);
    try {
      touched(await db.saveMovieExtras(id, await tmdb.getMovieExtras(id)));
    } catch (e) {
      if (metadataUnavailable(e)) return;
    }
  }
  for (const s of shows) {
    status(`Fetching ratings & trailers · ${++done} of ${total}`);
    try {
      touched(await db.saveSeriesExtras(s.id, s.tmdb_id, await tmdb.getSeriesExtras(s.tmdb_id)));
    } catch (e) {
      if (metadataUnavailable(e)) return;
    }
  }
  await reloadIfChanged();
}

async function fetchCollections() {
  const { movies } = useLibraryStore.getState();
  const known = new Map((await db.listCollections()).map((c) => [c.id, c]));
  const ids = [...new Set(movies.map((m) => m.collection_id).filter((id): id is number => !!id))].filter((id) => {
    const c = known.get(id);
    return !c?.fetched_at || Date.now() - Date.parse(c.fetched_at.replace(' ', 'T') + 'Z') > COLLECTION_REFRESH_DAYS * 864e5;
  });
  for (const [i, id] of ids.entries()) {
    status(`Fetching collections · ${i + 1} of ${ids.length}`);
    try {
      touched(await db.saveCollection(await tmdb.getCollection(id)));
    } catch (error) {
      if (metadataUnavailable(error)) break;
    }
  }
  await reloadIfChanged();
}

export interface CriticRefresh {
  checked: number;
  found: number;
  error: string | null;
}

/** Rotten Tomatoes / Metacritic from OMDb for titles not checked recently (all of them with `force`). */
async function fetchCriticRatings(force = false): Promise<CriticRefresh> {
  const result: CriticRefresh = { checked: 0, found: 0, error: null };
  const { settings, movies, series } = useLibraryStore.getState();
  if (!settings.omdb_api_key) return result;
  const stale = (at: string | null) => force || !at || Date.now() - Date.parse(at.replace(' ', 'T') + 'Z') > OMDB_REFRESH_DAYS * 864e5;
  const todo = new Map<string, { table: 'movies' | 'tv_series'; at: string }>();
  for (const [table, rows] of [['movies', movies], ['tv_series', series]] as const) {
    for (const row of rows) {
      if (!row.imdb_id || !stale(row.omdb_at)) continue;
      const at = row.omdb_at ?? '';
      const prior = todo.get(row.imdb_id);
      if (!prior || at < prior.at) todo.set(row.imdb_id, { table, at });
    }
  }
  const list = [...todo.entries()].sort((a, b) => a[1].at.localeCompare(b[1].at)).slice(0, OMDB_PER_RUN);
  for (const [i, [imdbId, { table }]] of list.entries()) {
    status(`Fetching Rotten Tomatoes & Metacritic · ${i + 1} of ${list.length}`);
    try {
      const s = await fetchCriticScores(settings.omdb_api_key, imdbId);
      touched(await db.saveOmdbRatings(table, imdbId, s.rt, s.metacritic));
      result.checked++;
      if (s.rt != null || s.metacritic != null) result.found++;
    } catch (e) {
      if (e instanceof OmdbError && e.kind !== 'other') {
        result.error = e.message; // bad key, daily limit or offline: try again next run
        break;
      }
    }
    if (i % 25 === 24) await reloadIfChanged();
  }
  await reloadIfChanged();
  return result;
}

/** "Refresh critic scores" in Settings: re-checks every title now. */
export async function refreshCriticScores(): Promise<CriticRefresh> {
  try {
    const result = await fetchCriticRatings(true);
    // Shown now, even if the library reloaded moments ago (the throttled reload skipped it).
    await reloadIfChanged(true);
    return result;
  } finally {
    if (!running) useLibraryStore.getState().setAnalysis({ running: false, message: '' });
  }
}

async function detectIntros() {
  const { episodesBySeries, series } = useLibraryStore.getState();
  const incompletePaths = await db.getIncompleteTorrentPaths();
  let currentStep = '';
  const unlisten = await listen<{ done: number; total: number }>('intro-progress', ({ payload }) => {
    if (currentStep) status(`${currentStep} · ${payload.done} of ${payload.total}`);
  });
  try {
    for (const show of series) {
      const eps = (episodesBySeries.get(show.id) ?? []).filter((e) => !incompletePaths.has(e.file_path));
      const seasons = new Map<number, EpisodeRow[]>();
      for (const e of eps) seasons.set(e.season_number, [...(seasons.get(e.season_number) ?? []), e]);
      for (const [season, list] of seasons) {
        // Files with an intro chapter are checked too: the audio gives its exact edges.
        const pending = list.filter((e) => (e.intro_checked ?? 0) < INTRO_CHECK_VERSION);
        if (!pending.length) continue;
        // Each pending episode is compared with its neighbours in the season.
        const include = new Set<number>();
        for (const e of pending) {
          const i = list.indexOf(e);
          for (const j of [i - 1, i, i + 1]) if (list[j]) include.add(j);
        }
        const group = [...include].sort((a, b) => a - b).map((j) => list[j]);
        if (group.length < 2) {
          for (const episode of pending) touched(await db.markIntroChecked(episode));
          continue;
        }
        currentStep = `Detecting intros · ${show.title} S${season}`;
        status(currentStep);
        const found = await invoke<({ status: 'checked'; intro: [number, number] | null } | { status: 'unavailable' })[]>('detect_intros', {
          paths: group.map((e) => e.file_path),
          windowSeconds: INTRO_WINDOW_SECONDS,
        }).catch((e) => {
          console.warn('[intro]', e);
          return null;
        });
        if (!found) continue;
        for (const [k, e] of group.entries()) {
          const result = found[k];
          if (result?.status !== 'checked') continue;
          const seg = result.intro;
          // Read again: detection takes minutes, and an intro or credits set by hand meanwhile stays.
          const now = await db.currentSegments('episodes', e.id).catch(() => undefined);
          if (now === undefined) continue;
          const existing = parseSegments(now);
          const isPending = pending.includes(e);
          // Never replace an intro set by hand; an intro chapter elsewhere in the file also wins.
          const manual = existing.some((s) => s.kind === 'intro' && s.source === 'manual');
          const next = seg && !manual && (isPending || !existing.some((s) => s.kind === 'intro')) ? withAudioIntro(existing, seg) : null;
          if (next) {
            touched(await db.saveSegments(e, next, now));
          } else if (isPending) {
            touched(await db.markIntroChecked(e));
          }
        }
        await reloadIfChanged();
      }
    }
  } finally {
    unlisten();
  }
}
