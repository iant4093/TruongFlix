import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { renderHook } from '@testing-library/react';
import Database from '@tauri-apps/plugin-sql';
import { ApiError } from '../src/lib/apiError';
import { queueKey } from '../src/lib/library';
import { getDb } from '../src/services/db';
import { playbackChoices, profileSync } from '../src/services/profileSync';
import { useRemoteSync } from '../src/remote/profileSync';
import { connectProfile, currentChoices, editChoices } from '../src/lib/profileStore';
import { checkChanges, chooseLanguage, type SyncClient, type SyncReply } from '../src/lib/profileSync';
import { appendQueue, replaceQueue, useVideoQueue } from '../src/lib/videoQueue';
import type { Profile } from '../src/types/media';
import { memoryDb } from './sqlite';

vi.mock('@tauri-apps/plugin-sql', () => ({ default: { load: vi.fn() } }));
const db = memoryDb();
const me = { id: 1, role: 'admin', maturity: 'all' } as Profile;
const kid = { id: 2, role: 'user', maturity: 'kids' } as Profile;
const track = { id: 6, type: 'movie' as const, label: 'Moon', resume: 0 };
const episode = { ...track, type: 'episode' as const };
const film = { ...track, id: 7 };
const device = () =>
  profileSync(() => me, {
    queue: async ({ keys }) => keys.map((k) => [track, episode, film].find((t) => queueKey(t) === k)!),
  });
beforeAll(async () => {
  vi.mocked(Database.load).mockResolvedValue(db as never);
  await (
    await getDb()
  ).execute("INSERT OR IGNORE INTO profiles(id,name,color) VALUES(1,'Adult','red'),(2,'Kids','green')");
});
afterAll(() => db.raw.close());

it('merges simultaneous device edits, remembers languages by series and only resolves the queue on changes', async () => {
  const queue = vi.fn(async () => [track]);
  const web = profileSync(() => me, { queue });
  const desktop = profileSync(() => me, { queue });
  const first = await web({ changes: { queue: ['movie:42'], ...chooseLanguage('tv-2', {}, 'sub', 'off') } });
  expect(first?.queue).toEqual([track]);
  expect(queue).toHaveBeenCalledWith({ keys: ['movie:42'] });
  await Promise.all([
    desktop({ queueRevision: first?.queueRevision, changes: { layout: 'List', density: 'Small', speed: 1.25 } }),
    web({
      queueRevision: first?.queueRevision,
      changes: { tvMode: 'All titles', ...chooseLanguage('movies', {}, 'audio', 'fra') },
    }),
  ]);
  const next = await web({ since: first?.revision, queueRevision: first?.queueRevision });
  expect(next?.choices).toMatchObject({ layout: 'List', tvMode: 'All titles', density: 'Small' });
  expect(await playbackChoices(me)).toMatchObject({
    speed: 1.25,
    languages: { 'tv-2': { sub: 'off' }, movies: { audio: 'fra' } },
  });
  expect(chooseLanguage('movies', { audio: 'fra' }, 'sub', 'off')).toEqual({ languages: { movies: { audio: 'fra' } } });
  expect(await web({ since: next?.revision })).toBeNull();
  expect(queue).toHaveBeenCalledTimes(1);
  expect(await profileSync(() => kid, { queue })({})).toMatchObject({ queue: [], choices: {} });
  const limited = profileSync(() => ({ ...me, role: 'user', video_access: '[]' }), { queue: async () => [] });
  expect(await limited({ since: next?.revision, queueRevision: first?.queueRevision })).toMatchObject({ queue: [] });
});

it('rejects a stale queue edit while allowing unrelated changes from another client', async () => {
  const sync = profileSync(() => me, { queue: async () => [track] });
  const first = await sync({});
  await sync({ changes: { layout: 'Posters' } });
  const current = await sync({ expectedQueueRevision: first?.queueRevision, changes: { queue: ['movie-6'] } });
  expect(current?.queue).toEqual([track]);
  await expect(sync({ expectedQueueRevision: first?.queueRevision, changes: { queue: [] } })).rejects.toThrow('queue changed');
  expect((await sync({}))?.queueRevision).toEqual(current?.queueRevision);
});

it.each(['desktop', 'web'])('preserves simultaneous additions and newer preferences from %s', async (platform) => {
  const other = device();
  const sync = device();
  await other({ changes: { queue: [queueKey(track)], speed: 1 } });
  if (platform === 'web') {
    vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
      const request = init.body
        ? JSON.parse(String(init.body))
        : Object.fromEntries(new URL(path, 'http://localhost').searchParams);
      try {
        return Response.json(await sync(request));
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
        return Response.json({ error: error.message }, { status: error.status });
      }
    });
  }
  const close = platform === 'web' ? renderHook(() => useRemoteSync(me)).unmount : connectProfile(me.id, sync);
  try {
    await vi.waitFor(() => expect(useVideoQueue.getState().tracks).toEqual([track]));
    await other({ changes: { queue: [track, episode].map(queueKey) } });
    appendQueue(me.id, [film]);
    editChoices({ speed: 1.75 });
    await vi.waitFor(async () =>
      expect(await other({})).toMatchObject({ queue: [track, episode, film], choices: { speed: 1.75 } })
    );
    expect(useVideoQueue.getState().tracks).toEqual([track, episode, film]);
  } finally {
    close();
    vi.unstubAllGlobals();
  }
});

it('merges additions during hydration and removes only the played title during a poll', async () => {
  const other = device();
  await other({ changes: { queue: [queueKey(track)] } });
  const close = connectProfile(me.id, device());
  try {
    appendQueue(me.id, [episode]);
    await vi.waitFor(async () => expect((await other({}))?.queue).toEqual([track, episode]));
    await other({ changes: { queue: [film, episode, track].map(queueKey) } });
    window.dispatchEvent(new Event('focus'));
    replaceQueue(me.id, [episode]);
    await vi.waitFor(async () => expect((await other({}))?.queue).toEqual([film, episode]));
    expect(useVideoQueue.getState().tracks).toEqual([film, episode]);
  } finally {
    close();
  }
});

it('reads the queue before retrying Play next after opening offline and deduplicates simultaneous adds', async () => {
  const other = device();
  const send = vi.fn<SyncClient>(device()).mockRejectedValueOnce(Error('Offline'));
  await other({ changes: { queue: [queueKey(track)], speed: 1 } });
  const close = connectProfile(me.id, send);
  try {
    await Promise.resolve();
    appendQueue(me.id, [episode], true);
    await vi.waitFor(async () => expect((await other({}))?.queue).toEqual([episode, track]));
    expect(send.mock.calls[1][0].changes).toBeUndefined();
    const remote = await other({ changes: { queue: [episode, track, film].map(queueKey), speed: 1.25 } });
    appendQueue(me.id, [film]);
    await vi.waitFor(() => expect(currentChoices().speed).toBe(1.25));
    expect((await other({}))?.queueRevision).toBe(remote?.queueRevision);
    expect(useVideoQueue.getState().tracks).toEqual([episode, track, film]);
  } finally {
    close();
  }
});

it('applies rapid local reorders relative to the write still in flight', async () => {
  const other = device();
  await other({ changes: { queue: [queueKey(track)] } });
  const close = connectProfile(me.id, device());
  try {
    await vi.waitFor(() => expect(useVideoQueue.getState().tracks).toEqual([track]));
    appendQueue(me.id, [episode, film]);
    replaceQueue(me.id, [episode, track, film]);
    replaceQueue(me.id, [episode, film, track]);
    await vi.waitFor(async () => expect((await other({}))?.queue).toEqual([episode, film, track]));
    expect(useVideoQueue.getState().conflict).toBeFalsy();
  } finally {
    close();
  }
});

it('bounds immediate retries and resumes on the next poll after repeated contention', async () => {
  let writes = 0;
  const sync = device();
  await sync({ changes: { queue: [queueKey(track)] } });
  const close = connectProfile(me.id, async (request) => {
    if (request.changes?.queue && ++writes < 3) throw new ApiError(409, 'Queue changed');
    return sync(request);
  });
  try {
    await vi.waitFor(() => expect(useVideoQueue.getState().tracks).toEqual([track]));
    appendQueue(me.id, [episode]);
    await vi.waitFor(() => expect(writes).toBe(2));
    expect((await sync({}))?.queue).toEqual([track]);
    window.dispatchEvent(new Event('focus'));
    await vi.waitFor(async () => expect((await sync({}))?.queue).toEqual([track, episode]));
    expect(writes).toBe(3);
  } finally {
    close();
  }
});

it('keeps a concurrent reorder, reports the conflict and lets the viewer retry against the refreshed order', async () => {
  const other = device();
  await other({ changes: { queue: [track, episode, film].map(queueKey) } });
  const close = connectProfile(me.id, device());
  try {
    await vi.waitFor(() => expect(useVideoQueue.getState().tracks).toEqual([track, episode, film]));
    const remote = await other({ changes: { queue: [episode, track, film].map(queueKey) } });
    replaceQueue(me.id, [track, film, episode]);
    editChoices({ speed: 2 });
    await vi.waitFor(() => expect(useVideoQueue.getState().conflict).toBe(true));
    expect(useVideoQueue.getState().tracks).toEqual(remote?.queue);
    expect(await other({})).toMatchObject({ queueRevision: remote?.queueRevision, choices: { speed: 2 } });
    replaceQueue(me.id, [film, episode, track]);
    await vi.waitFor(async () => expect((await other({}))?.queue).toEqual([film, episode, track]));
    expect(useVideoQueue.getState().conflict).toBeFalsy();
  } finally {
    close();
  }
});

it('validates preferences and discards unauthorized late reads', async () => {
  for (const value of [
    { file: '/folder' },
    { speed: 4 },
    { homeMode: 'never' },
    { queue: ['/Movies/A'] },
    { albums: [{ id: '1', title: 'Title', artist: 'Name', cover: 'file:///home' }] },
    { tvRule: { sort: 'Title', desc: false, filter: { location: 'private' } } },
    { languages: { movies: { audio: '../file' } } },
    { downloadQuality: { res: '720', level: 'top' } },
    { subStyle: { size: 'small', background: 'color' } },
  ]) {
    expect(() => checkChanges(value, false)).toThrow();
  }
  let current = me;
  const exchange = profileSync(() => current, {
    queue: async () => {
      current = kid;
      return [track];
    },
  });
  await expect(exchange({ changes: { queue: ['movie-6'] } })).rejects.toThrow('Profile changed');
});

it('keeps a local edit during hydration, does not echo a remote queue and cancels stale profile responses', async () => {
  let reply!: (r: SyncReply) => void;
  const call = vi.fn(() => new Promise<SyncReply>((resolve) => (reply = resolve)));
  const end = connectProfile(1, call);
  editChoices({ layout: 'Landscape' });
  reply({ revision: 'a', queueRevision: '1', choices: { layout: 'List', speed: 1.5 }, queue: [track] });
  await Promise.resolve();
  expect(currentChoices()).toEqual({ speed: 1.5, layout: 'Landscape' });
  expect(useVideoQueue.getState().tracks).toEqual([track]);
  expect(call).toHaveBeenLastCalledWith(expect.objectContaining({ changes: { layout: 'Landscape' } }));
  reply({ revision: 'b', queueRevision: '1', choices: currentChoices() });
  await Promise.resolve();
  appendQueue(1, [{ ...track, id: 7, type: 'episode' }]);
  expect(call).toHaveBeenLastCalledWith(expect.objectContaining({ changes: { queue: ['movie-6', 'episode-7'] } }));
  end();
  const leave = connectProfile(2, async () => null);
  reply({ revision: 'c', queueRevision: '2', choices: { speed: 2 }, queue: [track] });
  await Promise.resolve();
  expect(currentChoices()).toEqual({});
  expect(useVideoQueue.getState()).toEqual({ owner: 2, tracks: [] });
  leave();
});

it('retries unsent changes on reconnect without losing newer edits', async () => {
  const send = vi.fn().mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('offline')).mockResolvedValue(null);
  const end = connectProfile(1, send);
  await Promise.resolve();
  editChoices({ speed: 1.75 });
  editChoices({ density: 'Large' });
  await Promise.resolve();
  expect(send).toHaveBeenCalledTimes(2);
  window.dispatchEvent(new Event('online'));
  expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ changes: { speed: 1.75, density: 'Large' } }));
  end();
});
