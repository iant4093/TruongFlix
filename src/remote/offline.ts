/**
 * Saving titles in the browser for watching without a connection to the PC. One download runs at a
 * time; the rest wait in line. Interrupted downloads continue where they stopped.
 */
import { useSyncExternalStore } from 'react';
import type { Quality } from '../lib/quality';
import { api, ApiStatusError, SERVER_RECOVERED } from './api';
import type { RemoteDownload, RemoteDownloadStatus } from './types';
import {
  CHUNK_BYTES,
  INTERRUPTED,
  isQuotaError,
  mergeProgress,
  newItem,
  nextRange,
  parseContentRange,
  progressKey,
  retryDelay,
  sameDownloadWorker,
  sameProgress,
  spaceProblem,
  STORAGE_FULL,
  type OfflineItem,
  type PendingProgress,
  type SpaceEstimate,
} from './offlineLogic';
import { idbStore, type OfflineStore } from './offlineStore';
import { errorMessage } from '../lib/errors';
import { PROFILE_LOCKED } from './types';
import { requireOfflineShell } from './offlineShell';
import { browserVideoFormats } from './videoFormats';

const RETRIES = 5;
const STATUS_POLL_MS = 2000;
const RANGE_TIMEOUT_MS = 45_000;
/** Keeps the PC from ending the download while chunks are fetched. */
const KEEPALIVE_MS = 15_000;

export interface EngineDeps {
  store: OfflineStore;
  api: <T>(path: string, init?: { method?: string; body?: unknown; timeout?: number; signal?: AbortSignal }) => Promise<T>;
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  estimate: () => Promise<SpaceEstimate | null>;
  sleep: (ms: number) => Promise<void>;
  onChange: (item: OfflineItem) => void;
  signal: AbortSignal;
  chunkBytes?: number;
  formats?: string[];
}

const abortError = () => new DOMException('Download paused', 'AbortError');
export const isAbort = (e: unknown) => (e as { name?: string } | null)?.name === 'AbortError';

/**
 * Runs one download to the end (or until it pauses or fails) and returns the item's final state.
 * Throws an AbortError when `signal` is aborted.
 */
export async function runDownload(start: OfflineItem, deps: EngineDeps): Promise<OfflineItem> {
  const { store, signal } = deps;
  let item: OfflineItem = { ...start, state: 'preparing', prepare: 0, error: null };
  const save = async (patch: Partial<OfflineItem>) => {
    const next = { ...item, ...patch };
    await store.put(next);
    item = next;
    deps.onChange(item);
    return item;
  };
  const check = () => {
    if (signal.aborted) throw abortError();
  };
  const wait = (ms: number) => new Promise<void>((resolve, reject) => {
    const abort = () => reject(abortError());
    if (signal.aborted) return abort();
    signal.addEventListener('abort', abort, { once: true });
    void deps.sleep(ms).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
  check();
  await save({});

  let dl: RemoteDownload;
  // A conversion kept from before the pause, if the PC still has it (it lets one go after 30 idle minutes).
  const kept = item.mode === 'convert' ? item.job : null;
  const still = kept
    ? await deps.api<RemoteDownloadStatus>(`/download/status?token=${encodeURIComponent(kept.token)}`, { signal }).catch(() => null)
    : null;
  check();
  const reused = !!kept && !!still && still.state !== 'failed' && !!item.quality;
  const operation = owner();
  try {
    dl = reused
      ? {
          token: kept!.token,
          mediaVersion: item.mediaVersion,
          sourceVersion: item.sourceVersion,
          url: kept!.url,
          mode: 'convert',
          mime: item.mime,
          quality: item.quality!,
          itemKey: item.itemKey,
          title: item.title,
          subtitle: item.subtitle,
          duration: item.duration,
          estimate: null,
          chapters: item.chapters,
          segments: item.segments,
          stinger: item.stinger,
        }
      : await deps.api<RemoteDownload>('/download', {
          timeout: 190_000,
          signal,
          body: { profile: item.profile, key: item.profileKey, type: item.type, id: item.mediaId, quality: item.requested, generation: item.generation, operation, formats: deps.formats },
        });
  } catch (e) {
    if (!reused && (signal.aborted || !(e instanceof ApiStatusError) || e.status >= 500)) {
      await deps.api('/download/cancel', { body: { operation }, timeout: 1500 }).catch(() => {});
    }
    check();
    // A PIN profile whose unlock expired (the PC restarted, or 12 hours passed) waits for the PIN:
    // it used to fail for good, and every queued episode after it too.
    if (e instanceof ApiStatusError && e.status === 403 && e.message === PROFILE_LOCKED) return save({ state: 'paused', error: LOCKED_WAIT });
    if (e instanceof ApiStatusError && ![502, 503, 504].includes(e.status)) {
      return save({ state: 'failed', error: e.message });
    }
    return save({ state: 'paused', error: INTERRUPTED });
  }
  // `stop` ends the PC's side for good (done, failed); `hold` is for a pause that will be resumed: a
  // conversion is kept for the next try (a plain file costs the PC nothing to start again).
  const stop = () => void deps.api('/stop', { body: { token: dl.token } }).catch(() => {});
  if (dl.videoFormat && deps.formats && !deps.formats.includes(dl.videoFormat)) {
    stop();
    return save({ state: 'failed', error: 'This browser cannot play the downloaded video format.' });
  }
  const hold = async () => {
    if (dl.mode !== 'convert') return stop();
    await deps.api('/download/hold', { body: { token: dl.token }, timeout: 1500 }).catch(() => {});
  };
  try {
    if (signal.aborted && !reused) stop();
    check();
    // Stored bytes are only kept for the same original file or the same conversion; a new
    // conversion may differ.
    const reset = async () => {
      const next = { ...item, bytes: 0, chunks: 0, total: null, validator: undefined };
      await store.resetChunks(next);
      item = next;
      deps.onChange(item);
    };
    const fileChanged = async () => {
      await reset();
      // The grant describes the version seen before the first range. Get a fresh grant before
      // saving bytes from a replacement, even if the old URL still responds.
      if (!item.mediaVersion) return null;
      stop();
      return save({ state: 'paused', job: null, error: 'The file changed on the server. Resume to download the new copy.' });
    };
    const keep = item.bytes > 0 && item.mediaVersion === dl.mediaVersion && item.sourceVersion === dl.sourceVersion
      && ((item.mode === 'file' && dl.mode === 'file') || reused)
      && await store.contiguousSize(item.id, item.chunks) === item.bytes;
    if (!keep) await reset();
    await save({
      job: dl.mode === 'convert' ? { token: dl.token, url: dl.url } : null,
      mode: dl.mode,
      mediaVersion: dl.mediaVersion,
      sourceVersion: dl.sourceVersion,
      mime: dl.mime,
      quality: dl.quality,
      itemKey: dl.itemKey ?? item.itemKey,
      title: dl.title,
      subtitle: dl.subtitle,
      duration: dl.duration,
      chapters: dl.chapters,
      segments: dl.segments,
      stinger: dl.stinger,
    });
    const roomFor = async (bytes: number) => spaceProblem(await deps.estimate().catch(() => null), bytes);
    const early = dl.estimate ? await roomFor(dl.estimate - item.bytes) : null;
    if (early) {
      stop();
      return save({ state: 'failed', error: early });
    }

    if (dl.mode === 'convert') {
      let misses = 0;
      for (;;) {
        check();
        let st: RemoteDownloadStatus;
        try {
          st = await deps.api<RemoteDownloadStatus>(`/download/status?token=${encodeURIComponent(dl.token)}`, { signal });
          misses = 0;
        } catch (e) {
          check();
          // The PC ended the conversion (e.g. it went idle while the phone slept): resumable, not failed.
          const gone = e instanceof ApiStatusError && e.status === 404;
          if (e instanceof ApiStatusError && [502, 503, 504].includes(e.status)) return save({ state: 'paused', error: INTERRUPTED });
          if ((e instanceof ApiStatusError && !gone) || ++misses > RETRIES || gone) {
            if (e instanceof ApiStatusError) stop();
            else await hold();
            return save({ state: 'paused', error: e instanceof ApiStatusError && !gone ? e.message : INTERRUPTED, ...(gone ? { job: null } : {}) });
          }
          await wait(retryDelay(misses));
          continue;
        }
        if (st.state === 'failed') {
          stop();
          return save({ state: 'failed', error: st.error ?? 'The server couldn’t convert this video.' });
        }
        if (st.state === 'ready') break;
        await save({ prepare: st.progress });
        await wait(STATUS_POLL_MS);
      }
    }

    await save({ state: 'downloading', prepare: 1 });
    let attempts = 0;
    let lastPing = Date.now();
    for (let range = nextRange(item.bytes, item.total, deps.chunkBytes); range; range = nextRange(item.bytes, item.total, deps.chunkBytes)) {
      check();
      const request = new AbortController();
      const cancel = () => request.abort();
      signal.addEventListener('abort', cancel, { once: true });
      let deadline = setTimeout(cancel, RANGE_TIMEOUT_MS);
      const receivedBytes = () => {
        clearTimeout(deadline);
        deadline = setTimeout(cancel, RANGE_TIMEOUT_MS);
      };
      try {
        const res = await deps.fetch(dl.url, { headers: { Range: `bytes=${range.start}-${range.end}` }, signal: request.signal });
        receivedBytes();
        const contentRange = res.headers.get('Content-Range');
        const validator = res.headers.get('ETag') ?? undefined;
        const changedSize = /^bytes\s+\*\/(\d+)$/i.exec(contentRange ?? '');
        if (res.status === 416 && item.bytes > 0 && changedSize && Number(changedSize[1]) !== item.total) {
          await res.body?.cancel().catch(() => {});
          const paused = await fileChanged();
          if (paused) return paused;
          continue;
        }
        if (res.status !== 206) throw new Error(`HTTP ${res.status}`);
        const got = parseContentRange(contentRange);
        if (!got || got.start !== range.start || got.total == null || got.end > range.end) throw new Error('Bad range');
        if (item.bytes > 0 && ((item.total != null && got.total !== item.total)
          || (dl.mode === 'file' && item.validator !== validator))) {
          // The file on the PC changed: start over.
          await res.body?.cancel().catch(() => {});
          const paused = await fileChanged();
          if (paused) return paused;
          continue;
        }
        if (item.total == null) {
          const late = await roomFor(got.total - item.bytes);
          if (late) {
            stop();
            return save({ state: 'failed', error: late });
          }
        }
        const length = got.end - got.start + 1;
        const data = await readRange(res, length, receivedBytes);
        clearTimeout(deadline);
        if (data.size !== length) throw new Error('Short read');
        check();
        const next = { ...item, total: got.total, validator, bytes: item.bytes + data.size, chunks: item.chunks + 1 };
        await store.putChunk(next, item.chunks, data);
        item = next;
        deps.onChange(item);
        attempts = 0;
        if (Date.now() - lastPing > KEEPALIVE_MS) {
          lastPing = Date.now();
          void deps.api(`/download/status?token=${encodeURIComponent(dl.token)}`).catch(() => {});
        }
      } catch (e) {
        if (signal.aborted || (isAbort(e) && !request.signal.aborted)) throw abortError();
        request.abort();
        if (isQuotaError(e)) {
          await hold();
          return save({ state: 'paused', error: STORAGE_FULL });
        }
        if (++attempts > RETRIES) {
          await hold();
          return save({ state: 'paused', error: INTERRUPTED });
        }
        await wait(retryDelay(attempts));
      } finally {
        clearTimeout(deadline);
        signal.removeEventListener('abort', cancel);
        request.abort();
      }
    }
    if (item.total == null || item.bytes !== item.total || await store.contiguousSize(item.id, item.chunks) !== item.total) {
      await reset();
      await hold();
      return save({ state: 'paused', error: 'Saved data was incomplete. Resume to download the video again.' });
    }
    stop();
    return save({ state: 'done', error: null, job: null });
  } catch (e) {
    if (isAbort(e)) {
      if (item.job?.token === dl.token) await hold();
      else stop();
      throw e;
    }
    stop();
    return save({ state: 'failed', error: errorMessage(e), job: null });
  }
}

async function readRange(response: Response, limit: number, onBytes: () => void): Promise<Blob> {
  const reader = response.body?.getReader();
  if (!reader) return response.blob();
  const chunks: BlobPart[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value.byteLength) continue;
      bytes += value.byteLength;
      if (bytes > limit) throw new Error('Too many bytes for this range');
      onBytes();
      chunks.push(new Uint8Array(value));
    }
    return new Blob(chunks, { type: response.headers.get('Content-Type') ?? '' });
  } finally {
    reader.releaseLock();
  }
}

// ---------------------------------------------------------------------------
// The browser's download list
// ---------------------------------------------------------------------------

let store: OfflineStore | null = null;
const getStore = () => (store ??= idbStore(indexedDB, undefined, (blocked) => {
  storageBlocked = blocked;
  emit();
}));
let items: OfflineItem[] = [];
const LOCKED_WAIT = 'Waiting for this profile’s PIN: open it again to continue';
const listeners = new Set<() => void>();
let current: { item: OfflineItem; ctrl: AbortController; finished: Promise<void> } | null = null;

/** Whether a download is running right now (a reload would cut it off). */
export const downloading = () => current != null;
let started = false;
let storageBlocked = false;

function emit() {
  for (const l of listeners) l();
}

function setItem(item: OfflineItem | null, id = item?.id) {
  items = item ? (items.some((i) => i.id === id) ? items.map((i) => (i.id === id ? item : i)) : [...items, item]) : items.filter((i) => i.id !== id);
  emit();
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};
const snapshot = () => items;

/** Every saved or saving title in this browser. */
export function useOfflineItems(): OfflineItem[] {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

export function useOfflineStorageBlocked(): boolean {
  return useSyncExternalStore(subscribe, () => storageBlocked, () => false);
}

async function estimate(): Promise<SpaceEstimate | null> {
  return (await navigator.storage?.estimate?.()) ?? null;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const LEASE_MS = 30_000;
const owner = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (n) => n.toString(16).padStart(2, '0')).join('');
let claiming = false;
let notified: BroadcastChannel | undefined;
let libraryGeneration: string | undefined;

const running = (i: OfflineItem) => i.state === 'preparing' || i.state === 'downloading';
const available = (i: OfflineItem) => !!libraryGeneration && i.generation === libraryGeneration && (i.state === 'queued' || running(i));

export function selectOfflineLibrary(generation?: string) {
  if (libraryGeneration === generation) return;
  libraryGeneration = generation;
  if (current && current.item.generation !== generation) current.ctrl.abort();
  pump();
}

function pump() {
  if (current || claiming || !items.some(available)) return;
  claiming = true;
  const tab = owner();
  const run = async () => {
    const store = getStore();
    if (!await store.claimQueue(tab, Date.now() + LEASE_MS)) return;
    const owned = idbStore(indexedDB, tab);
    let heartbeat: number | undefined;
    let keepPumping = true;
    try {
      const saved = await store.items();
      const next = saved.find((item) => available(item) && running(item)) ?? saved.find(available);
      if (!next) {
        items = saved;
        emit();
        return;
      }
      const ctrl = new AbortController();
      const renew = () => void Promise.all([store.claimQueue(tab, Date.now() + LEASE_MS), checkActiveDownload()])
        .then(([claimed]) => { if (!claimed) ctrl.abort(); }, () => ctrl.abort());
      heartbeat = window.setInterval(renew, LEASE_MS / 3);
      current = { item: next, ctrl, finished: Promise.resolve() };
      current.finished = runDownload(next, {
        store: owned,
        api,
        fetch: (url, init) => fetch(url, init),
        estimate,
        sleep,
        onChange: (item) => {
          if (!ctrl.signal.aborted) setItem(item);
        },
        signal: ctrl.signal,
        chunkBytes: CHUNK_BYTES,
        formats: browserVideoFormats(),
      }).then(() => {}, async (error) => {
        if (!isAbort(error)) console.warn('[offline]', error);
        const latest = await owned.get(next.id).catch(() => undefined);
        if (latest && sameDownloadWorker(latest, next) && items.some((i) => i.id === next.id)) {
          const paused = { ...latest, state: 'paused' as const, error: null };
          try {
            await owned.put(paused);
            setItem(paused);
          } catch (error) {
            if (!isAbort(error)) throw error;
          }
        } else setItem(latest ?? null, next.id);
      });
      await current.finished;
    } catch (error) {
      keepPumping = false;
      if (!isAbort(error)) console.warn('[offline]', error);
    } finally {
      window.clearInterval(heartbeat);
      owned.close();
      await store.releaseQueue(tab).catch(() => {});
      current = null;
      claiming = false;
      notified?.postMessage('changed');
      if (keepPumping) pump();
    }
  };
  void run().catch((e) => console.warn('[offline]', e)).finally(() => {
    if (!current) claiming = false;
  });
}

async function checkActiveDownload() {
  const run = current;
  if (!run) return;
  const saved = await getStore().get(run.item.id);
  if (run !== current || sameDownloadWorker(saved, run.item)) return;
  run.ctrl.abort();
  setItem(saved ?? null, run.item.id);
}

async function refreshQueue() {
  if (current || claiming) return;
  try {
    items = await getStore().items();
    emit();
    pump();
  } catch (error) {
    console.warn('[offline]', error);
  }
}

let retryDownloadsAt = 0;

// Range requests can fail without triggering the library's connection check.
// Only retry network interruptions, with the stored revision checked again
// at write time in case another window paused or replaced a copy.
export async function resumeInterrupted(generation = libraryGeneration) {
  if (!generation) return;
  retryDownloadsAt = Date.now() + 60_000;
  const saved = await getStore().items();
  for (const item of saved) {
    if (item.generation === generation && item.state === 'paused' && item.error === INTERRUPTED) {
      await resumeDownload(item.id, item);
    }
  }
}

/** Loads the list, continues downloads a closed tab interrupted, and sends offline progress. */
export async function initOffline() {
  if (started) return;
  started = true;
  try {
    await refreshQueue();
    if (typeof BroadcastChannel !== 'undefined') {
      notified = new BroadcastChannel('truongflix-offline-queue');
      notified.onmessage = () => {
        if (current) void checkActiveDownload().catch((error) => console.warn('[offline]', error));
        else void refreshQueue();
      };
    }
    window.setInterval(() => {
      void refreshQueue();
      if (Date.now() >= retryDownloadsAt && !document.hidden && navigator.onLine &&
          items.some(i => i.generation === libraryGeneration && i.state === 'paused' && i.error === INTERRUPTED)) {
        void resumeInterrupted().catch(error => console.warn('[offline]', error));
      }
      // An external drive can return without the browser ever going offline.
      if (retryProgressAt && Date.now() >= retryProgressAt && !document.hidden && navigator.onLine) {
        void flushProgress();
      }
    }, 5000);
  } catch (e) {
    console.warn('[offline]', e);
  }
  // Interrupted downloads carry on when the connection comes back, and when the app comes back to
  // the front (a locked phone stops them).
  const carryOn = () => {
    void flushProgress();
    void resumeInterrupted().catch(error => console.warn('[offline]', error));
  };
  window.addEventListener(SERVER_RECOVERED, carryOn);
  window.addEventListener('online', carryOn);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') carryOn();
  });
  void flushProgress();
  pump();
}

/** Adds a title to the download line. */
export async function saveForOffline(
  who: { id: number; key?: string; profile: { generation?: string } },
  target: { type: 'movie' | 'episode'; id: number; title: string; subtitle: string | null; itemKey: string | null; artwork?: string | null },
  requested: Partial<Quality>,
) {
  if (!who.profile.generation) throw new Error('Reconnect to your server and open this profile again before downloading.');
  await requireOfflineShell();
  void navigator.storage?.persist?.().catch(() => false);
  const item = newItem({ profile: who.id, profileKey: who.key, generation: who.profile.generation, type: target.type, mediaId: target.id, title: target.title, subtitle: target.subtitle, itemKey: target.itemKey, artwork: target.artwork, requested });
  const existing = items.find((i) => i.id === item.id);
  if (existing && existing.state !== 'failed') return existing;
  if (existing) await deleteDownload(existing.id);
  await getStore().put(item);
  setItem(item);
  notified?.postMessage('changed');
  pump();
  return item;
}

export async function pauseDownload(id: string) {
  const paused = await getStore().pause(id, owner());
  if (!paused) return;
  setItem(paused);
  notified?.postMessage('changed');
  if (current?.item.id === id) current.ctrl.abort();
}

export async function resumeDownload(id: string, interrupted?: OfflineItem) {
  const queued = await getStore().update(id, (item) => {
    if (item.state !== 'paused' && item.state !== 'failed') return;
    if (interrupted && (!sameDownloadWorker(item, interrupted) || item.error !== INTERRUPTED)) return;
    return { ...item, state: 'queued', error: null };
  });
  if (!queued) return;
  setItem(queued);
  notified?.postMessage('changed');
  pump();
}

export async function deleteDownload(id: string) {
  // A conversion kept for resuming isn't needed any more.
  const saved = await getStore().get(id);
  const job = saved?.job;
  if (job) void api('/stop', { body: { token: job.token } }).catch(() => {});
  await getStore().remove(id);
  if (current?.item.id === id) current.ctrl.abort();
  setItem(null, id);
  notified?.postMessage('changed');
}

/** A playable URL for a saved title (revoke it when done). */
export async function offlineUrl(item: OfflineItem): Promise<string> {
  const parts = await getStore().chunks(item.id);
  const blob = new Blob(parts, { type: item.mime });
  if (!blob.size || blob.size !== item.bytes) throw new Error('This saved video is incomplete. Download it again.');
  return URL.createObjectURL(blob);
}

export async function savePosition(item: OfflineItem, position: number, at: number) {
  const next = await getStore().savePosition(item, position, at);
  if (next) setItem(next);
}

let pendingQueue: PendingProgress[] = [];
let retryProgressAt = 0;
function retryProgress() {
  if (!retryProgressAt) retryProgressAt = Date.now() + 30_000;
}

/** Remembers progress to send when the PC can be reached again. */
export async function queueProgress(p: Omit<PendingProgress, 'key' | 'at'>, at = Date.now()) {
  const entry: PendingProgress = { ...p, key: progressKey(p), at, revision: owner() };
  pendingQueue = mergeProgress(pendingQueue, entry);
  retryProgress();
  await getStore().putPending(entry).catch(() => {});
}

let flushing: Promise<void> | undefined;
let flushAgain = false;

/** Points saved progress for a PIN profile at its new unlock, after the PIN is entered again. */
export async function rekeyProgress(profile: number, profileKey: string | undefined, generation?: string) {
  const stored = await getStore().pending().catch(() => [] as PendingProgress[]);
  for (const p of stored) pendingQueue = mergeProgress(pendingQueue, p);
  for (const p of pendingQueue) {
    if (p.generation !== generation || p.profile !== profile || p.profileKey === profileKey) continue;
    const updated = { ...p, profileKey, revision: owner() };
    pendingQueue = mergeProgress(pendingQueue, updated);
    await getStore().putPending(updated).catch(() => {});
  }
  // Downloads for this profile use the new unlock too; the ones waiting for it carry on.
  const store = getStore();
  let changed = false;
  for (const item of await store.items().catch(() => [] as OfflineItem[])) {
    if (item.generation !== generation || item.profile !== profile || item.state === 'done' || item.profileKey === profileKey) continue;
    const next = await store.update(item.id, (saved) => {
      if (!sameDownloadWorker(saved, item) || saved.state === 'done') return;
      const waiting = saved.state === 'paused' && saved.error === LOCKED_WAIT;
      return { ...saved, profileKey, ...(waiting ? { state: 'queued' as const, error: null } : {}) };
    }).catch(() => undefined);
    if (next) {
      setItem(next);
      changed = true;
    }
  }
  if (changed) {
    notified?.postMessage('changed');
    if (current) await checkActiveDownload();
    pump();
  }
}

/**
 * Sends offline progress to the PC. Entries the PC refuses for good (a removed title) are dropped;
 * a PIN profile whose unlock expired keeps its progress until the PIN is entered again.
 */
export function flushProgress(): Promise<void> {
  if (flushing) {
    // An unlock can arrive while an old key's 403 is still in flight.
    // Give all callers the same promise, including the requested second pass.
    flushAgain = true;
    return flushing;
  }
  flushing = drainProgress();
  return flushing;
}

async function drainProgress() {
  try {
    do {
      flushAgain = false;
      retryProgressAt = 0;
      await sendPendingProgress();
    } while (flushAgain);
  } finally {
    flushing = undefined;
  }
}

async function sendPendingProgress() {
  const stored = await getStore().pending().catch(() => [] as PendingProgress[]);
  for (const p of stored) pendingQueue = mergeProgress(pendingQueue, p);
  for (const p of [...pendingQueue].sort((a, b) => a.at - b.at)) {
    try {
      await api('/progress', { body: { profile: p.profile, key: p.profileKey, type: p.type, id: p.id, time: p.time, duration: p.duration, at: p.at, generation: p.generation, mediaVersion: p.mediaVersion, sourceVersion: p.sourceVersion } });
    } catch (e) {
      if (!(e instanceof ApiStatusError) || e.status === 429 || e.status >= 500) {
        retryProgress();
        if (e instanceof ApiStatusError && e.status === 503 && e.message === 'Waiting for the media folder.') continue;
        break;
      }
      if (e.status === 403 && e.message === PROFILE_LOCKED) continue; // kept: sent once unlocked again
    }
    pendingQueue = pendingQueue.filter((x) => !sameProgress(x, p));
    await getStore().removePending(p).catch(() => {});
    flushAgain ||= pendingQueue.some((x) => x.key === p.key);
  }
}

/** Space used and available for this site, when the browser says. */
export async function storageInfo(): Promise<SpaceEstimate | null> {
  return estimate().catch(() => null);
}

/** Tests: swap the store and clear state. */
export function _resetOffline(s: OfflineStore | null) {
  store = s;
  items = [];
  current = null;
  started = false;
  libraryGeneration = undefined;
  retryDownloadsAt = 0;
  pendingQueue = [];
  retryProgressAt = 0;
}
