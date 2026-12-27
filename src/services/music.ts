import { isAdmin } from './profilelock';
import { checkLibraryPaths, rootsAffected } from './libraryRoots';
import { convertFileSrc, invoke } from '@tauri-apps/api/core';
import { create } from 'zustand';
import { useLibraryStore } from '../store/useLibraryStore';
import { httpMusicApi, playableCodecs, type MusicApi } from '../music/api';
import { loadMusicLibrary } from '../music/actions';
import { resetMusicSession } from '../music/session';
import { initMusicPlayer, pause, useMusicPlayer } from '../music/player';
import type { MusicLyrics, MusicStream } from '../music/types';
import { registerStream, releaseStream, streamUrl } from './streaming';
import * as mdb from './musicdb';
import { forgetFileIdentities, observeFileIdentities, recordFileIdentities } from './db';
import { pairMoved } from '../lib/relink';
import { folderIds, heldRoots, knownFolders, rememberFolderIds, underRoot, type FolderId } from './libraryRoots';

/**
 * The desktop side of Music: scanning the music folders, lyrics (from the files, or Kugou / NetEase / LRCLIB),
 * streams for the player, and the `MusicApi` the desktop screens use.
 */

/** A song the lyrics services didn't have is looked up again after this long (new lyrics get added all the time). */
const LYRICS_RETRY_MS = 3 * 86400_000;

export const looksSynced = (text: string) => /^\s*\[\d{1,3}:\d{1,2}/m.test(text);

interface OnlineLyrics {
  synced: string | null;
  plain: string | null;
  instrumental: boolean;
  provider: 'kugou' | 'netease' | 'lrclib';
}

/**
 * Bumped when the online lookup gets better, so songs looked up before are looked up again once
 * (1: NetEase added, 2: Kugou added, 3: Kugou finds songs however their titles are capitalised).
 */
const LYRICS_LOOKUP = 3;

const lyricsInFlight = new Map<number, Promise<MusicLyrics | null>>();

function fromCache(c: mdb.CachedLyrics): MusicLyrics | null {
  const source = c.provider === 'kugou' || c.provider === 'netease' ? c.provider : 'lrclib';
  if (c.synced) return { text: c.synced, synced: true, source, instrumental: c.instrumental };
  if (c.instrumental) return { text: '', synced: false, source, instrumental: true };
  if (c.plain) return { text: c.plain, synced: false, source };
  return null;
}

/**
 * Lyrics for a song: synced lyrics from the file (sidecar .lrc or embedded) first, then online
 * (Kugou, NetEase, then LRCLIB; when allowed in Settings, looked up once and cached), then the file's plain lyrics.
 */
export function lyricsFor(trackId: number, online = useLibraryStore.getState().settings.music_lyrics_online, refresh = false): Promise<MusicLyrics | null> {
  const running = lyricsInFlight.get(trackId);
  if (running && !refresh) return running;
  const job = (async (): Promise<MusicLyrics | null> => {
    const row = await mdb.musicTrackFile(trackId);
    if (!row) return null;
    const own: MusicLyrics | null = row.lyrics ? { text: row.lyrics, synced: looksSynced(row.lyrics), source: row.lyrics_source === 'sidecar' ? 'sidecar' : 'embedded' } : null;
    if (own?.synced) return own;
    const cached = await mdb.cachedLyrics(trackId);
    // `refresh` ("Search again") skips a remembered "not found".
    const missing = cached && !cached.synced && !cached.plain && !cached.instrumental;
    // Rows from an older lookup are looked up again once: the services asked now time more songs
    // word by word.
    const current = !!cached && (cached.lookup ?? 0) >= LYRICS_LOOKUP;
    if (cached && current && !(refresh && missing) && (!missing || Date.now() - cached.fetched_at < LYRICS_RETRY_MS)) {
      const hit = fromCache(cached);
      return hit?.synced ? hit : own ?? hit;
    }
    // An older answer stays in use until the new lookup succeeds (offline, or the lookup fails).
    const old = cached && !current ? fromCache(cached) : null;
    const fallback = old?.synced ? old : own ?? old;
    if (!online) return fallback;
    let found: OnlineLyrics | null;
    try {
      found = await invoke<OnlineLyrics | null>('music_lyrics_fetch', { artist: row.artist, title: row.title, album: row.album, duration: row.duration });
    } catch (e) {
      console.warn('[music] lyrics lookup failed', e);
      return fallback; // offline: try again next time
    }
    await mdb.saveLyricsCache(trackId, { ...(found ?? { synced: null, plain: null, instrumental: false, provider: 'none' }), lookup: LYRICS_LOOKUP });
    const hit = found ? fromCache({ ...found, fetched_at: Date.now(), lookup: LYRICS_LOOKUP }) : null;
    return hit?.synced ? hit : own ?? hit;
  })().finally(() => lyricsInFlight.delete(trackId));
  lyricsInFlight.set(trackId, job);
  return job;
}

const LOSSLESS = new Set(['flac', 'alac', 'wav', 'aiff', 'wavpack', 'ape']);
const CONVERTIBLE = new Set(['mp3', 'flac', 'aac', 'alac', 'vorbis', 'opus', 'wav', 'aiff', 'wavpack', 'ape', 'musepack', 'speex']);

/** Registers a song with the media server: the original file, or an AAC conversion when `codecs` can't play it. */
export async function registerMusicStream(trackId: number, codecs: string[], owner?: string): Promise<{ token: string; transcoded: boolean } | null> {
  const row = await mdb.musicTrackFile(trackId);
  if (!row) return null;
  const codec = row.codec ?? '';
  const transcoded = !codecs.includes(codec) && (CONVERTIBLE.has(codec) || !codec || codec === 'unknown');
  // Lossless songs stay lossless for players that take ALAC (Safari); the rest get AAC.
  const lossless = transcoded && LOSSLESS.has(codec) && codecs.includes('alac');
  const token = await registerStream(row.file_path, { format: !transcoded ? 'direct' : lossless ? 'alac' : 'aac', width: 0, height: 0, tone_map: false, aid: null, sid: null, sub_style: [] }, owner);
  return { token, transcoded };
}

/** Keeps the few most recent music streams of one listener (current + preloaded next). */
export class StreamRing {
  private tokens: string[] = [];
  constructor(private keep = 3) {}
  /** Releases the oldest streams beyond `keep`, except any still in one of the player's `inUse` URLs
   * (skipping around while a song plays used to release the playing song's stream). */
  add(token: string, inUse: string[] = []) {
    this.tokens.push(token);
    const used = (t: string) => inUse.some((u) => typeof u === 'string' && u.includes(t));
    for (let i = 0; this.tokens.length > this.keep && i < this.tokens.length - 1; ) {
      if (used(this.tokens[i])) i++;
      else releaseStream(this.tokens.splice(i, 1)[0]);
    }
  }
  clear() {
    for (const t of this.tokens) releaseStream(t);
    this.tokens = [];
  }
}

const desktopStreams = new StreamRing();
let serverPort = 0;
let codecs: string[] | null = null;

async function desktopStream(trackId: number, keep: string[] = []): Promise<MusicStream> {
  const reg = await registerMusicStream(trackId, (codecs ??= playableCodecs()));
  if (!reg) throw new Error('This song is no longer in your library');
  desktopStreams.add(reg.token, keep);
  const url = await streamUrl(reg.token, 0, '127.0.0.1');
  serverPort = Number(new URL(url.url).port) || serverPort;
  return { url: url.url, transcoded: reg.transcoded };
}

/** Cover URL for the system media controls (served by the media server). */
export function musicCoverForSystem(art: string | null): string | null {
  return art && serverPort ? `http://127.0.0.1:${serverPort}/music-art/${art}` : null;
}

/** The desktop app's `MusicApi` (exported for tests). */
export function localApi(artDir: string, owner = useLibraryStore.getState().activeProfile?.id): MusicApi {
  const profileId = () => {
    if (owner == null) throw new Error('Pick a profile first');
    return owner;
  };
  const sep = artDir.includes('\\') ? '\\' : '/';
  return {
    library: () => mdb.loadMusic(profileId()),
    lyrics: (id, refresh) => lyricsFor(id, undefined, refresh),
    stream: (track, keep) => desktopStream(track.id, keep),
    played: async (id) => {
      await mdb.recordPlay(profileId(), id);
    },
    listened: async (id, seconds) => {
      await mdb.setPlaySeconds(profileId(), id, seconds);
    },
    setFavourite: async (id, value) => {
      await mdb.setFavourite(profileId(), id, value);
    },
    createPlaylist: (name, ids = []) => mdb.createPlaylist(profileId(), name, ids),
    renamePlaylist: (id, name) => mdb.renamePlaylist(profileId(), id, name),
    deletePlaylist: (id) => mdb.deletePlaylist(profileId(), id),
    setPlaylistTracks: async (id, ids, expected) => {
      await mdb.setPlaylistTracks(profileId(), id, ids, undefined, expected);
    },
    addToPlaylist: async (id, ids) => {
      await mdb.addToPlaylist(profileId(), id, ids);
    },
    setPlaylistDescription: (id, text) => mdb.setPlaylistDescription(profileId(), id, text),
    setPlaylistCover: async (id, image) => mdb.setPlaylistCover(profileId(), id, image ? await storeCover(image) : null),
    importPlaylistCover: (id, url) => importCoverForProfile(profileId(), id, url),
    setPinned: async (kind, id, value) => {
      if (!(await mdb.setPinned(profileId(), kind, id, value))) throw new Error(kind === 'album' ? 'This album is no longer in your library' : 'This playlist was deleted');
    },
    artUrl: (art) => (art ? convertFileSrc(`${artDir}${sep}${art}`) : null),
    // Loaded when first used: it brings in Recently deleted (and the library store's files).
    ...(isAdmin(useLibraryStore.getState().activeProfile) && {
      deleteMusic: async (target) => (await import('./musicTrash')).deleteMusic(target),
      revealMusic: async (ids) => (await import('./musicTrash')).revealMusic(ids),
    }),
  };
}

export async function importCoverForProfile(profile: number, id: number, url: string) {
  if ((await mdb.playlistImportCoverUrl(profile, id)) === url) return null;
  const art = await invoke<string>('music_cover_download', { url });
  return mdb.setPlaylistImportCover(profile, id, art, url);
}

/** Keeps a picture in the music-art folder (so it shows offline too); returns its cached name. */
export const storeCover = (image: Uint8Array) => invoke<string>('music_cover_store', { data: Array.from(image) });

let started = false;

/** Sets up the player for the desktop app (call once at startup). */
export async function initDesktopMusic() {
  if (started) return;
  started = true;
  const preview = import.meta.env.DEV && (window as { __TF_DESKTOP_MOCK__?: boolean }).__TF_DESKTOP_MOCK__;
  const artDir = preview ? null : await invoke<string>('music_art_dir');
  if (preview) {
    const { mockMusicRoute, mockArtUrl } = await import('../music/mock');
    const api = httpMusicApi(async <T,>(path: string, init?: { method?: string; body?: unknown }) => {
      const url = new URL(path, 'http://x');
      const [status, data] = mockMusicRoute(init?.method ?? 'GET', url.pathname, url.searchParams, (init?.body as Record<string, unknown>) ?? {});
      if (status !== 200) throw new Error((data as { error?: string }).error ?? 'Failed');
      return data as T;
    }, { id: 1 });
    api.artUrl = mockArtUrl;
    initMusicPlayer(api, { visualizer: true });
  } else if (artDir !== null && useLibraryStore.getState().activeProfile) {
    initMusicPlayer(localApi(artDir), { visualizer: true });
  }
  // A different profile has its own favourites, plays and playlists.
  useLibraryStore.subscribe((s, prev) => {
    if (s.activeProfile?.id !== prev.activeProfile?.id || isAdmin(s.activeProfile) !== isAdmin(prev.activeProfile)) {
      const wasOpen = resetMusicSession();
      desktopStreams.clear();
      if (artDir !== null) {
        useMusicPlayer.setState({ api: null });
        if (s.activeProfile) initMusicPlayer(localApi(artDir, s.activeProfile.id), { visualizer: true });
      }
      if (wasOpen && s.activeProfile) void loadMusicLibrary(true);
    }
    // Starting a video pauses the music.
    if ((s.playerSession && !prev.playerSession) || (s.playback.active && !prev.playback.active)) pause();
  });
}

// ---------------------------------------------------------------------------
// Scanning
// ---------------------------------------------------------------------------

export interface MusicScanResult {
  seen: string[];
  changed: mdb.MusicFile[];
  /** Folders and files that couldn't be read this time. */
  unreadable?: string[];
}

const isUnder = underRoot;

/**
 * Songs to drop from the library: files no longer in a music folder, or not found in their folder.
 * Never songs in an offline folder or one that couldn't be read this time, and never all the songs
 * of a folder at once unless it's still the folder they were in (`heldRoots`): an empty mount point
 * or a different disk on the same letter isn't a clear-out. `ids` and `known` are which folder each
 * music folder is now and was; `force` is a full rescan the user asked for. `holds.before`: folders
 * held at an earlier scan (see `heldRoots`); `holds.now`, when given, gets the folders held this
 * time, with how many of their songs are missing.
 */
export function goneMusicPaths(
  indexed: string[],
  seen: Set<string>,
  dirs: string[],
  offline: string[],
  unreadable: string[] = [],
  force = false,
  ids: Map<string, FolderId> = new Map(),
  known: Map<string, string> = new Map(),
  holds: { before?: Map<string, number>; now?: Map<string, number> } = {},
): string[] {
  const unread = (p: string) => unreadable.some((u) => p === u || isUnder(p, u));
  const missing = indexed.filter((p) => {
    if (!dirs.some((d) => isUnder(p, d))) return true;
    if (offline.some((d) => isUnder(p, d))) return false;
    if (unread(p)) return false;
    return !seen.has(p);
  });
  const lost = (d: string) => missing.filter((p) => isUnder(p, d)).length;
  const held = heldRoots(
    dirs.filter((d) => !offline.includes(d)),
    // The songs this scan could judge, as `missing` is drawn from.
    (d) => indexed.filter((p) => isUnder(p, d) && !unread(p)).length,
    lost,
    ids,
    known,
    force,
    holds.before,
  );
  if (held.length) console.warn('[music] not removing songs from', held);
  for (const d of held) holds.now?.set(d, lost(d));
  return missing.filter((p) => !held.some((d) => isUnder(p, d)));
}

let scanning = false;
let lastArtCleanup = 0;

async function cleanMusicArt() {
  if (Date.now() - lastArtCleanup < 3600_000) return;
  await invoke('music_trim_art').catch((error) => console.warn('[music] cover cache', error));
  lastArtCleanup = Date.now();
}
/** A scan asked for while one ran (a folder was just added, say): run once that one finishes. */
type MusicScanOptions = { force?: boolean; quiet?: boolean; changedPaths?: string[] };
let queued: MusicScanOptions | null = null;

/** Bumped when matching changes, so existing libraries are regrouped on the next scan. */
const MATCH_VERSION = 2;
const MATCH_KEY = 'tf-music-match';
const readMatchVersion = () => {
  try {
    return Number(localStorage.getItem(MATCH_KEY)) || 1;
  } catch {
    return MATCH_VERSION;
  }
};
const writeMatchVersion = () => {
  try {
    localStorage.setItem(MATCH_KEY, String(MATCH_VERSION));
  } catch {
    /* private storage: matched again next time, which is harmless */
  }
};

/** Whether a music scan is running (for Settings). */
export const useMusicScan = create<{ running: boolean }>(() => ({ running: false }));

/** Reads new and changed songs in the music folders; runs alongside the video scan. */
export async function runMusicScan(opts: MusicScanOptions = {}) {
  if (scanning) {
    const changedPaths = queued
      ? queued.changedPaths && opts.changedPaths ? [...new Set([...queued.changedPaths, ...opts.changedPaths])] : undefined
      : opts.changedPaths;
    queued = { force: !!(queued?.force || opts.force), quiet: (queued?.quiet ?? true) && !!opts.quiet, changedPaths };
    return;
  }
  const { settings, toast } = useLibraryStore.getState();
  const dirs = settings.music_directories ?? [];
  let affected = rootsAffected(dirs, opts.changedPaths);
  if (opts.changedPaths && !affected.length) return;
  scanning = true;
  useMusicScan.setState({ running: true });
  try {
    const index = await mdb.musicFileIndex();
    if (!dirs.length && !index.size) return await cleanMusicArt();
    const rematch = !!index.size && readMatchVersion() < MATCH_VERSION;
    if (rematch) affected = dirs;
    const reachable = affected.length ? await checkLibraryPaths(affected, settings.network_shares) : [];
    const roots = affected.filter((_, i) => reachable[i]);
    const offline = dirs.filter((dir) => !roots.includes(dir));
    // Which folder each music folder is, to tell deleted songs from a swapped or unmounted disk.
    const [ids, knownFolder] = await Promise.all([folderIds(roots), knownFolders()]);
    const knownIds = knownFolder.ids;
    const known: Record<string, [number, number]> = {};
    const touched = new Set(opts.changedPaths);
    for (const [path, rec] of index) if (!touched.has(path)) known[path] = [rec.mtime, rec.size];
    const force = !!opts.force || rematch;
    const res = roots.length ? await invoke<MusicScanResult>('music_scan', { paths: roots, known, force }) : { seen: [], changed: [], unreadable: [] };
    // Songs moved or renamed since the last scan keep their row (and history) at the new path.
    const seen = new Set(res.seen);
    const scopedPaths = () => [...index.keys()].filter((path) => !opts.changedPaths || affected.some((dir) => isUnder(path, dir)));
    const vanished = goneMusicPaths(scopedPaths(), seen, dirs, offline, res.unreadable ?? [], !!opts.force, ids, knownIds, { before: knownFolder.held });
    const unchanged = res.seen.flatMap((path) => {
      const saved = index.get(path);
      return saved ? [{ file_path: path, mtime: saved.mtime, file_size: saved.size }] : [];
    });
    const candidates = new Map(unchanged.map((file) => [file.file_path, file]));
    for (const file of res.changed) candidates.set(file.file_path, file);
    const changed = new Set(res.changed.map(file => file.file_path));
    const identities = await observeFileIdentities([...candidates.values()], new Set(index.keys()), undefined, changed);
    // Checkpoint the original before writing the new fingerprint. An update in
    // place never passes an old row ID (or any profile's state) to a new song.
    if (identities.replaced.size) {
      await mdb.removeMusicPaths([...identities.replaced.keys()], true);
      for (const path of identities.replaced.keys()) index.delete(path);
      await recordFileIdentities(identities.replaced);
    }
    const moved = pairMoved(
      vanished.filter((p) => index.has(p)).map((p) => ({ ...identities.before.get(p), path: p, size: index.get(p)!.size })),
      res.changed.filter((f) => !index.has(f.file_path)).map((f) => ({ ...identities.current.get(f.file_path), path: f.file_path, size: f.file_size })),
    );
    if (moved.length) {
      await mdb.relinkMusicPaths(moved);
      for (const { from, to } of moved) {
        index.set(to, index.get(from)!);
        index.delete(from);
      }
    }
    const newFiles = res.changed.filter((f) => !index.has(f.file_path));
    const recoveredAt = Date.now();
    const deferred = await mdb.stageMissingMusic(newFiles.map((file) => ({
      ...file, fingerprint: identities.current.get(file.file_path)?.fingerprint,
    })), recoveredAt);
    const added = newFiles.length - deferred.size;
    const ready = res.changed.filter(({ file_path: path }) => !deferred.has(path) &&
      // Retry an unreadable replacement instead of updating the old row's
      // mtime, which would hide it from the next incremental scan.
      (!identities.before.get(path)?.fingerprint || identities.current.get(path)?.fingerprint));
    await mdb.upsertMusicFiles(ready, Date.now(), dirs);
    // Songs deleted before and now back get their plays, favourites and playlist places back.
    const restored = await mdb.restoreMissingMusic(seen, recoveredAt);
    if (roots.length && !offline.length) writeMatchVersion();
    const heldNow = new Map<string, number>();
    const gone = goneMusicPaths(scopedPaths(), seen, dirs, offline, res.unreadable ?? [], !!opts.force, ids, knownIds, { before: knownFolder.held, now: heldNow });
    // Deleted outside the app: what each profile had of them is kept, in case they come back.
    await mdb.removeMusicPaths(gone, true);
    await forgetFileIdentities([...gone, ...moved.map((move) => move.from)]);
    if (!gone.length && ready.length) await mdb.pruneMusic();
    await rememberFolderIds(roots, ids, (r) => res.seen.some((p) => isUnder(p, r)), Date.now(), heldNow).catch((e) => console.warn('[music] folder ids', e));
    if (ready.length || gone.length || restored) await loadMusicLibrary(true);
    // The one-off rematch after an update isn't news: only new and removed songs are reported then.
    const updated = rematch && !opts.force ? 0 : ready.length - added;
    if (!opts.quiet && (added || gone.length || updated)) {
      toast(`Music: ${[`${added} song${added === 1 ? '' : 's'} added`, updated ? `${updated} updated` : '', gone.length ? `${gone.length} removed` : ''].filter(Boolean).join(' · ')}`, 'success');
    }
    if (offline.length && !opts.quiet) toast(`Offline music folder skipped: ${offline.join(', ')}`, 'error');
    await cleanMusicArt();
  } catch (e) {
    console.error('[music] scan failed', e);
    if (!opts.quiet) toast(`Music scan failed: ${String(e)}`, 'error');
  } finally {
    scanning = false;
    useMusicScan.setState({ running: false });
    const next = queued;
    queued = null;
    if (next) void runMusicScan(next);
  }
}

/**
 * Whether a library song's file was deleted: its music folder is there but the file isn't. (One in
 * an offline folder isn't: it's still there, just not reachable now.) The next scan drops it from
 * the library; this tells right away.
 */
export async function songFileGone(trackId: number): Promise<boolean> {
  const row = await mdb.musicTrackFile(trackId);
  if (!row) return true;
  const root = (useLibraryStore.getState().settings.music_directories ?? []).find((d) => isUnder(row.file_path, d));
  const [file, folder] = await checkLibraryPaths(root ? [row.file_path, root] : [row.file_path], useLibraryStore.getState().settings.network_shares);
  return !file && (root ? !!folder : true);
}
