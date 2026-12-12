import { create } from 'zustand';
import { setMusicLibrary, useMusicPlayer } from './player';
import type { MusicPin, MusicPinKind, MusicPlaylist } from './types';

/** Library loading and playlist edits (applied locally right away, then saved). */

const api = () => {
  const a = useMusicPlayer.getState().api;
  if (!a) throw new Error('Music isn’t ready');
  return a;
};

let loading: Promise<void> | null = null;

export const useMusicLoad = create<{ error: string | null; loaded: boolean }>(() => ({ error: null, loaded: false }));

export function loadMusicLibrary(force = false): Promise<void> {
  if (loading && !force) return loading;
  if (!useMusicPlayer.getState().api || (!force && useMusicPlayer.getState().library)) return Promise.resolve();
  const host = api();
  const request = host.library()
    .then((lib) => {
      if (loading !== request || useMusicPlayer.getState().api !== host) return;
      setMusicLibrary(lib);
      useMusicLoad.setState({ error: null, loaded: true });
    })
    .catch((e) => {
      if (loading === request) useMusicLoad.setState({ error: e instanceof Error ? e.message : String(e) });
    })
    .finally(() => {
      if (loading === request) loading = null;
    });
  loading = request;
  return request;
}

export function resetMusicLibrary(): boolean {
  const wasOpen = !!loading || !!useMusicPlayer.getState().library;
  loading = null;
  useMusicPlayer.setState({ library: null, byId: new Map() });
  useMusicLoad.setState({ error: null, loaded: false });
  return wasOpen;
}

function setPlaylists(update: (list: MusicPlaylist[]) => MusicPlaylist[]) {
  const lib = useMusicPlayer.getState().library;
  if (!lib) return;
  useMusicPlayer.setState({ library: { ...lib, playlists: update(lib.playlists) } });
}

const touch = (p: MusicPlaylist, patch: Partial<MusicPlaylist>): MusicPlaylist => ({ ...p, ...patch, updatedAt: Date.now() });

export async function createPlaylist(name: string, trackIds: number[] = []) {
  const host = api();
  const created = await host.createPlaylist(name.trim() || 'New Playlist', trackIds);
  if (useMusicPlayer.getState().api !== host) return null;
  setPlaylists((list) => [created, ...list.filter((p) => p.id !== created.id)]);
  return created;
}

export async function renamePlaylist(id: number, name: string) {
  setPlaylists((list) => list.map((p) => (p.id === id ? touch(p, { name }) : p)));
  await api().renamePlaylist(id, name);
}

/** Sets the description shown under the name ('' takes it off); put back if saving fails. */
export async function setPlaylistDescription(id: number, description: string) {
  const host = api();
  const before = useMusicPlayer.getState().library?.playlists.find((p) => p.id === id);
  setPlaylists((list) => list.map((p) => (p.id === id ? touch(p, { description: description.replace(/\s+/g, ' ').trim() }) : p)));
  try {
    const kept = await host.setPlaylistDescription(id, description);
    if (useMusicPlayer.getState().api === host) setPlaylists((list) => list.map((p) => (p.id === id ? { ...p, description: kept } : p)));
  } catch (e) {
    if (before && useMusicPlayer.getState().api === host) setPlaylists((list) => list.map((p) => (p.id === id ? { ...p, description: before.description ?? '' } : p)));
    throw e;
  }
}

/**
 * Sets the cover to a picture the user picked (its bytes), or `null` to take theirs off: the
 * playlist then shows the artwork it was imported with, or the mosaic of its songs' covers.
 */
export async function setPlaylistCover(id: number, image: Uint8Array | null) {
  const host = api();
  const look = await host.setPlaylistCover(id, image);
  if (useMusicPlayer.getState().api === host) setPlaylists((list) => list.map((p) => (p.id === id ? touch(p, look) : p)));
}

/**
 * Keeps the artwork of the playlist an import came from (desktop only: imports run there). A
 * cover the user picked stays shown.
 */
export async function importPlaylistCover(id: number, url: string | null | undefined) {
  const a = useMusicPlayer.getState().api;
  if (!url || !a?.importPlaylistCover) return;
  const look = await a.importPlaylistCover(id, url);
  if (look && useMusicPlayer.getState().api === a) setPlaylists((list) => list.map((p) => (p.id === id ? { ...p, ...look } : p)));
}

export async function deletePlaylist(id: number) {
  setPlaylists((list) => list.filter((p) => p.id !== id));
  setPins((pins) => pins.filter((p) => !(p.kind === 'playlist' && p.id === id)));
  await api().deletePlaylist(id);
}

export async function setPlaylistTracks(id: number, trackIds: number[], expected: number[]) {
  const source = api();
  setPlaylists((list) => list.map((p) => (p.id === id ? touch(p, { trackIds }) : p)).sort((a, b) => b.updatedAt - a.updatedAt));
  try {
    await source.setPlaylistTracks(id, trackIds, expected);
  } catch (error) {
    if (useMusicPlayer.getState().api === source) await loadMusicLibrary(true).catch(() => {});
    throw error;
  }
}

export async function addToPlaylist(id: number, trackIds: number[]) {
  const host = api();
  const before = useMusicPlayer.getState().library?.playlists.find((p) => p.id === id)?.trackIds;
  await host.addToPlaylist(id, trackIds);
  if (useMusicPlayer.getState().api !== host) return;
  // A library refresh or a second edit may already include this addition.
  if (useMusicPlayer.getState().library?.playlists.find((p) => p.id === id)?.trackIds !== before) {
    await loadMusicLibrary(true);
    return;
  }
  setPlaylists((list) => list.map((p) => (p.id === id ? touch(p, { trackIds: [...p.trackIds, ...trackIds] }) : p)).sort((a, b) => b.updatedAt - a.updatedAt));
}

function setPins(update: (pins: MusicPin[]) => MusicPin[]) {
  const lib = useMusicPlayer.getState().library;
  if (!lib) return;
  useMusicPlayer.setState({ library: { ...lib, pins: update(lib.pins ?? []) } });
}

/** Pins (added at the end of the Pinned row) or unpins an album or playlist; undone if saving fails. */
export async function setPinned(kind: MusicPinKind, id: number, value: boolean) {
  const host = api();
  const before = useMusicPlayer.getState().library?.pins ?? [];
  const others = (pins: MusicPin[]) => pins.filter((p) => !(p.kind === kind && p.id === id));
  setPins((pins) => (value ? (pins.some((p) => p.kind === kind && p.id === id) ? pins : [...pins, { kind, id }]) : others(pins)));
  try {
    await host.setPinned(kind, id, value);
  } catch (e) {
    const had = before.some((p) => p.kind === kind && p.id === id);
    if (useMusicPlayer.getState().api === host) setPins((pins) => (had ? (pins.some((p) => p.kind === kind && p.id === id) ? pins : before) : others(pins)));
    throw e;
  }
}

export function moveInList<T>(list: T[], from: number, to: number): T[] {
  if (from === to || from < 0 || to < 0 || from >= list.length || to >= list.length) return list;
  const out = [...list];
  const [x] = out.splice(from, 1);
  out.splice(to, 0, x);
  return out;
}
