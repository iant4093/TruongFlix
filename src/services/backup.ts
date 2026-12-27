import { clearHomeRotation } from './discovery/rotation';
import { invoke } from '@tauri-apps/api/core';
import manifest from './backupManifest.json';

/** A folder the backup's settings point to. */
export type BackupPath = { path: string; key: string; exists: boolean; share: boolean };
export type BackupInfo = { token: string; version: number; secrets: boolean; paths: BackupPath[]; profiles: number; titles: number };
/** After a restart that restored a backup. */
export type Restored = { local: Record<string, string>; missing: string[]; clearLocal?: boolean; receipt?: string };

/** What each folder setting is called on screen. */
export const FOLDER_LABELS: Record<string, string> = {
  media_directories: 'Movies & TV folder',
  music_directories: 'Music folder',
  torrent_movies_dir: 'Torrent movies folder',
  torrent_tv_dir: 'Torrent TV folder',
  music_download_dir: 'Music downloads folder',
  games_download_dir: 'Game downloads folder',
  games_install_dir: 'Games folder',
};

// Numeric profile IDs can be reused by a restored database. Bundle only the
// two per-profile music keys under a single whitelisted backup preference.
const MUSIC_BROWSE = 'tf-music-browse';
const musicKey = /^music:(saved-albums|hidden-artists):[0-9]+$/;
type Keys = Partial<Pick<Storage, 'length' | 'key'>>;
function musicKeys(storage: Keys) {
  const keys: string[] = [];
  for (let i = 0; i < (storage.length ?? 0); i++) {
    const key = storage.key?.(i);
    if (key && musicKey.test(key)) keys.push(key);
  }
  return keys;
}

/** The preferences kept in the window's storage that travel with a backup. */
export function carriedPrefs(storage: Keys & Pick<Storage, 'getItem'> = localStorage): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of manifest.localStorage.carry) {
    if (key === MUSIC_BROWSE) {
      const entries = musicKeys(storage).map(k => [k, storage.getItem(k)]);
      if (entries.length) out[key] = JSON.stringify(entries);
      continue;
    }
    const value = storage.getItem(key);
    if (value != null) out[key] = value;
  }
  return out;
}

export async function exportBackup(path: string, includeSecrets: boolean, scheduled = false) {
  await flushPlaylistImports();
  return invoke<{ subtitleFiles: number; playlistCovers: number }>('backup_export', { path, includeSecrets, scheduled, local: carriedPrefs() });
}

export async function flushPlaylistImports() {
  const imports = await import('./playlistImport');
  await imports.initPlaylistImports();
  await imports.flushImports();
}

/**
 * Makes Music's and Games' tables (as this version has them) before a backup is checked and
 * restored. On a computer that never opened them, as when restoring from the welcome step, their
 * data would otherwise have no table here; if this fails the restore makes them from the backup.
 * Loaded on demand: this module runs before the app's modules may load (see `finishRestore`).
 */
export async function prepareRestore() {
  try {
    const [{ musicDb }, { migrateGamesDb }, { getDb }] = await Promise.all([import('./musicdb'), import('../games/library'), import('./db')]);
    await musicDb();
    await migrateGamesDb(await getDb());
  } catch {
    // The restore makes them from the backup.
  }
}

let finished: Promise<Restored | null> | null = null;
const APPLIED_RESTORE = 'tf-backup-applied';

/**
 * Finishes a restore applied at startup: puts the backup's preferences back into the window's
 * storage. Runs before the app's modules load (they read that storage when loaded); later calls
 * give the same result.
 */
export function finishRestore(storage: Keys & Pick<Storage, 'setItem'> & Partial<Pick<Storage, 'getItem' | 'removeItem'>> = localStorage): Promise<Restored | null> {
  finished ??= invoke<Restored | null>('backup_restore_result').then(async (restored) => {
    if (!restored || typeof restored !== 'object') return null;
    const { receipt } = restored;
    let alreadyApplied = false;
    try {
      alreadyApplied = !!receipt && storage.getItem?.(APPLIED_RESTORE) === receipt;
    } catch {
      // Storage may be unavailable during startup.
    }
    if (!alreadyApplied) {
      clearHomeRotation(storage);
      for (const key of manifest.localStorage.carry) {
        const value = restored.local?.[key];
        try {
          if (key === MUSIC_BROWSE) {
            for (const k of musicKeys(storage)) storage.removeItem?.(k);
            const entries: unknown = JSON.parse(value ?? '[]');
            if (Array.isArray(entries)) for (const entry of entries) {
              if (Array.isArray(entry) && typeof entry[0] === 'string' && musicKey.test(entry[0]) && typeof entry[1] === 'string') {
                storage.setItem(entry[0], entry[1]);
              }
            }
          } else if (typeof value === 'string') storage.setItem(key, value);
          else if (restored.clearLocal || key === 'truongflix:playlist-imports') storage.removeItem?.(key);
        } catch {
          // Drop stale IDs even when there isn't room for the restored import state.
          if (key === 'truongflix:playlist-imports') storage.removeItem?.(key);
        }
      }
      if (receipt) {
        try {
          storage.setItem(APPLIED_RESTORE, receipt);
        } catch {
          // The database acknowledgement below can still complete.
        }
      }
    }
    if (receipt) await invoke('backup_ack_restore', { receipt }).catch(() => {});
    return { local: restored.local ?? {}, missing: Array.isArray(restored.missing) ? restored.missing : [] };
  });
  return finished;
}

/** The toast after a restore. */
export function restoredMessage(restored: Restored): string {
  const n = restored.missing.length;
  if (!n) return 'TruongFlix backup restored';
  return `Backup restored. ${n === 1 ? '1 folder isn’t' : `${n} folders aren’t`} on this computer: set ${n === 1 ? 'it' : 'them'} again in Settings.`;
}
