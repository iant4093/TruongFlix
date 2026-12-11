import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { useLibraryStore } from '../store/useLibraryStore';
import type { ShareInfo } from '../types/media';
import { rootFor } from './libraryRoots';
import { errorMessage } from '../lib/errors';

const configuredFolders = () => {
  const { settings } = useLibraryStore.getState();
  return [...new Set([...settings.media_directories, ...(settings.music_directories ?? [])])];
};

const reconnecting = new Map<string, { run: Promise<string>; wake: boolean }>();
function mountShare(share: ShareInfo, wake: boolean): Promise<string> {
  const key = share.mount_point.replace(/\\/g, '/').toLowerCase();
  const pending = reconnecting.get(key);
  if (pending) return pending.run.catch((error) => {
    if (!wake || pending.wake) throw error;
    return mountShare(share, true);
  });
  const run = invoke<string>('connect_share', { share, wake }).finally(() => reconnecting.delete(key));
  reconnecting.set(key, { run, wake });
  return run;
}

/**
 * Records which media folders live on network shares (and the NAS's Wake-on-LAN address) while
 * they're connected, so they can be reconnected — and the NAS woken — when they're not.
 */
export async function refreshShares() {
  const { settings, updateSettings } = useLibraryStore.getState();
  const dirs = configuredFolders();
  const online = await invoke<boolean[]>('check_paths', { paths: dirs }).catch(() => dirs.map(() => false));
  const found = await invoke<(ShareInfo | null)[]>('share_info', { paths: dirs.filter((_, i) => online[i]) }).catch(() => []);
  const next: Record<string, ShareInfo> = {};
  const reachable = dirs.filter((_, i) => online[i]);
  for (const dir of dirs) {
    const old = settings.network_shares[dir];
    const idx = reachable.indexOf(dir);
    const now = idx >= 0 ? found[idx] : undefined;
    if (now) next[dir] = { ...now, mac: now.mac ?? old?.mac ?? null };
    else if (idx < 0 && old) next[dir] = old; // offline: keep what we knew
  }
  if (JSON.stringify(next) !== JSON.stringify(settings.network_shares)) await updateSettings({ network_shares: next });
}

/** Tries to bring offline network folders back (no Wake-on-LAN). Returns the folders reconnected. */
export async function reconnectOfflineShares({ rewatch: shouldRewatch = true } = {}): Promise<string[]> {
  const { settings } = useLibraryStore.getState();
  const dirs = configuredFolders().filter((d) => settings.network_shares[d]);
  if (!dirs.length) return [];
  const online = await invoke<boolean[]>('check_paths', { paths: dirs }).catch(() => dirs.map(() => true));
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
  const root = rootFor(filePath, configuredFolders().filter((path) => settings.network_shares[path]));
  if (!root || !settings.network_shares[root]) return true;
  const [online] = await invoke<boolean[]>('check_paths', { paths: [root] }).catch(() => [true]);
  if (online) return true;
  return connectShare(root, { wake: true, quiet });
}

export const networkFolders = (paths = configuredFolders()) => {
  const { settings } = useLibraryStore.getState();
  return paths.filter((d) => settings.network_shares[d] || /^[\\/]{2}[^\\/]/.test(d));
};
