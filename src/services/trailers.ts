import { invoke } from '@tauri-apps/api/core';
import type { MediaItem } from '../types/media';
import { getTrailerCandidates } from './tmdb';

export interface TrailerSource {
  videoUrl: string;
  audioUrl: string | null;
  videoCodec: string | null;
  audioCodec: string | null;
  width: number;
  height: number;
}
const pending = new Map<string, Promise<TrailerSource>>();
export type TrailerTitle = Pick<MediaItem, 'kind' | 'tmdbId' | 'trailerKey'>;

/** Native resolution is cached for 30 minutes; only loopback media URLs reach the page. */
export function resolveTrailer(item: TrailerTitle, refresh = false, progressive = false): Promise<TrailerSource> {
  const key = `${item.kind}/${item.tmdbId}/${item.trailerKey}/${refresh}/${progressive}`;
  const existing = pending.get(key);
  if (existing) return existing;
  const resolve = async () => {
    const load = (key: string) => invoke<TrailerSource>('trailer_resolve', { key, refresh, progressive });
    try {
      if (item.trailerKey) return await load(item.trailerKey);
    } catch { /* Try another official trailer when the stored video was removed or restricted. */ }
    if (item.tmdbId != null) {
      const candidates = await getTrailerCandidates(item.kind, item.tmdbId);
      for (const candidate of candidates.filter((key) => key !== item.trailerKey).slice(0, 2)) {
        try { return await load(candidate); } catch { /* bounded alternative search */ }
      }
    }
    throw new Error('No available trailer was found.');
  };
  const promise = resolve().finally(() => pending.delete(key));
  pending.set(key, promise);
  return promise;
}

// The featured row rotates back to the same few titles. A missing or offline
// trailer shouldn't spawn another resolver on every rotation. A viewer pressing
// Play uses resolveTrailer directly, and Retry always bypasses the delay.
const unavailable = new Map<string, number>();
export async function resolvePreview(item: TrailerTitle, refresh = false, progressive = false): Promise<TrailerSource> {
  const id = `${item.kind}/${item.tmdbId}/${item.trailerKey}`;
  if (!refresh && (unavailable.get(id) ?? 0) > Date.now()) throw new Error('No available trailer was found.');
  try {
    const source = await resolveTrailer(item, refresh, progressive);
    unavailable.delete(id);
    return source;
  } catch (error) {
    unavailable.delete(id);
    if (unavailable.size >= 64) unavailable.delete(unavailable.keys().next().value!);
    unavailable.set(id, Date.now() + 10 * 60_000);
    throw error;
  }
}
