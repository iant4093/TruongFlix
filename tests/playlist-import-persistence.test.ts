import { expect, it, vi } from 'vitest';
import { memoryDb } from './sqlite';
import { addImport, flushImports, initPlaylistImports, removeImport } from '../src/services/playlistImport';
import { useLibraryStore } from '../src/store/useLibraryStore';
import type { Profile } from '../src/types/media';

const db = memoryDb();
await db.execute('CREATE TABLE profiles (id INTEGER PRIMARY KEY)');
await db.execute('INSERT INTO profiles (id) VALUES (1)');
vi.mock('../src/services/db', async (load) => ({
  ...await load<typeof import('../src/services/db')>(),
  getDb: async () => db,
}));
vi.mock('../src/services/music', async (load) => ({
  ...await load<typeof import('../src/services/music')>(),
  runMusicScan: async () => {},
}));

it('keeps separate durable records for large playlist imports and removes only the requested one', async () => {
  useLibraryStore.setState({ activeProfile: { id: 1, name: 'Home', maturity: 'all' } as Profile });
  await initPlaylistImports();
  const songs = Array.from({ length: 5000 }, (_, index) => ({
    title: `Song ${index}`,
    artists: ['Artist'],
    album: 'Album',
    lengthMs: 180_000,
    appleId: null,
    cover: `https://example.com/covers/${'artwork-'.repeat(18)}${index}.jpg`,
    explicit: false,
  }));
  const add = (id: string) => addImport({
    source: 'list', id, name: id, owner: null, cover: null, total: songs.length, songs,
  }, 'any');
  const first = add('First');
  const second = add('Second');
  await flushImports();
  const rows = await db.select<{ id: string; value: string }[]>('SELECT id, value FROM music_playlist_imports ORDER BY rowid');
  expect(rows.map(({ id, value }) => [id, JSON.parse(value).songs.length])).toEqual([[first, 5000], [second, 5000]]);

  removeImport(first);
  await flushImports();
  expect(await db.select('SELECT id FROM music_playlist_imports')).toEqual([{ id: second }]);
});

it('resumes finished downloads after a restart without creating a second playlist', async () => {
  const mdb = await import('../src/services/musicdb');
  await mdb.musicDb();
  await db.execute(`INSERT INTO music_tracks (id, file_path, file_mtime, title, artist_id, album_id, created_at)
    VALUES (17, '/Music/song.flac', 1, 'A song', 1, 1, 1)`);
  const track = { title: 'A song', artists: ['Artist'], state: 'done', path: '/Music/song.flac', trackId: null };
  const saved = (id: string) => ({
    id, profileId: 1, source: 'list', name: id, owner: null, cover: null, total: 2, quality: 'any',
    running: false, finishing: true, playlistId: null,
    songs: [{ ...track, key: '0' }, { ...track, key: '1' }],
  });
  for (const id of ['Before playlist creation', 'After playlist creation']) {
    await db.execute('INSERT INTO music_playlist_imports (id, value) VALUES ($1,$2)', [id, JSON.stringify(saved(id))]);
  }
  // The first process added the playlist and its ordered tracks, then quit before saving playlistId.
  const original = await mdb.createImportPlaylist(1, 'After playlist creation', 'After playlist creation', [17, 17]);
  expect(original.trackIds).toEqual([17, 17]);

  vi.resetModules();
  const restarted = await import('../src/services/playlistImport');
  await restarted.initPlaylistImports();
  await vi.waitFor(async () => {
    const rows = await db.select<{ value: string }[]>('SELECT value FROM music_playlist_imports WHERE id IN ($1,$2)', ['Before playlist creation', 'After playlist creation']);
    expect(rows.map(({ value }) => JSON.parse(value).finalizationPending)).toEqual([false, false]);
  });
  const after = await (await import('../src/services/musicdb')).listPlaylists(1);
  expect(after).toHaveLength(2);
  expect(after.find((list) => list.name === 'After playlist creation')).toMatchObject({ id: original.id, trackIds: [17, 17] });
  expect(after.find((list) => list.name === 'Before playlist creation')).toMatchObject({ trackIds: [17, 17] });
});
