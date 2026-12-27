import { invoke } from '@tauri-apps/api/core';
import type Database from '@tauri-apps/plugin-sql';
import { getDb } from './db';
import { IS_LINUX } from '../lib/platform';
import type { ShareInfo } from '../types/media';

/** A Linux mount point can be an ordinary, empty local directory when the NAS
 * is offline. Only treat a saved network folder as online on its own share. */
export async function checkLibraryPaths(paths: string[], shares: Record<string, ShareInfo>) {
  const online = await invoke<boolean[]>('check_paths', { paths });
  if (!IS_LINUX) return online;
  const known = paths.filter((path, i) => shares[path] && online[i]);
  if (!known.length) return online;
  const found = await invoke<(ShareInfo | null)[]>('share_info', { paths: known, detectMac: false }).catch(() => []);
  const mounts = new Map(known.map((path, i) => [path, found[i]]));
  return paths.map((path, i) => online[i] && (!shares[path] || (
    mounts.get(path)?.mount_point === shares[path].mount_point && mounts.get(path)?.url === shares[path].url
  )));
}

/**
 * Telling "the files in a library folder were deleted" from "the folder isn't the one it was".
 *
 * A folder that's missing (an unplugged drive, an offline share) is skipped by the scans before
 * this. But a folder can also be there and empty without its files being deleted: the empty mount
 * point of an unmounted drive, or another disk on the same drive letter. Each scan notes which
 * folder each library folder is (its disk and its number there, from `folder_ids`), and a folder
 * that lost everything at once is only emptied when it's still that same folder.
 */

export interface FolderId {
  /** The folder's disk and number on it; null when it's missing or the disk gives no numbers. */
  id: string | null;
  /** On the same disk as TruongFlix's own data, which can't be unplugged or swapped. */
  home: boolean;
}

/** Folders with fewer items than this that lose them all, with no way to tell, are emptied. */
const UNSURE_MIN = 20;

const key = (path: string) => path.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();

/**
 * Library folders to leave alone this scan although they're reachable: every item in them vanished
 * at once, and it isn't the same folder they were in (or there's no telling and it had many).
 * `had` and `lost` count the same items: those this scan could judge (not in a folder it couldn't
 * read, not a download still in progress). `force` is a full rescan the user asked for, which
 * removes them anyway.
 *
 * A folder held at an earlier scan (`heldBefore`: how many items had vanished then) stays held while
 * those items are all still missing, although the items of the folder now at its path (another disk
 * on the letter) have joined the library meanwhile; once some come back it's the library's folder
 * again, and what's still missing goes.
 */
export function heldRoots(
  roots: string[],
  had: (root: string) => number,
  lost: (root: string) => number,
  now: Map<string, FolderId>,
  before: Map<string, string>,
  force = false,
  heldBefore: Map<string, number> = new Map(),
): string[] {
  if (force) return [];
  return roots.filter((root) => {
    const n = had(root);
    const gone = lost(root);
    if (!n || !gone) return false;
    const id = now.get(root)?.id ?? null;
    const was = before.get(key(root)) || null;
    if (id && was && id === was) return false; // the same folder, emptied
    const earlier = heldBefore.get(key(root));
    if (earlier) return gone >= earlier;
    if (gone < n) return false;
    if (id && was) return true; // another folder at its path
    if (id && now.get(root)?.home) return false; // the system disk is always the same disk
    return n >= UNSURE_MIN;
  });
}

/** Which folder each of `roots` is now (unknown for any the check fails on). */
export async function folderIds(roots: string[]): Promise<Map<string, FolderId>> {
  if (!roots.length) return new Map();
  const ids = await invoke<FolderId[]>('folder_ids', { paths: roots }).catch(() => [] as FolderId[]);
  return new Map(roots.map((r, i) => [r, ids?.[i] ?? { id: null, home: false }]));
}

let ready: Promise<Database> | null = null;

/** The table of which folder each library folder was, made on first use. */
function rootsDb(): Promise<Database> {
  if (!ready) {
    ready = (async () => {
      const db = await getDb();
      await db.execute(`CREATE TABLE IF NOT EXISTS library_folders (
        path TEXT PRIMARY KEY,                 -- lower-cased, forward slashes
        folder_id TEXT NOT NULL,               -- '' when none is known yet
        seen_at INTEGER NOT NULL
      )`);
      // Held since an earlier scan: how many of its items had vanished then (NULL: not held).
      const columns = await db.select<{ name: string }[]>('PRAGMA table_info(library_folders)');
      if (!columns.some((c) => c.name === 'held')) await db.execute('ALTER TABLE library_folders ADD COLUMN held INTEGER');
      return db;
    })();
    ready.catch(() => (ready = null));
  }
  return ready;
}

/** For tests: forget the table check (a fresh database). */
export function resetRootsDb() {
  ready = null;
}

/**
 * What's known of each library folder: which folder it was when its files were last seen (`ids`;
 * none known: no telling), and, for one held since an earlier scan, how many items had vanished
 * from it then (`held`). Keyed like `heldRoots` looks them up.
 */
export async function knownFolders(): Promise<{ ids: Map<string, string>; held: Map<string, number> }> {
  try {
    const db = await rootsDb();
    const rows = await db.select<{ path: string; folder_id: string; held: number | null }[]>('SELECT path, folder_id, held FROM library_folders');
    return {
      ids: new Map(rows.filter((r) => r.folder_id).map((r) => [r.path, r.folder_id])),
      held: new Map(rows.filter((r) => r.held && r.held > 0).map((r) => [r.path, r.held!])),
    };
  } catch (e) {
    console.warn('[scan] folder ids', e);
    return { ids: new Map(), held: new Map() };
  }
}

/** Which folder each library folder was when its files were last seen (none known: no telling). */
export async function knownFolderIds(): Promise<Map<string, string>> {
  return (await knownFolders()).ids;
}

/**
 * Notes which folder each of `roots` is, for those whose files were seen this scan. A folder held
 * this scan (`held`: how many of its items are missing) keeps the folder it was, so the next scan
 * still tells it apart, and notes the hold (the count of the scan that first held it).
 */
export async function rememberFolderIds(
  roots: string[],
  now: Map<string, FolderId>,
  hasFiles: (root: string) => boolean,
  at = Date.now(),
  held: Map<string, number> = new Map(),
) {
  const db = await rootsDb();
  for (const root of roots) {
    const missing = held.get(root);
    if (missing) {
      await db.execute(
        "INSERT INTO library_folders (path, folder_id, seen_at, held) VALUES ($1, '', $2, $3) ON CONFLICT(path) DO UPDATE SET held = COALESCE(library_folders.held, excluded.held)",
        [key(root), at, missing],
      );
      continue;
    }
    await db.execute('UPDATE library_folders SET held = NULL WHERE path = $1 AND held IS NOT NULL', [key(root)]);
    const id = now.get(root)?.id;
    if (!id || !hasFiles(root)) continue;
    await db.execute(
      'INSERT INTO library_folders (path, folder_id, seen_at) VALUES ($1, $2, $3) ON CONFLICT(path) DO UPDATE SET folder_id = excluded.folder_id, seen_at = excluded.seen_at',
      [key(root), id, at],
    );
  }
}

/** Like `isUnder` in the scans: ignores slash direction and letter case. */
export const underRoot = (path: string, root: string) => {
  const p = key(path);
  const r = key(root);
  return !!r && (p === r || p.startsWith(`${r}/`));
};

/** The configured media folder a path lives in (longest match), or '' if none. */
export function rootFor(path: string, roots: string[]): string {
  let best = '';
  for (const r of roots) {
    const root = r.replace(/[\\/]+$/, '');
    if ((path.startsWith(root + '/') || path.startsWith(root + '\\')) && root.length > best.length) best = root;
  }
  return best;
}

/** Configured roots that contain a changed path or are below a changed directory. */
export function rootsAffected(roots: string[], paths?: string[]) {
  return paths ? roots.filter((root) => paths.some((path) => underRoot(path, root) || underRoot(root, path))) : roots;
}
