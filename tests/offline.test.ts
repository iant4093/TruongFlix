import { describe, expect, it, vi } from 'vitest';
import { _resetOffline, flushProgress, queueProgress, runDownload, type EngineDeps } from '../src/remote/offline';
import {
  INTERRUPTED,
  STORAGE_FULL,
  downloadFraction,
  mergeProgress,
  newItem,
  nextRange,
  parseContentRange,
  retryDelay,
  spaceProblem,
  statusText,
  type OfflineItem,
} from '../src/remote/offlineLogic';
import { memoryStore, type OfflineStore } from '../src/remote/offlineStore';

const BYTES = new Uint8Array([10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
const MB = 1024 * 1024;

function fakePc(opts: { mode?: 'file' | 'convert'; bytes?: Uint8Array; estimate?: number | null; readyAfter?: number; etag?: string; fail?: (n: number) => boolean } = {}) {
  const bytes = opts.bytes ?? BYTES;
  const ranges: string[] = [];
  let polls = 0;
  let fetches = 0;
  const api = vi.fn(async (path: string) => {
    if (path === '/download')
      return {
        token: 't1',
        url: '/stream/t1/download.mp4',
        mode: opts.mode ?? 'file',
        mime: 'video/mp4',
        quality: { res: '720', level: 'high' },
        itemKey: 'movie-2',
        title: 'Family film',
        subtitle: null,
        duration: 100,
        estimate: opts.estimate === undefined ? bytes.length : opts.estimate,
        chapters: [],
        segments: [],
        stinger: null,
      };
    if (path.startsWith('/download/status')) {
      polls++;
      const ready = polls >= (opts.readyAfter ?? 1);
      return { state: ready ? 'ready' : 'converting', progress: ready ? 1 : polls / (opts.readyAfter ?? 1), error: null };
    }
    return { ok: true };
  });
  const fetch = vi.fn(async (_url: string, init: RequestInit) => {
    const range = (init.headers as Record<string, string>).Range;
    ranges.push(range);
    if (opts.fail?.(++fetches)) throw new TypeError('Failed to fetch');
    const [s, e] = range.slice('bytes='.length).split('-').map(Number);
    if (s >= bytes.length) {
      return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${bytes.length}` } });
    }
    const end = Math.min(e, bytes.length - 1);
    const headers = new Headers({ 'Content-Range': `bytes ${s}-${end}/${bytes.length}` });
    if (opts.etag) headers.set('ETag', opts.etag);
    return new Response(bytes.slice(s, end + 1), { status: 206, headers });
  });
  return { api, fetch, ranges, polls: () => polls };
}

function deps(pc: ReturnType<typeof fakePc>, store: OfflineStore, patch: Partial<EngineDeps> = {}): EngineDeps & { changes: OfflineItem[] } {
  const changes: OfflineItem[] = [];
  return {
    store,
    api: pc.api as never,
    fetch: pc.fetch,
    estimate: async () => ({ quota: 10_000 * MB, usage: 0 }),
    sleep: async () => {},
    onChange: (i) => changes.push(i),
    signal: new AbortController().signal,
    chunkBytes: 4,
    changes,
    ...patch,
  };
}

const item = (patch: Partial<OfflineItem> = {}) =>
  ({ ...newItem({ profile: 1, type: 'movie', mediaId: 2, title: 'Family film', subtitle: null, requested: { res: '720', level: 'high' } }), ...patch }) as OfflineItem;

async function storedBytes(store: OfflineStore, id: string) {
  const parts = await Promise.all((await store.chunks(id)).map(async (b) => new Uint8Array(await b.arrayBuffer())));
  return parts.flatMap((p) => [...p]);
}

describe('saving a title in the browser', () => {
  it('cancels the corresponding host request when preparation is paused', async () => {
    const controller = new AbortController();
    const store = memoryStore();
    const api = vi.fn((path: string, init?: { signal?: AbortSignal }) => {
      if (path !== '/download') return Promise.resolve({ ok: true });
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('Paused', 'AbortError')), { once: true });
      });
    });
    const result = runDownload(item(), deps(fakePc(), store, { api: api as never, signal: controller.signal }));
    const cancelled = expect(result).rejects.toMatchObject({ name: 'AbortError' });
    await vi.waitFor(() => expect(api).toHaveBeenCalledWith('/download', expect.anything()));
    controller.abort();
    await cancelled;
    const request = api.mock.calls[0][1] as { body: { operation: string } };
    expect(api).toHaveBeenCalledWith('/download/cancel', expect.objectContaining({ body: { operation: request.body.operation } }));
  });

  it('keeps newer playback when a paused tab reports late, while allowing a later rewind', async () => {
    const store = memoryStore();
    const original = item({ state: 'done', duration: 2000 });
    await store.put(original);
    await store.savePosition(original, 200, 100);
    await store.savePosition(original, 1600, 500);
    expect(await store.savePosition(original, 200, 100)).toBeUndefined();
    expect(await store.get(original.id)).toMatchObject({ position: 1600, positionAt: 500 });
    expect(await store.savePosition(original, 60, 600)).toMatchObject({ position: 60 });
  });

  it('keeps a deleted or replaced download deleted when an old player saves its position', async () => {
    const store = memoryStore();
    const original = item({ state: 'done' });
    await store.put(original);
    expect(await store.savePosition(original, 24)).toMatchObject({ position: 24 });
    await store.remove(original.id);
    expect(await store.savePosition(original, 90)).toBeUndefined();
    expect(await store.get(original.id)).toBeUndefined();
    const replacement = { ...original, createdAt: original.createdAt + 1 };
    await store.put(replacement);
    expect(await store.savePosition(original, 90)).toBeUndefined();
    expect(await store.get(original.id)).toMatchObject({ position: 0 });
  });

  it('stores the file in ranged chunks and reports progress', async () => {
    const pc = fakePc();
    const store = memoryStore();
    const d = deps(pc, store);
    const done = await runDownload(item(), d);
    expect(done).toMatchObject({ state: 'done', bytes: 10, chunks: 3, total: 10, mode: 'file', quality: { res: '720', level: 'high' } });
    expect(pc.ranges).toEqual(['bytes=0-3', 'bytes=4-7', 'bytes=8-9']);
    expect(await storedBytes(store, done.id)).toEqual([...BYTES]);
    const progress = d.changes.filter((c) => c.state === 'downloading').map((c) => c.bytes);
    expect(progress).toEqual([0, 4, 8, 10]);
    expect(pc.api).toHaveBeenCalledWith('/download', expect.objectContaining({ body: expect.objectContaining({ profile: 1, type: 'movie', id: 2, quality: { res: '720', level: 'high' } }) }));
    // The PC's copy is released once the browser has it.
    expect(pc.api).toHaveBeenCalledWith('/stop', { body: { token: 't1' } });
    expect(await store.get(done.id)).toMatchObject({ state: 'done' });
  });

  it('pauses after repeated network errors and continues where it stopped', async () => {
    const store = memoryStore();
    const flaky = fakePc({ fail: (n) => n > 1 });
    const paused = await runDownload(item(), deps(flaky, store));
    expect(paused).toMatchObject({ state: 'paused', error: INTERRUPTED, bytes: 4, chunks: 1 });
    expect(flaky.ranges.length).toBe(1 + 6);

    const healthy = fakePc();
    const done = await runDownload((await store.get(paused.id))!, deps(healthy, store));
    expect(done.state).toBe('done');
    expect(healthy.ranges[0]).toBe('bytes=4-7');
    expect(await storedBytes(store, done.id)).toEqual([...BYTES]);
  });

  it.each([new Uint8Array([5, 6, 7]), BYTES.map((value) => value + 10)])(
    'restarts a partial download after the source file is replaced (%s)',
    async (bytes) => {
      const store = memoryStore();
      const old = fakePc({ etag: '"old"', fail: (n) => n > 1 });
      const paused = await runDownload(item(), deps(old, store));
      expect(paused.bytes).toBe(4);
      const replacement = fakePc({ bytes, etag: '"new"' });
      const done = await runDownload(paused, deps(replacement, store));
      expect(replacement.ranges.slice(0, 2)).toEqual(['bytes=4-7', 'bytes=0-3']);
      expect(done).toMatchObject({ state: 'done', bytes: bytes.length, validator: '"new"' });
      expect(await storedBytes(store, done.id)).toEqual([...bytes]);
    },
  );

  it('retries the same range after a chunk transaction fails', async () => {
    const store = memoryStore();
    const append = store.putChunk;
    store.putChunk = vi.fn(append).mockRejectedValueOnce(new Error('Temporary write failure'));
    const pc = fakePc();

    const done = await runDownload(item(), deps(pc, store));

    expect(pc.ranges.slice(0, 2)).toEqual(['bytes=0-3', 'bytes=0-3']);
    expect(done).toMatchObject({ state: 'done', bytes: 10, chunks: 3 });
    expect(await storedBytes(store, done.id)).toEqual([...BYTES]);
  });

  it('starts over if a legacy download has missing chunks', async () => {
    const store = memoryStore();
    const partial = item({ mode: 'file', bytes: 8, chunks: 2, total: 10 });
    await store.putChunk(partial, 1, new Blob([BYTES.slice(4, 8)]));
    const pc = fakePc();

    const done = await runDownload(partial, deps(pc, store));

    expect(pc.ranges[0]).toBe('bytes=0-3');
    expect(done.state).toBe('done');
    expect(await storedBytes(store, done.id)).toEqual([...BYTES]);
  });

  it('waits for the PC to convert and never mixes bytes from an earlier conversion', async () => {
    const store = memoryStore();
    const partial = item({ mode: 'convert', bytes: 4, chunks: 1, total: 10 });
    await store.putChunk(partial, 0, new Blob([new Uint8Array([99, 99, 99, 99])]));
    const pc = fakePc({ mode: 'convert', readyAfter: 3 });
    const d = deps(pc, store);
    const done = await runDownload(partial, d);
    expect(done.state).toBe('done');
    expect(pc.polls()).toBeGreaterThanOrEqual(3);
    expect(d.changes.some((c) => c.state === 'preparing' && c.prepare > 0 && c.prepare < 1)).toBe(true);
    expect(pc.ranges[0]).toBe('bytes=0-3');
    expect(await storedBytes(store, done.id)).toEqual([...BYTES]);
  });

  it('carries on a paused conversion the PC still has, keeping the saved bytes', async () => {
    const store = memoryStore();
    const flaky = fakePc({ mode: 'convert', fail: (n) => n > 1 });
    const paused = await runDownload(item(), deps(flaky, store));
    expect(paused).toMatchObject({ state: 'paused', bytes: 4, job: { token: 't1' } });
    // Paused, not ended: the conversion is kept for the next try.
    expect(flaky.api).not.toHaveBeenCalledWith('/stop', expect.anything());

    const pc = fakePc({ mode: 'convert' });
    const done = await runDownload((await store.get(paused.id))!, deps(pc, store));
    expect(done).toMatchObject({ state: 'done', job: null });
    expect(pc.api).not.toHaveBeenCalledWith('/download', expect.anything());
    expect(pc.ranges[0]).toBe('bytes=4-7');
    expect(await storedBytes(store, done.id)).toEqual([...BYTES]);
  });

  it('refuses a download that won’t fit, before fetching anything', async () => {
    const pc = fakePc({ estimate: 2000 * MB });
    const res = await runDownload(item(), deps(pc, memoryStore(), { estimate: async () => ({ quota: 1000 * MB, usage: 200 * MB }) }));
    expect(res.state).toBe('failed');
    expect(res.error).toMatch(/Not enough storage.*2\.0 GB.*800 MB/);
    expect(pc.fetch).not.toHaveBeenCalled();
    expect(pc.api).toHaveBeenCalledWith('/stop', { body: { token: 't1' } });
  });

  it('pauses with a clear message when the browser runs out of space mid-download', async () => {
    const store = memoryStore({ quotaBytes: 6 });
    const res = await runDownload(item(), deps(fakePc(), store));
    expect(res).toMatchObject({ state: 'paused', error: STORAGE_FULL, bytes: 4, chunks: 1 });
    expect(store.stored()).toBe(4);
  });

  it('starts over when the file on the PC changed', async () => {
    const store = memoryStore();
    const old = item({ mode: 'file', bytes: 4, chunks: 1, total: 12 });
    await store.putChunk(old, 0, new Blob([new Uint8Array([1, 2, 3, 4])]));
    const pc = fakePc();
    const done = await runDownload(old, deps(pc, store));
    expect(pc.ranges[0]).toBe('bytes=4-7');
    expect(pc.ranges[1]).toBe('bytes=0-3');
    expect(done).toMatchObject({ state: 'done', total: 10, bytes: 10 });
    expect(await storedBytes(store, done.id)).toEqual([...BYTES]);
  });

  it('stops when paused', async () => {
    const ctrl = new AbortController();
    const pc = fakePc();
    pc.fetch.mockImplementationOnce(async () => {
      ctrl.abort();
      throw new DOMException('aborted', 'AbortError');
    });
    await expect(runDownload(item(), deps(pc, memoryStore(), { signal: ctrl.signal }))).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('shows refusals from the PC', async () => {
    const { ApiStatusError } = await import('../src/remote/api');
    const pc = fakePc();
    pc.api.mockImplementationOnce(async () => {
      throw new ApiStatusError(403, 'It’s bedtime');
    });
    await expect(runDownload(item(), deps(pc, memoryStore()))).resolves.toMatchObject({ state: 'failed', error: 'It’s bedtime' });
  });
});

it('sends a newer offline position saved while an earlier upload is in flight', async () => {
  const store = memoryStore();
  _resetOffline(store);
  let acknowledge!: (value: Response) => void;
  const response = new Promise<Response>((resolve) => { acknowledge = resolve; });
  const send = vi.fn()
    .mockReturnValueOnce(response)
    .mockImplementation(async () => new Response('{}', { status: 200 }));
  vi.stubGlobal('fetch', send);
  vi.stubGlobal('localStorage', { getItem: () => null });
  try {
    const progress = { profile: 1, type: 'movie' as const, id: 2, duration: 100 };
    await queueProgress({ ...progress, time: 12 }, 100);
    const first = flushProgress();
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    await queueProgress({ ...progress, time: 45 }, 101);
    acknowledge(new Response('{}', { status: 200 }));
    await first;
    await vi.waitFor(async () => expect(await store.pending()).toEqual([]));
    expect(send.mock.calls.map(([, args]) => JSON.parse(args.body).time)).toEqual([12, 45]);
  } finally {
    _resetOffline(null);
    vi.unstubAllGlobals();
  }
});

describe('offline helpers', () => {
  it('reads byte ranges', () => {
    expect(parseContentRange('bytes 0-99/1234')).toEqual({ start: 0, end: 99, total: 1234 });
    expect(parseContentRange('bytes 5-9/*')).toEqual({ start: 5, end: 9, total: null });
    expect(parseContentRange('bytes 9-5/10')).toBeNull();
    expect(parseContentRange(null)).toBeNull();
    expect(nextRange(0, null, 8)).toEqual({ start: 0, end: 7 });
    expect(nextRange(8, 10, 8)).toEqual({ start: 8, end: 9 });
    expect(nextRange(10, 10, 8)).toBeNull();
  });

  it('checks free space with a margin', () => {
    expect(spaceProblem(null, 10 * MB)).toBeNull();
    expect(spaceProblem({ quota: 1000 * MB, usage: 0 }, 900 * MB)).toBeNull();
    expect(spaceProblem({ quota: 1000 * MB, usage: 0 }, 990 * MB)).toMatch(/Not enough storage/);
    expect(spaceProblem({ quota: 1000 * MB, usage: 2000 * MB }, 1)).toMatch(/0 B is free/);
  });

  it('keeps the latest offline position per title', () => {
    const p = (time: number, id = 2) => ({ key: `1:movie:${id}`, profile: 1, type: 'movie' as const, id, time, duration: 100, at: time });
    expect(mergeProgress(mergeProgress([p(10)], p(3, 5)), p(40)).map((x) => [x.id, x.time])).toEqual([
      [5, 3],
      [2, 40],
    ]);
    expect([1, 2, 3, 9].map(retryDelay)).toEqual([1000, 2000, 4000, 30000]);
  });

  it('describes each state', () => {
    expect(statusText(item({ state: 'preparing', prepare: 0.42 }))).toBe('Preparing video · 42%');
    expect(statusText(item({ state: 'downloading', bytes: 25, total: 100 }))).toBe('Downloading · 25%');
    expect(statusText(item({ state: 'done', total: 3 * MB }))).toBe('3 MB');
    expect(statusText(item({ state: 'paused', error: STORAGE_FULL }))).toBe(STORAGE_FULL);
    expect(downloadFraction(item({ state: 'queued' }))).toBe(0);
  });
});

describe('progress saved offline', () => {
  it('retains only the unavailable drive’s progress and sends it when the server recovers', async () => {
    const store = memoryStore();
    _resetOffline(store);
    const synced: number[] = [];
    let mounted = false;
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: { body: string }) => {
      const { id } = JSON.parse(init.body);
      if (id === 1 && !mounted) return Response.json({ error: 'Waiting for the media folder.' }, { status: 503 });
      if (id === 2) return Response.json({ error: 'File unavailable.' }, { status: 404 });
      synced.push(id);
      return Response.json({});
    }));
    try {
      for (const id of [1, 2, 3]) await queueProgress({ profile: 1, id, type: 'movie', time: 41, duration: 120 }, id);
      await flushProgress();
      expect(synced).toEqual([3]);
      expect((await store.pending()).map((p) => p.id)).toEqual([1]);
      mounted = true;
      await flushProgress();
      expect(synced).toEqual([3, 1]);
      expect(await store.pending()).toHaveLength(0);
    } finally {
      vi.unstubAllGlobals();
      _resetOffline(null);
    }
  });

  it('retries with a fresh PIN unlock even if the previous request is still pending', async () => {
    const { rekeyProgress } = await import('../src/remote/offline');
    const store = memoryStore();
    _resetOffline(store);
    let rejectOld!: (response: Response) => void;
    const previous = new Promise<Response>(resolve => { rejectOld = resolve; });
    const keys: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: { body: string }) => {
      const { key } = JSON.parse(init.body);
      keys.push(key);
      return key === 'old' ? previous : Response.json({});
    }));
    try {
      await queueProgress({ profile: 1, profileKey: 'old', type: 'movie', id: 2, time: 60, duration: 100 });
      const first = flushProgress();
      await vi.waitFor(() => expect(keys).toEqual(['old']));
      await rekeyProgress(1, 'new');
      const retry = flushProgress();
      rejectOld(Response.json({ error: 'This profile is locked' }, { status: 403 }));
      await Promise.all([first, retry]);
      expect(keys).toEqual(['old', 'new']);
      expect(await store.pending()).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
      _resetOffline(null);
    }
  });

  it('keeps a locked profile’s progress until its PIN is entered again', async () => {
    const { _resetOffline, flushProgress, queueProgress, rekeyProgress } = await import('../src/remote/offline');
    const store = memoryStore();
    _resetOffline(store);
    const sent: unknown[] = [];
    let unlocked = false;
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: { body: string }) => {
      const body = JSON.parse(init.body);
      if (body.key !== 'new' || !unlocked) return new Response(JSON.stringify({ error: 'This profile is locked' }), { status: 403 });
      sent.push(body);
      return new Response('{}', { status: 200 });
    }));
    try {
      await queueProgress({ profile: 3, profileKey: 'old', type: 'movie', id: 2, time: 60, duration: 100 });
      await flushProgress();
      expect(await store.pending()).toHaveLength(1);
      unlocked = true;
      await rekeyProgress(3, 'new');
      await flushProgress();
      expect(sent).toEqual([expect.objectContaining({ profile: 3, key: 'new', time: 60 })]);
      expect(await store.pending()).toHaveLength(0);
    } finally {
      vi.unstubAllGlobals();
      _resetOffline(null);
    }
  });
});

describe('browser queue controls across tabs', () => {
  it('unlocks downloads without restoring removed entries or reverting completed and paused copies', async () => {
    const { rekeyProgress } = await import('../src/remote/offline');
    const store = memoryStore();
    _resetOffline(store);
    try {
      const original = item({ state: 'queued', profileKey: 'old' });
      const completed = { ...original, id: 'completed' };
      const paused = { ...original, id: 'paused' };
      const locked = { ...original, id: 'locked', state: 'paused' as const, error: 'Waiting for this profile’s PIN: open it again to continue' };
      const stale = [original, completed, paused, locked];
      vi.spyOn(store, 'items').mockResolvedValueOnce(stale);
      await store.put({ ...completed, state: 'done', bytes: 100, chunks: 1 });
      await store.put(paused);
      await store.pause(paused.id, 'other-tab');
      await store.put(locked);
      await rekeyProgress(1, 'new');
      expect(await store.get(original.id)).toBeUndefined();
      expect(await store.get(completed.id)).toMatchObject({ state: 'done', bytes: 100, chunks: 1 });
      expect(await store.get(paused.id)).toMatchObject({ state: 'paused', pauseRevision: 'other-tab' });
      expect(await store.get(locked.id)).toMatchObject({ state: 'queued', profileKey: 'new', error: null });
    } finally {
      _resetOffline(null);
    }
  });

  it('requeues only interrupted downloads for the recovered library', async () => {
    const { resumeInterrupted } = await import('../src/remote/offline');
    const store = memoryStore();
    _resetOffline(store);
    try {
      const paused = item({ state: 'paused', error: INTERRUPTED, generation: 'home' });
      await store.put(paused);
      await store.put({ ...paused, id: 'manual', error: null });
      await store.put({ ...paused, id: 'full', error: STORAGE_FULL });
      await store.put({ ...paused, id: 'other', generation: 'other' });
      await resumeInterrupted('home');
      expect((await store.get(paused.id))?.state).toBe('queued');
      for (const id of ['manual','full','other']) expect((await store.get(id))?.state).toBe('paused');
    } finally {
      _resetOffline(null);
    }
  });

  it('reconnection respects a manual pause in another tab', async () => {
    const { resumeDownload } = await import('../src/remote/offline');
    const store = memoryStore();
    _resetOffline(store);
    try {
      const interrupted = item({ state: 'paused', error: INTERRUPTED });
      await store.put({ ...interrupted, state: 'downloading', error: null });
      await store.pause(interrupted.id, 'paused');
      await resumeDownload(interrupted.id, interrupted);
      expect(await store.get(interrupted.id)).toMatchObject({ state: 'paused', error: null });
      await resumeDownload(interrupted.id);
      expect(await store.get(interrupted.id)).toMatchObject({ state: 'queued' });
    } finally {
      _resetOffline(null);
    }
  });
});
