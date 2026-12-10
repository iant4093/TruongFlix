import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { useLibraryStore } from '../store/useLibraryStore';
import { runScan } from './scanner';
import { networkFolders, reconnectOfflineShares } from './nas';

let listener: Promise<UnlistenFn> | null = null;
let poll: number | null = null;
let generation = 0;
let applying = Promise.resolve();
/** Network shares don't report changes made by other computers, so they're re-checked periodically. */
const NETWORK_RESCAN_MS = 15 * 60 * 1000;

/** (Re)starts watching the media and music folders; changes trigger a quiet incremental scan. */
export async function startFolderWatch() {
  const request = ++generation;
  if (poll != null) window.clearInterval(poll);
  poll = null;
  const { settings } = useLibraryStore.getState();
  // Movies & TV need a TMDB key to match new files; music doesn't.
  const videoDirs = settings.watch_folders && settings.tmdb_api_key ? settings.media_directories : [];
  const musicDirs = settings.watch_folders ? settings.music_directories ?? [] : [];
  const paths = [...new Set([...videoDirs, ...musicDirs])];
  listener ??= listen<string[]>('library-changed', ({ payload }) => {
    if (!useLibraryStore.getState().settings.watch_folders) return;
    void runScan({ quiet: true, changedPaths: payload.length ? payload : undefined });
  }).catch((error) => {
    listener = null;
    throw error;
  });
  await listener;
  const apply = () => (applying = applying.then(async () => {
    if (request === generation) await invoke('watch_folders', { paths }).catch((e) => console.warn('[watch]', e));
  }));
  await apply();
  if (request !== generation || !networkFolders(paths).length) return;
  // Also re-arms watching: a share that was offline at start, or dropped while the NAS slept, was
  // never watched again until the folder settings changed.
  let checking = false;
  poll = window.setInterval(async () => {
    if (checking || request !== generation) return;
    checking = true;
    try {
      await reconnectOfflineShares({ rewatch: false }).catch(() => []);
      if (request !== generation || !useLibraryStore.getState().settings.watch_folders) return;
      await apply();
      const network = networkFolders(paths);
      if (request === generation && useLibraryStore.getState().settings.watch_folders && network.length) {
        void runScan({ quiet: true, changedPaths: network });
      }
    } finally {
      checking = false;
    }
  }, NETWORK_RESCAN_MS);
}
