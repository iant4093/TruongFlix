import { expect, it, vi } from 'vitest';
import { memoryDb } from './sqlite';

vi.mock('@tauri-apps/plugin-sql', () => ({ default: { load: vi.fn() } }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => null) }));

it('keeps queued progress in viewing order across devices and episodes', async () => {
  const sqlite = memoryDb();
  try {
    const { default: Database } = await import('@tauri-apps/plugin-sql');
    vi.mocked(Database.load).mockResolvedValue(sqlite as never);
    const db = await import('../src/services/db');
    const conn = await db.getDb();
    await conn.execute("INSERT INTO tv_series (id, tmdb_id, title) VALUES (1, 1, 'Show')");
    await conn.execute("INSERT INTO episodes (id, series_id, file_path, raw_filename, file_mtime, season_number, episode_number, title) VALUES (1, 1, '/first.mkv', 'first.mkv', 1, 1, 1, 'First'), (2, 1, '/second.mkv', 'second.mkv', 1, 1, 2, 'Second')");
    const first = Date.parse('2026-12-01T13:00:00.100Z');
    const later = first + 500;
    expect(await db.recordProgress('episode', 1, 40, 100, 1, first)).toBe('progress');
    expect(await db.recordProgress('episode', 1, 70, 100, 1, later)).toBe('progress');
    expect(await db.recordProgress('episode', 1, 45, 100, 1, first + 20)).toBe('ignored');
    expect(await db.recordProgress('episode', 2, 50, 100, 1, first)).toBe('progress');
    expect(await db.lastWatchedAt(1, 'episode', 1)).toBe(later);
    expect(await conn.select("SELECT media_type, media_id, progress_seconds, last_watched_at FROM profile_state ORDER BY media_type, media_id")).toEqual([
      { media_type: 'episode', media_id: 1, progress_seconds: 70, last_watched_at: '2026-12-01 13:00:00.600' },
      { media_type: 'episode', media_id: 2, progress_seconds: 50, last_watched_at: '2026-12-01 13:00:00.100' },
      { media_type: 'tv', media_id: 1, progress_seconds: 0, last_watched_at: '2026-12-01 13:00:00.600' },
    ]);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(later + 100);
    db.setActiveProfile(1);
    await db.setWatched('episode', 1, false);
    await db.setEpisodesWatched([2], false);
    expect(await db.lastWatchedAt(1, 'episode', 1)).toBeNull();
    expect(await db.recordProgress('episode', 1, 75, 100, 1, later + 50)).toBe('ignored');
    expect(await db.recordProgress('episode', 2, 95, 100, 1, later + 100)).toBe('ignored');

    const { useLibraryStore } = await import('../src/store/useLibraryStore');
    const library = await db.loadLibrary(1);
    useLibraryStore.setState(library);
    useLibraryStore.getState().patchProgress('episode', 1, 75, 100, undefined, later + 50);
    expect(useLibraryStore.getState().episodes[0]).toMatchObject({ progress_seconds: 0, last_watched_at: null });

    expect(await db.recordProgress('episode', 1, 80, 100, 1, later + 150)).toBe('progress');
  } finally {
    vi.useRealTimers();
    sqlite.raw.close();
  }
});
