import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { create } from 'zustand';
import * as db from '../services/db';
import { onTorrentCompleted, pollTorrents, stopSeedingTorrent, syncTorrentEngineConfig } from '../services/torrents';
import { useLibraryStore } from '../store/useLibraryStore';
import type { TorrentAddOptions, TorrentItem, TorrentStatus } from '../types/media';
import { buildInstallJob, buildOptions, chooseLanguage, defaultChoices, resolvePath } from './installerOptions';
import * as lib from './library';
import { createSessionTracker, installKey, POLL_MS, type OpenSessions, type WatchedGame } from './sessions';
import type { StatSession } from './stats';
import type { GameDetail, GameSettings, InstallChoices, InstallerInfo, KnownFolders, LibraryGame } from './types';
import { errorMessage } from '../lib/errors';

export type JobPhase = 'starting' | 'installing' | 'finalizing' | 'afterInstall' | 'cleanup' | 'verifying' | 'uninstalling' | 'finishing';

export interface JobState {
  phase: JobPhase;
  percent: number | null;
  status: string;
  jobId: string;
}

interface HelperEvent {
  type: 'phase' | 'progress' | 'error' | 'done';
  phase?: string;
  percent?: number;
  status?: string;
  message?: string;
}

interface InstallerResult {
  ok: boolean;
  cancelled: boolean;
  notStarted?: boolean;
  warning?: string | null;
  restartRequired?: boolean;
  cleanupPending?: boolean;
}

interface VerifyProgress { doneBytes: number; totalBytes: number; filesDone: number; filesTotal: number; current: string }
interface VerifyResult { available: boolean; filesChecked: number; mismatched: string[]; missing: string[] }

interface GamesState {
  ready: boolean;
  games: LibraryGame[];
  settings: GameSettings;
  jobs: Record<number, JobState>;
  running: Record<number, boolean>;
  /** Files that failed verification, per game. */
  verifyFailures: Record<number, string[]>;
  /** Every play session, of games in the library or not (stats.statsFor). */
  history: StatSession[];
}

export const useGamesStore = create<GamesState>(() => ({
  ready: false,
  games: [],
  settings: { ...lib.DEFAULT_GAME_SETTINGS },
  jobs: {},
  running: {},
  verifyFailures: {},
  history: [],
}));

const toast = (message: string, kind: 'info' | 'success' | 'error' = 'info') => useLibraryStore.getState().toast(message, kind);

const currentViewer = () => useLibraryStore.getState().activeProfile?.id ?? null;
let refreshRevision = 0;
async function refresh() {
  const revision = ++refreshRevision;
  const viewer = currentViewer();
  const history = await lib.listStatSessions(viewer);
  const games = await lib.listGames(history);
  if (revision === refreshRevision && viewer === currentViewer()) useGamesStore.setState({ games, history });
}

function setJob(gameId: number, job: JobState | null) {
  useGamesStore.setState((s) => {
    const jobs = { ...s.jobs };
    if (job) jobs[gameId] = job;
    else delete jobs[gameId];
    return { jobs };
  });
}

async function patchGame(id: number, patch: lib.GamePatch) {
  await lib.updateGame(id, patch);
  await refresh();
}

const gameById = (id: number) => useGamesStore.getState().games.find((g) => g.id === id) ?? null;

let knownFolders: KnownFolders | null = null;
async function folders(): Promise<KnownFolders> {
  knownFolders ??= await invoke<KnownFolders>('games_known_folders');
  return knownFolders;
}

export function joinPath(dir: string, leaf: string) {
  return `${dir.replace(/[\\/]+$/, '')}\\${leaf.replace(/^[\\/]+/, '')}`;
}

export function folderName(title: string) {
  return title.replace(/[<>:"/\\|?*]+/g, ' ').replace(/\s+/g, ' ').replace(/^[.\s]+|[.\s]+$/g, '').trim() || 'Game';
}

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

const INSTALLER_JOBS = 'tf-active-game-installers';

function activeInstallerJobs(): Record<number, string> {
  try {
    return JSON.parse(localStorage.getItem(INSTALLER_JOBS) ?? '{}') as Record<number, string>;
  } catch {
    return {};
  }
}

function rememberInstallerJob(id: number, job: string | null) {
  const active = activeInstallerJobs();
  if (job) active[id] = job;
  else delete active[id];
  try {
    localStorage.setItem(INSTALLER_JOBS, JSON.stringify(active));
  } catch {
    // The native installer still stops when its parent exits.
  }
}

async function forgetInstallerJob(id: number, job: string) {
  rememberInstallerJob(id, null);
  await invoke('games_forget_job', { jobId: job }).catch(() => {});
}

async function reconnectInstaller(game: LibraryGame, id: string) {
  setJob(game.id, { jobId: id, phase: 'starting', percent: null, status: 'Checking the previous Windows installer…' });
  try {
    const finished = await invoke<InstallerResult | null>('games_previous_job', { jobId: id });
    if (game.status === 'uninstalling' || game.status === 'uninstall_cleanup') {
      if (finished?.ok) await finishUninstall(game, finished);
      else if (game.status === 'uninstalling') {
        await patchGame(game.id, { status: 'installed', error: 'Uninstall did not finish. Try again.' });
      }
    } else if ((finished?.ok || game.status === 'verifying') && game.installDir) {
      const info = await inspectInstaller(game.id).catch(() => null);
      await finishInstall(game, id, game.installDir, info, finished);
    } else {
      await patchGame(game.id, { status: 'install_failed', error: 'The previous installation stopped. Install again to finish.' });
    }
    await forgetInstallerJob(game.id, id);
  } catch (error) {
    toast(errorMessage(error), 'error');
  } finally {
    setJob(game.id, null);
  }
}

let initialized: Promise<void> | null = null;

export function initGames(): Promise<void> {
  initialized ??= (async () => {
    const [settings] = await Promise.all([lib.loadGameSettings(), refresh()]);
    useGamesStore.setState({ settings, ready: true });
    const { games } = useGamesStore.getState();
    useLibraryStore.subscribe((state, previous) => {
      if (state.activeProfile?.id === previous.activeProfile?.id) return;
      useGamesStore.setState(s => ({ history: [], games: s.games.map(g => ({ ...g, playSeconds: 0, lastPlayed: null })) }));
      void refresh().catch(e => console.warn('[games] profile change', e));
    });

    const interrupted = activeInstallerJobs();
    for (const g of games) {
      const job = interrupted[g.id];
      if (job && (g.status === 'installing' || g.status === 'verifying' || g.status === 'uninstalling' || g.status === 'uninstall_cleanup')) {
        void reconnectInstaller(g, job);
      } else if (job) {
        void forgetInstallerJob(g.id, job);
      } else if (g.status === 'installing' || g.status === 'verifying') {
        await lib.updateGame(g.id, { status: 'install_failed', error: 'TruongFlix was closed during installation. Install again to finish.' });
      } else if (g.status === 'uninstalling') {
        await lib.updateGame(g.id, { status: 'installed', error: 'TruongFlix was closed while uninstalling. Try again.' });
      }
    }
    await refresh();

    onTorrentCompleted((t) => void onDownloadComplete(t).catch((e) => toast(errorMessage(e), 'error')));
    await listen<{ jobId: string; event: HelperEvent }>('games-job', (e) => onHelperEvent(e.payload.jobId, e.payload.event));
    await listen<{ jobId: string; progress: VerifyProgress }>('games-verify', (e) => onVerifyProgress(e.payload.jobId, e.payload.progress));
    await listen<{ gameId: string; seconds: number; error: string | null }>('games-session', (e) => void onSessionEnded(e.payload));
    // Sessions open when TruongFlix last closed, and games started outside it, from now on.
    await tracker.poll(watchedGames());
    window.setInterval(() => void tracker.poll(watchedGames()), POLL_MS);

    // Downloads that finished while this screen wasn't loaded yet.
    const torrents = useLibraryStore.getState().torrents;
    for (const g of useGamesStore.getState().games) {
      if (g.status !== 'downloading' || !g.infoHash) continue;
      const t = torrents.find((x) => x.infoHash === g.infoHash);
      if (t?.finished) await onDownloadComplete(t);
    }
  })();
  initialized.catch(() => (initialized = null));
  return initialized;
}

export async function updateGameSettings(patch: Partial<GameSettings>) {
  await lib.saveGameSettings(patch);
  useGamesStore.setState((s) => ({ settings: { ...s.settings, ...patch } }));
}

// ---------------------------------------------------------------------------
// Download
// ---------------------------------------------------------------------------

export interface DownloadRequest {
  detail: GameDetail;
  downloadDir: string;
  onlyFiles: number[] | null;
  autoInstall: boolean;
  deleteInstaller: boolean;
  stopSeedingWhenDone: boolean;
}

export async function downloadGame(req: DownloadRequest): Promise<LibraryGame> {
  if (!req.detail.magnet) throw new Error('This game has no torrent download.');
  await syncTorrentEngineConfig();
  const add: TorrentAddOptions = {
    source: req.detail.magnet,
    is_stream: false,
    output_folder: req.downloadDir,
    sub_folder: folderName(req.detail.title),
    only_files: req.onlyFiles,
    paused: false,
    initial_peers: null,
  };
  const status = await invoke<TorrentStatus>('torrent_add', { req: add });
  await db.upsertTorrentRecord({
    info_hash: status.info_hash,
    name: status.name || req.detail.title,
    source: req.detail.magnet,
    mode: 'download',
    purpose: 'game',
    save_path: status.output_folder,
    delete_on_complete: req.stopSeedingWhenDone,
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
  const game = await lib.insertGame({
    slug: req.detail.slug,
    title: req.detail.title,
    subtitle: req.detail.subtitle,
    cover: req.detail.cover,
    detail: req.detail,
    status: 'downloading',
    infoHash: status.info_hash,
    installerDir: null,
    autoInstall: req.autoInstall,
    deleteInstaller: req.deleteInstaller,
    choices: null,
  });
  await refresh();
  const current = (await pollTorrents()).find((t) => t.infoHash === status.info_hash);
  if (current?.finished) await onDownloadComplete(current);
  else toast(`Downloading “${req.detail.title}”`, 'success');
  return game;
}

const completingDownloads = new Set<number>();

async function onDownloadComplete(t: TorrentItem) {
  if (t.purpose !== 'game') return;
  const game = useGamesStore.getState().games.find((g) => g.infoHash === t.infoHash);
  if (!game || game.status !== 'downloading' || completingDownloads.has(game.id)) return;
  completingDownloads.add(game.id);
  try {
    let installerDir: string;
    try {
      installerDir = await invoke<string>('games_pin_installer', { infoHash: t.infoHash });
    } catch (e) {
      await patchGame(game.id, { status: 'install_failed', error: errorMessage(e) });
      return;
    }
    if (gameById(game.id)?.status !== 'downloading') return;
    await patchGame(game.id, { status: 'downloaded', installerDir, error: null });
    if (game.autoInstall) {
      void installGame(game.id).catch((e) => toast(errorMessage(e), 'error'));
    } else {
      toast(`“${game.title}” finished downloading and is ready to install.`, 'success');
    }
  } finally {
    completingDownloads.delete(game.id);
  }
}

// ---------------------------------------------------------------------------
// Install
// ---------------------------------------------------------------------------

export async function inspectInstaller(gameId: number): Promise<InstallerInfo> {
  return invoke<InstallerInfo>('games_inspect_installer', { gameId });
}

/** Install choices TruongFlix uses when installing automatically. */
export async function automaticChoices(info: InstallerInfo, game: LibraryGame): Promise<InstallChoices> {
  const { settings } = useGamesStore.getState();
  const language = chooseLanguage(info, [...navigator.languages]);
  const options = buildOptions(info, language, missingOptionalFor(game));
  const totalRamGb = await invoke<number>('games_total_memory_gb').catch(() => 16);
  return defaultChoices(info, options, {
    language,
    installRoot: settings.installDir,
    installRedists: settings.installRedists,
    desktopShortcut: settings.desktopShortcut,
    totalRamGb,
  });
}

/** Optional repack files the user chose not to download. */
export function missingOptionalFor(game: LibraryGame): string[] {
  const t = useLibraryStore.getState().torrents.find((x) => x.infoHash === game.infoHash);
  if (!t) return [];
  return t.files
    .filter((f) => !f.included && /^(fg-)?(optional|selective)-/i.test(f.name))
    .map((f) => f.name.replace(/\.bin$/i, '').replace(/[-.]part\d+$/i, ''));
}

const jobOwners = new Map<string, number>();
const jobErrors = new Map<string, string>();

function onHelperEvent(jobId: string, event: HelperEvent) {
  const gameId = jobOwners.get(jobId);
  if (gameId == null) return;
  const current = useGamesStore.getState().jobs[gameId];
  if (event.type === 'phase' && event.phase) {
    setJob(gameId, { jobId, phase: event.phase as JobPhase, percent: current?.percent ?? null, status: current?.status ?? '' });
  } else if (event.type === 'progress') {
    setJob(gameId, { jobId, phase: current?.phase ?? 'installing', percent: event.percent ?? null, status: event.status ?? '' });
  } else if (event.type === 'error' && event.message) {
    jobErrors.set(jobId, event.message);
  }
}

function onVerifyProgress(jobId: string, p: VerifyProgress) {
  const gameId = jobOwners.get(jobId);
  if (gameId == null) return;
  const percent = p.totalBytes > 0 ? (p.doneBytes / p.totalBytes) * 100 : 0;
  setJob(gameId, { jobId, phase: 'verifying', percent, status: `${p.filesDone} of ${p.filesTotal} files · ${p.current}` });
}

function newJobId(gameId: number) {
  return `game-${gameId}-${Date.now().toString(36)}`;
}

/** The game's program, from the installer's shortcuts, else the most likely exe in its folder. */
async function findGameExe(info: InstallerInfo | null, installDir: string): Promise<string | null> {
  if (info) {
    const f = await folders();
    const ctx = { app: installDir, src: '', folders: f };
    const fromIcons = info.icons
      .map((i) => i.filename)
      .filter((p) => /^\{app\}\\.+\.exe$/i.test(p) && !/unins/i.test(p));
    const fromRun = info.runEntries
      .filter((r) => /\{cm:LaunchProgram/i.test(r.description) || r.skipIfSilent)
      .map((r) => r.filename)
      .filter((p) => /^\{app\}\\.+\.exe$/i.test(p));
    for (const candidate of [...fromIcons, ...fromRun]) {
      const path = resolvePath(candidate, ctx);
      const ok = await invoke<boolean[]>('check_paths', { paths: [path] }).catch(() => [false]);
      if (ok[0]) return path;
    }
  }
  const found = await invoke<{ path: string; size: number }[]>('games_find_executables', { installDir }).catch(() => []);
  return found[0]?.path ?? null;
}

async function removeInstaller(game: LibraryGame) {
  if (game.infoHash) await invoke('torrent_action', { infoHash: game.infoHash, action: 'delete_keep_files' });
  if (game.infoHash || game.installerDir) await invoke('games_delete_folder', { gameId: game.id });
  if (game.infoHash) await db.deleteTorrentRecord(game.infoHash);
  if (game.infoHash) await lib.clearInstallerLocation(game.infoHash);
  await lib.updateGame(game.id, {
    installerDir: null,
    infoHash: null,
    ...(game.status === 'downloaded' && { status: 'download_removed' }),
  });
  await pollTorrents();
}

/** Installs a downloaded game with the given choices (or the automatic defaults). */
export async function installGame(gameId: number, chosen?: InstallChoices, inspected?: InstallerInfo): Promise<void> {
  const game = gameById(gameId);
  if (!game?.installerDir) throw new Error('The installer for this game was not found.');
  if (useGamesStore.getState().jobs[gameId]) return;
  const jobId = newJobId(gameId);
  jobOwners.set(jobId, gameId);
  setJob(gameId, { jobId, phase: 'starting', percent: null, status: 'Waiting for Windows permission…' });
  try {
    const info = inspected ?? (await inspectInstaller(gameId));
    const choices = chosen ?? (await automaticChoices(info, game));
    if (!choices.installDir) throw new Error('Choose a folder for installed games in Games › Games settings.');
    const options = buildOptions(info, choices.language, missingOptionalFor(game));
    const job = buildInstallJob(info, options, choices, { folders: await folders() });
    // Windows cannot launch setup.exe while the torrent holds it open for writing.
    // Build the job first, while the transfer still lists the optional files we skipped.
    const transfer = useLibraryStore.getState().torrents.find((t) => t.infoHash === game.infoHash);
    if (transfer?.purpose === 'game' && transfer.inSession) {
      if (!transfer.finished) throw new Error('Wait for the game download to finish before installing.');
      await stopSeedingTorrent(transfer.infoHash);
    }
    rememberInstallerJob(gameId, jobId);
    await patchGame(gameId, { status: 'installing', choices, installDir: choices.installDir, error: null });

    const result = await invoke<InstallerResult>('games_install', { jobId, gameId, job });
    if (!result.ok) {
      if (result.cancelled) {
        await patchGame(gameId, result.notStarted
          ? { status: game.status, installDir: game.installDir, choices: game.choices, error: game.error }
          : { status: 'downloaded', installDir: null, error: null });
        toast(`Canceled installing “${game.title}”`, 'info');
      } else {
        await patchGame(gameId, { status: 'install_failed', error: jobErrors.get(jobId) ?? 'The installer stopped before finishing.' });
      }
      return;
    }

    await finishInstall(game, jobId, choices.installDir, info, result);
  } catch (e) {
    await patchGame(gameId, { status: game.status === 'installed' ? 'installed' : 'install_failed', installDir: game.installDir, error: errorMessage(e) });
    throw e;
  } finally {
    await forgetInstallerJob(gameId, jobId);
    setJob(gameId, null);
    jobOwners.delete(jobId);
    jobErrors.delete(jobId);
  }
}

async function finishInstall(game: LibraryGame, jobId: string, installDir: string, info: InstallerInfo | null, outcome?: InstallerResult | null) {
  const gameId = game.id;
  const prerequisiteFailure = outcome?.warning;
  if (prerequisiteFailure) {
    const error = `The game files were installed. A prerequisite needs repair: ${prerequisiteFailure} The installer was kept.`;
    await patchGame(gameId, { status: 'install_failed', error });
    toast(error, 'error');
    return;
  }
  setJob(gameId, { jobId, phase: 'verifying', percent: 0, status: 'Checking installed files…' });
  await patchGame(gameId, { status: 'verifying' });
  let result: VerifyResult;
  try {
    result = await invoke<VerifyResult>('games_verify', { jobId, installDir });
  } catch (e) {
    const error = `${errorMessage(e)} The installer was kept.`;
    await patchGame(gameId, { status: 'verify_failed', error });
    toast(error, 'error');
    return;
  }
  const bad = [...result.mismatched.map((f) => `${f} (damaged)`), ...result.missing.map((f) => `${f} (missing)`)];
  useGamesStore.setState((s) => ({ verifyFailures: { ...s.verifyFailures, [gameId]: bad } }));

  setJob(gameId, { jobId, phase: 'finishing', percent: null, status: 'Finishing up…' });
  const exePath = await findGameExe(info, installDir);
  const sizeBytes = await invoke<number>('games_folder_size', { dir: installDir }).catch(() => null);
  const installedAt = game.installedAt ?? new Date().toISOString();
  if (bad.length || !exePath) {
    const error = bad.length
      ? `${bad.length} file${bad.length === 1 ? '' : 's'} didn’t match. The installer was kept so you can reinstall.`
      : 'The game program couldn’t be found. Check the install folder or choose the program. The installer was kept.';
    await patchGame(gameId, { status: 'verify_failed', exePath, sizeBytes, installedAt, error });
    toast(error, 'error');
    return;
  }
  const restart = outcome?.restartRequired ? 'Restart Windows to finish installing the game’s prerequisites.' : null;
  await patchGame(gameId, { status: 'installed', exePath, sizeBytes, installedAt, error: restart });
  if (game.deleteInstaller) {
    await removeInstaller(gameById(gameId) ?? game).catch((e) => {
      toast(`Couldn’t delete the installer. Retry from this game’s details. ${errorMessage(e)}`, 'error');
    });
  }
  await refresh();
  if (restart) toast(restart, 'info');
  else toast(`“${game.title}” is ready to play${result.available ? ' — all files verified' : ''}.`, 'success');
}

export async function retryInstallVerification(gameId: number) {
  const game = gameById(gameId);
  if (!game?.installDir || game.status !== 'verify_failed' || useGamesStore.getState().jobs[gameId]) return;
  const jobId = newJobId(gameId);
  jobOwners.set(jobId, gameId);
  rememberInstallerJob(gameId, jobId);
  setJob(gameId, { jobId, phase: 'starting', percent: null, status: 'Checking installed files…' });
  try {
    const info = await inspectInstaller(gameId).catch(() => null);
    await finishInstall(game, jobId, game.installDir, info);
  } finally {
    await forgetInstallerJob(gameId, jobId);
    setJob(gameId, null);
    jobOwners.delete(jobId);
  }
}

export async function cancelJob(gameId: number) {
  const job = useGamesStore.getState().jobs[gameId];
  if (job) await invoke('games_cancel', { jobId: job.jobId });
}

// ---------------------------------------------------------------------------
// Library actions
// ---------------------------------------------------------------------------

export async function launchGame(gameId: number) {
  const game = gameById(gameId);
  if (!game?.exePath || !game.installDir) throw new Error('Choose the game’s program file first.');
  const { games, running } = useGamesStore.getState();
  const folder = installKey(game.installDir);
  if (games.some(g => running[g.id] && g.installDir && installKey(g.installDir) === folder)) return;
  tracker.launching(gameId);
  try {
    await invoke('games_launch', { gameId });
  } catch (e) {
    tracker.launchFailed(gameId);
    throw e;
  }
}

// Play sessions (see sessions.ts): open ones are noted in window storage so closing TruongFlix
// mid-game doesn't lose them.
const OPEN_SESSIONS = 'tf-game-sessions';
const readOpen = (): OpenSessions => {
  try {
    const parsed = JSON.parse(localStorage.getItem(OPEN_SESSIONS) ?? '{}') as OpenSessions;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
};
const writeOpen = (v: OpenSessions) => {
  try {
    localStorage.setItem(OPEN_SESSIONS, JSON.stringify(v));
  } catch {
    /* storage unavailable: only a closed-app session can be lost */
  }
};

function setRunning(id: number, running: boolean) {
  if (!!useGamesStore.getState().running[id] === running) return;
  useGamesStore.setState((s) => {
    const next = { ...s.running };
    if (running) next[id] = true;
    else delete next[id];
    return { running: next };
  });
}

async function creditPlayTime(id: number, seconds: number, profile: number | null, endedAt: Date) {
  if (seconds <= 0) return;
  const game = gameById(id);
  await lib.addPlayTime(id, seconds);
  if (game) await lib.recordPlaySession(game, seconds, endedAt, profile).catch(() => {});
  await refresh();
}

const tracker = createSessionTracker({
  read: readOpen,
  write: writeOpen,
  runningSince: (dirs) => invoke<(number | null)[]>('games_running_since', { dirs }),
  credit: creditPlayTime,
  setRunning,
  now: () => Date.now(),
  profile: () => useLibraryStore.getState().activeProfile?.id ?? null,
});

/** Installed games, for noticing ones started outside TruongFlix (not while a job runs in their folder). */
function watchedGames(): WatchedGame[] {
  const { games, jobs } = useGamesStore.getState();
  return games.map((g) => ({ id: g.id, installDir: g.installDir, playable: isPlayable(g.status) && !jobs[g.id] }));
}
const isPlayable = (status: LibraryGame['status']) => status === 'installed' || status === 'verify_failed';

async function onSessionEnded(e: { gameId: string; seconds: number; error: string | null }) {
  if (e.error) toast(e.error, 'error');
  await tracker.ended(Number(e.gameId), e.seconds);
  await refresh();
}

/** Deletes a game's play history and stats (every install of it). */
export async function forgetGameStats(game: { slug: string; title: string }, profile: number) {
  if (profile !== currentViewer() || useLibraryStore.getState().profileGate) return;
  await lib.forgetPlayStats(game, profile);
  await refresh();
}

/** Measures the game's folder again (it changes when a game updates itself). */
export async function remeasureGame(gameId: number) {
  const game = gameById(gameId);
  if (!game?.installDir || !isPlayable(game.status)) return;
  const sizeBytes = await invoke<number>('games_folder_size', { dir: game.installDir }).catch(() => null);
  if (sizeBytes && sizeBytes !== game.sizeBytes) await patchGame(gameId, { sizeBytes });
}

export async function setGameExe(gameId: number, exePath: string) {
  const game = gameById(gameId);
  const norm = (p: string) => p.replace(/[\\/]+/g, '\\').replace(/\\$/, '').toLowerCase();
  const dir = game?.installDir ? norm(game.installDir) : null;
  const exe = norm(exePath);
  if (!dir || exe.startsWith(dir + '\\')) return patchGame(gameId, { exePath });
  // Play only runs a program inside the game's folder. A game moved to another drive keeps its
  // folder name: that folder becomes the game's. Anything else is refused now, not at every Play.
  const folderName = dir.split('\\').pop() ?? '';
  const parts = exePath.split(/[\\/]/);
  const moved = parts.findIndex((part, i) => i > 0 && i < parts.length - 1 && part.toLowerCase() === folderName);
  if (moved > 0) return patchGame(gameId, { exePath, installDir: parts.slice(0, moved + 1).join('\\') });
  throw new Error(`Choose a program inside the game’s folder (${game!.installDir}). If you moved the game, keep its folder name.`);
}

const samePlace = (a: string, b: string) => {
  const norm = (p: string) => p.replace(/[\\/]+$/, '').replace(/\//g, '\\').toLowerCase() + '\\';
  const [x, y] = [norm(a), norm(b)];
  return x.startsWith(y) || y.startsWith(x);
};

export async function uninstallGame(gameId: number) {
  const game = gameById(gameId);
  if (!game?.installDir || useGamesStore.getState().jobs[gameId]) return;
  // An update or DLC installed as its own entry often shares the game's folder: uninstalling one
  // would delete the other's files.
  const sharing = useGamesStore.getState().games.find((g) => g.id !== gameId && g.installDir && samePlace(g.installDir, game.installDir!));
  if (sharing) {
    toast(`“${sharing.title}” is installed in the same folder, so TruongFlix can’t tell their files apart. Uninstall them from Windows Settings › Apps instead.`, 'error');
    return;
  }
  const jobId = newJobId(gameId);
  jobOwners.set(jobId, gameId);
  setJob(gameId, { jobId, phase: 'uninstalling', percent: null, status: 'Waiting for Windows permission…' });
  try {
    rememberInstallerJob(gameId, jobId);
    if (game.status !== 'uninstall_cleanup') await patchGame(gameId, { status: 'uninstalling' });
    const result = await invoke<InstallerResult>('games_uninstall', { jobId, gameId });
    if (!result.ok) {
      await patchGame(gameId, { status: game.status, error: jobErrors.get(jobId) ?? 'Uninstall did not finish.' });
      return;
    }
    await finishUninstall(game, result);
  } catch (e) {
    await patchGame(gameId, { status: game.status, error: errorMessage(e) });
    throw e;
  } finally {
    await forgetInstallerJob(gameId, jobId);
    setJob(gameId, null);
    jobOwners.delete(jobId);
    jobErrors.delete(jobId);
  }
}

async function finishUninstall(game: LibraryGame, result: InstallerResult) {
  const gameId = game.id;
  if (result.cleanupPending) {
    const error = result.warning ?? 'The game was uninstalled. Retry deleting the remaining files.';
    await patchGame(gameId, { status: 'uninstall_cleanup', exePath: null, sizeBytes: null, installedAt: null, error });
    toast(error, 'error');
    return;
  }
  if (game.installerDir) {
    await patchGame(gameId, { status: 'downloaded', installDir: null, exePath: null, sizeBytes: null, installedAt: null, error: null });
  } else {
    await lib.deleteGame(gameId);
    await refresh();
  }
  toast(`Uninstalled “${game.title}”`, 'success');
}

/** Removes a game from the library (and cancels/deletes its download if it never installed). */
export async function removeGame(gameId: number, deleteDownload: boolean) {
  const game = gameById(gameId);
  if (!game) return;
  if (deleteDownload && game.infoHash) {
    await removeInstaller(game);
  }
  await lib.deleteGame(gameId);
  await refresh();
}

export async function deleteInstallerNow(gameId: number) {
  const game = gameById(gameId);
  if (useGamesStore.getState().jobs[gameId]) throw new Error('Wait for the current game job to finish before deleting its installer.');
  if (game) await removeInstaller(game);
  await refresh();
}

export async function deleteInstallerFromTransfer(infoHash: string) {
  const game = useGamesStore.getState().games.find((entry) => entry.infoHash === infoHash);
  if (!game) return false;
  await deleteInstallerNow(game.id);
  return true;
}

export async function retryDownload(gameId: number) {
  const game = gameById(gameId);
  if (!game?.detail) return;
  const { settings } = useGamesStore.getState();
  await downloadGame({
    detail: game.detail,
    downloadDir: settings.downloadDir,
    onlyFiles: null,
    autoInstall: game.autoInstall,
    deleteInstaller: game.deleteInstaller,
    stopSeedingWhenDone: useLibraryStore.getState().settings.torrent_delete_after_complete,
  });
}
