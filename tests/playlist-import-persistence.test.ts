import { expect, it, vi } from 'vitest';
import { memoryDb } from './sqlite';
import { addImport, flushImports, initPlaylistImports, removeImport } from '../src/services/playlistImport';
import { useLibraryStore } from '../src/store/useLibraryStore';
import type { Profile } from '../src/types/media';

const db = memoryDb();
vi.mock('../src/services/db', async (load) => ({
  ...await load<typeof import('../src/services/db')>(),
  getDb: async () => db,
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
