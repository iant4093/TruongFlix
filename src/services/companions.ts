import { invoke } from '@tauri-apps/api/core';
import type { Edits, Art } from '../lib/library';
import { videoPlan } from './streaming';
import { useLibraryStore } from '../store/useLibraryStore';
import type { MovieRow, EpisodeRow } from '../types/media';

type Companion = { id: string; path: string; optimized: boolean; label: string };
export const companions = (source: string) => invoke<Companion[]>('companions', { source });
export async function companion(source: string, id: string) {
  const result = (await companions(source)).find((f) => f.id === id);
  if (!result) throw Error('This version is no longer available.');
  return result;
}
let optimizing = '';
export function currentOptimization() {
  return optimizing;
}
export function optimize(row: MovieRow | EpisodeRow, height: 480 | 720) {
  if (optimizing) throw Error('Another conversion is in progress.');
  optimizing = row.title;
  const store = useLibraryStore.getState;
  void videoPlan(row, 'download', { quality: { res: height === 480 ? '480' : '720', level: 'low' }, formats: [] })
    .then(({ options }) => invoke('optimize_video', { source: row.file_path, height, options }))
    .then(() => store().toast('Optimized video ready', 'success'))
    .catch(() => store().toast('Could not optimize video. Check available disk space and encoder support.', 'error'))
    .finally(() => {
      optimizing = '';
    });
}
export function parseNfo(text: string): Edits {
  if (/<!DOCTYPE/i.test(text)) throw Error('Unsupported NFO format.');
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  if (!['movie', 'tvshow', 'episodedetails'].includes(doc.documentElement.tagName))
    throw Error('Expected a movie or TV show NFO file.');
  const values = (tag: string) =>
    Array.from(doc.documentElement.children)
      .filter((c) => c.tagName === tag)
      .map((c) => c.textContent?.trim() ?? '')
      .filter(Boolean);
  const out: Edits = {};
  for (const [tag, key] of [
    ['title', 'title'],
    ['sorttitle', 'sortTitle'],
    ['plot', 'overview'],
    ['edition', 'edition'],
  ] as const) {
    const v = values(tag)[0];
    if (v) out[key] = v.slice(0, key === 'overview' ? 12000 : 300);
  }
  const year = Number(values('year')[0]);
  if (Number.isInteger(year) && year >= 1800 && year < 3000) out.year = year;
  if (values('genre').length) out.genres = values('genre');
  if (values('tag').length) out.tags = values('tag');
  return out;
}
export async function localMetadata(source: string, series: boolean) {
  const local = await invoke<Art & { nfo?: string }>('local_metadata', { source, series });
  const edits = local.nfo ? parseNfo(local.nfo) : {};
  const art: Art = {};
  if (local.poster) art.poster = local.poster;
  if (local.backdrop) art.backdrop = local.backdrop;
  if (!Object.keys(edits).length && !Object.keys(art).length)
    throw Error('No local NFO, poster or fanart found next to this video.');
  return { edits, art };
}
