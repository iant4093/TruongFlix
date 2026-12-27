import { getVersion } from '@tauri-apps/api/app';
import { invoke } from '@tauri-apps/api/core';
import { emit, listen } from '@tauri-apps/api/event';
import { open } from '@tauri-apps/plugin-shell';
import { useLibraryStore } from '../store/useLibraryStore';


export interface AvailableUpdate {
  version: string;
  currentVersion: string;
  date: string | null;
  notes: string | null;
  /** Selected by the native binary for portable copies only. */
  portableAsset?: string | null;
}

let pending: AvailableUpdate | null = null;
const listeners = new Set<(u: AvailableUpdate | null) => void>();

export const appVersion = () => getVersion();

export function availableUpdate(): AvailableUpdate | null {
  return pending;
}

export function onUpdateChange(fn: (u: AvailableUpdate | null) => void) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** One retry for transient network errors; then explains what the feed actually returned. */
async function checkWithDiagnosis(): Promise<AvailableUpdate | null> {
  try {
    return await invoke<AvailableUpdate | null>('check_update_feed');
  } catch (first) {
    await new Promise((r) => setTimeout(r, 1500));
    try {
      return await invoke<AvailableUpdate | null>('check_update_feed');
    } catch (e) {
      const status = await invoke<string>('update_feed_status').catch(() => '');
      if (status && status !== 'ok') throw new Error(`${status}. Try again in a few minutes.`);
      throw e ?? first;
    }
  }
}

/** Asks the release feed for a newer, signed build. Returns null when up to date. */
export async function checkForUpdate(): Promise<AvailableUpdate | null> {
  pending = await checkWithDiagnosis();
  await useLibraryStore.getState().updateSettings({ updates_last_check: new Date().toISOString() });
  const info = availableUpdate();
  listeners.forEach((fn) => fn(info));
  return info;
}

/**
 * Portable builds open the matching archive in the browser. Installed copies
 * download, verify with the built-in key, install and restart.
 */
export async function installUpdate(onProgress: (downloaded: number, total: number | null) => void) {
  if (!pending) throw new Error('No update available');
  const selected = pending;
  const version = selected.version;
  if (pending.portableAsset) {
    return open(`https://github.com/iant4093/TruongFlix/releases/download/v${encodeURIComponent(version)}/${encodeURIComponent(pending.portableAsset)}`);
  }
  const unlisten = await listen<{ downloaded: number; total: number | null }>('desktop-update-progress',
    ({ payload }) => onProgress(payload.downloaded, payload.total));
  try {
    await invoke('install_native_update', { version });
  } catch (error) {
    // The native installer rechecks the feed before downloading. If the offer
    // expired, return to Check now without discarding a newer check's result.
    const message = error instanceof Error ? error.message : String(error);
    if (message === 'release_changed') {
      if (pending === selected) {
        pending = null;
        listeners.forEach(fn => fn(null));
      }
      throw new Error('The available release changed. Check again.');
    }
    throw error;
  } finally {
    unlisten();
  }
}

/** Startup check (at most once a day) that surfaces a toast when a new version exists. */
export async function autoCheckForUpdates() {
  const { settings, toast } = useLibraryStore.getState();
  if (!settings.updates_auto_check || import.meta.env.DEV) return;
  const last = Date.parse(settings.updates_last_check || '');
  if (last && Date.now() - last < 24 * 3600 * 1000) return;
  try {
    const u = await checkForUpdate();
    if (u) toast(`TruongFlix ${u.version} is available — ${u.portableAsset ? 'download' : 'install'} it from Settings › About`, 'info');
  } catch (e) {
    console.warn('[updates] check failed', e);
  }
}

export interface UpdateStatus {
  enabled: boolean;
  state: 'checking' | 'installing' | 'upToDate' | 'off' | 'waiting' | 'failed';
  version?: string;
  detail?: string;
}

export const autoUpdate = (enabled?: boolean) => enabled == null
  ? invoke<UpdateStatus>('get_auto_update')
  : invoke<UpdateStatus>('set_auto_update', { enabled });

/** Answer only when an update is pending. Avoid polling or loading optional screens at startup. */
export function listenForIdleCheck() {
  const subscription = listen<{ id: number; automatic: boolean }>('update-idle-request', async ({ payload }) => {
    if (!Number.isSafeInteger(payload.id)) return;
    let reason = 'Waiting for the library';
    try {
      const { updateBlocker } = await import('./updateBlocker');
      reason = await updateBlocker(payload.automatic);
    } finally {
      await emit('update-idle-' + payload.id, reason);
    }
  });
  return () => { void subscription.then(stop => stop()).catch(() => {}); };
}
