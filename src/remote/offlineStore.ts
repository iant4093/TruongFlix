/**
 * Where saved titles live in the browser: IndexedDB, which (unlike service workers or OPFS) also
 * works on a plain-http home-network address. Bytes are stored as numbered chunks.
 */
import { sameDownloadWorker, sameProgress, type OfflineItem, type PendingProgress } from './offlineLogic';

export interface OfflineStore {
  /** A renewable queue lease shared by every tab on this origin. */
  claimQueue(owner: string, expires: number): Promise<boolean>;
  releaseQueue(owner: string): Promise<void>;
  items(): Promise<OfflineItem[]>;
  get(id: string): Promise<OfflineItem | undefined>;
  put(item: OfflineItem): Promise<void>;
  /** Apply a control only to the latest saved row, without a gap between reading and writing. */
  update(id: string, change: (current: OfflineItem) => OfflineItem | undefined): Promise<OfflineItem | undefined>;
  pause(id: string, revision: string): Promise<OfflineItem | undefined>;
  savePosition(item: OfflineItem, position: number, at?: number): Promise<OfflineItem | undefined>;
  /** Stores chunk `index` and the updated item in one transaction, so they never disagree. */
  putChunk(item: OfflineItem, index: number, data: Blob): Promise<void>;
  /** All chunks of an item, in order. */
  chunks(id: string): Promise<Blob[]>;
  /** Returns the size of a contiguous run of chunks starting with index zero. */
  contiguousSize(id: string, count: number): Promise<number | null>;
  resetChunks(item: OfflineItem): Promise<void>;
  remove(id: string): Promise<void>;
  pending(): Promise<PendingProgress[]>;
  putPending(p: PendingProgress): Promise<void>;
  removePending(report: PendingProgress): Promise<void>;
}

const DB_NAME = 'truongflix-offline';
const ITEMS = 'items';
const CHUNKS = 'chunks';
const PROGRESS = 'progress';
const QUEUE = 'queue';
const LEASE = 'lease';
type QueueLease = { owner: string; expires: number };
type Chunk = { index: number; data: Blob | ArrayBuffer };

function withPosition(current: OfflineItem | undefined, expected: OfflineItem, position: number, at: number) {
  // Compare under the same transaction as the write, including in other tabs.
  return current?.state === 'done' && current.createdAt === expected.createdAt && current.generation === expected.generation
    && (current.positionAt == null || current.positionAt < at)
    ? { ...current, position, positionAt: at }
    : undefined;
}

function paused(current: OfflineItem | undefined, pauseRevision: string): OfflineItem | undefined {
  if (current?.state !== 'queued' && current?.state !== 'preparing' && current?.state !== 'downloading') return;
  return { ...current, state: 'paused', error: null, pauseRevision };
}

const done = <T>(req: IDBRequest<T>) =>
  new Promise<T>((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });

const finished = (tx: IDBTransaction) =>
  new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    // Request errors bubble before tx.error is populated. Wait for rollback
    // so the caller sees the actual error and can safely retry a chunk.
    tx.onabort = () => reject(tx.error ?? new DOMException('Aborted', 'AbortError'));
  });

const chunkRange = (id: string) => IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER]);

export function idbStore(factory: IDBFactory = indexedDB, owner?: string, onBlocked?: (blocked: boolean) => void): OfflineStore & { close(): void } {
  let opening: Promise<IDBDatabase> | null = null;
  let useBuffers = false;
  const db = () =>
    (opening ??= new Promise<IDBDatabase>((resolve, reject) => {
      const req = factory.open(DB_NAME, 2);
      req.onupgradeneeded = () => {
        const d = req.result;
        if (!d.objectStoreNames.contains(ITEMS)) d.createObjectStore(ITEMS, { keyPath: 'id' });
        if (!d.objectStoreNames.contains(CHUNKS)) d.createObjectStore(CHUNKS, { keyPath: ['item', 'index'] });
        if (!d.objectStoreNames.contains(PROGRESS)) d.createObjectStore(PROGRESS, { keyPath: 'key' });
        if (!d.objectStoreNames.contains(QUEUE)) d.createObjectStore(QUEUE);
      };
      req.onblocked = () => onBlocked?.(true);
      req.onsuccess = () => {
        const connection = req.result;
        connection.onversionchange = () => {
          connection.close();
          opening = null;
        };
        onBlocked?.(false);
        resolve(connection);
      };
      req.onerror = () => {
        opening = null;
        onBlocked?.(false);
        reject(req.error ?? new Error('This browser can’t save downloads'));
      };
    }));

  async function write(stores: string[], fn: (tx: IDBTransaction) => void) {
    const tx = (await db()).transaction(owner ? [...stores, QUEUE] : stores, 'readwrite');
    const result = finished(tx);
    if (!owner) {
      fn(tx);
    } else {
      const lookup = tx.objectStore(QUEUE).get(LEASE);
      lookup.onsuccess = () => {
        const lease = lookup.result as QueueLease | undefined;
        if (lease?.owner === owner && lease.expires > Date.now()) fn(tx);
        else tx.abort();
      };
    }
    await result;
  }

  // A worker that read a queued item just before another tab removed it must not put it back.
  function writeItem(item: OfflineItem, stores: string[], fn: (tx: IDBTransaction) => void) {
    return write(stores, (tx) => {
      if (!owner) return fn(tx);
      const current = tx.objectStore(ITEMS).get(item.id);
      current.onsuccess = () => {
        if (sameDownloadWorker(current.result as OfflineItem | undefined, item)) fn(tx);
        else tx.abort();
      };
    });
  }

  return {
    close() {
      const connection = opening;
      opening = null;
      void connection?.then((db) => db.close(), () => {});
    },
    async claimQueue(nextOwner, expires) {
      const tx = (await db()).transaction(QUEUE, 'readwrite');
      const result = finished(tx);
      const queue = tx.objectStore(QUEUE);
      let claimed = false;
      const lookup = queue.get(LEASE);
      lookup.onsuccess = () => {
        const current = lookup.result as QueueLease | undefined;
        if (current && current.owner !== nextOwner && current.expires > Date.now()) return;
        queue.put({ owner: nextOwner, expires }, LEASE);
        claimed = true;
      };
      await result;
      return claimed;
    },
    async releaseQueue(oldOwner) {
      const tx = (await db()).transaction(QUEUE, 'readwrite');
      const result = finished(tx);
      const queue = tx.objectStore(QUEUE);
      const lookup = queue.get(LEASE);
      lookup.onsuccess = () => {
        if ((lookup.result as QueueLease | undefined)?.owner === oldOwner) queue.delete(LEASE);
      };
      await result;
    },
    async items() {
      return done((await db()).transaction(ITEMS).objectStore(ITEMS).getAll() as IDBRequest<OfflineItem[]>);
    },
    async get(id) {
      return done((await db()).transaction(ITEMS).objectStore(ITEMS).get(id) as IDBRequest<OfflineItem | undefined>);
    },
    put: (item) => writeItem(item, [ITEMS], (tx) => tx.objectStore(ITEMS).put(item)),
    async update(id, change) {
      let updated: OfflineItem | undefined;
      await write([ITEMS], (tx) => {
        const store = tx.objectStore(ITEMS);
        const row = store.get(id);
        row.onsuccess = () => {
          if (row.result) updated = change(row.result as OfflineItem);
          if (updated) store.put(updated);
        };
      });
      return updated;
    },
    pause(id, revision) {
      return this.update(id, (current) => paused(current, revision));
    },
    savePosition(expected, position, at = Date.now()) {
      return this.update(expected.id, (current) => withPosition(current, expected, position, at));
    },
    async putChunk(item, index, blob) {
      const save = (data: Chunk['data']) => writeItem(item, [ITEMS, CHUNKS], (tx) => {
        tx.objectStore(CHUNKS).put({ item: item.id, index, data });
        tx.objectStore(ITEMS).put(item);
      });
      if (!useBuffers) {
        try {
          return await save(blob);
        } catch (error) {
          // WebKit can allow IndexedDB but refuse file-backed Blobs in a
          // temporary session. Never retry quota errors or lost queue leases.
          if (!(error instanceof DOMException && error.name === 'UnknownError' && /blob/i.test(error.message))) throw error;
        }
      }
      // Convert one chunk outside the transaction. save rechecks the lease
      // and item revision before committing the bytes and updated progress.
      await save(await blob.arrayBuffer());
      useBuffers = true;
    },
    async chunks(id) {
      const rows = await done((await db()).transaction(CHUNKS).objectStore(CHUNKS).getAll(chunkRange(id)) as IDBRequest<Chunk[]>);
      return rows.sort((a, b) => a.index - b.index).map(({ data }) => data instanceof Blob ? data : new Blob([data]));
    },
    async contiguousSize(id, count) {
      const req = (await db()).transaction(CHUNKS).objectStore(CHUNKS).openCursor(chunkRange(id));
      return new Promise((resolve, reject) => {
        let index = 0;
        let size = 0;
        req.onsuccess = () => {
          const row = req.result;
          if (!row) return resolve(index === count ? size : null);
          if (row.value.index !== index++ || index > count) return resolve(null);
          const { data } = row.value as Chunk;
          size += data instanceof Blob ? data.size : data.byteLength;
          row.continue();
        };
        req.onerror = () => reject(req.error);
      });
    },
    resetChunks: (item) => writeItem(item, [ITEMS, CHUNKS], (tx) => {
      tx.objectStore(CHUNKS).delete(chunkRange(item.id));
      tx.objectStore(ITEMS).put(item);
    }),
    remove: (id) =>
      write([ITEMS, CHUNKS], (tx) => {
        tx.objectStore(CHUNKS).delete(chunkRange(id));
        tx.objectStore(ITEMS).delete(id);
      }),
    async pending() {
      return done((await db()).transaction(PROGRESS).objectStore(PROGRESS).getAll() as IDBRequest<PendingProgress[]>);
    },
    putPending: (p) => write([PROGRESS], (tx) => {
      const store = tx.objectStore(PROGRESS);
      const previous = store.get(p.key);
      previous.onsuccess = () => {
        const saved = previous.result as PendingProgress | undefined;
        if (!saved || saved.at <= p.at) store.put(p);
      };
    }),
    removePending: (report) => write([PROGRESS], (tx) => {
      const store = tx.objectStore(PROGRESS);
      const current = store.get(report.key);
      current.onsuccess = () => {
        if (sameProgress(current.result as PendingProgress | undefined, report)) store.delete(report.key);
      };
    }),
  };
}

/** Same behaviour in memory (tests, and browsers where IndexedDB is unavailable). */
export function memoryStore(opts: { quotaBytes?: number } = {}): OfflineStore & { stored(): number } {
  const items = new Map<string, OfflineItem>();
  const chunks = new Map<string, Map<number, Blob>>();
  const pending = new Map<string, PendingProgress>();
  const stored = () => [...chunks.values()].reduce((n, m) => n + [...m.values()].reduce((s, b) => s + b.size, 0), 0);
  const copy = <T>(v: T): T => structuredClone(v);
  let lease: QueueLease | null = null;
  return {
    stored,
    async claimQueue(owner, expires) {
      if (lease && lease.owner !== owner && lease.expires > Date.now()) return false;
      lease = { owner, expires };
      return true;
    },
    async releaseQueue(owner) {
      if (lease?.owner === owner) lease = null;
    },
    async items() {
      return [...items.values()].map(copy);
    },
    async get(id) {
      const v = items.get(id);
      return v && copy(v);
    },
    async put(item) {
      items.set(item.id, copy(item));
    },
    async update(id, change) {
      const current = items.get(id);
      const updated = current && change(copy(current));
      if (updated) items.set(id, copy(updated));
      return updated;
    },
    pause(id, revision) {
      return this.update(id, (current) => paused(current, revision));
    },
    savePosition(expected, position, at = Date.now()) {
      return this.update(expected.id, (current) => withPosition(current, expected, position, at));
    },
    async putChunk(item, index, data) {
      if (opts.quotaBytes != null && stored() + data.size > opts.quotaBytes) throw new DOMException('Quota exceeded', 'QuotaExceededError');
      const m = chunks.get(item.id) ?? new Map<number, Blob>();
      m.set(index, data);
      chunks.set(item.id, m);
      items.set(item.id, copy(item));
    },
    async chunks(id) {
      return [...(chunks.get(id) ?? new Map<number, Blob>()).entries()].sort((a, b) => a[0] - b[0]).map(([, b]) => b);
    },
    async contiguousSize(id, count) {
      const parts = chunks.get(id);
      if ((parts?.size ?? 0) !== count) return null;
      let size = 0;
      for (let index = 0; index < count; index++) {
        const part = parts?.get(index);
        if (!part) return null;
        size += part.size;
      }
      return size;
    },
    async resetChunks(item) {
      chunks.delete(item.id);
      items.set(item.id, copy(item));
    },
    async remove(id) {
      chunks.delete(id);
      items.delete(id);
    },
    async pending() {
      return [...pending.values()].map(copy);
    },
    async putPending(p) {
      if ((pending.get(p.key)?.at ?? -Infinity) <= p.at) pending.set(p.key, copy(p));
    },
    async removePending(report) {
      if (sameProgress(pending.get(report.key), report)) pending.delete(report.key);
    },
  };
}
