import { expect, it, vi } from 'vitest';
import { desktopHost } from './desktopHost';

vi.mock('@tauri-apps/plugin-sql', () => ({ default: { load: vi.fn() } }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => null) }));

it('keeps queued progress in viewing order across devices and episodes', async () => {
  const host = await desktopHost();
  const sqlite = host.db;
  const { invoke } = await import('@tauri-apps/api/core');
  vi.mocked(invoke).mockImplementation(host.invoke as never);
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
    expect(await db.queuedPosition(1, 'episode', 1)).toBe(70);
    await db.setWatched('episode', 1, false);
    expect(await db.queuedPosition(1, 'episode', 1)).toBe(0);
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
    await host.close();
  }
});

it('keeps each profile’s latest watch state when a duplicate movie or episode disappears', async () => {
  vi.resetModules();
  const host = await desktopHost();
  const sqlite = host.db;
  const { invoke } = await import('@tauri-apps/api/core');
  vi.mocked(invoke).mockImplementation(host.invoke as never);
  try {
    const { default: Database } = await import('@tauri-apps/plugin-sql');
    vi.mocked(Database.load).mockResolvedValue(sqlite as never);
    const db = await import('../src/services/db');
    const conn = await db.getDb();
    await conn.execute("INSERT INTO tv_series (id, tmdb_id, title) VALUES (1, 1, 'Show')");
    await conn.execute(`INSERT INTO episodes (id, series_id, file_path, raw_filename, file_mtime, season_number, episode_number, title)
      VALUES (1,1,'/cache','a',1,1,1,'One'), (2,1,'/ready','b',1,1,1,'One'), (3,1,'/next','c',1,1,2,'Two')`);
    await conn.execute(`INSERT INTO movies (id, tmdb_id, file_path, raw_filename, file_mtime, title)
      VALUES (1,42,'/hd','hd',1,'Movie'), (2,42,'/4k','4k',1,'Movie')`);
    await conn.execute("INSERT INTO profiles(id,name,color) VALUES(2,'Two','blue')");
    await db.recordProgress('episode', 1, 99, 100, 1, 1000);
    await db.recordProgress('episode', 1, 99, 100, 2, 1000);
    await db.recordProgress('episode', 2, 45, 100, 2, 2000);
    await db.recordProgress('movie', 1, 51, 100, 1, 1000);
    // The second version was added after this profile saved the first to My List.
    await conn.execute("INSERT INTO profile_state (profile_id,media_type,media_id,my_list) VALUES(2,'movie',1,1)");
    await db.recordProgress('movie', 2, 64, 100, 2, 2000);
    await db.deleteMediaPaths([], ['/cache']);
    await db.removeLibraryRows([1], []);
    expect(await conn.select("SELECT profile_id, media_type, media_id, watched, progress_seconds FROM profile_state WHERE media_type != 'tv' ORDER BY profile_id,media_type")).toEqual([
      { profile_id: 1, media_type: 'episode', media_id: 2, watched: 1, progress_seconds: 0 },
      { profile_id: 1, media_type: 'movie', media_id: 2, watched: 0, progress_seconds: 51 },
      { profile_id: 2, media_type: 'episode', media_id: 2, watched: 0, progress_seconds: 45 },
      { profile_id: 2, media_type: 'movie', media_id: 2, watched: 0, progress_seconds: 64 },
    ]);
    expect((await db.loadLibrary(2)).movies[0].my_list).toBe(1);
  } finally {
    await host.close();
  }
});

it('updates a long show together and rolls back a failed season change', async () => {
  vi.resetModules();
  const host = await desktopHost();
  const sqlite = host.db;
  const { invoke } = await import('@tauri-apps/api/core');
  vi.mocked(invoke).mockImplementation(host.invoke as never);
  try {
    const { default: Database } = await import('@tauri-apps/plugin-sql');
    vi.mocked(Database.load).mockResolvedValue(sqlite as never);
    const db = await import('../src/services/db');
    const conn = await db.getDb();
    db.setActiveProfile(1);
    await conn.execute("INSERT INTO tv_series (id, tmdb_id, title) VALUES (1, 1, 'Show')");
    await conn.execute(`WITH RECURSIVE eps(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM eps WHERE n < 1200)
      INSERT INTO episodes (id, series_id, file_path, raw_filename, file_mtime, season_number, episode_number, title)
      SELECT n,1,'/Show/' || n,'e',1,1,n,'Episode' FROM eps`);
    const ids = Array.from({length: 1200}, (_, i) => i + 1);
    const count = () => conn.select("SELECT COUNT(*) AS n FROM profile_state WHERE profile_id=1 AND media_type='episode' AND watched=1");
    await db.setEpisodesWatched(ids, true);
    expect(await count()).toEqual([{ n: 1200 }]);
    expect(await conn.select("SELECT media_id FROM profile_state WHERE media_type='tv' AND last_watched_at IS NOT NULL")).toEqual([{ media_id: 1 }]);
    sqlite.raw.exec("CREATE TRIGGER interrupt BEFORE UPDATE ON profile_state WHEN OLD.media_id=601 BEGIN SELECT RAISE(ABORT, 'interrupted'); END");
    await expect(db.setEpisodesWatched(ids, false)).rejects.toThrow('interrupted');
    expect(await count()).toEqual([{ n: 1200 }]);
    sqlite.raw.exec("DROP TRIGGER interrupt");
    await db.setEpisodesWatched(ids, false);
    expect(await count()).toEqual([{ n: 0 }]);
  } finally {
    await host.close();
  }
});

it('upgrades shared profiles and keeps one list across library copies and saved episodes', async () => {
  vi.resetModules();
  const host = await desktopHost();
  const sqlite = host.db;
  const { invoke } = await import('@tauri-apps/api/core');
  vi.mocked(invoke).mockImplementation(host.invoke as never);
  try {
    const open = async () => {
      const { default: Database } = await import('@tauri-apps/plugin-sql');
      vi.mocked(Database.load).mockResolvedValue(sqlite as never);
      const db = await import('../src/services/db');
      await db.getDb();
      return db;
    };
    const original = await open();
    expect((await original.listProfiles())[0].role).toBe('admin');
    sqlite.raw.exec(`
      UPDATE profiles SET role='user';
      INSERT INTO profiles (id,name,color,maturity,pin) VALUES (2,'Kid','red','kids',''),(3,'Parent','blue','all','1234');
      INSERT INTO movies (id,tmdb_id,file_path,raw_filename,file_mtime,title)
        VALUES (1,42,'/hd','hd',1,'Movie'),(2,42,'/4k','4k',1,'Movie');
      INSERT INTO tv_series (id,tmdb_id,title) VALUES (1,42,'Show');
      INSERT INTO profile_state (profile_id,media_type,media_id,my_list) VALUES(1,'movie',1,1),(1,'tv',1,1);
    `);
    await original.setSavedBrowseTitle(1, { id: 42, kind: 'tv', title: 'Show', year: 2024, overview: '', poster: null,
      backdrop: null, voteAverage: 0, selection: { season: 2, episode: 3 } }, true);
    vi.resetModules();
    const db = await open();
    const profiles = await db.listProfiles();
    expect(profiles.map(p => p.role)).toEqual(['user', 'user', 'admin']);
    expect(profiles[1].maturity).toBe('kids');
    await expect(db.deleteProfile(3)).rejects.toThrow(/admin/);
    await expect(db.updateProfile(3, { ...profiles[2], pin: '' })).rejects.toThrow(/PIN/);
    await expect(db.updateProfile(3, { ...profiles[2], role: 'user' })).rejects.toThrow(/admin/);
    expect((await db.loadLibrary(1)).movies.map(m => m.my_list)).toEqual([1, 1]);
    expect(await db.listSavedBrowseTitles(2)).toEqual([]);
    await db.setMyList('movie', 2, false, 1);
    expect((await db.loadLibrary(1)).movies.map(m => m.my_list)).toEqual([0, 0]);
    expect(await db.listSavedBrowseTitles(1)).toMatchObject([{ kind: 'tv', selection: { season: 2, episode: 3 } }]);
    await db.setMyList('movie', 1, true, 1);
    await db.removeLibraryRows([1, 2], []);
    expect(await db.listSavedBrowseTitles(1)).toHaveLength(2);
  } finally {
    await host.close();
  }
});

it('keeps only the first protected admin on upgrade and remembers independent download permissions', async () => {
  vi.resetModules();
  const host = await desktopHost();
  const sqlite = host.db;
  const { invoke } = await import('@tauri-apps/api/core');
  vi.mocked(invoke).mockImplementation(host.invoke as never);
  try {
    const open = async () => {
      const { default: Database } = await import('@tauri-apps/plugin-sql');
      vi.mocked(Database.load).mockResolvedValue(sqlite as never);
      const db = await import('../src/services/db');
      await db.getDb();
      return db;
    };
    await open();
    sqlite.raw.exec(`DROP INDEX one_admin;
      INSERT INTO profiles (id,name,color,maturity,role,pin) VALUES
      (2,'Parent','red','all','admin','1234'), (3,'Guest','blue','all','admin','5678');`);
    vi.resetModules();
    const db = await open();
    const profiles = await db.listProfiles();
    expect(profiles.map(p => p.role)).toEqual(['user','admin','user']);
    await expect(db.updateProfile(3, { ...profiles[2], role: 'admin' })).rejects.toThrow(/already has an admin/);
    await db.updateProfile(3, { ...profiles[2], download_mask: 3 });
    const family = (await db.listProfiles())[2];
    const { canDownload } = await import('../src/lib/downloadAccess');
    expect(canDownload(family, 'movie')).toBe(true);
    expect(canDownload(family, 'tv')).toBe(true);
    expect(canDownload(family, 'music')).toBe(false);
    for (const maturity of ['kids', 'teen'] as const) {
      for (const kind of ['movie','tv','music'] as const) expect(canDownload({ ...family, maturity }, kind)).toBe(false);
    }
  } finally { await host.close(); }
});
