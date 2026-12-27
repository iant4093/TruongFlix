import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { useLibraryStore } from '../store/useLibraryStore';
import type { ShareInfo } from '../types/media';
import { IS_LINUX } from '../lib/platform';
import { checkLibraryPaths, underRoot } from './libraryRoots';
import { errorMessage } from '../lib/errors';

const configuredFolders = () => {
  const { settings } = useLibraryStore.getState();
  return [...new Set([...settings.media_directories, ...(settings.music_directories ?? [])])];
};

const reconnecting = new Map<string, Promise<string>>();
function mountShare(share: ShareInfo, wake: boolean): Promise<string> {
  const key = `${share.mount_point.replace(/\\/g, '/').toLowerCase()}:${wake}`;
  const pending = reconnecting.get(key);
  if (pending) return pending;
  const run = invoke<string>('connect_share', { share, wake }).finally(() => reconnecting.delete(key));
  reconnecting.set(key, run);
  return run;
}

/**
 * Records which media folders live on network shares (and the NAS's Wake-on-LAN address) while
 * they're connected, so they can be reconnected — and the NAS woken — when they're not.
 */
export async function refreshShares() {
  const dirs = configuredFolders();
  const online = await invoke<boolean[]>('check_paths', { paths: dirs }).catch(() => dirs.map(() => false));
  const found = await invoke<(ShareInfo | null)[]>('share_info', { paths: dirs.filter((_, i) => online[i]) }).catch(() => []);
  const { settings, updateSettings } = useLibraryStore.getState();
  const next: Record<string, ShareInfo> = {};
  const reachable = dirs.filter((_, i) => online[i]);
  for (const dir of configuredFolders()) {
    const old = settings.network_shares[dir];
    const idx = reachable.indexOf(dir);
    const now = idx >= 0 ? found[idx] : undefined;
    if (now) next[dir] = { ...now, mac: (old?.host === now.host ? old.mac : null) ?? now.mac ?? null };
    else if (old && (IS_LINUX || idx < 0 || now === undefined)) next[dir] = old;
  }
  if (JSON.stringify(next) !== JSON.stringify(settings.network_shares)) await updateSettings({ network_shares: next });
}

/** Tries to bring offline network folders back (no Wake-on-LAN). Returns the folders reconnected. */
export async function reconnectOfflineShares({ rewatch: shouldRewatch = true } = {}): Promise<string[]> {
  const { settings } = useLibraryStore.getState();
  const dirs = configuredFolders().filter((d) => settings.network_shares[d]);
  if (!dirs.length) return [];
  const online = await checkLibraryPaths(dirs, settings.network_shares).catch(() => dirs.map(() => true));
  const disconnected = dirs.filter((_, i) => !online[i]);
  const reconnected = await Promise.allSettled(disconnected.map((dir) => mountShare(settings.network_shares[dir], false)));
  const back = disconnected.filter((dir, index) => reconnected[index].status === 'fulfilled' && configuredFolders().includes(dir));
  if (back.length && shouldRewatch) rewatch();
  return back;
}

/** A share that just came back is watched again for new files. */
function rewatch() {
  void import('./watch').then((m) => m.startFolderWatch()).catch(() => {});
}

/** Wakes the NAS (if needed) and reconnects the share behind `dir`. Returns true when reachable. */
export async function connectShare(dir: string, opts: { wake: boolean; quiet?: boolean }): Promise<boolean> {
  const { settings, toast } = useLibraryStore.getState();
  const share = settings.network_shares[dir];
  if (!share) return false;
  const off = opts.quiet
    ? () => {}
    : await listen<{ host: string; stage: string }>('nas-progress', ({ payload }) => {
        if (payload.stage === 'waking') toast(`Waking up ${payload.host}… this can take a minute`, 'info');
        else if (payload.stage === 'connecting') toast(`Connecting to ${payload.host}…`, 'info');
      });
  try {
    await mountShare(share, opts.wake);
    rewatch();
    return true;
  } catch (e) {
    if (!opts.quiet) toast(errorMessage(e), 'error');
    return false;
  } finally {
    off();
  }
}

/** Before playback: makes sure the file's network folder is mounted, waking the NAS if asleep. */
export async function ensureReachable(filePath: string, quiet = false): Promise<boolean> {
  const { settings } = useLibraryStore.getState();
  // Compare normalized paths but keep the configured spelling. Z:\ is both
  // the settings key and an absolute directory, whereas Z: is drive-relative.
  const root = configuredFolders()
    .filter(path => settings.network_shares[path] && underRoot(filePath, path))
    .sort((a, b) => b.replace(/[\\/]+$/, '').length - a.replace(/[\\/]+$/, '').length)[0];
  if (!root) return true;
  const [online] = await checkLibraryPaths([root], settings.network_shares).catch(() => [true]);
  if (online) return true;
  return connectShare(root, { wake: true, quiet });
}

export const networkFolders = (paths = configuredFolders()) => {
  const { settings } = useLibraryStore.getState();
  return paths.filter((d) => settings.network_shares[d] || /^[\\/]{2}[^\\/]/.test(d));
};
