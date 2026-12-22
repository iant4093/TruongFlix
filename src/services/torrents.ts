import { canDownload } from '../lib/downloadAccess';
import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { getCurrent as getDeepLinkCurrent, onOpenUrl } from '@tauri-apps/plugin-deep-link';
import { useLibraryStore } from '../store/useLibraryStore';
import { episodeTarget, playTargetFor } from '../store/selectors';
import type {
  EpisodeRow,
  FileMove,
  InspectedFile,
  InspectTorrentRes,
  MediaItem,
  MediaKind,
  OsHandlerStatus,
  Settings,
  TorrentEngineConfig,
  TorrentItem,
  TorrentMode,
  TorrentRecord,
  TorrentAddOptions,
  TorrentState,
  TorrentStatus,
} from '../types/media';
import * as db from './db';
import type { EpisodeMetadata, FileInfo, MovieMetadata, SeriesMetadata } from './db';
import { startBackgroundAnalysis } from './enrich';
import { cleanTitle, extractTech, guessSeasonEpisode, parseVideoFile, syntheticSeriesId, toRawFile } from './parser';
import { deferPlayback, play } from './player';
import * as tmdb from './tmdb';
import { basename } from '../lib/path';
import { claimMediaRemoval, isMediaSourceInUse } from './mediaUse';
import type { SearchResult } from './tmdb';
import { errorMessage } from '../lib/errors';

const SEASON_PACK_RE = /\bS(\d{1,2})\b(?![ ._-]?E\d)|\bSeason[ ._-]*(\d{1,2})\b|\bComplete[ ._-]*(?:Series|Season|Collection)\b/i;

function sanitizeSubfolder(raw: string): string {
  const cleaned = raw
    .replace(/[/\\:*?"<>|]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^\.+|\.+$/g, '')
    .trim();
  return cleaned || 'Torrent';
}

function joinPath(dir: string, leaf: string): string {
  const sep = dir.includes('\\') && !dir.includes('/') ? '\\' : '/';
  return dir.replace(/[\\/]+$/, '') + sep + leaf.replace(/^[\\/]+/, '');
}

const isUnder = (filePath: string, root: string) => {
  const r = root.replace(/[\\/]+$/, '');
  return filePath === r || filePath.startsWith(r + '/') || filePath.startsWith(r + '\\');
};

// ---------------------------------------------------------------------------
// Engine configuration sync
// ---------------------------------------------------------------------------

export function buildEngineConfig(s: Settings): TorrentEngineConfig {
  return {
    listen_port: s.torrent_listen_port || 0,
    enable_upnp: s.torrent_upnp,
    enable_dht: s.torrent_dht,
    enable_lsd: s.torrent_lsd,
    disable_trackers: !s.torrent_trackers,
    max_download_kbps: s.torrent_max_download_kbps || 0,
    max_upload_kbps: s.torrent_max_upload_kbps || 0,
    peer_limit: s.torrent_peer_limit || 128,
    stream_cache_dir: null,
  };
}

let lastConfigJson = '';

export async function syncTorrentEngineConfig(settings = useLibraryStore.getState().settings): Promise<number | null> {
  const cfg = buildEngineConfig(settings);
  const serialized = JSON.stringify(cfg);
  if (serialized === lastConfigJson) return null;
  lastConfigJson = serialized;
  try {
    return await invoke<number | null>('torrent_configure', { config: cfg });
  } catch (e) {
    console.warn('[torrents] configure failed', e);
    return null;
  }
}

// ---------------------------------------------------------------------------
// Inspection, Smart TMDB Matching & Auto Destination Folder Selection
// ---------------------------------------------------------------------------

export async function inspectTorrent(source: string): Promise<InspectTorrentRes> {
  return invoke<InspectTorrentRes>('torrent_inspect', { source });
}

/** Magnet metadata can take well over 10 s to arrive through a VPN. */
export const MAGNET_METADATA_TIMEOUT_MS = 20_000;

export async function inspectTorrentFilesLive(source: string, timeoutMs = MAGNET_METADATA_TIMEOUT_MS): Promise<InspectTorrentRes> {
  return invoke<InspectTorrentRes>('torrent_inspect_files', { source, timeoutMs });
}

export interface TorrentMatchProposal {
  detectedKind: MediaKind;
  parsedTitle: string;
  parsedYear: number | null;
  match: SearchResult | null;
  candidates: SearchResult[];
  recommendedFolder: string;
}

const AUDIO_EXTENSIONS = new Set(['mp3', 'flac', 'm4a', 'aac', 'ogg', 'oga', 'opus', 'wav']);

const extensionOf = (path: string) => path.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ?? '';

/** A torrent of songs: audio files and no videos (covers, .cue and .lrc files don't count). */
export function isMusicTorrent(files: { relative_path: string; is_video: boolean }[]): boolean {
  if (!files.length || files.some((f) => f.is_video)) return false;
  return files.some((f) => AUDIO_EXTENSIONS.has(extensionOf(f.relative_path)));
}

/** Where a music download goes: the first music folder that's still set. */
export function pickMusicFolder(settings = useLibraryStore.getState().settings): string {
  return settings.music_directories?.[0] ?? '';
}

/** Whether a folder is (inside) one of the music folders. */
export function isMusicFolder(path: string, settings = useLibraryStore.getState().settings): boolean {
  const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const p = norm(path);
  return (settings.music_directories ?? []).some((d) => {
    const r = norm(d);
    return !!r && (p === r || p.startsWith(`${r}/`));
  });
}

/**
 * Picks the best destination folder from `settings.media_directories` based on whether the torrent
 * matched a Movie or a TV Show (honoring explicit overrides, existing SQLite path distributions,
 * and folder-name patterns).
 */
export function pickDestinationFolder(kind: MediaKind, settings = useLibraryStore.getState().settings): string {
  const dirs = settings.media_directories;
  if (!dirs.length) return '';

  if (kind === 'movie' && settings.torrent_movies_dir && dirs.includes(settings.torrent_movies_dir)) {
    return settings.torrent_movies_dir;
  }
  if (kind === 'tv' && settings.torrent_tv_dir && dirs.includes(settings.torrent_tv_dir)) {
    return settings.torrent_tv_dir;
  }
  if (dirs.length === 1) return dirs[0];

  const { movies, episodes } = useLibraryStore.getState();
  let bestDir = '';
  let bestScore = -1;

  for (const dir of dirs) {
    const movieCount = movies.filter((m) => isUnder(m.file_path, dir)).length;
    const epCount = episodes.filter((e) => isUnder(e.file_path, dir)).length;
    const base = basename(dir);

    let score = 0;
    if (kind === 'movie') {
      if (/\b(?:movies?|films?|cinema|uhd\s*movies?)\b/i.test(base)) score += 50;
      if (/\b(?:tv|shows?|series|anime)\b/i.test(base)) score -= 40;
      if (movieCount > 0 && epCount === 0) score += 35;
      else if (movieCount > epCount) score += 15;
    } else {
      if (/\b(?:tv|shows?|series|anime|television)\b/i.test(base)) score += 50;
      if (/\b(?:movies?|films?|cinema)\b/i.test(base)) score -= 40;
      if (epCount > 0 && movieCount === 0) score += 35;
      else if (epCount > movieCount) score += 15;
    }

    if (score > bestScore) {
      bestScore = score;
      bestDir = dir;
    }
  }

  return bestScore > 0 && bestDir ? bestDir : dirs[0];
}

export function parseTorrentIdentity(name: string, files: InspectedFile[]): { kind: MediaKind; title: string; year: number | null } {
  const videoFiles = files.filter((f) => f.is_video);

  // Multiple episode-like videos or season pack naming -> TV Show
  const tvVideoFiles = videoFiles.filter((f) => {
    const p = parseVideoFile(toRawFile(joinPath(name, f.relative_path), 0));
    return p.kind === 'tv';
  });

  if (tvVideoFiles.length > 0 || SEASON_PACK_RE.test(name) || videoFiles.length >= 3) {
    if (tvVideoFiles.length > 0) {
      const sample = parseVideoFile(toRawFile(joinPath(name, tvVideoFiles[0].relative_path), 0));
      if (sample.kind === 'tv' && sample.showTitle) {
        return { kind: 'tv', title: sample.showTitle, year: sample.year };
      }
    }
    const stripped = name.split(/[ ._-](?:S\d{1,2}\b|Season[ ._-]*\d{1,2}\b|Complete\b)/i)[0] || name;
    const parsedOuter = parseVideoFile(toRawFile(`${stripped}.mkv`, 0));
    const title = parsedOuter.kind === 'movie' ? parsedOuter.title : parsedOuter.showTitle;
    return { kind: 'tv', title: title || cleanTitle(name) || name, year: parsedOuter.year };
  }

  const primaryName = videoFiles.length === 1 ? videoFiles[0].name : `${name}.mkv`;
  const parsed = parseVideoFile(toRawFile(joinPath(name, primaryName), 0));
  if (parsed.kind === 'tv') {
    return { kind: 'tv', title: parsed.showTitle || cleanTitle(name) || name, year: parsed.year };
  }
  return {
    kind: 'movie',
    title: parsed.title || cleanTitle(name) || name,
    year: parsed.year,
  };
}

export async function matchTorrentMetadata(name: string, files: InspectedFile[]): Promise<TorrentMatchProposal> {
  const identity = parseTorrentIdentity(name, files);
  const { settings } = useLibraryStore.getState();
  let detectedKind: MediaKind = identity.kind;
  let candidates: SearchResult[] = [];

  if (settings.tmdb_api_key && identity.title.trim()) {
    try {
      candidates = await tmdb.searchTitles(detectedKind, identity.title, identity.year);
      if (!candidates.length && identity.year != null) {
        candidates = await tmdb.searchTitles(detectedKind, identity.title, null);
      }
      if (!candidates.length) {
        const altKind: MediaKind = detectedKind === 'movie' ? 'tv' : 'movie';
        const alt = await tmdb.searchTitles(altKind, identity.title, identity.year);
        if (alt.length) {
          detectedKind = altKind;
          candidates = alt;
        }
      }
    } catch (e) {
      console.warn('[torrents] TMDB auto-match failed', e);
    }
  }

  const match = candidates[0] ?? null;
  const finalKind = match?.kind ?? detectedKind;
  return {
    detectedKind: finalKind,
    parsedTitle: identity.title,
    parsedYear: identity.year,
    match,
    candidates,
    recommendedFolder: pickDestinationFolder(finalKind, settings),
  };
}

// ---------------------------------------------------------------------------
// Immediate Library Ingestion & Magnet Resolution Reconciler
// ---------------------------------------------------------------------------

function unmatchedMovieMeta(title: string, year: number | null): MovieMetadata {
  return {
    tmdb_id: null,
    title,
    original_title: null,
    year,
    overview: null,
    tagline: null,
    runtime: null,
    vote_average: null,
    genres: [],
    cast_crew: [],
    poster_path: null,
    backdrop_path: null,
    logo_path: null,
    imdb_id: null,
  };
}

function unmatchedSeriesMeta(title: string, year: number | null): SeriesMetadata {
  return {
    tmdb_id: syntheticSeriesId(title),
    title,
    year,
    overview: null,
    vote_average: null,
    genres: [],
    cast_crew: [],
    poster_path: null,
    backdrop_path: null,
    logo_path: null,
    number_of_seasons: 1,
    imdb_id: null,
  };
}

async function ingestTorrentFilesIntoLibrary(opts: {
  name: string;
  outputFolder: string;
  videoFiles: { full_path: string; name: string; relative_path: string; size: number }[];
  kind: MediaKind;
  tmdbId: number | null;
  fallbackTitle: string;
  fallbackYear: number | null;
}): Promise<{ filePaths: string[]; movieId: number | null; seriesId: number | null; resolvedTmdbId: number | null }> {
  const nowSec = Math.floor(Date.now() / 1000);
  const { settings } = useLibraryStore.getState();
  const canQueryTmdb = !!settings.tmdb_api_key;

  // Placeholder file if magnet metadata is still resolving from peers
  const effectiveVideos =
    opts.videoFiles.length > 0
      ? opts.videoFiles
      : [
          {
            full_path: joinPath(opts.outputFolder, `${sanitizeSubfolder(opts.name)}.mkv`),
            name: `${sanitizeSubfolder(opts.name)}.mkv`,
            relative_path: `${sanitizeSubfolder(opts.name)}.mkv`,
            size: 0,
          },
        ];

  const filePaths = effectiveVideos.map((f) => f.full_path);

  if (opts.kind === 'movie') {
    const primary = effectiveVideos.reduce((best, cur) => (cur.size >= best.size ? cur : best), effectiveVideos[0]);
    let meta: MovieMetadata = unmatchedMovieMeta(opts.fallbackTitle, opts.fallbackYear);
    if (opts.tmdbId && canQueryTmdb) {
      try {
        meta = await tmdb.getMovieDetails(opts.tmdbId);
      } catch (e) {
        console.warn('[torrents] movie details fallback', e);
      }
    }
    const tech = extractTech(primary.name || opts.name);
    const info: FileInfo = {
      file_path: primary.full_path,
      raw_filename: primary.name,
      file_mtime: nowSec,
      file_size: primary.size || null,
    };
    await db.upsertMovie(info, meta, tech);
    const movieId = await db.findMovieIdByPath(primary.full_path);
    return { filePaths: [primary.full_path], movieId, seriesId: null, resolvedTmdbId: meta.tmdb_id };
  }

  // TV Show (single episode or full season/series pack)
  let seriesMeta: SeriesMetadata = unmatchedSeriesMeta(opts.fallbackTitle, opts.fallbackYear);
  if (opts.tmdbId && opts.tmdbId > 0 && canQueryTmdb) {
    try {
      seriesMeta = await tmdb.getSeriesDetails(opts.tmdbId);
    } catch (e) {
      console.warn('[torrents] series details fallback', e);
    }
  }
  const seriesId = await db.upsertSeries(seriesMeta, opts.outputFolder);
  const seasonCache = new Map<number, Map<number, EpisodeMetadata>>();

  for (let i = 0; i < effectiveVideos.length; i++) {
    const vf = effectiveVideos[i];
    const raw = toRawFile(vf.full_path, nowSec);
    const parsed = parseVideoFile(raw);
    const guessed = guessSeasonEpisode(raw);
    const season = parsed.kind === 'tv' ? parsed.season : guessed.season;
    const epNums = parsed.kind === 'tv' ? parsed.episodes : [guessed.episode || i + 1];

    let epMap = seasonCache.get(season);
    if (!epMap) {
      epMap =
        seriesMeta.tmdb_id > 0 && canQueryTmdb
          ? await tmdb.getSeasonEpisodes(seriesMeta.tmdb_id, season).catch(() => new Map())
          : new Map();
      seasonCache.set(season, epMap);
    }

    const found = epNums.map((n) => epMap!.get(n)).filter((x): x is EpisodeMetadata => !!x);
    const epMeta: EpisodeMetadata =
      found.length === 1
        ? found[0]
        : found.length > 1
          ? {
              ...found[0],
              title: found.map((x) => x.title).join(' / '),
              runtime: found.reduce((s, x) => s + (x.runtime ?? 0), 0) || found[0].runtime,
            }
          : {
              tmdb_episode_id: null,
              season_number: season,
              episode_number: epNums[0] ?? i + 1,
              title: epNums.length > 1 ? `Episodes ${epNums.join('–')}` : `Episode ${epNums[0] ?? i + 1}`,
              overview: null,
              still_path: null,
              air_date: null,
              runtime: null,
            };

    await db.upsertEpisode(
      seriesId,
      {
        file_path: vf.full_path,
        raw_filename: vf.name,
        file_mtime: nowSec,
        file_size: vf.size || null,
      },
      epMeta,
      extractTech(vf.name),
    );
  }

  return { filePaths, movieId: null, seriesId, resolvedTmdbId: seriesMeta.tmdb_id };
}

export interface InitiateTorrentOptions {
  requestedBy?: number;
  source: string;
  name: string;
  mode: TorrentMode;
  destinationRoot: string;
  deleteOnComplete: boolean;
  cacheHours: number;
  onlyFiles?: number[];
  match: SearchResult | null;
  fallbackKind: MediaKind;
  fallbackTitle: string;
  fallbackYear: number | null;
  playImmediately?: boolean;
  silent?: boolean;
  abortSignal?: AbortSignal;
  /** Songs for the music library: no TMDB match, and Music is rescanned when it finishes. */
  music?: boolean;
}

const autoPlayQueue = new Map<string, () => boolean>();
const ingestingTransfers = new Set<string>();

/** Downloads an album (or any songs) into a music folder, in a folder named after the torrent. */
async function initiateMusicTorrent(opts: InitiateTorrentOptions): Promise<TorrentStatus> {
  const name = opts.fallbackTitle || cleanTitle(opts.name) || opts.name;
  const add: TorrentAddOptions = {
    source: opts.source,
    is_stream: false,
    output_folder: opts.destinationRoot,
    sub_folder: sanitizeSubfolder(opts.name || name),
    only_files: opts.onlyFiles ?? null,
    paused: false,
    initial_peers: null,
  };
  const status = await invoke<TorrentStatus>('torrent_add', { req: { ...add, extend_selection: !add.is_stream } });
  await db.upsertTorrentRecord({
    info_hash: status.info_hash,
    name: status.name || opts.name,
    source: opts.source,
    mode: 'download',
    save_path: status.output_folder,
    delete_on_complete: opts.deleteOnComplete,
    cache_hours: null,
    expires_at: null,
    media_kind: null,
    tmdb_id: null,
    series_id: null,
    movie_id: null,
    file_paths: [],
    total_bytes: status.total_bytes,
    completed_at: status.finished ? new Date().toISOString() : null,
    seeding_stopped: false,
    pending_add: status.state === 'resolving' ? add : null,
  });
  await pollTorrents();
  scheduleAdaptivePoll();
  if (status.finished) void import('./music').then((m) => m.runMusicScan());
  useLibraryStore.getState().toast(`Downloading “${status.name || name}” to Music`, 'success');
  return status;
}

export async function initiateTorrent(opts: InitiateTorrentOptions): Promise<TorrentStatus> {
  const canAutoPlay = opts.playImmediately && opts.mode === 'stream' ? deferPlayback() : null;
  await syncTorrentEngineConfig();
  if (opts.abortSignal?.aborted) throw new DOMException('Canceled', 'AbortError');

  const kind: MediaKind = opts.match?.kind ?? opts.fallbackKind;
  const cleanTitleStr = opts.match?.title ?? (opts.fallbackTitle || cleanTitle(opts.name) || opts.name);
  const year = opts.match?.year ?? opts.fallbackYear;
  const subFolder =
    kind === 'movie'
      ? sanitizeSubfolder(year ? `${cleanTitleStr} (${year})` : cleanTitleStr)
      : sanitizeSubfolder(year ? `${cleanTitleStr} (${year})` : cleanTitleStr);

  if (opts.music) return initiateMusicTorrent(opts);

  const add: TorrentAddOptions = {
    source: opts.source,
    is_stream: opts.mode === 'stream',
    output_folder: opts.mode === 'download' ? opts.destinationRoot : null,
    sub_folder: opts.mode === 'download' ? subFolder : null,
    only_files: opts.onlyFiles ?? null,
    paused: false,
    initial_peers: null,
  };
  const { info_hash } = await inspectTorrent(opts.source);
  const existingMode = await db.torrentMode(info_hash);
  if (opts.silent && existingMode) throw Error('Already transferring');
  if (existingMode === 'download' && add.is_stream) {
    throw new Error('This torrent is already in your downloads. Play it from Downloads or your library.');
  }
  if (existingMode === 'stream' && !add.is_stream) {
    throw new Error('This torrent is already a stream. Use Keep in Library in Torrents to save it permanently.');
  }
  if (opts.abortSignal?.aborted) throw new DOMException('Canceled', 'AbortError');
  const status = await invoke<TorrentStatus>('torrent_add', { req: { ...add, extend_selection: !add.is_stream } });

  const hours = opts.mode === 'stream' ? Math.max(1, opts.cacheHours || 72) : null;
  const expiresAt = hours != null ? new Date(Date.now() + hours * 3600_000).toISOString() : null;

  const videos = status.files.filter((file) => file.included && file.is_video);
  const transfer: db.UpsertTorrentInput = {
    requested_by: opts.requestedBy ?? null,
    display_title: opts.match?.title ?? null,
    info_hash: status.info_hash,
    name: status.name || opts.name,
    source: opts.source,
    mode: opts.mode,
    save_path: status.output_folder,
    delete_on_complete: opts.deleteOnComplete,
    cache_hours: hours,
    expires_at: expiresAt,
    media_kind: kind,
    tmdb_id: opts.match?.id ?? null,
    series_id: null,
    movie_id: null,
    file_paths: [],
    total_bytes: status.total_bytes,
    completed_at: status.finished ? new Date().toISOString() : null,
    seeding_stopped: false,
    pending_add: status.state === 'resolving' ? add : null,
  };
  ingestingTransfers.add(status.info_hash);
  try {
    if (!existingMode) {
      try {
        await db.upsertTorrentRecord({
          ...transfer,
          file_paths: videos.map((file) => file.full_path),
          pending_ingest: true,
          completed_at: null,
        }, true);
      } catch (error) {
        await invoke('torrent_action', { infoHash: status.info_hash, action: 'pause_pending' }).catch(() => {});
        throw error;
      }
    }
    const ingested = await ingestTorrentFilesIntoLibrary({
      name: transfer.name,
      outputFolder: status.output_folder,
      videoFiles: videos,
      kind,
      tmdbId: transfer.tmdb_id,
      fallbackTitle: cleanTitleStr,
      fallbackYear: year,
    });
    await db.upsertTorrentRecord({
      ...transfer,
      tmdb_id: ingested.resolvedTmdbId,
      series_id: ingested.seriesId,
      movie_id: ingested.movieId,
      file_paths: ingested.filePaths,
    });
  } finally {
    ingestingTransfers.delete(status.info_hash);
  }

  await pollInFlight?.catch(() => {});
  await pollTorrents();
  await useLibraryStore.getState().reload();
  scheduleAdaptivePoll();

  const store = useLibraryStore.getState();
  if (canAutoPlay?.() && !opts.abortSignal?.aborted) {
    if (status.files.length > 0) {
      await playTorrentByHash(status.info_hash, canAutoPlay);
    } else {
      autoPlayQueue.set(status.info_hash.toLowerCase(), canAutoPlay);
      store.toast(`Connecting to peers for “${cleanTitleStr}” — playback will start automatically…`, 'info');
    }
  } else if (!opts.silent) {
    store.toast(
      opts.mode === 'stream'
        ? `Added stream “${cleanTitleStr}” (cached for ${formatHoursLabel(hours ?? 72)})`
        : `Downloading “${cleanTitleStr}” to ${opts.destinationRoot}`,
      'success',
    );
  }

  return status;
}

// ---------------------------------------------------------------------------
// Actions, Keep in Library Promotion, & Stream URL Resolution
// ---------------------------------------------------------------------------

const requestedAdd = (record: TorrentRecord): TorrentAddOptions | null => {
  if (record.pending_add) {
    try {
      return JSON.parse(record.pending_add) as TorrentAddOptions;
    } catch {
      return null;
    }
  }
  if (record.completed_at || !record.source.startsWith('magnet:') || parseFilePaths(record.file_paths).length) return null;
  // Older records saved the eventual download folder rather than the original add options.
  return {
    source: record.source,
    is_stream: record.mode === 'stream',
    output_folder: record.mode === 'stream' ? null : record.save_path.replace(/[\\/][^\\/]+[\\/]*$/, ''),
    sub_folder: record.mode === 'stream' ? null : record.save_path.split(/[\\/]/).filter(Boolean).at(-1) ?? null,
    only_files: null,
    paused: false,
    initial_peers: null,
  };
};

async function restartMagnet(record: TorrentRecord) {
  const add = requestedAdd(record);
  if (!add) throw new Error('This transfer is no longer available. Add it again to resume downloading.');
  add.paused = false;
  await db.updateTorrentRecord(record.info_hash, { pending_add: add });
  await invoke('torrent_action', { infoHash: record.info_hash, action: 'discard_pending_error' });
  const status = await invoke<TorrentStatus>('torrent_add', { req: add });
  // A pending Keep in Library still adds to cache, then moves to its saved destination at completion.
  await db.updateTorrentRecord(record.info_hash, { save_path: status.output_folder }, add.is_stream ? 'stream' : 'download');
}

async function pauseTransfer(infoHash: string, item?: TorrentItem, record?: TorrentRecord) {
  autoPlayQueue.delete(infoHash.toLowerCase());
  if (item?.state === 'resolving') {
    const add = record && requestedAdd(record);
    if (add) await db.updateTorrentRecord(infoHash, { pending_add: { ...add, paused: true } });
    await invoke('torrent_action', { infoHash, action: 'pause_pending' });
  } else {
    await invoke('torrent_action', { infoHash, action: 'pause' });
  }
}

async function resumeTransfer(infoHash: string, item?: TorrentItem, record?: TorrentRecord) {
  if (record && requestedAdd(record) && (!item?.inSession || (item.state === 'error' && !item.files.length))) {
    await restartMagnet(record);
  } else {
    await invoke('torrent_action', { infoHash, action: 'resume' });
  }
}

export async function pauseTorrent(infoHash: string) {
  const item = useLibraryStore.getState().torrents.find((t) => t.infoHash === infoHash);
  const record = item?.state === 'resolving' ? (await db.listTorrentRecords()).find((t) => t.info_hash === infoHash) : undefined;
  await pauseTransfer(infoHash, item, record);
  // A poll started before the pause may still report a running transfer.
  await pollInFlight?.catch(() => {});
  await pollTorrents();
}

export async function resumeTorrent(infoHash: string) {
  const item = useLibraryStore.getState().torrents.find((t) => t.infoHash === infoHash);
  const record = (await db.listTorrentRecords()).find((t) => t.info_hash === infoHash);
  await resumeTransfer(infoHash, item, record);
  await pollTorrents();
  scheduleAdaptivePoll();
}

export async function stopSeedingTorrent(infoHash: string) {
  const item = useLibraryStore.getState().torrents.find((t) => t.infoHash === infoHash.toLowerCase());
  await stopSeedingHandle(infoHash, item?.filePaths ?? []);
  await db.updateTorrentRecord(infoHash, { seeding_stopped: true });
  await pollTorrents();
  useLibraryStore.getState().toast('Stopped seeding (downloaded files kept in library)', 'info');
}

/** Completed HTTP streams still need their torrent handle for subsequent byte-range requests. */
function isPlayingTorrent(paths: string[]): boolean {
  if (isMediaSourceInUse(paths)) return true;
  const store = useLibraryStore.getState();
  const targets = [store.playerSession?.target, store.cast?.target];
  if (targets.some((t) => t && t.type !== 'live' && paths.includes(t.filePath))) return true;
  if (!store.playback.active) return false;
  const row = store.playback.type === 'movie'
    ? store.movies.find((m) => m.id === store.playback.id)
    : store.episodes.find((e) => e.id === store.playback.id);
  return !!row && paths.includes(row.file_path);
}

async function stopSeedingHandle(infoHash: string, paths: string[]) {
  const transfer = useLibraryStore.getState().torrents.find((item) => item.infoHash === infoHash);
  if (__GAMES__ && transfer?.purpose === 'game' && transfer.finished) {
    await invoke('games_pin_installer', { infoHash });
  }
  // Pausing keeps storage and range requests alive, while stopping uploads immediately.
  await invoke('torrent_action', { infoHash, action: isPlayingTorrent(paths) ? 'pause' : 'delete_keep_files' });
}

export async function setTorrentDeleteOnComplete(infoHash: string, value: boolean) {
  await db.updateTorrentRecord(infoHash, { delete_on_complete: value });
  const item = useLibraryStore.getState().torrents.find((t) => t.infoHash === infoHash.toLowerCase());
  if (value && item?.finished && item.inSession) {
    await stopSeedingTorrent(infoHash);
    return;
  }
  await pollTorrents();
}

const transferStatusLabels: Record<TorrentState, string> = {
  resolving: 'Fetching metadata',
  initializing: 'Checking files',
  downloading: 'Downloading',
  seeding: 'Seeding',
  paused: 'Paused',
  completed: 'Completed',
  stopped_seeding: 'Complete · Not seeding',
  error: 'Error',
};

export function torrentStatusLabel(t: TorrentItem): string {
  return transferStatusLabels[t.error ? 'error' : t.state];
}

export function isActiveDownload(t: TorrentItem): boolean {
  return t.inSession && !t.finished && !t.paused && !t.error
    && (t.state === 'resolving' || t.state === 'initializing' || t.state === 'downloading');
}

/** Removing the transfer also removes playback protection for every unfinished file. */
export function needsDownloadProtection(item: TorrentItem) {
  return item.mode === 'download' && item.purpose !== 'game' && item.inSession && !item.finished
    && !item.deletingFiles && (item.files.length > 0 || item.state === 'downloading' || item.state === 'initializing');
}

// Basic cancellation must never discard a completed episode of a partial season.
export function canCancelDownload(item: TorrentItem) {
  return item.mode === 'download' && item.purpose !== 'game' && !item.finished && !item.completedAt &&
    !item.deletingFiles && (item.inSession || item.pendingPaused) &&
    !item.files.some(file => file.is_video && file.size > 0 && file.downloaded_bytes >= file.size);
}

const removalsInProgress = new Set<string>();

export async function removeTorrent(infoHash: string, deleteFilesAndLibraryRows: boolean, expiredBefore?: number, requester?: number) {
  const hash = infoHash.toLowerCase();
  if (useLibraryStore.getState().savingStreams.has(hash)) {
    if (expiredBefore != null) return false;
    throw new Error('Wait for Keep in Library to finish saving this transfer.');
  }
  if (removalsInProgress.has(hash)) throw new Error('This torrent is already being removed.');
  removalsInProgress.add(hash);
  let releaseMedia: (() => void) | undefined;

  try {
    // Let any existing reconciliation finish before modifying the same library paths.
    await pollInFlight?.catch(() => {});
    const records = await db.listTorrentRecords();
    const rec = records.find((r) => r.info_hash.toLowerCase() === hash);
    if (requester != null) {
      const state = useLibraryStore.getState();
      const current = state.torrents.find(t => t.infoHash === hash);
      if (state.profileGate || state.activeProfile?.id !== requester || !current || !rec || rec.completed_at ||
          rec.mode !== 'download' || rec.purpose === 'game' || ingestingTransfers.has(hash) ||
          (state.activeProfile.role !== 'admin' && rec.requested_by !== requester) ||
          !canCancelDownload(current) || (current.inSession && !current.paused)) {
        throw new Error('This download has changed. Check its progress before trying again.');
      }
      // Pausing a metadata lookup already dropped its engine handle. No files
      // have been assigned, so retire only the pending request.
      if (current.pendingPaused && !current.inSession && !current.filePaths.length) deleteFilesAndLibraryRows = false;
    }
    if (expiredBefore != null && (rec?.mode !== 'stream' || !rec.expires_at || !(Date.parse(rec.expires_at) <= expiredBefore))) return false;
    if (__GAMES__ && rec?.purpose === 'game') {
      if (deleteFilesAndLibraryRows && await (await import('../games/jobs')).deleteInstallerFromTransfer(hash)) return true;
      if (!deleteFilesAndLibraryRows && rec.completed_at) await invoke('games_pin_installer', { infoHash: hash });
    }
    // A stream's files are only a temporary cache: "Remove" used to leave gigabytes there for
    // good (nothing cleared them once the record was gone), so it goes with the stream.
    if (rec?.mode === 'stream') deleteFilesAndLibraryRows = true;
    const item = useLibraryStore.getState().torrents.find((t) => t.infoHash === hash);
    if (!deleteFilesAndLibraryRows && item && needsDownloadProtection(item)) {
      throw new Error('Pause this download to keep it for later, or use Delete + Files to cancel it.');
    }
    // Clearing a stale transfer or unresolved magnet must also retire its placeholder rows.
    const abandoned = !deleteFilesAndLibraryRows && rec?.mode === 'download' && rec.purpose !== 'game' && !rec.completed_at
      ? parseFilePaths(rec.file_paths).filter((path) => !item?.files.some((f) => f.full_path === path && f.size > 0 && f.downloaded_bytes >= f.size))
      : [];
    const paths: string[] = rec && deleteFilesAndLibraryRows ? JSON.parse(rec.file_paths) : [];
    if (deleteFilesAndLibraryRows && !isPlayingTorrent(paths)) releaseMedia = claimMediaRemoval(paths) ?? undefined;
    if (deleteFilesAndLibraryRows && !releaseMedia) {
      if (expiredBefore != null) return false;
      throw new Error('Stop playback before deleting this torrent’s files.');
    }
    if (deleteFilesAndLibraryRows && rec?.mode === 'download') await db.updateTorrentRecord(hash, { deleting_files: true });

    await invoke('torrent_action', {
      infoHash: hash,
      action: rec?.mode === 'stream' ? 'delete_stream_cache' : deleteFilesAndLibraryRows ? 'delete_with_files' : 'remove_transfer',
      ...(deleteFilesAndLibraryRows && rec?.mode === 'stream' ? { streamCachePath: rec.save_path } : {}),
    });

    if (paths.length) await db.deleteMediaPaths(paths, paths);
    if (abandoned.length) await db.deleteMediaPaths(abandoned, abandoned);
    await db.deleteTorrentRecord(hash);
    await pollInFlight?.catch(() => {});
    autoPlayQueue.delete(hash);
    const store = useLibraryStore.getState();
    publishTorrents(store.torrents.filter((t) => t.infoHash !== hash));
  } finally {
    releaseMedia?.();
    removalsInProgress.delete(hash);
  }

  await Promise.allSettled([pollTorrents(), useLibraryStore.getState().reload()]);
  return true;
}

let bulkTransfers: Promise<void> = Promise.resolve();
let trayPausedMagnets = -1;

function changeAllTorrents(resume: boolean) {
  const work = bulkTransfers.catch(() => {}).then(async () => {
    const items = await pollTorrents();
    const records = new Map((await db.listTorrentRecords()).map((record) => [record.info_hash, record]));
    const eligible = items.filter((item) => {
      if (item.error || item.seedingStopped || removalsInProgress.has(item.infoHash)
        || (item.expiresAt && Date.parse(item.expiresAt) <= Date.now())) return false;
      if (!resume) return item.inSession && !item.paused;
      const record = records.get(item.infoHash);
      return item.paused && (item.inSession || (!!record && requestedAdd(record)?.paused));
    });
    const apply = resume ? resumeTransfer : pauseTransfer;
    const results = await Promise.allSettled(eligible.map((item) => apply(item.infoHash, item, records.get(item.infoHash))));
    if (results.some((result) => result.status === 'rejected')) {
      useLibraryStore.getState().toast(resume ? 'Some torrents couldn’t be resumed.' : 'Some torrents couldn’t be paused.', 'error');
    }
    await pollTorrents();
    scheduleAdaptivePoll();
  });
  bulkTransfers = work;
  return work;
}

export const pauseAllTorrents = () => changeAllTorrents(false);
export const resumeAllTorrents = () => changeAllTorrents(true);


/**
 * Where a torrent's files go when they move into the library: each keeps its place below the
 * folder they share (a season pack with "Season 1/E01.mkv" and "Season 2/E01.mkv" used to be
 * flattened into one folder, where the second move failed on the name clash).
 */
export function planTorrentMoves(paths: string[], targetDir: string): FileMove[] {
  const split = (p: string) => p.split(/[\\/]/);
  const dirs = paths.map((p) => split(p).slice(0, -1));
  let common = dirs[0] ?? [];
  for (const d of dirs) {
    let i = 0;
    while (i < common.length && i < d.length && common[i] === d[i]) i++;
    common = common.slice(0, i);
  }
  // A season folder is kept ("Season 2/E01.mkv"), so episodes of different seasons never collide,
  // even when only one season's files are moved (a retry).
  if (common.length > 1 && /^(?:season|series|staffel|saison|temporada)[ ._-]*\d{1,4}$|^s\d{1,2}$|^specials?$/i.test(common[common.length - 1])) common = common.slice(0, -1);
  return paths.map((from) => {
    const rest = split(from).slice(common.length).filter(Boolean);
    return { from, to: (rest.length ? rest : [basename(from) || 'video.mkv']).reduce((dir, part) => joinPath(dir, part), targetDir) };
  });
}

/** Moves files, records only the moves that happened, and returns where each file now is. */
async function moveTorrentFiles(moves: FileMove[]): Promise<{ paths: string[]; failed: string[] }> {
  const res = await invoke<{ applied: FileMove[]; errors: string[] }>('apply_moves', { moves, recoverable: true });
  if (res.applied.length) {
    await db.updateFilePaths(res.applied);
    void invoke('confirm_file_moves', { moves: res.applied }).catch((error) => console.warn('[torrents] file move receipt', error));
  }
  const moved = new Map(res.applied.map((m) => [m.from, m.to]));
  return { paths: moves.map((m) => moved.get(m.from) ?? m.from), failed: res.errors };
}

/**
 * Promotes a temporary `Stream` item into a permanent `Download` in the user's library folder,
 * clearing its expiry countdown and moving completed files out of `stream-cache`.
 */
export async function keepStreamPermanently(infoHash: string, explicitRoot?: string, authorize?: () => number) {
  const hash = infoHash.toLowerCase();
  const store = useLibraryStore.getState();
  const item = store.torrents.find((t) => t.infoHash === hash);
  if (!item) return;

  if (authorize) authorize();
  else if (store.profileGate || !canDownload(store.activeProfile, item.mediaKind ?? 'movie')) return;
  const destRoot = explicitRoot || pickDestinationFolder(item.mediaKind ?? 'movie', store.settings);
  if (!destRoot) {
    if (authorize) throw Error('Choose a download folder');
    store.toast('Add a media library folder in Settings first to keep files permanently.', 'error');
    return;
  }

  const libItem =
    (item.movieId != null ? store.items.find((i) => i.kind === 'movie' && i.id === item.movieId) : null) ??
    (item.seriesId != null ? store.items.find((i) => i.kind === 'tv' && i.id === item.seriesId) : null);
  const subName = sanitizeSubfolder(
    libItem ? (libItem.year ? `${libItem.title} (${libItem.year})` : libItem.title) : cleanTitle(item.name) || item.name,
  );
  const targetDir = joinPath(destRoot, subName);

  if (removalsInProgress.has(hash) || store.savingStreams.has(hash) || item.mode !== 'stream') return;
  useLibraryStore.setState({ savingStreams: new Set(store.savingStreams).add(hash) });
  try {
    await pollInFlight?.catch(() => {});
    authorize?.();
    await db.updateTorrentRecord(hash, {
      mode: 'download',
      cache_hours: null,
      expires_at: null,
      save_path: targetDir,
      pending_move: true,
    }, 'stream');
    // Publish the durable change before the potentially long cross-drive move.
    // The poller owns the move, path updates, retries and any necessary reload.
    publishTorrents(useLibraryStore.getState().torrents.map(t => t.infoHash === hash
      ? { ...t, mode: 'download', cacheHours: null, expiresAt: null, savePath: targetDir } : t));
    if (!authorize) store.toast(`Keeping “${libItem?.title ?? item.name}” in your library`, 'success');
    await pollTorrents().catch(error => console.warn('[torrents] refresh after saving stream', error));
  } catch (error) {
    if (authorize) throw error;
    store.toast(errorMessage(error), 'error');
  } finally {
    const savingStreams = new Set(useLibraryStore.getState().savingStreams);
    savingStreams.delete(hash);
    useLibraryStore.setState({ savingStreams });
  }
}

export async function playTorrentByHash(infoHash: string, canPlay = deferPlayback()) {
  if (!canPlay()) return;
  const hash = infoHash.toLowerCase();
  const store = useLibraryStore.getState();
  const t = store.torrents.find((x) => x.infoHash === hash);
  if (!t) return;
  if (!t.finished && !canStreamTorrent(t)) {
    const libItem =
      (t.movieId != null ? store.items.find((i) => i.kind === 'movie' && i.id === t.movieId) : null) ??
      (t.seriesId != null ? store.items.find((i) => i.kind === 'tv' && i.id === t.seriesId) : null);
    store.toast(stillDownloadingMessage(libItem?.title ?? t.name), 'info');
    return;
  }

  const paths = new Set(t.filePaths);
  if (paths.size) {
    const movie = store.movies.find((row) => paths.has(row.file_path));
    if (movie) return play({ type: 'movie', id: movie.id, filePath: movie.file_path, startTime: movie.watched ? 0 : movie.progress_seconds ?? 0, label: movie.title });
  } else if (t.movieId != null) {
    const item = store.items.find((i) => i.kind === 'movie' && i.id === t.movieId);
    if (item) {
      const target = playTargetFor(item, store.episodesBySeries);
      if (target) return play(target);
    }
  }
  const matches = store.episodes.filter((episode) => paths.has(episode.file_path));
  const seriesId = matches.find((episode) => episode.series_id === t.seriesId)?.series_id ?? matches[0]?.series_id;
  if (seriesId != null) {
    const item = store.items.find((i) => i.kind === 'tv' && i.id === seriesId);
    const included = matches.filter((e) => e.series_id === seriesId);
    if (item) {
      const target = playTargetFor(item, new Map([[seriesId, included]]), store.blockedDownloads);
      if (target) return play(target);
    }
    const ep = included[0];
    if (ep) return play(episodeTarget(ep, { title: t.name }));
  }

  // Fallback: stream directly by infoHash
  try {
    const url = await invoke<string>('torrent_stream_url', { infoHash: hash, fileIndex: null });
    if (!canPlay()) return;
    return play({
      type: 'movie',
      id: t.movieId ?? -1,
      filePath: url,
      startTime: 0,
      label: t.name,
    });
  } catch (e) {
    if (canPlay()) store.toast(errorMessage(e), 'error');
  }
}

/**
 * If `filePath` belongs to an active torrent that hasn't finished downloading yet, returns a local
 * HTTP byte-range stream URL (`http://127.0.0.1:<port>/torrent/...`) so `libmpv` or VLC streams
 * pieces sequentially on demand!
 */
export async function resolvePlayablePathOrStream(filePath: string): Promise<string> {
  if (filePath.startsWith('http://127.0.0.1:')) return filePath;
  const store = useLibraryStore.getState();
  const match = torrentForFile(filePath, store.torrents);
  if (!match) return filePath;
  if (match.finished && !match.inSession) return filePath;
  if (!match.finished && !canStreamTorrent(match)) {
    if (!downloadBlockingPlayback(filePath, [match])) return filePath;
    const message = stillDownloadingMessage(match.name);
    store.toast(message, 'info');
    throw new Error(message);
  }
  if (match.finished) {
    // Check if the completed file is directly reachable on disk; if so, direct file playback is fastest.
    const ok = await invoke<boolean[]>('check_paths', { paths: [filePath] }).catch(() => [false]);
    if (ok[0]) return filePath;
  }
  const fileObj = match.files.find((f) => f.full_path === filePath);
  return invoke<string>('torrent_stream_url', {
    infoHash: match.infoHash,
    fileIndex: fileObj ? fileObj.index : null,
  });
}

export async function checkOsHandlerStatus(): Promise<OsHandlerStatus> {
  return invoke<OsHandlerStatus>('torrent_check_os_handler');
}

export async function registerOsHandler(): Promise<OsHandlerStatus> {
  return invoke<OsHandlerStatus>('torrent_register_os_handler');
}

// ---------------------------------------------------------------------------
// Selectors & Formatting Helpers for Library Posters and Detail Screens
// ---------------------------------------------------------------------------

interface TorrentIndex {
  blocked: Set<string>;
  incomplete: Set<string>;
  size: number;
  movieId: Map<number, number>;
  filePath: Map<string, number>;
  transferPath: Map<string, number>;
  movieTmdb: Map<number, number>;
  seriesId: Map<number, number>;
  tvTmdb: Map<number, number>;
}

const torrentIndexes = new WeakMap<TorrentItem[], TorrentIndex>();

/** O(1)-lookup index over a torrents array (built once per array identity). */
function torrentIndex(torrents: TorrentItem[]): TorrentIndex {
  let idx = torrentIndexes.get(torrents);
  if (idx && idx.size === torrents.length) return idx;
  idx = { size: torrents.length, blocked: new Set(), incomplete: new Set(), movieId: new Map(), filePath: new Map(), transferPath: new Map(), movieTmdb: new Map(), seriesId: new Map(), tvTmdb: new Map() };
  const put = <K,>(m: Map<K, number>, k: K, i: number) => {
    if (!m.has(k)) m.set(k, i);
  };
  torrents.forEach((t, i) => {
    if (t.movieId != null) put(idx!.movieId, t.movieId, i);
    const blocked = !t.finished && !canStreamTorrent(t);
    const indexFile = (path: string, complete: boolean) => {
      if (idx!.transferPath.has(path)) return;
      idx!.transferPath.set(path, i);
      if (!t.finished && !complete) idx!.incomplete.add(path);
      if (blocked && !complete) idx!.blocked.add(path);
    };
    for (const file of t.files) {
      indexFile(file.full_path, file.size > 0 && file.downloaded_bytes >= file.size);
    }
    for (const path of t.filePaths) {
      put(idx!.filePath, path, i);
      indexFile(path, false);
    }
    if (t.tmdbId != null && t.mediaKind === 'movie') put(idx!.movieTmdb, t.tmdbId, i);
    if (t.seriesId != null) put(idx!.seriesId, t.seriesId, i);
    if (t.tmdbId != null && t.mediaKind === 'tv') put(idx!.tvTmdb, t.tmdbId, i);
  });
  torrentIndexes.set(torrents, idx);
  return idx;
}

/**
 * The first torrent (in list order) attached to an item by movie/series id, file path or TMDB id.
 * Uses a per-array index, so every card can look itself up in O(1) after each poll.
 */
export function torrentForItem(item: MediaItem, torrents: TorrentItem[]): TorrentItem | null {
  if (!torrents.length) return null;
  const idx = torrentIndex(torrents);
  let best = Infinity;
  const consider = (i: number | undefined) => {
    if (i != null && i < best) best = i;
  };
  if (item.kind === 'movie') {
    consider(idx.movieId.get(item.id));
    for (const v of item.versions) consider(idx.movieId.get(v.id));
    if (item.filePath) consider(idx.filePath.get(item.filePath));
    if (item.tmdbId != null) consider(idx.movieTmdb.get(item.tmdbId));
  } else {
    consider(idx.seriesId.get(item.id));
    if (item.tmdbId != null) consider(idx.tvTmdb.get(item.tmdbId));
  }
  return best === Infinity ? null : torrents[best];
}

/**
 * Only transfers the user chose to stream may play before they finish. A stream promoted with
 * "Keep" switches to download mode but stays streamable while its files are still in the stream cache.
 */
export function canStreamTorrent(t: TorrentItem): boolean {
  if (t.finished) return false;
  if (t.mode === 'stream') return true;
  if (!t.savePath) return false;
  return [...t.files.map((f) => f.full_path), ...t.filePaths].some((p) => !isUnder(p, t.savePath));
}

export function torrentForFile(filePath: string, torrents: TorrentItem[]): TorrentItem | null {
  if (!torrents.length) return null;
  const index = torrentIndex(torrents).transferPath.get(filePath);
  return index == null ? null : torrents[index];
}

/** The unfinished, non-streamable download still writing `filePath`, if any (a file it already completed may play). */
export function downloadBlockingPlayback(filePath: string, torrents: TorrentItem[]): TorrentItem | null {
  return torrentIndex(torrents).blocked.has(filePath) ? torrentForFile(filePath, torrents) : null;
}

export function publishTorrents(torrents: TorrentItem[]) {
  const store = useLibraryStore.getState();
  const { blocked, incomplete } = torrentIndex(torrents);
  const previous = store.blockedDownloads;
  const unchanged = previous.size === blocked.size && [...blocked].every((path) => previous.has(path));
  useLibraryStore.setState({ torrents, blockedDownloads: unchanged ? previous : blocked, incompleteFiles: incomplete });
}

export function stillDownloadingMessage(title: string): string {
  return `“${title}” is still downloading — it will be playable when the download finishes.`;
}

export function formatDownloadingLabel(pct: number): string {
  return `Downloading ${pct.toFixed(0)}%`;
}

export function episodeFileProgress(ep: EpisodeRow, torrent: TorrentItem | null): { downloading: boolean; pct: number } | null {
  if (!torrent || torrent.finished) return null;
  const f = torrent.files.find((x) => x.full_path === ep.file_path);
  if (!f) return { downloading: true, pct: torrent.progressPct };
  if (f.size > 0 && f.downloaded_bytes >= f.size) return null;
  const pct = f.size > 0 ? Math.min(100, (f.downloaded_bytes / f.size) * 100) : torrent.progressPct;
  return { downloading: true, pct };
}

export function formatEta(secs: number | null): string {
  if (secs == null || !Number.isFinite(secs) || secs < 0) return '—';
  if (secs < 60) return `${Math.ceil(secs)}s`;
  const mins = Math.floor(secs / 60);
  const remS = Math.floor(secs % 60);
  if (mins < 60) return `${mins}m ${remS}s`;
  const hrs = Math.floor(mins / 60);
  const remM = mins % 60;
  if (hrs < 48) return `${hrs}h ${remM}m`;
  const days = Math.floor(hrs / 24);
  return `${days}d ${hrs % 24}h`;
}

export function formatHoursLabel(hours: number): string {
  if (hours < 24) return `${hours}h`;
  const days = hours / 24;
  return Number.isInteger(days) ? `${days}d` : `${hours}h`;
}

export function formatExpiryRemaining(expiresAt: string | null, compact = true): { label: string; urgent: boolean; expired: boolean } | null {
  if (!expiresAt) return null;
  const ms = Date.parse(expiresAt) - Date.now();
  if (!Number.isFinite(ms)) return null;
  if (ms <= 0) return { label: compact ? 'Clearing…' : 'Cache expired · clearing soon', urgent: true, expired: true };

  const totalMins = Math.ceil(ms / 60_000);
  const totalHours = Math.floor(totalMins / 60);
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  const remMins = totalMins % 60;
  const urgent = totalHours < 6;

  if (compact) {
    if (days >= 1) return { label: `${days}d ${remHours}h`, urgent, expired: false };
    if (totalHours >= 1) return { label: `${totalHours}h ${remMins}m`, urgent, expired: false };
    return { label: `${totalMins}m left`, urgent: true, expired: false };
  }

  if (days >= 1) {
    return {
      label: `Clears in ${days} day${days === 1 ? '' : 's'}${remHours ? `, ${remHours} hr` : ''}`,
      urgent,
      expired: false,
    };
  }
  if (totalHours >= 1) {
    return {
      label: `Clears in ${totalHours} hr${remMins ? ` ${remMins} min` : ''}`,
      urgent,
      expired: false,
    };
  }
  return { label: `Clears in ${totalMins} min`, urgent: true, expired: false };
}

// ---------------------------------------------------------------------------
// Polling, Magnet Reconciler, Seeding Policy & Stream Cache Reaper
// ---------------------------------------------------------------------------

let pollInFlight: Promise<TorrentItem[]> | null = null;
let pollTimer: number | null = null;
const unlisteners: UnlistenFn[] = [];

// Parsed `file_paths` JSON, keyed by the raw string so unchanged records skip re-parsing every poll.
let parsedPathsCache = new Map<string, string[]>();
let previousFiles = new Map<string, TorrentStatus>();

function parseFilePaths(raw: string): string[] {
  const hit = parsedPathsCache.get(raw);
  if (hit) return hit;
  let paths: string[] = [];
  try {
    paths = JSON.parse(raw) as string[];
  } catch {
    paths = [];
  }
  parsedPathsCache.set(raw, paths);
  return paths;
}

const sameStrings = (a: string[], b: string[]) => a === b || (a.length === b.length && a.every((v, i) => v === b[i]));

function sameFiles(a: TorrentItem['files'], b: TorrentItem['files']): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i] as unknown as Record<string, unknown>;
    const y = b[i] as unknown as Record<string, unknown>;
    if (x === y) continue;
    for (const k in x) if (x[k] !== y[k]) return false;
    for (const k in y) if (!(k in x)) return false;
  }
  return true;
}

/** Field-wise equality for poll results; arrays are compared by content. */
function sameTorrent(a: TorrentItem, b: TorrentItem): boolean {
  for (const k in a) {
    const key = k as keyof TorrentItem;
    if (key === 'filePaths') {
      if (!sameStrings(a.filePaths, b.filePaths)) return false;
    } else if (key === 'files') {
      if (!sameFiles(a.files, b.files)) return false;
    } else if (a[key] !== b[key]) return false;
  }
  return Object.keys(a).length === Object.keys(b).length;
}

/** Reuses unchanged records' identities; returns `prev` itself when nothing changed. */
export function reconcileTorrentList(prev: TorrentItem[], next: TorrentItem[]): TorrentItem[] {
  const byHash = new Map(prev.map((t) => [t.infoHash, t]));
  let changed = prev.length !== next.length;
  const out = next.map((t, i) => {
    const old = byHash.get(t.infoHash);
    const kept = old && (old === t || sameTorrent(old, t)) ? old : t;
    if (kept !== prev[i]) changed = true;
    return kept;
  });
  return changed ? out : prev;
}

async function reconcileMagnetFilesIfNeeded(rec: TorrentRecord, live: TorrentStatus, storedPaths: string[]): Promise<string[]> {
  let liveVideoFiles = live.files.filter((f) => f.included && f.is_video);
  if (!liveVideoFiles.length) return storedPaths;
  // Movie torrents may contain extras. Ingestion represents the largest video as the movie;
  // comparing that single stored path to every extra used to delete/recreate it on every poll.
  if (rec.media_kind !== 'tv') liveVideoFiles = [liveVideoFiles.reduce((best, f) => f.size >= best.size ? f : best)];

  const livePaths = liveVideoFiles.map((f) => f.full_path);
  const same =
    storedPaths.length === livePaths.length && storedPaths.every((p) => livePaths.includes(p));
  if (same && !rec.pending_ingest) return storedPaths;

  // Replace placeholder rows from magnet resolution with actual video files!
  const obsoletePaths = rec.pending_ingest ? [] : storedPaths.filter((p) => !livePaths.includes(p));
  if (obsoletePaths.length) {
    await db.deleteMediaPaths(obsoletePaths, obsoletePaths);
  }
  const kind: MediaKind = rec.media_kind ?? 'movie';
  const ingested = await ingestTorrentFilesIntoLibrary({
    name: live.name || rec.name,
    outputFolder: live.output_folder,
    videoFiles: liveVideoFiles,
    kind,
    tmdbId: rec.tmdb_id,
    fallbackTitle: cleanTitle(live.name || rec.name) || rec.name,
    fallbackYear: null,
  });

  await db.updateTorrentRecord(rec.info_hash, {
    name: live.name || rec.name,
    file_paths: ingested.filePaths,
    total_bytes: live.total_bytes,
    pending_ingest: false,
    movie_id: ingested.movieId,
    series_id: ingested.seriesId,
  });
  rec.name = live.name || rec.name;
  rec.movie_id = ingested.movieId;
  rec.series_id = ingested.seriesId;
  await useLibraryStore.getState().reload();
  return ingested.filePaths;
}

const completionListeners = new Set<(torrent: TorrentItem) => void>();

/** Called once when a torrent finishes downloading. Returns an unsubscribe function. */
export function onTorrentCompleted(listener: (torrent: TorrentItem) => void): () => void {
  completionListeners.add(listener);
  return () => completionListeners.delete(listener);
}

export function pollTorrents(): Promise<TorrentItem[]> {
  if (pollInFlight) return pollInFlight;
  pollInFlight = (async () => {
    const [records, liveList] = await Promise.all([
      db.listTorrentRecords(),
      invoke<TorrentStatus[]>('torrent_list', {
        known: Object.fromEntries([...previousFiles].flatMap(([hash, status]) => status.file_revision ? [[hash, status.file_revision]] : [])),
      }).catch(() => [] as TorrentStatus[]),
    ]);

    if (uploads.size > records.length || !cleanedReadings) {
      const known = new Set(records.map(r => r.info_hash));
      for (const hash of uploads.keys()) if (!known.has(hash)) uploads.delete(hash);
      const saved = readings();
      const kept = Object.entries(saved).filter(([hash]) => known.has(hash));
      if (kept.length !== Object.keys(saved).length) {
        try { localStorage.setItem(READINGS, JSON.stringify(Object.fromEntries(kept))); } catch { /* unavailable */ }
      }
      cleanedReadings = true;
    }
    const liveMap = new Map<string, TorrentStatus>();
    for (const live of liveList) {
      const hash = live.info_hash.toLowerCase();
      const previous = previousFiles.get(hash);
      if (!live.files.length && live.file_revision && previous?.file_revision?.metadata === live.file_revision.metadata) {
        if (live.file_progress) {
          const progress = new Map(live.file_progress);
          live.files = previous.files.map((file) => {
            const downloaded_bytes = progress.get(file.index) ?? 0;
            return downloaded_bytes === file.downloaded_bytes ? file : { ...file, downloaded_bytes };
          });
        } else {
          live.files = previous.files;
        }
      }
      liveMap.set(hash, live);
    }
    previousFiles = liveMap;

    const { settings } = useLibraryStore.getState();
    let merged: TorrentItem[] = [];
    let needsLibraryReload = false;
    let triggerProbe = false;
    const justCompleted: string[] = [];
    let musicFinished = false;
    const prevCache = parsedPathsCache;
    parsedPathsCache = new Map();
    const parse = (raw: string) => {
      const hit = prevCache.get(raw);
      if (hit) parsedPathsCache.set(raw, hit);
      return hit ?? parseFilePaths(raw);
    };

    for (const rec of records) {
      const hash = rec.info_hash.toLowerCase();
      if (removalsInProgress.has(hash) || ingestingTransfers.has(hash)) {
        const previous = useLibraryStore.getState().torrents.find((t) => t.infoHash === hash);
        if (previous) merged.push(previous);
        continue;
      }
      const live = liveMap.get(hash);
      let filePaths: string[] = parse(rec.file_paths);
      if (rec.pending_add && live?.files.length) await db.updateTorrentRecord(hash, { pending_add: null });

      const isGame = rec.purpose === 'game';
      if (live && live.files.length > 0 && !isGame && rec.source) {
        filePaths = await reconcileMagnetFilesIfNeeded(rec, live, filePaths);
      }

      let completedAt = rec.completed_at;
      let seedingStopped = rec.seeding_stopped === 1;
      let savePath = rec.save_path;
      let expiresAt = rec.expires_at;

      // Marked complete but really downloading again (added again after its files were deleted):
      // a fresh download, protected from scans, resumed at launch and finished like any other.
      // (Not while the engine is still checking files that are all there.)
      if (live && completedAt && !live.finished && live.state === 'downloading') {
        completedAt = null;
        seedingStopped = false;
        await db.updateTorrentRecord(hash, { completed_at: null, seeding_stopped: false });
      }

      // Transition from downloading -> finished!
      if (live?.finished && !completedAt) {
        completedAt = new Date().toISOString();
        if (rec.mode === 'stream' && rec.cache_hours) {
          expiresAt = new Date(Date.now() + rec.cache_hours * 3600_000).toISOString();
        }
        await db.updateTorrentRecord(hash, {
          completed_at: completedAt,
          expires_at: expiresAt,
          total_bytes: live.total_bytes || rec.total_bytes,
        });
        justCompleted.push(hash);
        // Songs downloaded into a music folder show up in Music right away.
        if (!isGame && savePath && isMusicFolder(savePath, settings)) musicFinished = true;
        if (!isGame) {
          triggerProbe = true;
          needsLibraryReload = true;
        }
      }

      // A promoted stream moves on a later poll if it is still being watched at completion.
      // Use persisted paths so a failed move can also be retried after its handle was removed.
      const releaseMove = !isGame && completedAt && rec.pending_move && savePath && !isPlayingTorrent(filePaths)
        ? claimMediaRemoval(filePaths) : null;
      if (releaseMove) {
        try {
          const pending = filePaths.filter((p) => !isUnder(p, savePath));
          // Planned from the files still to move: the ones already moved live elsewhere, and mixing
          // them in made the shared folder something like C:\Users and sent files to odd places.
          // The planner keeps season folders.
          const plan = planTorrentMoves(pending, savePath);
          if (plan.length) await invoke('torrent_action', { infoHash: hash, action: 'delete_keep_files' });
          const { paths } = plan.length ? await moveTorrentFiles(plan) : { paths: [] };
          const now = new Map(pending.map((p, i) => [p, paths[i]]));
          const before = filePaths;
          filePaths = filePaths.map((p) => now.get(p) ?? p);
          seedingStopped = true;
          // Only when something moved: a move that keeps failing used to reload the whole
          // library on every check (every few seconds).
          if (filePaths.some((p, i) => p !== before[i])) needsLibraryReload = true;
          await db.updateTorrentRecord(hash, { file_paths: filePaths, pending_move: filePaths.some((path) => !isUnder(path, savePath)), seeding_stopped: true });
        } catch (e) {
          console.warn('[torrents] post-complete move failed; will retry', e);
        } finally {
          releaseMove();
        }
      }

      const uploadedEver = live ? countUpload(hash, live.uploaded_bytes, rec.uploaded_total ?? 0) : (rec.uploaded_total ?? 0);
      // Check global seed ratio / seed time limits for active seeders
      if (live && live.finished && !seedingStopped) {
        const total = live.total_bytes || rec.total_bytes;
        const ratio = total > 0 ? uploadedEver / total : 0;
        const ratioReached = settings.torrent_seed_ratio_limit > 0 && ratio >= settings.torrent_seed_ratio_limit;
        const elapsedMins = completedAt ? (Date.now() - Date.parse(completedAt)) / 60_000 : 0;
        const timeReached = settings.torrent_seed_time_mins > 0 && elapsedMins >= settings.torrent_seed_time_mins;
        if (ratioReached || timeReached || rec.delete_on_complete === 1) {
          // Save the exact verified game installer before discarding its torrent metadata.
          const canStop = !__GAMES__ || !isGame || await invoke('games_pin_installer', { infoHash: hash }).then(() => true, () => false);
          if (canStop) {
            await stopSeedingHandle(hash, filePaths);
            seedingStopped = true;
            await db.updateTorrentRecord(hash, { seeding_stopped: true, uploaded_total: uploadedEver });
          }
        }
      }

      // Release handles paused for playback as soon as the viewer leaves that torrent. One still
      // downloading (added again after its files were deleted) finishes first: it used to be
      // stopped within seconds because the old record said "complete, not seeding".
      if (live && live.finished && seedingStopped && !isPlayingTorrent(filePaths)) {
        await invoke('torrent_action', { infoHash: hash, action: 'delete_keep_files' });
      }

      const historyDays = settings.torrent_history_days;
      const historyExpired = historyDays > 0 && completedAt != null && Date.now() - Date.parse(completedAt) >= historyDays * 864e5;
      const filesInLibrary = filePaths.every((p) => isUnder(p, savePath));
      if (rec.mode === 'download' && !rec.deleting_files && historyExpired && filesInLibrary && (!live || (live.finished && seedingStopped)) && !isPlayingTorrent(filePaths)) {
        await db.deleteTorrentRecord(hash);
        continue;
      }

      const totalBytes = live?.total_bytes || rec.total_bytes || 0;
      const finished = live ? live.finished : completedAt != null;
      const progressBytes = live ? live.progress_bytes : finished ? totalBytes : 0;
      const uploadedBytes = uploadedEver;
      const progressPct = live ? live.progress_pct : finished ? 100 : 0;
      const state: TorrentState = live
        ? seedingStopped && live.finished
          ? 'stopped_seeding'
          : live.state
        : finished
          ? seedingStopped
            ? 'stopped_seeding'
            : 'completed'
          : 'paused';

      merged.push({
        infoHash: hash,
        name: live?.name || rec.name,
        source: rec.source,
        mode: rec.mode,
        purpose: isGame ? 'game' : 'media',
        savePath,
        deleteOnComplete: rec.delete_on_complete === 1,
        deletingFiles: !!rec.deleting_files,
        cacheHours: rec.cache_hours,
        expiresAt,
        requestedBy: rec.requested_by,
        displayTitle: rec.display_title,
        mediaKind: rec.media_kind,
        tmdbId: rec.tmdb_id,
        seriesId: rec.series_id,
        movieId: rec.movie_id,
        filePaths,
        completedAt,
        seedingStopped,
        createdAt: rec.created_at,
        state,
        progressBytes,
        totalBytes,
        uploadedBytes,
        progressPct,
        downloadSpeedBps: live?.download_speed_bps ?? 0,
        uploadSpeedBps: live?.upload_speed_bps ?? 0,
        etaSecs: live?.eta_secs ?? null,
        peersLive: live?.peers_live ?? 0,
        peersConnecting: live?.peers_connecting ?? 0,
        peersSeen: live?.peers_seen ?? 0,
        finished,
        paused: live ? live.paused : true,
        error: live?.error ?? null,
        listenPort: live?.listen_port ?? null,
        files: live?.files ?? [],
        ratio: totalBytes > 0 ? uploadedBytes / totalBytes : 0,
        inSession: !!live && !seedingStopped,
        pendingPaused: !live && !finished && !seedingStopped && (!expiresAt || Date.parse(expiresAt) > Date.now())
          && !!rec.pending_add && !!requestedAdd(rec)?.paused,
      });

      const autoPlay = autoPlayQueue.get(hash);
      if (autoPlay && live && live.files.length > 0) setTimeout(() => {
        if (autoPlayQueue.get(hash) !== autoPlay) return;
        autoPlayQueue.delete(hash);
        if (!removalsInProgress.has(hash)) void playTorrentByHash(hash, autoPlay);
      }, 50);
    }

    const pausedMagnets = merged.filter((item) => item.pendingPaused).length;
    if (pausedMagnets !== trayPausedMagnets) {
      trayPausedMagnets = pausedMagnets;
      void invoke('background_paused_magnets', { count: pausedMagnets }).catch(() => {});
    }
    const { torrents: current, blockedDownloads, allItems } = useLibraryStore.getState();
    // A poll started during the save may still hold the pre-save stream row.
    const { savingStreams } = useLibraryStore.getState();
    if (savingStreams.size) {
      merged = merged.map(t => t.mode === 'stream' && savingStreams.has(t.infoHash)
        ? current.find(prev => prev.infoHash === t.infoHash && prev.mode === 'download') ?? t : t);
    }
    const next = reconcileTorrentList(current, merged);
    if (next !== current) publishTorrents(next);
    const blocked = useLibraryStore.getState().blockedDownloads;
    if (blocked !== blockedDownloads && allItems.some((item) =>
      item.kind === 'movie' && item.versions.length > 1 &&
      item.versions.some((version) => blocked.has(version.filePath) !== blockedDownloads.has(version.filePath))
    )) needsLibraryReload = true;
    merged = next;
    if (needsLibraryReload) await useLibraryStore.getState().reload();
    if (triggerProbe) void startBackgroundAnalysis();
    if (musicFinished) void import('./music').then((m) => m.runMusicScan());
    for (const hash of justCompleted) {
      const item = merged.find((t) => t.infoHash === hash);
      if (item) for (const listener of completionListeners) listener(item);
    }
    return merged;
  })().finally(() => { pollInFlight = null; });
  return pollInFlight;
}

function scheduleAdaptivePoll() {
  if (pollTimer != null) window.clearTimeout(pollTimer);
  const hasActive = useLibraryStore
    .getState()
    .torrents.some((t) => t.inSession && (t.state === 'resolving' || t.state === 'initializing' || t.state === 'downloading' || t.state === 'seeding'));
  // Nobody is watching progress bars while the window is hidden; completion still lands within 6 s.
  const hidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
  const empty = useLibraryStore.getState().torrents.length === 0;
  const interval = empty ? 30_000 : hasActive && !hidden ? 1500 : 6000;
  pollTimer = window.setTimeout(async () => {
    try {
      await pollTorrents();
    } catch (e) {
      console.warn('[torrents] poll failed', e);
    } finally {
      scheduleAdaptivePoll();
    }
  }, interval);
}

export async function reapExpiredStreams() {
  const store = useLibraryStore.getState();
  const records = await db.listTorrentRecords();
  const now = Date.now();

  for (const r of records) {
    if (r.mode !== 'stream' || !r.expires_at) continue;
    const exp = Date.parse(r.expires_at);
    if (!Number.isFinite(exp) || exp > now) continue;

    let paths: string[] = [];
    try {
      paths = JSON.parse(r.file_paths) as string[];
    } catch {
      paths = [];
    }
    if (isPlayingTorrent(paths)) continue; // never delete while actively watching!

    if (removalsInProgress.has(r.info_hash.toLowerCase())) continue;
    try {
      if (await removeTorrent(r.info_hash, true, now)) store.toast(`Stream cache expired & cleared: “${r.name}”`, 'info');
    } catch (e) {
      console.warn('[torrents] stream cache cleanup failed; will retry', e);
    }
  }
}

// ---------------------------------------------------------------------------
// OS Deep-Link (`magnet:`), `.torrent` File Open, and Drag-and-Drop Listeners
// ---------------------------------------------------------------------------

function handleIncomingTorrentLink(raw: string) {
  const trimmed = raw.trim();
  if (!trimmed) return;
  if (trimmed.toLowerCase().startsWith('magnet:') || trimmed.toLowerCase().endsWith('.torrent') || trimmed.startsWith('file://')) {
    useLibraryStore.getState().openAddTorrent(trimmed);
  }
}

export async function fileToBase64TorrentSource(file: File): Promise<string> {
  if (file.size > 16 * 1024 * 1024) throw new Error('Torrent metadata exceeds the 16 MiB limit.');
  const buf = await file.arrayBuffer();
  const bytes = new Uint8Array(buf);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return `base64:${btoa(binary)}`;
}

/**
 * Lifetime upload per torrent. The engine's counter starts again from zero after a pause, an app
 * start or a network change; each poll adds what was uploaded since the last one (a smaller
 * reading means the counter restarted), and the total is saved now and then.
 */
const uploads = new Map<string, { last: number; total: number; saved: number; savedAt: number }>();
// The engine reading each saved total already includes: the engine keeps running when the window
// reloads, so its count must not be added a second time.
let cleanedReadings = false;
const READINGS = 'tf-torrent-upload-readings';
const readings = (): Record<string, number> => {
  try {
    const saved = JSON.parse(localStorage.getItem(READINGS) ?? '{}');
    return saved && typeof saved === 'object' && !Array.isArray(saved) ? saved as Record<string, number> : {};
  } catch {
    return {};
  }
};
function countUpload(hash: string, engineBytes: number, stored: number): number {
  let u = uploads.get(hash);
  if (!u) {
    // First seen in this window: a reading at or past the remembered one is the same engine run
    // (only the rest is new); a smaller one means the engine started again from zero.
    const known = readings()[hash] ?? 0;
    u = { last: engineBytes >= known ? known : 0, total: stored, saved: stored, savedAt: Date.now() };
    uploads.set(hash, u);
  }
  u.total += engineBytes >= u.last ? engineBytes - u.last : engineBytes;
  u.last = engineBytes;
  if (u.total !== u.saved && Date.now() - u.savedAt > 60_000) {
    u.saved = u.total;
    u.savedAt = Date.now();
    void db.updateTorrentRecord(hash, { uploaded_total: u.total }).catch(() => {});
    try {
      localStorage.setItem(READINGS, JSON.stringify({ ...readings(), [hash]: u.last }));
    } catch {
      /* storage unavailable */
    }
  }
  return u.total;
}

let initialized = false;

export async function recoverTorrentSession() {
  const records = await db.listTorrentRecords();
  const onlyIfSaved = records.every((r) => r.completed_at && r.seeding_stopped);
  await invoke('torrent_start', { onlyIfSaved });
  const live = await invoke<TorrentStatus[]>('torrent_list');
  const managed = new Set(live.map((item) => item.info_hash));
  const known = new Set(records.map((record) => record.info_hash));
  let cacheRoot: string | undefined;
  for (const item of live) {
    if (known.has(item.info_hash) || !item.files.length || ingestingTransfers.has(item.info_hash) || removalsInProgress.has(item.info_hash)) continue;
    cacheRoot ??= await invoke<string>('torrent_stream_cache');
    const cache = joinPath(cacheRoot, item.info_hash);
    const stream = cache === item.output_folder;
    const hours = stream ? Math.max(1, useLibraryStore.getState().settings.torrent_stream_cache_hours || 72) : null;
    if (!item.paused && !item.error) {
      await invoke('torrent_action', { infoHash: item.info_hash, action: 'pause' });
    }
    await db.upsertTorrentRecord({
      info_hash: item.info_hash,
      name: item.name,
      source: '',
      mode: stream ? 'stream' : 'download',
      save_path: item.output_folder,
      delete_on_complete: true,
      cache_hours: hours,
      expires_at: hours ? new Date(Date.now() + hours * 3600_000).toISOString() : null,
      media_kind: null,
      tmdb_id: null,
      series_id: null,
      movie_id: null,
      file_paths: item.files.filter((file) => file.included && file.is_video).map((file) => file.full_path),
      total_bytes: item.total_bytes,
    }, true);
  }
  for (const record of records) {
    const add = requestedAdd(record);
    if (!managed.has(record.info_hash) && add && !add.paused && !record.completed_at
      && (!record.expires_at || Date.parse(record.expires_at) > Date.now())) {
      await restartMagnet(record).catch((e) => console.warn('[torrents] magnet recovery failed', e));
    }
  }
}

export async function initTorrentService() {
  if (initialized) return;
  initialized = true;

  await syncTorrentEngineConfig();
  try {
    // Torrents from the last run that still have work (downloading, or seeding) come back now,
    // before anything expired is cleared (removing one needs the engine running, or it would be
    // restored later and download again unseen).
    await recoverTorrentSession().catch((e) => console.warn('[torrents] start failed', e));
    await reapExpiredStreams();
    await pollTorrents();
  } catch (e) {
    console.warn('[torrents] initial poll failed', e);
  } finally {
    scheduleAdaptivePoll();
  }

  window.setInterval(() => {
    void reapExpiredStreams();
  }, 30_000);

  // Subscribe to settings changes so rate limits & network flags apply live!
  useLibraryStore.subscribe((state, prev) => {
    if (state.settings !== prev.settings) {
      void syncTorrentEngineConfig(state.settings);
    }
  });

  // Listen for magnet metadata resolution & OS file/magnet open events
  const u1 = await listen<TorrentStatus>('torrent-metadata-ready', () => {
    void pollTorrents();
  }).catch(() => null);
  if (u1) unlisteners.push(u1);

  // Paused or resumed from the tray / menu bar icon.
  const changed = await listen<'pause' | 'resume'>('torrents-tray-toggle', ({ payload }) => {
    void changeAllTorrents(payload === 'resume').catch((error) => console.warn('[torrents] tray', error));
  }).catch(() => null);
  if (changed) unlisteners.push(changed);

  const u2 = await listen<string>('torrent-open-link', ({ payload }) => {
    handleIncomingTorrentLink(payload);
  }).catch(() => null);
  if (u2) unlisteners.push(u2);

  try {
    const u3 = await onOpenUrl((urls) => {
      for (const u of urls) handleIncomingTorrentLink(u);
    });
    unlisteners.push(u3);
  } catch {
    /* deep-link listener optional in browser mock */
  }

  // Drain any cold-start magnet or .torrent links
  try {
    const pending = await invoke<string[]>('torrent_take_pending_links');
    if (pending.length) handleIncomingTorrentLink(pending[pending.length - 1]);
  } catch {
    /* ignore */
  }
  try {
    const initialUrls = await getDeepLinkCurrent();
    if (initialUrls?.length) handleIncomingTorrentLink(initialUrls[initialUrls.length - 1]);
  } catch {
    /* ignore */
  }
}
