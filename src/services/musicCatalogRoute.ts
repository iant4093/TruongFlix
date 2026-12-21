import type { Profile } from '../types/media';
import { canDownload } from '../lib/downloadAccess';
import { useLibraryStore } from '../store/useLibraryStore';
import { ApiError, rateLimit, type Caller } from './remotecontrol';
import * as catalog from './musicCatalog';
import { cancelAlbumJob, downloadAlbum, downloadFolder, downloadTrack, isActive, useMusicDownloads, type AlbumJob } from './musicDownloads';

const starts = new Map<string, { profile: number; session: string }>();
export function revokeMusicStarts({ profile, session }: { profile?: number; session?: string }) {
  for (const [key, owner] of starts)
    if (owner.profile === profile || owner.session === session) starts.delete(key);
}

// Keep paths, peer names, account details and provider messages on the host.
function summary(job: AlbumJob) {
  const { id, releaseId, kind, album, artist, state, bytes, total, filesDone, filesTotal } = job;
  return { id, releaseId, kind, album, artist, state, bytes, total, filesDone, filesTotal };
}
export type MusicTransfer = ReturnType<typeof summary>;

function storeId(input: unknown) {
  if (typeof input !== 'string' || !/^[1-9]\d{0,15}$/.test(input)) throw new ApiError(400, 'Invalid music selection');
  return input;
}
function term(input: unknown) {
  if (typeof input !== 'string' || !input.trim() || input.length > 150) throw new ApiError(400, 'Invalid search');
  return input.trim();
}

export async function musicCatalogRoute(caller: Caller, authorize: () => Profile, method: string, path: string, input: Record<string, unknown>) {
  const profile = authorize();
  if (profile.maturity !== 'all') throw new ApiError(403, 'Music discovery is unavailable for this profile.');
  if (path === '/music/catalog' && method === 'GET') {
    rateLimit(caller, 'music-catalog', 80, 60000);
    switch (input.view) {
      case 'songs': return catalog.topSongs();
      case 'albums': return catalog.topAlbums();
      case 'pool': return catalog.chartPool();
      case 'more': {
        const source = term(input.q);
        if (!catalog.validMusicSource(source)) throw new ApiError(400, 'Invalid music source');
        return catalog.moreMusic(source);
      }
      case 'search-more': return catalog.searchMusic(term(input.q), true);
      case 'search': return catalog.searchMusic(term(input.q));
      case 'artist': return catalog.artistDetail({ id: storeId(input.id), name: term(input.q) });
      case 'photo': return catalog.artistPhoto(storeId(input.id));
      case 'artist-albums': return catalog.albumsByName(term(input.q));
      case 'album': return catalog.albumDetail(storeId(input.id));
      default: throw new ApiError(400, 'Unknown music page');
    }
  }
  const settings = useLibraryStore.getState().settings;
  const jobs = Object.values(useMusicDownloads.getState().jobs).filter(j => j.requestedBy === profile.id && !j.group && j.kind !== 'folder');
  if (path === '/music/downloads' && method === 'GET') {
    rateLimit(caller, 'music-downloads', 60, 60000);
    return {
      allowed: canDownload(profile, 'music'), enabled: settings.remote_downloads, configured: !!downloadFolder(),
      quality: settings.soulseek_quality, country: catalog.chartCountry(), jobs: jobs.map(summary),
    };
  }
  if (method !== 'POST') throw new ApiError(405, 'Method not allowed');
  rateLimit(caller, 'music-start', 20, 60000);
  if (path === '/music/cancel') {
    const own = jobs.find(j => j.id === input.id && isActive(j));
    if (!own) throw new ApiError(404, 'Download not found');
    await cancelAlbumJob(own.id);
    return { ok: true };
  }
  if (path !== '/music/download') throw new ApiError(404, 'Unknown action');
  const authorizeStart = () => {
    const current = authorize();
    if (current.id !== profile.id || !canDownload(current, 'music') || !useLibraryStore.getState().settings.remote_downloads)
      throw new ApiError(403, 'Music downloads are off for this profile or server.');
    return current.id;
  };
  authorizeStart();
  if (!downloadFolder()) throw new ApiError(409, 'Add a music folder on the server first.');
  const id = storeId(input.id);
  const track = input.track == null ? null : storeId(input.track);
  const quality = input.quality ?? settings.soulseek_quality;
  if (quality !== 'lossless' && quality !== 'mp3' && quality !== 'any') throw new ApiError(400, 'Invalid quality');
  const key = [profile.id, id, track].join('/');
  if (starts.has(key)) throw new ApiError(409, 'This download is already starting.');
  const owner = { profile: profile.id, session: caller.session };
  starts.set(key, owner);
  const check = () => {
    if (starts.get(key) !== owner) throw new ApiError(403, 'Profile changed.');
    return authorizeStart();
  };
  try {
    // Only accept store identifiers. Never take filenames or track metadata from a browser.
    const release = await catalog.albumDetail(id);
    check();
    if (release.id !== 'itunes:' + id) throw new ApiError(409, 'This edition is no longer available.');
    if (!track) return summary(await downloadAlbum(release, quality, undefined, check));
    const song = release.tracks.find(t => t.id === track);
    if (!song) throw new ApiError(404, 'This song is no longer on this album.');
    return summary(await downloadTrack(release, song, quality, check));
  } catch (e) {
    if (e instanceof ApiError) throw e;
    throw new ApiError(409, 'Couldn’t start the download. Check Music downloads on the server.');
  } finally {
    if (starts.get(key) === owner) starts.delete(key);
  }
}
