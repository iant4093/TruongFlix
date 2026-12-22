import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import Database from '@tauri-apps/plugin-sql';
import { getDb } from '../src/services/db';
import { playbackChoices, profileSync } from '../src/services/profileSync';
import { connectProfile, currentChoices, editChoices } from '../src/lib/profileStore';
import { checkChanges, chooseLanguage, type SyncReply } from '../src/lib/profileSync';
import { appendQueue, useVideoQueue } from '../src/lib/videoQueue';
import type { Profile } from '../src/types/media';
import { memoryDb } from './sqlite';

vi.mock('@tauri-apps/plugin-sql', () => ({ default: { load: vi.fn() } }));
const db = memoryDb();
const me = { id: 1, role: 'admin', maturity: 'all' } as Profile;
const kid = { id: 2, role: 'user', maturity: 'kids' } as Profile;
const track = { id: 6, type: 'movie' as const, label: 'Moon', resume: 0 };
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
