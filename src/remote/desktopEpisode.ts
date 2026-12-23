import { ApiError } from '../lib/apiError';
import { previewTime } from '../lib/clientVideo';
import { api, qs } from './api';
import { episodeInfo, fields, previewImage, sourceQuality } from './episodeData';
import type { RemoteLibrary, RemotePlayable, RemoteStream } from './types';

type Episodes = { allowed: boolean; queued: () => boolean; updateNext: () => void; open?: (key: string) => void };
const offered = new WeakMap<RemoteStream, string[]>();

// The server page can display its own artwork. Only a small thumbnail goes
// to the shell, never a remote-controlled resource address or profile key.
async function thumbnail(src: string | null): Promise<string | null> {
  if (!src || !/^(?:\/art\/|https:\/\/image\.tmdb\.org\/t\/p\/(?:w\d+|original)\/)[\w.-]{1,180}$/.test(src)) return null;
  const image = new Image();
  image.crossOrigin = 'anonymous';
  image.src = src.replace('/t/p/w1280/', '/t/p/w300/');
  const timeout = window.setTimeout(() => image.removeAttribute('src'), 2000);
  try {
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = 256;
    canvas.height = 144;
    canvas.getContext('2d')?.drawImage(image, 0, 0, 256, 144);
    const jpeg = canvas.toDataURL('image/jpeg', 0.72);
    return jpeg.length <= 29000 ? jpeg : null;
  } catch { return null; }
  finally { window.clearTimeout(timeout); }
}

/** This runs inside the signed-in viewer. Stream grants and real queue
 * targets remain here, including when a new episode is prepared late. */
export async function desktopEpisode(
  auth: { profile: number; key?: string },
  target: RemotePlayable,
  stream: RemoteStream,
  operation: string,
  input: unknown,
  options: Episodes,
  signal?: AbortSignal,
) {
  const args = fields(input) ? input : {};
  const token = stream.token;
  const body = { ...auth, token };
  const current = () => !signal?.aborted && stream.token === token;
  if (!current()) throw new ApiError(409, 'Playback changed.');
  if (operation === 'episodePreview' && stream.previews) {
    const time = previewTime(args.time, stream.duration);
    if (time === null) throw new ApiError(400, 'Invalid preview time.');
    const result = await api<{ jpeg: string }>('/play/preview', { body: { ...body, time }, signal, timeout: 10000 });
    return { jpeg: previewImage({ jpeg: 'data:image/jpeg;base64,' + result.jpeg }) };
  }
  if (operation === 'episodePicks' && !stream.next && options.open) {
    const library = await api<RemoteLibrary>('/library' + qs(auth), { signal });
    const item = library.all.find(i => i.title === stream.title && i.kind === (target.type === 'movie' ? 'movie' : 'tv'));
    if (!item || !Array.isArray(item.genres)) return [];
    const recommendations = library.all.filter(i => i.key !== item.key && typeof i.key === 'string' &&
      typeof i.title === 'string' && Array.isArray(i.genres) && i.genres.some(g => item.genres.includes(g))).slice(0, 3);
    if (!current()) return [];
    offered.set(stream, recommendations.map(i => i.key));
    return Promise.all(recommendations.map(async (i, n) => ({
      index: String(n), title: i.title.slice(0, 160), art: await thumbnail(i.backdrop),
    })));
  }
  if (operation === 'episodeOpen' && !stream.next && options.open && typeof args.index === 'string' && /^[0-2]$/.test(args.index)) {
    const key = offered.get(stream)?.[Number(args.index)];
    if (key) {
      offered.delete(stream);
      options.open(key);
      return { ok: true };
    }
  }
  if (target.type === 'episode' && !target.extra) {
    if (operation === 'episodeKeep' && stream.keepEpisodes) {
      const reply = await api<{ ok: boolean }>('/play/keep', { body, signal });
      if (reply?.ok !== true) throw new ApiError(400, 'Could not keep these episodes.');
      return { ok: true };
    }
    if (operation === 'episodeNext' && options.allowed && !options.queued()) {
      const quality = args.quality ?? target.sourceQuality;
      if (quality != null && !sourceQuality(quality)) throw new ApiError(400, 'Invalid episode quality.');
      const info = episodeInfo(await api('/play/next', { body: { ...body, quality }, signal, timeout: 170000 }));
      if (!current() || options.queued()) return {};
      if (info.ready && info.ready.id !== target.id) {
        stream.next = { type: 'episode', ...info.ready, resume: -1 };
        options.updateNext();
      } else if (info.ready) return {};
      return info;
    }
  }
  throw new ApiError(403, 'Unavailable for this playback session.');
}
