import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { useLibraryStore } from '../store/useLibraryStore';
import { runScan } from './scanner';
import { networkFolders, reconnectOfflineShares } from './nas';

let unlisten: UnlistenFn | null = null;
let poll: number | null = null;
/** Network shares don't report changes made by other computers, so they're re-checked periodically. */
const NETWORK_RESCAN_MS = 15 * 60 * 1000;

/** (Re)starts watching the media and music folders; changes trigger a quiet incremental scan. */
export async function startFolderWatch() {
  const { settings } = useLibraryStore.getState();
  // Movies & TV need a TMDB key to match new files; music doesn't.
  const videoDirs = settings.watch_folders && settings.tmdb_api_key ? settings.media_directories : [];
  const musicDirs = settings.watch_folders ? settings.music_directories ?? [] : [];
  const paths = [...new Set([...videoDirs, ...musicDirs])];
  unlisten ??= await listen<string[]>('library-changed', ({ payload }) => {
    void runScan({ quiet: true, changedPaths: payload.length ? payload : undefined });
  });
  await invoke('watch_folders', { paths }).catch((e) => console.warn('[watch]', e));
  if (poll != null) window.clearInterval(poll);
  // Also re-arms watching: a share that was offline at start, or dropped while the NAS slept, was
  // never watched again until the folder settings changed.
  poll = networkFolders(paths).length
    ? window.setInterval(async () => {
        await reconnectOfflineShares().catch(() => []);
        await invoke('watch_folders', { paths }).catch(() => {});
        const network = networkFolders(paths);
        if (network.length) void runScan({ quiet: true, changedPaths: network });
      }, NETWORK_RESCAN_MS)
    : null;
}
