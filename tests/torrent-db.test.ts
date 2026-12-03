import { expect, it, vi } from 'vitest';
import { memoryDb } from './sqlite';
import type { UpsertTorrentInput } from '../src/services/db';

vi.mock('@tauri-apps/plugin-sql', () => ({ default: { load: vi.fn() } }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => null) }));

it('preserves the permanent destination when a duplicate torrent is added as a stream', async () => {
  const sqlite = memoryDb();
  try {
    const { default: Database } = await import('@tauri-apps/plugin-sql');
    vi.mocked(Database.load).mockResolvedValue(sqlite as never);
    const { listTorrentRecords, torrentMode, upsertTorrentRecord } = await import('../src/services/db');
    const download: UpsertTorrentInput = {
      info_hash: 'abc123',
      name: 'Sample',
      source: 'local.torrent',
      mode: 'download',
      save_path: '/Movies/Sample',
      delete_on_complete: false,
      cache_hours: null,
      expires_at: null,
      media_kind: 'movie',
      tmdb_id: null,
      series_id: null,
      movie_id: null,
      file_paths: ['/Movies/Sample/sample.mp4'],
      total_bytes: 100,
    };
    await upsertTorrentRecord(download);
    await expect(upsertTorrentRecord({
      ...download,
      mode: 'stream',
      save_path: '/cache/abc123',
      cache_hours: 1,
      expires_at: '2026-12-02T00:00:00Z',
      file_paths: ['/cache/abc123/sample.mp4'],
    })).rejects.toThrow('already in your downloads');
    expect(await torrentMode('ABC123')).toBe('download');
    expect(await listTorrentRecords()).toMatchObject([{
      mode: 'download',
      save_path: download.save_path,
      expires_at: null,
      file_paths: JSON.stringify(download.file_paths),
    }]);
  } finally {
    sqlite.raw.close();
  }
});
