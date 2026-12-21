import { canDownload } from '../lib/downloadAccess';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { create } from 'zustand';
import { useLibraryStore } from '../store/useLibraryStore';
import { hasSetting } from './db';
import { runMusicScan } from './music';
import { splitArtists, type CatalogRelease, type CatalogTrack } from './musicCatalog';
import type { MusicQuality } from '../types/media';

/**
 * Album downloads from Soulseek: the session (logged in with the account from Settings → Music,
 * only when needed), the download jobs and their progress. The app finds a complete copy of the
 * exact edition shown, downloads only its audio, checks and tags it, and files it into the music
 * folder; the library then picks it up with a scan. People can also search Soulseek themselves and
 * pick a folder: one with the whole album is filed as that album, anything else as it is.
 */

export interface SoulseekStatus {
  state: 'offline' | 'connecting' | 'online' | 'error';
  username: string;
  message: string;
}

export interface AlbumJob {
  requestedBy?: number;
  id: string;
  /** An album, a folder downloaded as it is, or one song of an imported playlist. */
  kind?: 'album' | 'folder' | 'song';
  /** The playlist import a song belongs to. */
  group?: string | null;
  releaseId: string;
  album: string;
  artist: string;
  cover: string | null;
  state: 'searching' | 'queued' | 'downloading' | 'checking' | 'done' | 'failed' | 'cancelled';
  message: string;
  /** Why a song wasn't found ("no-answer", "not-shared", "quality", "no-match", "blocked"). */
  code?: string | null;
  bytes: number;
  total: number;
  filesDone: number;
  filesTotal: number;
  source: { user: string; format: string } | null;
  path: string | null;
}

interface DownloadsState {
  status: SoulseekStatus;
  jobs: Record<string, AlbumJob>;
}

export const useMusicDownloads = create<DownloadsState>(() => ({
  status: { state: 'offline', username: '', message: '' },
  jobs: {},
}));

export const isActive = (job: AlbumJob) => !['done', 'failed', 'cancelled'].includes(job.state);

const playlistJobs = new Set<(job: AlbumJob) => void>();
export function subscribePlaylistJobs(handle: (job: AlbumJob) => void) {
  playlistJobs.add(handle);
}

let started: Promise<void> | null = null;
let shareRevision = Date.now() * 1000;

/** Starts following Soulseek status and download progress (once). */
export function initMusicDownloads(): Promise<void> {
  if (started) return started;
  started = (async () => {
    await listen<SoulseekStatus>('slsk-status', ({ payload }) => useMusicDownloads.setState({ status: payload }));
    await listen<AlbumJob>('slsk-job', ({ payload }) => {
      // A playlist's songs are tracked by the import, not by the album download list.
      if (payload.group) {
        for (const handle of playlistJobs) handle(payload);
        return;
      }
      const before = useMusicDownloads.getState().jobs[payload.id];
      useMusicDownloads.setState((s) => ({ jobs: { ...s.jobs, [payload.id]: { ...payload, requestedBy: before?.requestedBy } } }));
      if (payload.state === 'done' && before?.state !== 'done') {
        useLibraryStore.getState().toast(`${payload.album} is in your music library`, 'success');
        void runMusicScan();
      } else if (payload.state === 'failed' && before?.state !== 'failed') {
        useLibraryStore.getState().toast(`${payload.album}: ${payload.message}`, 'error');
      }
    });
    const [status, jobs] = await Promise.all([invoke<SoulseekStatus>('slsk_status'), invoke<AlbumJob[]>('slsk_jobs')]);
    useMusicDownloads.setState((s) => ({ status, jobs: { ...Object.fromEntries(jobs.filter((j) => !j.group).map((j) => [j.id, j])), ...s.jobs } }));
    useLibraryStore.subscribe(({ settings }, previous) => {
      const before = previous.settings;
      if (settings.soulseek_share === before.soulseek_share && settings.music_directories === before.music_directories) return;
      void invoke('slsk_set_sharing', { shared: settings.soulseek_share ? settings.music_directories : [], revision: ++shareRevision })
        .catch((error) => console.warn('[soulseek] sharing', error));
    });
  })().catch((e) => {
    started = null;
    throw e;
  });
  return started;
}

/** `n` characters from `alphabet`, uniformly at random. */
function randomText(alphabet: string, n: number): string {
  let out = '';
  // Bytes past the last whole multiple of the alphabet's length are skipped, so no letter is likelier.
  const limit = 256 - (256 % alphabet.length);
  while (out.length < n)
    for (const b of crypto.getRandomValues(new Uint8Array(n))) if (b < limit && out.length < n) out += alphabet[b % alphabet.length];
  return out;
}

/**
 * A new Soulseek name and password (Soulseek makes the account the first time it's used). The
 * name is purely random, with nothing in it that points to TruongFlix: other Soulseek users see it.
 */
export function newSoulseekAccount(): { soulseek_username: string; soulseek_password: string; soulseek_made_up: true } {
  const letters = 'abcdefghijklmnopqrstuvwxyz';
  const lower = `${letters}0123456789`;
  let username = randomText(letters, 1) + randomText(lower, 11);
  while (username.startsWith('tf')) username = randomText(letters, 1) + randomText(lower, 11);
  return {
    soulseek_username: username,
    soulseek_password: randomText(`${lower}ABCDEFGHIJKLMNOPQRSTUVWXYZ`, 24),
    soulseek_made_up: true,
  };
}

export const hasSoulseekAccount = () => {
  const { soulseek_username, soulseek_password } = useLibraryStore.getState().settings;
  return !!soulseek_username.trim() && !!soulseek_password;
};

let connecting: Promise<SoulseekStatus> | null = null;

/** Waits (up to `ms`) for the app's own reconnect after a dropped connection to finish. */
function settled(ms: number): Promise<SoulseekStatus> {
  return new Promise((resolve) => {
    const done = (status: SoulseekStatus) => {
      clearTimeout(timer);
      unsubscribe();
      resolve(status);
    };
    const timer = setTimeout(() => done(useMusicDownloads.getState().status), ms);
    const unsubscribe = useMusicDownloads.subscribe((s) => {
      if (s.status.state !== 'connecting') done(s.status);
    });
  });
}

/**
 * Logs in to Soulseek with the account from Settings (when not already online). With none, one is
 * made up and kept in Settings (and the keychain) like one the user typed: nobody has to sign up
 * for anything. Calls made at the same time share one login; while the app is reconnecting by
 * itself, this waits for that.
 */
export async function connectSoulseek(force = false): Promise<SoulseekStatus> {
  userDisconnected = false;
  await initMusicDownloads();
  const { settings } = useLibraryStore.getState();
  let current = useMusicDownloads.getState().status;
  if (!force && current.state === 'connecting' && !connecting) current = await settled(120_000);
  if (!force && current.state === 'online' && current.username === settings.soulseek_username.trim()) return current;
  if (connecting) return connecting;
  connecting = (async () => {
    const { updateSettings } = useLibraryStore.getState();
    // 2.0.116 made up names starting "tf" (for TruongFlix); those are swapped for purely random ones.
    // It never saved whether a name was made up, so only such an account is swapped: one typed in
    // Settings has that saved (as not made up) and is the user's, whatever its name.
    const old = useLibraryStore.getState().settings;
    const legacy = !old.soulseek_made_up && /^tf[a-z0-9]{10}$/.test(old.soulseek_username.trim()) && !(await hasSetting('soulseek_made_up').catch(() => true));
    if (!hasSoulseekAccount() || legacy) await updateSettings(newSoulseekAccount());
    for (let attempt = 0; ; attempt++) {
      const { settings: now } = useLibraryStore.getState();
      try {
        const status = await invoke<SoulseekStatus>('slsk_connect', {
          username: now.soulseek_username.trim(),
          password: now.soulseek_password,
          port: now.soulseek_port,
          shared: now.soulseek_share ? now.music_directories : [],
          shareRevision: ++shareRevision,
        });
        useMusicDownloads.setState({ status });
        return status;
      } catch (e) {
        // A made-up name someone else has (or that Soulseek gave away after a month unused):
        // another one is made up. An account the user typed in is theirs to fix.
        const message = e instanceof Error ? e.message : String(e);
        if (attempt < 2 && now.soulseek_made_up && /didn.t accept that username/i.test(message)) {
          await updateSettings(newSoulseekAccount());
          continue;
        }
        throw e;
      }
    }
  })().finally(() => {
    connecting = null;
  });
  return connecting;
}

/** The user chose Disconnect (and hasn't connected since): imports don't log back in by themselves. */
let userDisconnected = false;
export const disconnectedByUser = () => userDisconnected;

/** Soulseek turned down the account itself (not a network problem): trying again won't help. */
export const loginRefused = (message: string) => /didn.t accept that username|enter your soulseek password/i.test(message);

export async function disconnectSoulseek() {
  userDisconnected = true;
  await invoke('slsk_disconnect');
  useMusicDownloads.setState({ status: { state: 'offline', username: '', message: '' } });
}

/** The music folder downloads are filed into. */
export function downloadFolder(): string | null {
  const { music_download_dir, music_directories } = useLibraryStore.getState().settings;
  if (music_download_dir && music_directories.includes(music_download_dir)) return music_download_dir;
  return music_directories[0] ?? null;
}

const titleCase = (s: string) => s.replace(/\b\w/g, (c) => c.toUpperCase());

/** An audio file in a shared folder found by searching Soulseek. */
export interface SharedFile {
  path: string;
  size: number;
  bitrate: number | null;
  duration: number | null;
  bitDepth: number | null;
}

/** A shared folder found by searching Soulseek: its audio files and who shares it. */
export interface SharedFolder {
  user: string;
  folder: string;
  format: string;
  files: SharedFile[];
  size: number;
  freeSlot: boolean;
  speed: number;
  /** For an album: how many of its songs the folder has. */
  matched: number | null;
  unmatched?: number[];
}

/** A single shared file, from a search for a song. */
export interface SharedFileHit extends SharedFile {
  user: string;
  freeSlot: boolean;
  speed: number;
  /** It is the song searched for (title, artist, version and length). */
  matches: boolean;
}

/** The song a search by hand is for. */
export interface SongSearch {
  title: string;
  artists: string[];
  album: string | null;
  lengthMs: number | null;
}

export interface SoulseekSearchUpdate {
  folders: SharedFolder[];
  /** For a song: single files instead of folders. */
  files: SharedFileHit[];
  people: number;
  done: boolean;
  /** The phrase Soulseek blocks, when the search contains one (nothing can be found then). */
  blocked: string | null;
}

/** "Starboy" from "Music\\The Weeknd\\Starboy" (either kind of slash). */
export const folderName = (path: string) => path.split(/[\\/]/).filter(Boolean).pop() ?? path;

/** A file's path inside its folder ("CD1\\01 - Song.flac"). */
export const pathInFolder = (folder: string, path: string) => path.slice(folder.length).replace(/^[\\/]+/, '');

const tracksOf = (release: CatalogRelease) =>
  release.tracks.map((t) => ({ title: t.title, position: t.position, disc: t.disc, lengthMs: t.lengthMs }));

/**
 * Searches Soulseek for `query` and reports what's found as it arrives (for about 25 seconds).
 * With a release, each folder says how many of its songs it has. Returns a function that stops
 * the search.
 */
export async function searchSoulseek(query: string, release: CatalogRelease | null, onUpdate: (update: SoulseekSearchUpdate) => void, song: SongSearch | null = null): Promise<() => void> {
  await connectSoulseek();
  const id = crypto.randomUUID();
  const unlisten = await listen<SoulseekSearchUpdate & { id: string }>('slsk-search', ({ payload }) => {
    if (payload.id !== id) return;
    onUpdate(payload);
    if (payload.done) unlisten();
  });
  try {
    await invoke('slsk_search', { id, query, album: release?.title ?? null, tracks: release ? tracksOf(release) : null, song });
  } catch (e) {
    unlisten();
    throw e;
  }
  return () => {
    unlisten();
    void invoke('slsk_search_stop', { id }).catch(() => {});
  };
}

const copyOf = (folder: SharedFolder) => ({ user: folder.user, folder: folder.folder, files: folder.files });

type RemoteOwner = () => number;

async function prepareDownload(release: CatalogRelease, manual: boolean, remote?: RemoteOwner) {
  const authorize = () => {
    if (remote && !manual) return remote();
    const { activeProfile, profileGate } = useLibraryStore.getState();
    if (profileGate || !activeProfile || !canDownload(activeProfile, 'music') || (manual && activeProfile.role !== 'admin')) throw new Error('Music downloads are restricted.');
    return activeProfile.id;
  };
  const owner = authorize();
  const destination = downloadFolder();
  if (!destination) throw new Error('Add a music folder in Settings → Music first.');
  if (!release.tracks.length) throw new Error('The store doesn’t list this album’s songs.');
  // Cover retrieval and login are independent. Neither needs to delay the other.
  const [, coverPath] = await Promise.all([
    connectSoulseek(),
    release.cover ? invoke<string>('live_artwork', { url: release.cover }).catch(() => null) : null,
  ]);
  const id = crypto.randomUUID();
  if (authorize() !== owner || downloadFolder() !== destination) throw new Error('Profile or music folder changed.');
  return { id, destination, coverPath, owner };
}

function rememberJob(job: AlbumJob, owner?: number) {
  // Preserve any progress event that arrived before the command response.
  useMusicDownloads.setState(s => ({ jobs: { ...s.jobs, [job.id]: { ...(s.jobs[job.id] ?? job), requestedBy: owner } } }));
  return job;
}

/** Standalone songs share the playlist matcher, without joining a playlist import. */
export async function downloadTrack(release: CatalogRelease, track: CatalogTrack, quality: MusicQuality, remote?: RemoteOwner) {
  const { id, destination, coverPath, owner } = await prepareDownload(release, false, remote);
  const artist = track.artist || release.artist;
  const job = await invoke<AlbumJob>('slsk_download_song', {
    request: {
      id, destination, coverPath, quality, coverUrl: release.cover,
      artist, artists: splitArtists(artist).slice(0, 20), title: track.title, lengthMs: track.lengthMs,
      album: release.title, albumArtist: release.artist, date: release.date,
      track: track.position, disc: track.disc,
      genre: release.genres[0] ? titleCase(release.genres[0]) : null,
    },
  });
  return rememberJob(job, owner);
}

/** Starts downloading `release` (this exact edition and tracklist), from `copy` when the user picked one. */
export async function downloadAlbum(release: CatalogRelease, quality: MusicQuality, copy?: SharedFolder, remote?: RemoteOwner): Promise<AlbumJob> {
  const { id, destination, coverPath, owner } = await prepareDownload(release, !!copy, remote);
  const job = await invoke<AlbumJob>('slsk_download_album', {
    request: {
      id,
      releaseId: release.id,
      coverUrl: release.cover,
      album: release.title,
      albumArtist: release.artist,
      date: release.date,
      genre: release.genres[0] ? titleCase(release.genres[0]) : null,
      copy: copy ? copyOf(copy) : null,
      tracks: release.tracks.map((t) => ({
        title: t.title,
        position: t.position,
        disc: t.disc,
        lengthMs: t.lengthMs,
        artist: t.artist,
      })),
      quality,
      destination,
      coverPath,
    },
  });
  return rememberJob(job, owner);
}

/** Downloads a shared folder's audio as it is (its own names and tags) into the music folder's "Soulseek" folder. */
export async function downloadSharedFolder(folder: SharedFolder): Promise<AlbumJob> {
  const destination = downloadFolder();
  if (!destination) throw new Error('Add a music folder in Settings → Music first.');
  await connectSoulseek();
  const job = await invoke<AlbumJob>('slsk_download_folder', { request: { id: crypto.randomUUID(), copy: copyOf(folder), destination } });
  useMusicDownloads.setState(s => s.jobs[job.id] ? s : { jobs: { ...s.jobs, [job.id]: job } });
  return job;
}

export const cancelAlbumJob = (id: string) => invoke('slsk_cancel', { id });

export async function dismissAlbumJob(id: string) {
  await invoke('slsk_dismiss', { id });
  useMusicDownloads.setState((s) => {
    const jobs = { ...s.jobs };
    delete jobs[id];
    return { jobs };
  });
}

export const jobLabel = (job: AlbumJob) =>
  ({
    searching: 'Searching Soulseek…',
    queued: job.source ? `Waiting for ${job.source.user}` : 'Waiting in line',
    downloading: `Downloading ${job.filesDone}/${job.filesTotal}`,
    checking: 'Checking and tagging',
    done: 'In your library',
    failed: 'Couldn’t download',
    cancelled: 'Cancelled',
  })[job.state];
