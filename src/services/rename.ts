import { invoke } from '@tauri-apps/api/core';
import { useLibraryStore } from '../store/useLibraryStore';
import type { FileMove } from '../types/media';
import * as db from './db';
import { mediaPathKey } from './mediaUse';
import { claimLibraryMove, rootFor } from './files';

export interface RenamePlanItem {
  from: string;
  to: string;
  kind: 'movie' | 'episode';
  /** Title shown in the preview, e.g. "Severance · S01E03". */
  label: string;
  itemKey: string;
}

const sep = (path: string) => (path.includes('\\') && !path.includes('/') ? '\\' : '/');

/** File/folder-safe name: no reserved characters, no trailing dots or spaces (Windows). */
export function safeName(name: string): string {
  return name
    .replace(/:\s*/g, ' - ')
    .replace(/[<>"/\\|?*\u0000-\u001f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/, '');
}

const pad = (n: number) => String(n).padStart(2, '0');
const extOf = (path: string) => path.match(/\.[^./\\]+$/)?.[0] ?? '';
const qualityTag = (resolution: string | null) => (resolution === '4K' ? '2160p' : resolution === 'HD' ? '1080p' : resolution ?? 'version');

/**
 * Plex-style plan for every matched title (optionally only `onlyKey`):
 *   Movies:   <root>/Movie (Year)/Movie (Year).ext   (" - 2160p" suffix when several versions exist)
 *   Episodes: <root>/Show/Season 01/Show - S01E03.ext
 * Files never leave their media folder. Already-correct files are skipped.
 */
export function planRenames(onlyKey?: string): { plan: RenamePlanItem[]; skipped: string[] } {
  const { movies, series, episodes, settings, allItems, torrents } = useLibraryStore.getState();
  const roots = settings.media_directories;
  const plan: RenamePlanItem[] = [];
  const skipped: string[] = [];
  const taken = new Set<string>();
  // Files a torrent is still downloading or seeding stay as they are: renaming them under the
  // torrent lost their library entry and history (it re-created them at the old names).
  const busy = new Set(torrents.filter((t) => t.inSession && !t.seedingStopped).flatMap((t) => t.filePaths.map(mediaPathKey)));

  const add = (item: RenamePlanItem) => {
    if (item.from === item.to) return;
    if (busy.has(mediaPathKey(item.from))) {
      skipped.push(`${item.label}: still downloading or seeding (stop seeding to rename it)`);
      return;
    }
    const key = mediaPathKey(item.to);
    if (taken.has(key)) {
      skipped.push(`${item.label}: another file would get the same name`);
      return;
    }
    taken.add(key);
    plan.push(item);
  };

  const movieKeys = new Map<number, string>();
  for (const item of allItems) {
    if (item.kind === 'movie') for (const version of item.versions) movieKeys.set(version.id, item.key);
  }
  const shows = new Map(series.map((show) => [show.id, show]));
  const counts = new Map<number, number>();
  for (const m of movies) if (m.tmdb_id) counts.set(m.tmdb_id, (counts.get(m.tmdb_id) ?? 0) + 1);

  for (const m of movies) {
    const itemKey = movieKeys.get(m.id);
    if (!itemKey || (onlyKey && itemKey !== onlyKey)) continue;
    if (!m.tmdb_id) {
      if (onlyKey) skipped.push(`${m.title}: not matched with TMDB`);
      continue;
    }
    const root = rootFor(m.file_path, roots);
    if (!root) continue;
    const s = sep(m.file_path);
    const base = safeName(m.year ? `${m.title} (${m.year})` : m.title);
    const suffix = (counts.get(m.tmdb_id) ?? 0) > 1 ? ` - ${qualityTag(m.resolution)}` : '';
    add({ from: m.file_path, to: [root, base, `${base}${suffix}${extOf(m.file_path)}`].join(s), kind: 'movie', label: base + suffix, itemKey });
  }

  for (const e of episodes) {
    const show = shows.get(e.series_id);
    if (!show || (onlyKey && onlyKey !== `tv-${show.id}`)) continue;
    if (show.tmdb_id <= 0) {
      if (onlyKey) skipped.push(`${show.title}: not matched with TMDB`);
      continue;
    }
    const root = rootFor(e.file_path, roots);
    if (!root) continue;
    const s = sep(e.file_path);
    const showName = safeName(show.title);
    const code = `S${pad(e.season_number)}E${pad(e.episode_number)}`;
    add({
      from: e.file_path,
      to: [root, showName, `Season ${pad(e.season_number)}`, `${showName} - ${code}${extOf(e.file_path)}`].join(s),
      kind: 'episode',
      label: `${show.title} · ${code}`,
      itemKey: `tv-${show.id}`,
    });
  }
  return { plan, skipped };
}

interface MoveResult {
  applied: FileMove[];
  errors: string[];
  stamps?: Record<string, string>;
}

/** Renames files (with their subtitles/artwork), updates the library and records an undo batch. */
export async function applyRenames(plan: RenamePlanItem[], label: string) {
  const store = useLibraryStore.getState();
  const roots = store.settings.media_directories;
  const release = claimLibraryMove(plan.map((move) => move.from));
  if (!release) throw new Error('Stop playback or downloads using the selected files before renaming them.');
  try {
    const res = await invoke<MoveResult>('apply_moves', { moves: plan.map(({ from, to }) => ({ from, to })), withSidecars: true, roots });
    if (res.applied.length) {
      // The undo record first: the files have already moved, so it must exist even if updating the
      // library fails (database busy).
      await db.saveRenameBatch(label, res.applied.map((move) => ({ ...move, stamp: res.stamps?.[move.to] })), roots);
      await db.updateFilePaths(res.applied);
    }
    await store.reload();
    const destinations = new Set(plan.map((move) => move.to));
    return { renamed: res.applied.filter((m) => destinations.has(m.to)).length, errors: res.errors };
  } finally {
    release();
  }
}

/** Moves every file of a rename batch back to where it was. */
export async function undoRename(batch: db.RenameBatch) {
  const applied = JSON.parse(batch.moves) as (FileMove & { stamp?: string })[];
  const roots = JSON.parse(batch.roots) as string[];
  const reverse = [...applied].reverse().map((m) => ({ from: m.to, to: m.from }));
  const release = claimLibraryMove(reverse.map((move) => move.from));
  if (!release) throw new Error('Stop playback or downloads using the selected files before renaming them.');
  try {
    const expected = Object.fromEntries(applied.flatMap((move) => move.stamp ? [[move.to, move.stamp]] : []));
    const res = await invoke<MoveResult>('apply_moves', { moves: reverse, withSidecars: false, roots, expected });
    if (res.applied.length) await db.updateFilePaths(res.applied);
    // Files that couldn't be moved back (an offline share, a file in use) keep an undo record, so
    // their original names aren't lost: the batch is only finished once everything is back.
    const back = new Set(res.applied.map((m) => `${m.from}\n${m.to}`));
    const left = applied.filter((m) => !back.has(`${m.to}\n${m.from}`));
    if (!left.length) await db.markRenameUndone(batch.id);
    else if (res.applied.length) {
      await db.saveRenameBatch(batch.label ?? 'Rename', left, roots);
      await db.markRenameUndone(batch.id);
    }
    await useLibraryStore.getState().reload();
    return res;
  } finally {
    release();
  }
}
