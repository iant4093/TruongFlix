import type { Profile } from '../types/media';
import { ApiError, rateLimit, type Caller } from './remotecontrol';
import * as mdb from './musicdb';
import { lyricsFor, registerMusicStream, storeCover, StreamRing } from './music';
import { fromBase64 } from '../music/api';
import { releaseStream, streamUrl } from './streaming';
import { invoke } from '@tauri-apps/api/core';

/**
 * `/api/music/…` for the browser app. The profile has already been checked (and unlocked when it
 * has a PIN) by `remoteapi.route`; plays, favourites, playlists and pins are that profile's own.
 */

/** Each signed-in browser keeps its current and preloaded song streams; older ones are released. */
const rings = new Map<string, Map<number, StreamRing>>();

export function endMusicSession(session: string) {
  for (const ring of rings.get(session)?.values() ?? []) ring.clear();
  rings.delete(session);
}

export function revokeMusicProfile(profile: number) {
  for (const [session, profiles] of rings) {
    profiles.get(profile)?.clear();
    profiles.delete(profile);
    if (!profiles.size) rings.delete(session);
  }
}

const id = (v: unknown) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw new ApiError(400, 'Bad request');
  return n;
};

const notFound = (e: unknown): never => {
  if (e instanceof mdb.PlaylistNotFound) throw new ApiError(404, 'Playlist not found');
  if (e instanceof mdb.PlaylistFull) throw new ApiError(400, e.message);
  if (e instanceof mdb.PlaylistChanged) throw new ApiError(409, e.message);
  throw e;
};

const CODECS = new Set(['mp3', 'flac', 'aac', 'alac', 'vorbis', 'opus', 'wav']);

export async function musicRoute(caller: Caller, profile: Profile, method: string, path: string, query: Record<string, string>, body: Record<string, unknown>): Promise<unknown> {
  const grant = () => invoke<string>('music_private_cover_grant', { session: caller.session, profile: profile.id, key: query.key ?? body.key ?? null });
  if (method === 'GET' && path === '/music/library') {
    rateLimit(caller, 'music-library', 30, 60_000);
    const library = await mdb.loadMusic(profile.id);
    if (!library.playlists.some((playlist) => playlist.cover)) return library;
    const token = await grant();
    return { ...library, playlists: library.playlists.map((playlist) => playlist.cover
      ? { ...playlist, cover: `private/${token}/${playlist.cover}` } : playlist) };
  }
  if (method === 'GET' && path === '/music/private-cover-check') {
    if (!(await mdb.ownsPlaylistCover(profile.id, String(query.name ?? '')))) throw new ApiError(404, 'Playlist cover not found');
    return { ok: true };
  }
  if (method === 'GET' && path === '/music/lyrics') {
    rateLimit(caller, 'music-lyrics', 60, 60_000);
    return (await lyricsFor(id(query.id), undefined, query.refresh === '1')) ?? null;
  }
  if (method !== 'POST') throw new ApiError(404, 'Unknown endpoint');
  switch (path) {
    case '/music/stream': {
      rateLimit(caller, 'music-stream', 60, 60_000);
      const codecs = Array.isArray(body.codecs) ? body.codecs.map(String).filter((c) => CODECS.has(c)) : [];
      const profiles = rings.get(caller.session) ?? new Map<number, StreamRing>();
      rings.set(caller.session, profiles);
      const ring = profiles.get(profile.id) ?? new StreamRing();
      profiles.set(profile.id, ring);
      const reg = await registerMusicStream(id(body.id), codecs, caller.session);
      if (!reg) throw new ApiError(404, 'Not found');
      const current = () => rings.get(caller.session)?.get(profile.id) === ring;
      try {
        if (!current()) throw new ApiError(403, 'This profile’s permissions changed. Open it again.');
        ring.add(reg.token, Array.isArray(body.keep) ? body.keep.slice(0, 4).map(String) : []);
        const url = await streamUrl(reg.token, 0);
        if (!current()) throw new ApiError(403, 'This profile’s permissions changed. Open it again.');
        return { url: url.path, transcoded: reg.transcoded };
      } catch (e) {
        releaseStream(reg.token);
        throw e;
      }
    }
    case '/music/played':
      rateLimit(caller, 'music-played', 30, 60_000);
      if (!(await mdb.recordPlay(profile.id, id(body.id)))) throw new ApiError(404, 'Not found');
      return { ok: true };
    case '/music/listened':
      rateLimit(caller, 'music-listened', 60, 60_000);
      // A report that matches no recent play is ignored (the play still counts, as its song's length).
      await mdb.setPlaySeconds(profile.id, id(body.id), Number(body.seconds));
      return { ok: true };
    case '/music/favourite':
      if (!(await mdb.setFavourite(profile.id, id(body.id), !!body.value))) throw new ApiError(404, 'Not found');
      return { ok: true };
    case '/music/playlists/create':
      rateLimit(caller, 'music-playlist', 30, 60_000);
      return mdb.createPlaylist(profile.id, body.name, body.trackIds).catch(notFound);
    case '/music/playlists/rename':
      await mdb.renamePlaylist(profile.id, id(body.id), body.name).catch(notFound);
      return { ok: true };
    case '/music/playlists/delete':
      await mdb.deletePlaylist(profile.id, id(body.id)).catch(notFound);
      return { ok: true };
    case '/music/playlists/tracks':
      return { trackIds: await mdb.setPlaylistTracks(profile.id, id(body.id), body.trackIds, undefined, body.expected ?? null).catch(notFound) };
    case '/music/playlists/add':
      return { trackIds: await mdb.addToPlaylist(profile.id, id(body.id), body.trackIds).catch(notFound) };
    case '/music/playlists/description':
      return { description: await mdb.setPlaylistDescription(profile.id, id(body.id), body.description).catch(notFound) };
    case '/music/playlists/cover': {
      rateLimit(caller, 'music-cover', 20, 60_000);
      const playlist = id(body.id);
      if (body.image != null && typeof body.image !== 'string') throw new ApiError(400, 'Bad request');
      let art: string | null = null;
      if (typeof body.image === 'string') {
        let bytes: Uint8Array;
        try {
          bytes = fromBase64(body.image);
        } catch {
          throw new ApiError(400, 'Bad request');
        }
        // Checked before the picture is kept, so another profile's playlist gets no file saved.
        if (!(await mdb.hasPlaylist(profile.id, playlist))) throw new ApiError(404, 'Playlist not found');
        art = await storeCover(bytes).catch((e) => {
          throw new ApiError(400, e instanceof Error ? e.message : String(e));
        });
      }
      const result = await mdb.setPlaylistCover(profile.id, playlist, art).catch(notFound);
      return result.cover ? { ...result, cover: `private/${await grant()}/${result.cover}` } : result;
    }
    case '/music/pin':
      rateLimit(caller, 'music-pin', 60, 60_000);
      if (!mdb.isPinKind(body.kind)) throw new ApiError(400, 'Bad request');
      if (!(await mdb.setPinned(profile.id, body.kind, id(body.id), !!body.value))) throw new ApiError(404, 'Not found');
      return { ok: true };
  }
  throw new ApiError(404, 'Unknown endpoint');
}
