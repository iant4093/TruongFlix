import { coveredEpisodes, coversEpisode } from '../lib/episodeNumbers';
import { canDownload } from '../lib/downloadAccess';
import { isAdmin } from './profilelock';
import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { useLibraryStore } from '../store/useLibraryStore';
import type { BrowseTarget, SourceEvent, SourceRelease } from '../types/browse';
import type { InspectTorrentRes, TorrentMode } from '../types/media';
import type { SearchResult } from './tmdb';
import { buildMovieItem, episodeTarget, seriesPlayEpisode } from '../store/selectors';
import { play } from './player';
import { parseMediaInfo } from './mediainfo';
import { advertisedQuality, check, type Release } from './browseSelection';
import { formatBytes } from '../lib/format';
import { canStreamTorrent, initiateTorrent, inspectTorrentFilesLive, pickDestinationFolder, playTorrentByHash, torrentForFile } from './torrents';

export const canceled = () => new DOMException('Canceled', 'AbortError');
class ReleaseCaptureError extends Error {}
class SourceSearchError extends Error {
  name = 'SourceSearchError';
}
const abort = (signal: AbortSignal) => { if (signal.aborted) throw canceled(); };
export function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  abort(signal);
  return new Promise((resolve, reject) => {
    const stop = () => reject(canceled());
    signal.addEventListener('abort', stop, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}
export function validateSourceUrl(raw: string) {
  const url = new URL(raw.trim());
  const host = url.hostname.replace(/\.$/, '');
  if (url.protocol !== 'https:' || url.username || url.password || !host.includes('.') || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') || host.split('.').every((p) => /^\d+$/.test(p))) {
    throw new Error('Enter the public HTTPS address of your source website.');
  }
  return url.origin;
}

class SourceSession {
  readonly id = crypto.randomUUID();
  private unlisten: UnlistenFn | null = null;
  private queue: SourceEvent[] = [];
  private waiter: ((e: SourceEvent) => void) | null = null;
  private closed = false;
  private page = 1;
  constructor(readonly signal: AbortSignal, private onEvent?: (event: SourceEvent) => void, private onSlow?: () => void) {}
  async open(sourceUrl: string, imdbId: string, manual: boolean, remote = false) {
    abort(this.signal);
    this.signal.addEventListener('abort', this.close, { once: true });
    this.unlisten = await listen<SourceEvent>('source-browser', ({ payload }) => {
      if (payload.requestId !== this.id || this.closed || this.signal.aborted) return;
      if (!manual && payload.kind === 'results' && (payload.page ?? 1) !== this.page) return;
      // Manual browsing stays interactive after ready. Inline events belong to
      // the pending lookup only, never to file checks or a transfer in progress.
      if (manual) this.onEvent?.(payload);
      if (this.waiter) this.waiter(payload);
      else if (!manual || ['ready', 'error', 'closed'].includes(payload.kind)) this.queue.push(payload);
    });
    if (this.signal.aborted) { this.unlisten?.(); this.close(); throw canceled(); }
    try {
      await invoke('source_browser_open', { requestId: this.id, sourceUrl: validateSourceUrl(sourceUrl), imdbId, manual, ...(remote ? { remote } : {}) });
      abort(this.signal);
    } catch (e) { this.close(); throw e; }
  }
  control(action: string, releaseId?: string, page?: number) {
    abort(this.signal);
    if (action === 'page' && page != null) this.page = page;
    return invoke('source_browser_control', { requestId: this.id, action, releaseId: releaseId ?? null, page: page ?? null });
  }
  async wait(kind: SourceEvent['kind'], timeout = 60_000, matches: (event: SourceEvent) => boolean = () => true): Promise<SourceEvent> {
    abort(this.signal);
    return new Promise((resolve, reject) => {
      let verifying = false;
      // Some failed checks never show a recognizable verification page.
      const slow = kind === 'results' && this.onSlow ? window.setTimeout(this.onSlow, 12_000) : undefined;
      const cleanup = () => {
        clearTimeout(slow);
        clearTimeout(timer);
        this.signal.removeEventListener('abort', stop);
        this.waiter = null;
      };
      const fail = (error: Error) => { cleanup(); reject(error); };
      const stop = () => fail(canceled());
      const expire = () => {
        if (verifying) fail(new SourceSearchError('Verification expired. Retry the search to start a new check.'));
        else if (kind === 'magnet') fail(new ReleaseCaptureError('The source took too long to return this release.'));
        else fail(new SourceSearchError('The source took too long to respond. Please try again.'));
      };
      let timer = window.setTimeout(expire, timeout);
      this.signal.addEventListener('abort', stop, { once: true });
      this.waiter = (e) => {
        if (kind !== 'ready' && e.kind === 'challenge') {
          if (verifying) return;
          // Give the viewer a full window even if the page was slow or the
          // challenge appeared during a short release lookup. Never extend on repeats.
          verifying = true;
          clearTimeout(slow);
          clearTimeout(timer);
          timer = window.setTimeout(expire, 90_000);
          this.onEvent?.(e);
          return;
        }
        if (e.kind === 'closed' || e.kind === 'error') {
          if (e.kind === 'error' && e.releaseId && (kind !== 'magnet' || !matches(e))) return;
          if (verifying) return fail(new SourceSearchError('Verification was interrupted. Retry the search to continue.'));
          if (e.kind === 'closed') return fail(new SourceSearchError('The source browser closed. Please try again.'));
          if (!e.releaseId) return fail(new SourceSearchError(e.message || 'The source browser could not complete this request.'));
          return fail(new ReleaseCaptureError(e.message));
        }
        if (verifying && kind === 'magnet' && e.kind === 'results') {
          return fail(new SourceSearchError('The source reloaded during verification. Retry the search to check your selection.'));
        }
        if (e.kind !== kind || !matches(e)) return;
        cleanup();
        if (kind === 'results' || verifying) this.onEvent?.(e);
        resolve(e);
      };
      // Native events sometimes arrive before the open/navigation command resolves.
      while (this.queue.length && this.waiter) this.waiter(this.queue.shift()!);
    });
  }
  close = () => {
    if (this.closed) return;
    this.closed = true;
    this.signal.removeEventListener('abort', this.close);
    this.unlisten?.(); this.unlisten = null;
    void invoke('source_browser_control', { requestId: this.id, action: 'close', releaseId: null, page: null }).catch(() => {});
  };
}

let activeController: AbortController | null = null;
// Dismissing a desktop view should never cancel a phone's pending confirmation.
let remoteController: AbortController | null = null;
export function cancelSourceBrowser() {
  if (activeController && activeController !== remoteController) {
    activeController.abort();
    activeController = null;
  }
}
export interface SourceBrowserSession {
  requestId: string;
  control: (action: 'back' | 'forward' | 'reload') => Promise<unknown>;
  close: () => void;
}
export interface SourceBrowserOptions {
  signal?: AbortSignal;
  onSelected?: () => void;
  onClosed?: () => void;
  onError?: (message: string) => void;
}
export async function browseSource(item: SearchResult, imdbId: string, sourceUrl: string, options: SourceBrowserOptions = {}): Promise<SourceBrowserSession> {
  const profile = useLibraryStore.getState().activeProfile?.id;
  const permitted = () => { const state = useLibraryStore.getState(); return !!profile && state.activeProfile?.id === profile && isAdmin(state.activeProfile) && !state.profileGate; };
  if (!permitted()) throw canceled();
  if (remoteController) throw new Error('A browser is checking a download. Try again shortly.');
  cancelSourceBrowser();
  const controller = new AbortController(); activeController = controller;
  const cancel = () => controller.abort();
  options.signal?.addEventListener('abort', cancel, { once: true });
  let selecting = false;
  const session = new SourceSession(controller.signal, (e) => {
    if (!permitted()) { controller.abort(); return; }
    if (e.kind === 'magnet' && e.magnet) {
      if (selecting) return;
      selecting = true;
      const magnet = e.magnet;
      // Remove the native view before presenting the trusted torrent-review controls beneath it.
      void invoke('source_browser_place', { requestId: session.id, rect: null }).catch(() => {}).then(() => {
        if (controller.signal.aborted || !permitted()) { controller.abort(); return; }
        controller.abort();
        options.onSelected?.();
        useLibraryStore.getState().openAddTorrent(magnet, item);
      });
    } else if (e.kind === 'closed') controller.abort();
    else if (e.kind === 'error') {
      const message = e.message || 'Source browser error';
      if (options.onError) options.onError(message); else useLibraryStore.getState().toast(message, 'error');
    }
  });
  controller.signal.addEventListener('abort', () => {
    session.close(); options.signal?.removeEventListener('abort', cancel);
    if (activeController === controller) activeController = null;
    options.onClosed?.();
  }, { once: true });
  if (options.signal?.aborted) controller.abort();
  try {
    await session.open(sourceUrl, imdbId, true); await session.wait('ready', 30_000);
    abort(controller.signal);
    return { requestId: session.id, close: cancel, control: async (action) => {
      if (!permitted()) { controller.abort(); throw canceled(); }
      return session.control(action);
    } };
  } catch (e) { controller.abort(); throw e; }
}

export function candidateMatches(target: BrowseTarget, row: SourceRelease) {
  // These are only preliminary advertised-label checks. Exact file coverage is checked after metadata resolution.
  if (row.imdbId !== target.imdbId || row.seeders == null || !Number.isFinite(row.seeders)
      || row.seeders <= 0 || advertisedQuality(row.title) !== target.quality) return false;
  if (target.kind === 'movie') return true;
  const name = row.title.replace(/_/g, '.');
  if (/\bComplete[ .-]*(?:Series|Collection)\b|\bS\d{1,2}[ .-]*-[ .-]*S?\d{1,2}\b/i.test(name)) return false;
  const season = name.match(/\bS(\d{1,2})(?=[ .-]?E\d|\b)|\bSeason[ .-]*(\d{1,2})\b/i);
  if (Number(season?.[1] ?? season?.[2]) !== target.season) return false;
  if (target.kind === 'episode') {
    const ep = name.match(/\bS\d{1,2}[ .-]?E(\d{1,3})(?!\d)/i);
    if (!ep || Number(ep[1]) !== target.episode) return false;
    const suffix = name.slice(ep.index! + ep[0].length);
    return !/^[ .-]*E\d|^[ .]*-[ .]*\d{1,3}\b|\bS\d{1,2}[ .-]?E\d/i.test(suffix);
  }
  return !/\bS\d{1,2}[ .-]?E\d{1,3}/i.test(name);
}


async function ownedFiles(item: SearchResult, target: BrowseTarget, mode: TorrentMode, signal: AbortSignal, anyQuality: boolean, remote?: QuickOptions['remote']) {
  const state = useLibraryStore.getState();
  const eligible = (row: { raw_filename: string; media_info: string | null; file_path: string }) => {
    if (state.blockedDownloads.has(row.file_path)) return false;
    if (mode === 'download' && (state.incompleteFiles.has(row.file_path)
      || (state.torrents.length && torrentForFile(row.file_path, state.torrents)?.mode === 'stream'))) return false;
    if (anyQuality) return true;
    const info = parseMediaInfo(row.media_info);
    if (info?.width && info.height) {
      const actual = (info.width >= 3600 && info.width <= 4300) || (info.height >= 2000 && info.height <= 2200) ? '4K'
        : (info.width >= 1800 && info.width <= 2100) || (info.height >= 1000 && info.height <= 1100) ? '1080p' : null;
      return actual === target.quality && !/\b1080i\b/i.test(row.raw_filename);
    }
    return target.quality === '4K' ? /\b(?:2160p|4k)\b/i.test(row.raw_filename.replace(/_/g, '.')) : /\b1080p\b/i.test(row.raw_filename.replace(/_/g, '.'));
  };
  const movies = target.kind === 'movie' ? state.movies.filter(m => m.tmdb_id === item.id && eligible(m)) : [];
  const series = target.kind !== 'movie' ? state.series.find(s => s.tmdb_id === item.id) : null;
  const episodes = series && target.kind !== 'movie' ? (state.episodesBySeries.get(series.id) ?? state.episodes.filter(e => e.series_id === series.id))
    .filter(e => e.season_number === target.season && (target.kind === 'season' ? coveredEpisodes(e).some(n => target.expected.includes(n))
      : coversEpisode(e, target.season, target.episode)) && eligible(e)) : [];
  const paths = [...movies, ...episodes].map(row => row.file_path);
  const accessible = paths.length ? await abortable(invoke<boolean[]>('check_paths', { paths }).catch(() => []), signal) : [];
  abort(signal);
  const current = useLibraryStore.getState();
  if (remote) remote.authorize();
  else if (current.activeProfile?.id !== state.activeProfile?.id || current.activeProfile?.maturity !== 'all' || current.profileGate) throw canceled();
  return { movies: movies.filter((_, i) => accessible?.[i]), episodes: episodes.filter((_, i) => accessible?.[i + movies.length]) };
}

export async function useOwnedTitle(item: SearchResult, target: BrowseTarget, mode: TorrentMode, signal: AbortSignal, anyQuality = false): Promise<boolean> {
  const { movies, episodes } = await ownedFiles(item, target, mode, signal, anyQuality);
  if (!movies.length && !episodes.length) return false;
  if (target.kind === 'season' && (!target.complete || !target.expected.every(ep => episodes.some(e => coversEpisode(e, target.season, ep))))) return false;
  const state = useLibraryStore.getState();
  if (mode === 'download') { state.toast('This selection is already in your library.', 'info'); return true; }
  if (movies.length) {
    const movie = buildMovieItem(movies, state.blockedDownloads);
    await play({ type: 'movie', id: movie.id, filePath: movie.filePath!, startTime: movie.watched ? 0 : movie.progressSeconds, label: movie.title });
  } else {
    const ep = seriesPlayEpisode(episodes, state.blockedDownloads);
    if (!ep) return false;
    await play(episodeTarget(ep, item));
  }
  return true;
}

export interface ReleaseSearchOptions {
  /** Supplied only by the authenticated server route. Never deserialize from HTTP. */
  remote?: { interactive?: boolean; authorize: () => number; confirm: (quality: string, bytes: number, season?: { episodes: number; skipped: number }) => Promise<boolean> };
  background?: {
    prime: boolean;
    check: (bytes: number) => Promise<boolean>;
    added: (hash: string) => void;
    preferredGroup?: string;
  };
  autoQuality?: boolean;
  target: BrowseTarget; sourceUrl: string;
  signal: AbortSignal; progress: (message: string) => void;
  verification?: (requestId: string | null) => void;
  onSlow?: () => void;
}

export interface QuickOptions extends ReleaseSearchOptions {
  item: SearchResult;
  mode: TorrentMode;
  release?: SourceRelease;
}

const SOURCE_PAGES = 3;
const SOURCE_PAGE_SIZE = 50;
const RELEASE_PICKER_LIMIT = 5;

type SourceOptions = Pick<ReleaseSearchOptions, 'signal' | 'progress' | 'verification' | 'background' | 'onSlow' | 'sourceUrl'> & {
  remote?: Pick<NonNullable<ReleaseSearchOptions['remote']>, 'authorize' | 'interactive'>;
  checkOnly?: boolean;
};

async function withSource<T>(opts: SourceOptions, run: (session: SourceSession, signal: AbortSignal, valid: () => void) => Promise<T>) {
  const interactiveWeb = opts.remote && (!opts.background || !!opts.background.prime && !!opts.remote.interactive);
  if (interactiveWeb || (!opts.remote && remoteController)) {
    const waiting = () => interactiveWeb ? activeController : remoteController;
    if (waiting()) opts.progress('Waiting for the previous search…');
    while (waiting()) {
      await abortable(new Promise<void>(resolve => setTimeout(resolve, 250)), opts.signal);
    }
    abort(opts.signal);
  }
  if (opts.remote && activeController) throw new Error('Source busy');
  cancelSourceBrowser();
  const controller = new AbortController(); activeController = controller;
  if (interactiveWeb) remoteController = controller;
  const cancel = () => controller.abort(); opts.signal.addEventListener('abort', cancel, { once: true });
  if (opts.signal.aborted) controller.abort();
  const signal = controller.signal;
  const profile = useLibraryStore.getState().activeProfile?.id;
  const valid = () => {
    abort(signal);
    const s = useLibraryStore.getState();
    if (opts.remote) { opts.remote.authorize(); return; }
    if (s.activeProfile?.id !== profile || s.activeProfile?.maturity !== 'all' || s.profileGate) throw canceled();
  };
  let challenged = false;
  let verified = false;
  let reveal: ReturnType<typeof setTimeout> | undefined;
  const session = new SourceSession(signal, (event) => {
    clearTimeout(reveal);
    if (event.kind === 'challenge') {
      challenged = true;
      // Most checks resolve on their own. Don't flash a panel or interrupt an unattended job.
      reveal = setTimeout(() => {
        if (signal.aborted) return;
        opts.verification?.(session.id);
        opts.progress('Complete the verification below to continue.');
      }, 4000);
    }
    if (event.kind === 'results' || event.kind === 'magnet') {
      if (challenged && !opts.checkOnly && !signal.aborted) {
        challenged = false;
        verified = true;
      }
      opts.verification?.(null);
      opts.progress('Finding releases for your selection…');
    }
  }, opts.onSlow);
  try { return await run(session, signal, valid); }
  finally {
    clearTimeout(reveal);
    if (remoteController === controller) remoteController = null;
    opts.verification?.(null); session.close(); opts.signal.removeEventListener('abort', cancel);
    if (activeController === controller) activeController = null;
    // Release the shared browser before waking background searches.
    if (verified && !challenged && !signal.aborted)
      window.dispatchEvent(new CustomEvent('tf-source-verified', { detail: validateSourceUrl(opts.sourceUrl) }));
  }
}

// A shared check stops at search results. Only the scheduler can select a
// release, re-check permissions, storage and download windows, or start a job.
export async function checkSourceAccess(sourceUrl: string, imdbId: string, signal: AbortSignal,
  authorize: () => number, verification: (id: string | null) => void) {
  return withSource({ sourceUrl, signal, remote: { authorize }, verification, checkOnly: true, progress: () => {} },
    async (session, _signal, valid) => {
      valid();
      await session.open(sourceUrl, imdbId, false, true);
      await sourcePage(session, 1);
      valid();
    });
}

function requireCompleteSeason(target: BrowseTarget) {
  if (target.kind === 'season' && !target.complete) throw new Error('This season’s completeness is uncertain. Choose an episode or browse torrents manually.');
}

async function sourcePage(session: SourceSession, page: number) {
  if (page > 1) await session.control('page', undefined, page);
  const result = await session.wait('results', 90_000, (event) => (event.page ?? 1) === page);
  return result.releases ?? [];
}

// Prefer healthy swarms, then broadly supported encodes and smaller files.
// Labels are hints only. Every chosen file must still pass check().
function releaseScore(row: SourceRelease) {
  const size = row.size.match(/([\d.]+)\s*(MB|MiB|GB|GiB|TB|TiB)/i);
  const gb = size ? Number(size[1]) * ({ M: 0.001, G: 1, T: 1000 }[size[2][0].toUpperCase()] ?? 1) : 0;
  const compatibility = /\b(?:x264|h[ .]?264|avc)\b/i.test(row.title) ? 0.35
    : /\b(?:DV|DoVi|AV1)\b/i.test(row.title) ? -0.3 : 0;
  return Math.log1p(row.seeders ?? 0) + compatibility - Math.min(0.5, Math.log1p(gb || 0) * 0.12);
}
const bestFirst = (a: SourceRelease, b: SourceRelease) => releaseScore(b) - releaseScore(a);

/** Rank advertised matches only. The selected release's files are verified before a transfer starts. */
export async function searchTorrentReleases(opts: ReleaseSearchOptions): Promise<SourceRelease[]> {
  if (!isAdmin(useLibraryStore.getState().activeProfile)) throw canceled();
  requireCompleteSeason(opts.target);
  return withSource(opts, async (session, _signal, valid) => {
    valid();
    opts.progress('Finding available copies…');
    await session.open(opts.sourceUrl, opts.target.imdbId, false);
    const releases = new Map<string, SourceRelease>();
    for (let page = 1; page <= SOURCE_PAGES; page++) {
      valid();
      const rows = await sourcePage(session, page);
      valid();
      for (const row of rows) {
        if (!releases.has(row.id) && (candidateMatches(opts.target, row)
          || (opts.autoQuality && candidateMatches({ ...opts.target, quality: '4K' }, row)))) releases.set(row.id, row);
      }
      if (rows.length < SOURCE_PAGE_SIZE) break;
    }
    const ranked = [...releases.values()].sort(bestFirst);
    if (!opts.autoQuality) return ranked.slice(0, RELEASE_PICKER_LIMIT);
    const hd = ranked.filter(row => advertisedQuality(row.title) === '1080p');
    const uhd = ranked.filter(row => advertisedQuality(row.title) === '4K');
    return [...hd.slice(0, 3), ...uhd, ...hd.slice(3)].slice(0, RELEASE_PICKER_LIMIT);
  });
}

/** Metadata verification is bounded and never starts a payload transfer after cancellation. */
export async function quickTorrent(opts: QuickOptions) {
  const { activeProfile, settings } = useLibraryStore.getState();
  if (opts.remote) {
    opts.remote.authorize();
    if ((opts.mode !== 'download' && !opts.background?.prime) || opts.release || !opts.sourceUrl || opts.sourceUrl !== settings.browse_source_url || (opts.target.kind === 'season' && (opts.background || opts.mode !== 'download'))) throw canceled();
  } else if (opts.mode === 'download' && !canDownload(activeProfile, opts.item.kind)) throw canceled();
  if (!opts.remote && !isAdmin(activeProfile) && (opts.release || (!opts.autoQuality && !['1080p', '4K'].includes(opts.target.quality)) || !opts.sourceUrl || opts.sourceUrl !== settings.browse_source_url)) throw canceled();
  if (opts.release || !opts.autoQuality) return startVerified(opts);
  try {
    await startVerified({ ...opts, target: { ...opts.target, quality: '1080p' } });
  } catch (error) {
    if (!(error instanceof Error) || error.name !== 'NoReleaseMatch') throw error;
    abort(opts.signal);
    opts.progress('Checking for a 4K copy…');
    await startVerified({ ...opts, target: { ...opts.target, quality: '4K' } });
  }
}

function mismatchMessage(reason: string, target: BrowseTarget) {
  switch (reason) {
    case 'too-many-files': return 'This release contains too many files to verify.';
    case 'no-main-video': return 'No main video was found in this release.';
    case 'mixed-or-wrong-file-quality': return `The video quality in the files conflicts with the ${target.quality} listing.`;
    case 'ambiguous-movie-files': return 'This release contains several possible main videos.';
    case 'movie-identity-mismatch': return `The movie file name doesn’t match “${target.title}”.`;
    case 'show-identity-mismatch':
      return `The file name or year doesn’t match “${target.title}”${target.year ? ' (' + target.year + ')' : ''}.`;
    case 'combined-or-ambiguous-episodes':
    case 'not-exact-single-episode': return 'This release doesn’t contain just the selected episode.';
    case 'wrong-season': return 'The files belong to a different season.';
    case 'duplicate-episode-files': return 'There are multiple files for the same episode.';
    case 'multi-season-or-series-pack': return 'This release covers multiple seasons.';
    case 'incomplete-or-unexpected-coverage': return 'The episode list doesn’t match the selected season.';
    default: return 'The files couldn’t be verified for this selection.';
  }
}

async function startVerified(opts: QuickOptions) {
  return withSource(opts, async (session, signal, valid) => {
    valid();
    const seasonDownload = opts.target.kind === 'season' && opts.mode === 'download';
    if (opts.remote && !seasonDownload) {
      const owned = await ownedFiles(opts.item, opts.target, opts.mode, signal, opts.autoQuality ?? false, opts.remote);
      valid();
      if (owned.movies.length || owned.episodes.length) throw new Error('Already available');
    } else if (!opts.release && !seasonDownload && await useOwnedTitle(opts.item, opts.target, opts.mode, signal, opts.autoQuality)) return;
    valid();
    const settings = useLibraryStore.getState().settings;
    const destination = pickDestinationFolder(opts.item.kind, settings);
    if (opts.mode === 'download' && !destination) throw new Error('Add a library folder in Settings before downloading.');
    requireCompleteSeason(opts.target);
    const skip = new Set<number>();
    if (seasonDownload && opts.target.kind === 'season') {
      const { episodes } = await ownedFiles(opts.item, opts.target, opts.mode, signal, true, opts.remote);
      valid();
      for (const ep of episodes) for (const n of coveredEpisodes(ep)) skip.add(n);
      if (opts.target.expected.every(n => skip.has(n))) {
        if (opts.remote) throw new Error('Already available');
        useLibraryStore.getState().toast('This season is already in your library.', 'info');
        return;
      }
    }
    opts.progress('Finding available copies…');
    await session.open(opts.sourceUrl, opts.target.imdbId, false, !!opts.remote && (!opts.background || opts.remote.interactive === true));
    let attempts = 0;
    let resolved = 0;
    let inspectFailure: string | null = null;
    let sawUhd = false;
    const tried = new Set<string>();
    const hashes = new Set<string>();
    for (let page = 1; page <= SOURCE_PAGES && attempts < 6; page++) {
      valid();
      const rows = await sourcePage(session, page);
      if (opts.autoQuality && opts.target.quality === '1080p' && !sawUhd) {
        const uhd: BrowseTarget = { ...opts.target, quality: '4K' };
        sawUhd = rows.some(row => candidateMatches(uhd, row));
      }
      const prefer = (title: string) => Number(!!opts.background?.preferredGroup && title.toLowerCase().endsWith(opts.background.preferredGroup));
      const candidates = rows.filter((row) => candidateMatches(opts.target, row)
        && (!opts.release || (opts.release.id === row.id && opts.release.title === row.title)))
        .sort((a, b) => prefer(b.title) - prefer(a.title) || bestFirst(a, b));
      for (const row of candidates) {
        valid();
        if (tried.has(row.id)) continue;
        if (attempts >= 6) break;
        attempts++;
        tried.add(row.id);
        opts.progress(opts.release ? `Verifying ${row.title}…` : `Checking release ${attempts} of 6: ${row.title}`);
        let capture: SourceEvent;
        try {
          await session.control('capture', row.id);
          capture = await session.wait('magnet', 12_000, (event) => event.releaseId === row.id);
        } catch (error) {
          valid();
          if (opts.release || (!(error instanceof ReleaseCaptureError) && String(error) !== 'This release is no longer on the source page')) throw error;
          continue;
        }
        valid();
        if (!capture.magnet) continue;
        let inspected: InspectTorrentRes;
        try { inspected = await abortable(inspectTorrentFilesLive(capture.magnet), signal); }
        catch (error) {
          valid();
          // A hard failure (e.g. the torrent engine itself could not start) is not
          // evidence about this release; remember it instead of masking it below.
          inspectFailure = error instanceof Error ? error.message : String(error);
          continue;
        }
        valid();
        if (inspected.metadata_ready) resolved++;
        const hash = inspected.info_hash.toLowerCase();
        if (hashes.has(hash)) continue;
        hashes.add(hash);
        const release: Release = { ...row, metadataReady: inspected.metadata_ready,
          files: inspected.files.map((f) => ({ index: f.index, path: f.relative_path, video: f.is_video })) };
        const verified = check(opts.target, release, skip);
        if (!verified.ok && opts.release && inspected.metadata_ready) {
          throw new Error(mismatchMessage(verified.reason, opts.target) + ' Try another release.');
        }
        if (!verified.ok || !verified.indices.length) continue;
        const existing = useLibraryStore.getState().torrents.find((t) => t.infoHash.toLowerCase() === inspected.info_hash.toLowerCase());
        // An earlier manual selection may have downloaded only one file
        // from this pack. The native engine can extend that selection.
        const extend = seasonDownload && (!opts.remote || existing?.requestedBy === opts.remote.authorize()) && existing?.mode === 'download' && existing.inSession
          && existing.files.some(f => !f.included && verified.indices.includes(f.index));
        if (existing && !extend) {
          if (opts.remote) throw new Error('Already transferring');
          session.close();
          if (opts.mode === 'stream' && !existing.finished && !canStreamTorrent(existing)) {
            useLibraryStore.getState().toast(`“${opts.item.title}” is already downloading — it will be playable when the download finishes.`, 'info');
          } else if (opts.mode === 'stream') await playTorrentByHash(existing.infoHash);
          else useLibraryStore.getState().toast('This release is already in your transfers.', 'info');
          return;
        }
        if (opts.background) {
          const chosen = inspected.files.filter(f => verified.indices.includes(f.index));
          if (chosen.length !== 1 || chosen[0].size < 1024 * 1024 ||
              !await opts.background.check(chosen[0].size)) continue;
          valid();
        }
        await session.control('hide');
        valid();
        if (opts.mode === 'download' || opts.target.kind === 'season') {
          const folder = extend ? existing.savePath : destination;
          const selected = new Set(verified.indices);
          const bytes = inspected.files.reduce((sum, file) => sum + (selected.has(file.index) ? file.size : 0), 0);
          const checkSpace = async () => {
            if (opts.mode !== 'download') return null;
            const available = await abortable(invoke<number | null>('download_free_bytes', { path: folder }).catch(() => null), signal);
            valid();
            if (available != null && bytes > available) {
              const location = opts.remote || !isAdmin(useLibraryStore.getState().activeProfile) ? '' : ' in ' + folder;
              const error = new Error(`This download needs ${formatBytes(bytes)}. Only ${formatBytes(available)} is available${location}.`);
              error.name = 'InsufficientSpace';
              throw error;
            }
            return available;
          };
          const space = await checkSpace();
          const ask = opts.target.kind === 'season' || (!opts.background && useLibraryStore.getState().settings.always_confirm_downloads);
          if (ask && opts.remote) {
            const decision = seasonDownload
              ? opts.remote.confirm(opts.target.quality, bytes, { episodes: selected.size, skipped: skip.size })
              : opts.remote.confirm(opts.target.quality, bytes);
            if (!await abortable(decision, signal)) throw canceled();
            valid();
          } else if (ask) {
            const subject = opts.target.kind === 'season' ? 'Season ' + opts.target.season
              : opts.target.kind === 'episode' ? opts.item.title + ' · S' + opts.target.season + ' E' + opts.target.episode : opts.item.title;
            const summary = opts.target.kind === 'season' ? selected.size + (selected.size === 1 ? ' episode' : ' episodes') + ' · ' : '';
            const location = opts.mode === 'stream' ? 'Uses temporary storage.' : !isAdmin(useLibraryStore.getState().activeProfile) ? 'Saves to Library.' : 'Save to ' + folder + (space != null ? '\n' + formatBytes(space) + ' available' : '');
            const pending = useLibraryStore.getState().confirm({
              title: (opts.mode === 'download' ? 'Download ' : 'Play ') + subject + '?',
              message: summary + opts.target.quality + ' · ' + formatBytes(bytes) + (skip.size ? '\nSkipping ' + skip.size + ' already in your library.' : '') + '\n' + location,
              confirmLabel: opts.mode === 'stream' ? 'Play season' : 'Download',
            });
            const request = useLibraryStore.getState().confirmRequest;
            const dismiss = () => { const store = useLibraryStore.getState(); if (store.confirmRequest === request) store.resolveConfirm(false); };
            signal.addEventListener('abort', dismiss, { once: true });
            let ok: boolean;
            try { ok = await abortable(pending, signal); }
            finally { signal.removeEventListener('abort', dismiss); }
            valid(); if (!ok) throw canceled();
          }
          if (ask) await checkSpace();
        }
        opts.progress(opts.mode === 'stream' ? 'Preparing playback…' : 'Starting download…');
        valid();
        if (!opts.remote && opts.mode === 'download' && !canDownload(useLibraryStore.getState().activeProfile, opts.item.kind)) throw canceled();
        const added = await initiateTorrent({ requestedBy: opts.remote?.authorize() ?? useLibraryStore.getState().activeProfile?.id, source: capture.magnet, name: inspected.name, mode: opts.mode, destinationRoot: destination,
          deleteOnComplete: settings.torrent_delete_after_complete, cacheHours: settings.torrent_stream_cache_hours,
          onlyFiles: verified.indices, match: opts.item, fallbackKind: opts.item.kind, fallbackTitle: opts.item.title,
          fallbackYear: opts.item.year, abortSignal: signal, playImmediately: opts.mode === 'stream' && !opts.background,
          silent: !!opts.background });
        opts.background?.added(added.info_hash.toLowerCase());
        return;
      }
      if ((opts.release && attempts > 0) || rows.length < SOURCE_PAGE_SIZE) break;
    }
    if (opts.release) {
      if (!attempts) throw new Error('This release changed or is no longer on the source page. Search again to refresh the list.');
      if (!resolved && inspectFailure) throw new Error(inspectFailure);
      if (!resolved) throw new Error('The selected release’s file metadata was unavailable. Try another release.');
      throw new Error('No files remain to download for this selection.');
    }
    const reason = !attempts ? 'The source had no seeded releases advertising this quality and selection.'
      : !resolved && inspectFailure ? inspectFailure
      : !resolved ? `Checked ${attempts} releases, but their file metadata was unavailable.`
      : `Checked ${attempts} releases; their files did not match this title, quality, or episode selection.`;
    const error = new Error(`No verified release matched this selection. ${reason} Try another quality in Options.`);
    // Don't open a second browser session when we've already exhausted the
    // source and there were no 4K candidates on any page.
    if (!opts.autoQuality || sawUhd || attempts >= 6 || opts.target.quality === '4K') error.name = 'NoReleaseMatch';
    throw error;
  });
}
