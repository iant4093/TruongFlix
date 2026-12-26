import { rootsAffected } from './libraryRoots';
import { invoke } from '@tauri-apps/api/core';
import { useLibraryStore } from '../store/useLibraryStore';
import type { EpisodeRow, MediaItem, MovieRow, RawVideoFile, TechInfo } from '../types/media';
import * as db from './db';
import type { EpisodeMetadata, FileInfo, MatchHint, MovieMetadata, SeriesMetadata } from './db';
import { organizeLooseFiles } from './files';
import { startBackgroundAnalysis } from './enrich';
import { reconnectOfflineShares, refreshShares } from './nas';
import { createReloadThrottle } from './libraryReload';
import { runMusicScan } from './music';
import { folderIds, heldRoots, knownFolders, rememberFolderIds } from './libraryRoots';
import { imdbSyncDue, syncImdbRatings } from './imdb';
import { guessSeasonEpisode, parseVideoFile, seriesTitleKey, syntheticSeriesId, toRawFile } from './parser';
import * as tmdb from './tmdb';
import type { SearchResult } from './tmdb';
import { pairMoved } from '../lib/relink';

const CONCURRENCY = 4;
const RELOAD_INTERVAL_MS = 2000;

// ---------------------------------------------------------------------------
// Per-scan caches: 50 episodes of one show hit the series endpoint once.
// ---------------------------------------------------------------------------

function unmatchedMovie(title: string, year: number | null): MovieMetadata {
  return {
    tmdb_id: null, title, original_title: null, year, overview: null, tagline: null, runtime: null,
    vote_average: null, genres: [], cast_crew: [], poster_path: null, backdrop_path: null, logo_path: null,
    imdb_id: null,
  };
}

function unmatchedSeries(title: string, year: number | null): SeriesMetadata {
  return {
    tmdb_id: syntheticSeriesId(title), title, year, overview: null, vote_average: null, genres: [], cast_crew: [],
    poster_path: null, backdrop_path: null, logo_path: null, number_of_seasons: 1, imdb_id: null,
  };
}

class ScanContext {
  private series = new Map<string, Promise<SeriesMetadata>>();
  private savedSeries = new Map<number, number>();
  private seasons = new Map<string, Promise<Map<number, EpisodeMetadata>>>();
  private movies = new Map<number, Promise<MovieMetadata>>();

  movieDetails(tmdbId: number) {
    let p = this.movies.get(tmdbId);
    if (!p) {
      p = tmdb.getMovieDetails(tmdbId);
      this.movies.set(tmdbId, p);
      p.catch(() => this.movies.delete(tmdbId));
    }
    return p;
  }

  seriesDetails(title: string, year: number | null, knownTmdbId?: number): Promise<SeriesMetadata> {
    const key = knownTmdbId ? `id:${knownTmdbId}` : `q:${seriesTitleKey(title)}|${year ?? ''}`;
    let p = this.series.get(key);
    if (!p) {
      p = (async () => {
        const tmdbId = knownTmdbId ?? (await tmdb.findSeries(title, year));
        return tmdbId ? tmdb.getSeriesDetails(tmdbId, false) : unmatchedSeries(title, year);
      })();
      this.series.set(key, p);
      p.catch(() => this.series.delete(key));
    }
    return p;
  }

  async saveSeries(meta: SeriesMetadata, folder: string | null) {
    const saved = this.savedSeries.get(meta.tmdb_id);
    if (saved != null) return saved;
    const id = await db.upsertSeries(meta, folder, true);
    this.savedSeries.set(meta.tmdb_id, id);
    return id;
  }

  season(tvId: number, season: number) {
    const key = `${tvId}:${season}`;
    let p = this.seasons.get(key);
    if (!p) {
      p = tvId > 0 ? tmdb.getSeasonEpisodes(tvId, season, false) : Promise.resolve(new Map());
      this.seasons.set(key, p);
      p.catch(() => this.seasons.delete(key));
    }
    return p;
  }

  /** A daily show's episode by air date: the newest seasons are checked first (each season is
   * fetched once per scan). */
  async byAirDate(tvId: number, seasons: number, date: string): Promise<{ season: number; episode: number } | null> {
    if (tvId <= 0) return null;
    for (let s = Math.max(1, seasons); s >= 1; s--) {
      const map = await this.season(tvId, s).catch(() => new Map<number, EpisodeMetadata>());
      for (const e of map.values()) if (e.air_date === date) return { season: s, episode: e.episode_number };
    }
    // A date-only filename may need the alternate provider to identify the episode.
    const current = Math.max(1, seasons);
    const recent = await tmdb.getSeasonEpisodes(tvId, current).catch(() => new Map<number, EpisodeMetadata>());
    for (const e of recent.values()) if (e.air_date === date) return { season: current, episode: e.episode_number };
    return null;
  }

  async episodeMeta(tvId: number, season: number, episodes: number[]): Promise<EpisodeMetadata> {
    const map = await this.season(tvId, season);
    const found = episodes.map((e) => map.get(e)).filter((e): e is EpisodeMetadata => !!e);
    const first = found[0];
    if (!first) {
      return {
        tmdb_episode_id: null, season_number: season, episode_number: episodes[0], overview: null, still_path: null,
        air_date: null, runtime: null,
        title: episodes.length > 1 ? `Episodes ${episodes.join('–')}` : `Episode ${episodes[0]}`,
      };
    }
    if (found.length === 1) return first;
    return {
      ...first,
      title: found.map((e) => e.title).join(' / '),
      runtime: found.reduce((sum, e) => sum + (e.runtime ?? 0), 0) || first.runtime,
    };
  }
}

// ---------------------------------------------------------------------------
// Ingestion
// ---------------------------------------------------------------------------

/** Resolves online metadata before entering the serial library write step. */
async function prepareMatch(file: RawVideoFile, ctx: ScanContext, hint?: MatchHint): Promise<{ kind: 'movie' | 'tv'; save: () => Promise<void> }> {
  const parsed = parseVideoFile(file);
  const info: FileInfo = { file_path: file.file_path, raw_filename: file.filename, file_mtime: file.mtime, file_size: file.file_size };
  const kind = hint?.kind ?? parsed.kind;
  const title = parsed.kind === 'movie' ? parsed.title : parsed.showTitle;

  if (kind === 'movie') {
    const tmdbId = hint?.tmdbId ?? (await tmdb.findMovie(title, parsed.year));
    const meta = tmdbId ? await ctx.movieDetails(tmdbId) : unmatchedMovie(title, parsed.year);
    return { kind: 'movie', save: async () => { await db.upsertMovie(info, meta, parsed.tech); } };
  }

  const season = parsed.kind === 'tv' ? parsed.season : guessSeasonEpisode(file).season;
  const episodes = parsed.kind === 'tv' ? parsed.episodes : [guessSeasonEpisode(file).episode];
  const folder = parsed.kind === 'tv' ? parsed.showFolder : null;
  const series = await ctx.seriesDetails(title, parsed.year, hint?.tmdbId);
  const found = parsed.kind === 'tv' && parsed.airDate ? await ctx.byAirDate(series.tmdb_id, series.number_of_seasons ?? 1, parsed.airDate) : null;
  const meta = found ? await ctx.episodeMeta(series.tmdb_id, found.season, [found.episode]) : await ctx.episodeMeta(series.tmdb_id, season, episodes);
  return {
    kind: 'tv',
    save: async () => { await db.upsertEpisode(await ctx.saveSeries(series, folder), info, meta, parsed.tech); },
  };
}

/** A file that changed between movie and episode when matched again (moved, or read differently
 * since an update): its watch state moves to the new entry and the old one goes (it would otherwise
 * show twice). Only the row is deleted here; the clean-up runs once the scan's matching is done
 * (pruning mid-scan could remove a show another file was just adding). Returns whether it moved. */
async function settleKind(path: string, was: { type: 'movie' | 'episode'; id: number }): Promise<boolean> {
  const now = was.type === 'movie' ? 'episodes' : 'movies';
  const newId = await db.mediaIdByPath(now, path);
  if (newId == null) return false;
  const to = { type: was.type === 'movie' ? 'episode' as const : 'movie' as const, id: newId };
  await db.copyProfileState(was, to);
  await db.copyVideoAnalysis(was, to);
  await db.deleteByPaths(was.type === 'movie' ? 'movies' : 'episodes', [path]);
  return true;
}

async function pool<T>(items: T[], size: number, worker: (item: T) => Promise<void>) {
  let i = 0;
  const run = async () => {
    while (i < items.length) await worker(items[i++]);
  };
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, run));
}

const isUnder = (path: string, root: string) => {
  const r = root.replace(/[\\/]+$/, '');
  return path === r || path.startsWith(r + '/') || path.startsWith(r + '\\');
};

/** Like `isUnder`, but ignores slash direction and letter case (Windows and macOS paths). */
export const isUnderAny = (path: string, root: string) => {
  const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const p = norm(path);
  const r = norm(root);
  return !!r && (p === r || p.startsWith(`${r}/`));
};

export interface ScanOptions {
  /** Re-fetch metadata for every file, not just new/changed ones. */
  force?: boolean;
  /** Triggered by the folder watcher: no progress card unless something actually changed. */
  quiet?: boolean;
  changedPaths?: string[];
}

let rescanQueued: ScanOptions | null = null;
let manualMatches = 0;
let matchVersion = 0;
let matchWrites: Promise<unknown> = Promise.resolve();

function writeMatch<T>(operation: () => Promise<T>) {
  const work = matchWrites.then(operation);
  matchWrites = work.catch(() => {});
  return work;
}

function queueScan(opts: ScanOptions) {
  const changedPaths = rescanQueued
    ? rescanQueued.changedPaths && opts.changedPaths ? [...new Set([...rescanQueued.changedPaths, ...opts.changedPaths])] : undefined
    : opts.changedPaths;
  rescanQueued = { quiet: rescanQueued?.quiet !== false && !!opts.quiet, force: rescanQueued?.force || opts.force, changedPaths };
}

function runQueuedScan() {
  if (manualMatches || useLibraryStore.getState().scan.running) return;
  const next = rescanQueued;
  rescanQueued = null;
  if (next) void runScan(next);
}

/** Rust directory walk -> incremental SQLite diff -> parser -> TMDB -> SQLite. */
export async function runScan(opts: ScanOptions = {}) {
  const store = useLibraryStore.getState();
  if (manualMatches) {
    queueScan(opts);
    return;
  }
  if (store.scan.running) {
    if (opts.quiet) queueScan(opts);
    return;
  }
  const { settings, setScan, toast, reload } = store;
  const quiet = !!opts.quiet;
  const dirs = rootsAffected(settings.media_directories, opts.changedPaths);

  // Music has its own folders and needs no TMDB key; it scans alongside.
  void runMusicScan({ force: opts.force, quiet, changedPaths: opts.changedPaths });
  if (!dirs.length && !opts.changedPaths) {
    setScan({ running: true, quiet, phase: 'diffing', message: 'Removing disconnected library folders…', warningPaths: [] });
    try {
      const removedRoots = await db.pendingRemovedMediaFolders();
      if (!removedRoots.length) {
        setScan({ running: false, phase: 'done', message: 'Add a media folder before scanning.' });
        return;
      }
      const [index, protectedTorrentPaths] = await Promise.all([db.getFileIndex(), db.getTorrentProtectedPaths()]);
      const currentRoots = useLibraryStore.getState().settings.media_directories;
      const movies: string[] = [];
      const episodes: string[] = [];
      for (const [path, record] of index) {
        if (!removedRoots.some((root) => isUnderAny(path, root)) || currentRoots.some((root) => isUnderAny(path, root)) || protectedTorrentPaths.has(path)) continue;
        (record.type === 'movie' ? movies : episodes).push(path);
      }
      if (movies.length || episodes.length) {
        await db.rememberMissingMedia(movies, episodes);
        await db.deleteMediaPaths(movies, episodes);
        await db.forgetFileIdentities([...movies, ...episodes]);
        await reload();
      }
      await db.forgetRemovedMediaFolders(removedRoots);
      setScan({ running: false, phase: 'done', removed: movies.length + episodes.length, message: 'Library folders updated' });
    } catch (error) {
      setScan({ running: false, phase: 'error', message: String(error) });
    } finally {
      runQueuedScan();
    }
    return;
  }
  if (opts.changedPaths && !dirs.length) return;
  if (!dirs.length && settings.music_directories?.length) return;

  if (!settings.tmdb_api_key || !dirs.length) {
    if (!quiet) toast(settings.tmdb_api_key ? 'Add at least one media folder in Settings.' : 'Add your TMDB API key in Settings before scanning.', 'error');
    return;
  }

  setScan({ running: true, quiet, phase: 'walking', current: 0, total: 0, added: 0, removed: 0, message: 'Scanning folders…' });
  try {
    const removedRoots = !opts.changedPaths ? await db.pendingRemovedMediaFolders() : [];
    if (!opts.changedPaths) await reconnectOfflineShares(); // NAS folders that dropped off (without waking a sleeping NAS)
    const reachable = await invoke<boolean[]>('check_paths', { paths: dirs });
    const roots = dirs.filter((_, i) => reachable[i]);
    const offline = dirs.filter((_, i) => !reachable[i]);

    const inMusicRoot = (root: string) => (settings.music_directories ?? []).some((m) => isUnderAny(root, m));
    // Tidy loose videos into their own folders first (DB paths are updated, so nothing is re-matched).
    let organized = 0;
    if (settings.organize_loose_files && roots.length) {
      setScan({ message: 'Organizing loose files…' });
      try {
        const res = await organizeLooseFiles(roots.filter((r) => !inMusicRoot(r)));
        organized = res.moved;
        if (res.errors.length) console.warn('[scan] organize issues', res.errors);
      } catch (e) {
        console.warn('[scan] organize failed', e);
      }
    }

    // Music folders belong to Music, even when they sit inside a movie or TV folder.
    const musicDirs = settings.music_directories ?? [];
    const inMusic = (path: string) => musicDirs.some((m) => isUnderAny(path, m));
    const walk = roots.length ? await invoke<{ files: RawVideoFile[]; unreadable: string[] }>('scan_media_folders', { paths: roots }) : { files: [], unreadable: [] };
    if (walk.unreadable.length) console.warn('[scan] could not read', walk.unreadable.slice(0, 20));
    // Which folder each media folder is, to tell deleted files from a swapped or unmounted disk.
    const [ids, known] = await Promise.all([folderIds(roots), knownFolders()]);

    const scanMatchVersion = matchVersion;
    const [index, hints, { protectedPaths: protectedTorrentPaths, completedDownloads }] = await Promise.all([
      db.getFileIndex(),
      db.getMatchHints(),
      db.getTorrentScanPaths(),
    ]);
    const files = walk.files.filter((f) => !inMusic(f.file_path) && !protectedTorrentPaths.has(f.file_path));
    setScan({ phase: 'diffing', message: `Found ${files.length} videos` });
    const onDisk = new Set(files.map((f) => f.file_path));
    const available = files.filter((f) => index.get(f.file_path)?.awaitingDownload).map((f) => f.file_path);
    if (available.length) await db.releaseRestoredDownloads(available);

    // Prune rows whose files vanished — but never for roots that are merely offline, nor for
    // stream-cached / still-downloading torrent files.
    // Nor for files in a folder that couldn't be read this time (a share dropping out mid-scan).
    const goneMovies: string[] = [];
    const goneEpisodes: string[] = [];
    // Entries this scan can judge: not a stream-cached or still-downloading torrent file, not in a
    // folder that's offline or couldn't be read.
    const judged = [...index.keys()].filter(
      (path) => (!opts.changedPaths || roots.some((root) => isUnder(path, root))) && !protectedTorrentPaths.has(path) && !offline.some((r) => isUnder(path, r)) && !walk.unreadable.some((u) => path === u || isUnder(path, u)),
    );
    const missing = judged.filter((path) => !onDisk.has(path)).map((path) => [path, index.get(path)!] as const);
    // A folder where every title vanished at once is emptied only when it's still the folder they
    // were in: an empty mount point or a different disk on the same letter isn't a clear-out. A full
    // rescan the user asked for empties it anyway.
    const lostIn = (r: string) => missing.filter(([p]) => isUnder(p, r)).length;
    const suspicious = heldRoots(
      roots,
      (r) => judged.filter((p) => isUnder(p, r)).length,
      lostIn,
      ids,
      known.ids,
      !!opts.force,
      known.held,
    );
    if (suspicious.length) console.warn('[scan] not removing titles from', suspicious);
    // Files moved or renamed since the last scan keep their entry (and watch history) at the new path.
    const eligible = new Set(judged);
    const identities = await db.observeFileIdentities(files, eligible, completedDownloads);
    const replaced = [...identities.replaced.keys()];
    if (replaced.length) {
      const movies = replaced.filter((path) => index.get(path)?.type === 'movie');
      const episodes = replaced.filter((path) => index.get(path)?.type === 'episode');
      await writeMatch(async () => {
        await db.rememberMissingMedia(movies, episodes);
        await db.deleteMediaPaths(movies, episodes);
        for (const path of replaced) {
          index.delete(path);
          hints.delete(path);
        }
        await db.recordFileIdentities(identities.replaced);
      });
      // Remove stale playback and maturity decisions while the replacement is being matched.
      await reload();
    }
    const byPath = new Map(files.map((file) => [file.file_path, file]));
    const moved = pairMoved(
      missing.map(([path, rec]) => ({ ...identities.before.get(path), path, size: rec.size })),
      files.filter((f) => !index.has(f.file_path)).map((f) => ({ ...identities.current.get(f.file_path), path: f.file_path, size: f.file_size })),
    );
    if (moved.length) {
      await db.updateFilePaths(moved.map(({ from, to }) => ({ from, to, mtime: byPath.get(to)?.mtime, size: byPath.get(to)?.file_size })));
      for (const { from, to } of moved) {
        const rec = index.get(from)!;
        index.delete(from);
        index.set(to, { ...rec, mtime: byPath.get(to)?.mtime ?? rec.mtime });
      }
    }
    const relinked = new Set(moved.map((m) => m.from));
    for (const [path, rec] of missing) {
      if (relinked.has(path) || suspicious.some((r) => isUnder(path, r))) continue;
      (rec.type === 'movie' ? goneMovies : goneEpisodes).push(path);
    }
    const removed = goneMovies.length + goneEpisodes.length + replaced.length;
    if (goneMovies.length || goneEpisodes.length) {
      // Deleted outside the app: kept as they were, in case the files come back.
      await db.rememberMissingMedia(goneMovies, goneEpisodes);
      await db.deleteMediaPaths(goneMovies, goneEpisodes);
    }
    await db.forgetFileIdentities([...goneMovies, ...goneEpisodes, ...relinked]);
    const heldNow = new Map(suspicious.map((r) => [r, lostIn(r)]));
    await rememberFolderIds(roots, ids, (r) => files.some((f) => isUnder(f.file_path, r)), Date.now(), heldNow).catch((e) => console.warn('[scan] folder ids', e));
    // Files deleted before and now back are put back as they were (no matching again).
    const { restored: back, deferred } = await db.restoreMissingMedia(files.map((file) => ({
      ...file, fingerprint: identities.current.get(file.file_path)?.fingerprint,
    })), Date.now(), index);
    for (const b of back) index.set(b.path, { type: b.type, id: b.id, mtime: b.mtime, size: b.size });

    // A moved file keeps its match (perhaps chosen with Fix Match) wherever it goes: another drive,
    // a genre folder, "Season 1" renamed "Season 01". Only a renamed show or movie folder ("The
    // Office" → "The Office (US)", or a misfiled episode moved into its show) is matched again from
    // its new place, as a movie or an episode as it now reads; its history comes along.
    const SEASON_DIR = /^(?:season|series|staffel|saison|temporada)[ ._-]*\d{1,4}$|^s\d{1,2}$|^specials?$/i;
    const titleFolder = (p: string) => {
      const parts = p.split(/[\\/]/);
      const parent = parts[parts.length - 2] ?? '';
      return (SEASON_DIR.test(parent) ? parts[parts.length - 3] ?? '' : parent).toLowerCase();
    };
    const rematch = new Map<string, { type: 'movie' | 'episode'; id: number }>();
    for (const { from, to } of moved) {
      if (titleFolder(from) === titleFolder(to)) continue;
      const was = index.get(to);
      if (was) rematch.set(to, { type: was.type, id: was.id });
    }
    const todo = files.filter((f) => {
      if (deferred.has(f.file_path)) return false;
      const rec = index.get(f.file_path);
      return opts.force || !rec || rec.mtime !== f.mtime || rematch.has(f.file_path);
    });
    const added = todo.filter((f) => !index.has(f.file_path)).length + back.length;

    setScan({ phase: 'matching', total: todo.length, current: 0, removed, message: todo.length ? 'Matching with TMDB…' : 'Up to date' });
    const ctx = new ScanContext();
    let done = 0;
    let failures = 0;
    let networkFailures = 0;
    // Bigger libraries take longer to reload: space reloads out so matching doesn't stutter.
    const reloads = createReloadThrottle(Math.max(RELOAD_INTERVAL_MS, Math.min(15_000, store.items.length * 2)), reload);
    let kindChanged = false;
    await pool(todo, CONCURRENCY, async (file) => {
      if (networkFailures >= 6 || scanMatchVersion !== matchVersion || manualMatches) return;
      try {
        const was = rematch.get(file.file_path);
        const match = await prepareMatch(file, ctx, was ? undefined : hints.get(file.file_path));
        await writeMatch(async () => {
          if (scanMatchVersion !== matchVersion || manualMatches) return;
          await match.save();
          if(match.kind==='tv'&&!index.has(file.file_path)&&index.size)void import('./maintenance').then(m=>m.announce('episode','Episode added · '+file.file_path.split(/[\\\\/]/).at(-1)));
          // A moved file may now read as the other kind. Move its personal state with it.
          const known = was ?? index.get(file.file_path);
          if (known && (match.kind === 'movie') !== (known.type === 'movie') && (await settleKind(file.file_path, known))) kindChanged = true;
        });
        networkFailures = 0;
      } catch (e) {
        failures++;
        if (e instanceof tmdb.TmdbError && (e.network || e.status === 401)) networkFailures++;
        console.warn('[scan] failed', file.file_path, e);
      } finally {
        done++;
        useLibraryStore.getState().setScan({ current: done, message: file.filename });
        reloads.request();
      }
    });

    if (todo.length && (scanMatchVersion !== matchVersion || manualMatches)) {
      queueScan({ quiet: true, force: opts.force, changedPaths: opts.changedPaths });
    }

    if (kindChanged) await db.pruneAfterDeletes();
    // Titles appear while matching (throttled), then one final reload — skipped when nothing changed.
    if (todo.length || removed || organized || back.length || moved.length || available.length) await reloads.flush();
    else reloads.cancel();
    if (useLibraryStore.getState().settings.media_directories === settings.media_directories) await db.forgetRemovedMediaFolders(removedRoots);

    // The scan card itself turns into the summary, so no separate toast is needed.
    const summary =
      networkFailures >= 6
        ? 'TMDB unreachable — remaining files will be matched next scan'
        : added || removed || failures || organized
          ? [
              `${added} added`,
              `${removed} removed`,
              organized ? `${organized} organized into folders` : '',
              failures ? `${failures} failed` : '',
            ]
              .filter(Boolean)
              .join(' · ')
          : 'No changes found';
    const previous = opts.changedPaths
      ? (store.scan.warningPaths ?? []).filter((path) => !dirs.some((dir) => isUnder(path, dir)))
      : [];
    const warningPaths = [...new Set([...previous, ...offline, ...walk.unreadable, ...suspicious])];
    setScan({ running: false, phase: networkFailures >= 6 ? 'error' : 'done', added, removed, message: summary, warningPaths });
    if (networkFailures < 6 && useLibraryStore.getState().settings.imdb_enabled && (added > 0 || imdbSyncDue())) {
      void syncImdbRatings().catch((error) => console.warn('[scan] IMDb sync failed', error));
    }
    if (offline.length && !quiet) toast(`Offline folder skipped: ${offline.join(', ')}`, 'error');
    void startBackgroundAnalysis(!quiet || !!opts.force);
    if (!opts.changedPaths) void refreshShares();
  } catch (e) {
    console.error(e);
    setScan({ running: false, phase: 'error', message: String(e) });
  }
  runQueuedScan();
}

/** Standalone IMDb refresh (Settings button, after Fix Match), shown in the scan card. */
export async function runImdbSync(opts: { force?: boolean } = {}) {
  const store = useLibraryStore.getState();
  if (store.scan.running || !store.settings.imdb_enabled) return;
  store.setScan({ running: true, phase: 'ratings', current: 0, total: 0, added: 0, removed: 0, message: 'Updating IMDb ratings…' });
  try {
    await syncImdbRatings({ force: opts.force, onProgress: (message) => useLibraryStore.getState().setScan({ message }) });
    store.setScan({ running: false, phase: 'done', message: 'IMDb ratings updated' });
  } catch (e) {
    store.setScan({ running: false, phase: 'error', message: `IMDb ratings: ${String(e)}` });
  } finally {
    runQueuedScan();
  }
}

// ---------------------------------------------------------------------------
// Fix Match
// ---------------------------------------------------------------------------

const techOf = (r: TechInfo): TechInfo => ({
  resolution: r.resolution, video_codec: r.video_codec, hdr_format: r.hdr_format, audio_codec: r.audio_codec,
});
const fileOf = (r: MovieRow | EpisodeRow): FileInfo => ({ file_path: r.file_path, raw_filename: r.raw_filename, file_mtime: r.file_mtime, file_size: r.file_size });

/** Overwrites an item's metadata with a user-selected TMDB match (movie <-> TV conversions included). */
/** `movieIds`: for a movie with several files, the copies to re-match (two different films matched
 * as one title used to be re-matched together, and could never be told apart). */
export async function applyFixMatch(item: MediaItem, result: SearchResult, movieIds?: number[]): Promise<string | null> {
  manualMatches++;
  matchVersion++;
  try {
    return await writeMatch(() => saveFixMatch(item, result, movieIds));
  } finally {
    manualMatches--;
    matchVersion++;
    runQueuedScan();
  }
}

async function saveFixMatch(item: MediaItem, result: SearchResult, movieIds?: number[]): Promise<string | null> {
  const { reload } = useLibraryStore.getState();
  const ctx = new ScanContext();
  let newKey: string | null = null;

  if (item.kind === 'movie') {
    const { movies } = await db.loadLibrary();
    const rows = movies.filter((m) => (movieIds ? movieIds.includes(m.id) : m.id === item.id || (item.tmdbId != null && m.tmdb_id === item.tmdbId)));
    if (!rows.length) throw new Error('The library entry changed. Reopen its details to match it again.');
    if (result.kind === 'movie') {
      const meta = await tmdb.getMovieDetails(result.id);
      for (const r of rows) await db.updateMovieMetadata(r.id, meta);
      // Only some copies moved: they're a title of their own now (found after the reload).
      newKey = movieIds && movieIds.length < item.versions.length ? null : item.key;
    } else {
      const series = await ctx.seriesDetails(result.title, result.year, result.id);
      const updates = await Promise.all(rows.map(async (row) => {
        const { season, episode } = guessSeasonEpisode(toRawFile(row.file_path, row.file_mtime));
        return { row, meta: await ctx.episodeMeta(series.tmdb_id, season, [episode]) };
      }));
      const seriesId = await ctx.saveSeries(series, null);
      for (const { row: r, meta } of updates) {
        await db.upsertEpisode(seriesId, fileOf(r), meta, techOf(r));
        // Progress and watched carry over to the episode; a movie on My List puts the show there.
        const epId = await db.mediaIdByPath('episodes', r.file_path);
        if (epId != null) {
          await db.copyProfileState({ type: 'movie', id: r.id }, { type: 'episode', id: epId });
          await db.copyVideoAnalysis({ type: 'movie', id: r.id }, { type: 'episode', id: epId });
        }
        await db.copyProfileState({ type: 'movie', id: r.id }, { type: 'tv', id: seriesId });
        await db.deleteMovie(r.id);
      }
      newKey = `tv-${seriesId}`;
    }
  } else {
    const eps = await db.getEpisodesForSeries(item.id);
    if (!eps.length) throw new Error('The library entry changed. Reopen its details to match it again.');
    if (result.kind === 'tv') {
      const meta = await tmdb.getSeriesDetails(result.id);
      const updates = [];
      // Resolve the new show's episode metadata before changing the current match.
      for (const episode of eps) {
        const details = await ctx.episodeMeta(result.id, episode.season_number, [episode.episode_number]);
        updates.push({ ...details, id: episode.id });
      }
      const targetId = await db.rematchSeries(item.id, item.tmdbId, meta, updates);
      newKey = `tv-${targetId}`;
    } else {
      const meta = await tmdb.getMovieDetails(result.id);
      for (const ep of eps) {
        await db.upsertMovie(fileOf(ep), meta, techOf(ep));
        const movieId = await db.mediaIdByPath('movies', ep.file_path);
        if (movieId != null) {
          await db.copyProfileState({ type: 'episode', id: ep.id }, { type: 'movie', id: movieId });
          await db.copyProfileState({ type: 'tv', id: item.id }, { type: 'movie', id: movieId });
          await db.copyVideoAnalysis({ type: 'episode', id: ep.id }, { type: 'movie', id: movieId });
        }
      }
      await db.deleteSeries(item.id);
    }
  }
  await reload();
  if (!newKey && result.kind === 'movie') {
    const moved = movieIds?.[0];
    newKey =
      useLibraryStore.getState().items.find((i) => i.kind === 'movie' && (moved != null ? i.versions.some((v) => v.id === moved) : i.tmdbId === result.id))?.key ?? null;
  }
  return newKey;
}
