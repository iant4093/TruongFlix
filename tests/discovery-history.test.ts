import { expect, it, vi } from 'vitest';
import { desktopHost } from './desktopHost';

vi.mock('@tauri-apps/plugin-sql', () => ({ default: { load: vi.fn() } }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => null) }));

it('keeps recommendations through file deletion, respects history removal and separates profiles', async () => {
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
    await conn.execute("INSERT OR IGNORE INTO profiles(id,name,color,maturity) VALUES (1,'One','red','all'), (2,'Two','blue','all')");
    await conn.execute(`INSERT INTO movies(id,tmdb_id,title,file_path,raw_filename,file_mtime,runtime,genres,cast_crew)
      VALUES (13,42,'Film','/film.mkv','film',1,100,'["Mystery"]','[{"name":"Actor"}]')`);
    await conn.execute("INSERT INTO tv_series(id,tmdb_id,title,genres) VALUES (7,42,'Series','[\"Drama\"]')");
    await conn.execute(`INSERT INTO episodes(id,series_id,title,file_path,raw_filename,file_mtime,season_number,episode_number,runtime)
      VALUES (8,7,'Pilot','/episode.mkv','episode',1,2,1,42)`);
    const meta = { title: 'Film', series_id: null, series_title: null, genres: [], season: null, episode: null, poster: null };
    await db.logWatchTime('movie', 13, 3000, meta);
    await db.logWatchTime('movie', 13, 2900, meta);
    await db.logWatchTime('episode', 8, 2400, { ...meta, title: 'Pilot', series_title: 'Series', series_id: 7, season: 2, episode: 1 });
    await conn.execute('DELETE FROM movies');
    await conn.execute('DELETE FROM tv_series');
    const history = await db.recommendationHistory(1);
    expect(await db.listWatchLog(1)).toContainEqual(expect.objectContaining({ media_type: 'episode', tmdb_id: 42 }));
    expect(history).toContainEqual(expect.objectContaining({ kind: 'movie', tmdbId: 42, genres: ['Mystery'], people: ['Actor'], duration: 6000, seconds: 5900 }));
    expect(history).toContainEqual(expect.objectContaining({ kind: 'tv', tmdbId: 42, title: 'Series', season: 2, episode: 1, duration: 2520 }));
    expect(await db.recommendationHistory(2)).toEqual([]);
    db.setActiveProfile(2);
    await db.deleteWatchLogEntry('movie', 13, history[0].day, 1);
    db.setActiveProfile(1);
    expect(await db.recommendationHistory(1)).toHaveLength(1);
    expect(await db.secondsWatchedToday(1)).toBe(8300);
    await db.logWatchTime('movie', 13, 100, meta);
    expect(await db.recommendationHistory(1)).toContainEqual(expect.objectContaining({ tmdbId: 42, seconds: 100 }));
    expect((await db.listWatchLog(1)).find(row => row.media_type === 'movie')?.seconds).toBe(100);
    expect(await db.secondsWatchedToday(1)).toBe(8400);
    const item = { kind: 'movie' as const, id: 42, title: 'Film', year: null, poster: null, backdrop: null, voteAverage: 8, overview: '' };
    await db.setRecommendationFeedback(1, item, 'love');
    await db.setRecommendationFeedback(2, item, 'hide');
    await db.setRecommendationFeedback(1, item, null);
    expect(await db.recommendationFeedback(1)).toEqual([]);
    expect(await db.recommendationFeedback(2)).toEqual([{ item, value: 'hide' }]);
    await db.writeDiscoveryCache('popular', [item]);
    expect((await db.readDiscoveryCache('popular'))?.items).toEqual([item]);
    await db.deleteProfile(2);
    expect(await db.recommendationFeedback(2)).toEqual([]);
  } finally { await host.close(); }
});

it('keeps verified streaming dates through library scans and bounds guide storage separately from browsing', async () => {
  vi.resetModules();
  const host = await desktopHost();
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    vi.mocked(invoke).mockImplementation(host.invoke as never);
    const { default: Database } = await import('@tauri-apps/plugin-sql');
    vi.mocked(Database.load).mockResolvedValue(host.db as never);
    const db = await import('../src/services/db');
    await db.getDb();
    const episode = { episode_number: 1, name: 'Wave', overview: null, still_path: null, air_date: '2026-11-13', runtime: 45 };
    await db.saveSeasonCache(77, 2, [episode]);
    await db.saveSeasonCache(77, 2, [{ ...episode, air_date: '2026-11-15' }], true);
    await db.saveSeasonCache(77, 2, []);
    expect(JSON.parse((await db.getSeasonCache(77))[0].episodes)).toEqual([episode]);
    await db.writeDiscoveryCache('popular', []);
    const rows = [{ season: 2, number: 1, airdate: episode.air_date }];
    for (let id = 1; id <= 193; id++) await db.episodeGuides.write(id, rows);
    expect(await db.episodeGuides.read(1)).toBeNull();
    expect((await db.episodeGuides.read(193))?.items).toEqual(rows);
    expect(await db.readDiscoveryCache('popular')).toBeTruthy();
  } finally { await host.close(); }
});

it('backfills matching old titles without borrowing a replacement movie’s identity', async () => {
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
    sqlite.raw.exec(`
      INSERT INTO movies(id,tmdb_id,title,file_path,raw_filename,file_mtime,runtime)
        VALUES (1,10,'Original','/a','a',1,90),(2,20,'Replacement','/b','b',1,80);
      INSERT INTO watch_log(profile_id,media_type,media_id,day,seconds,title,genres)
        VALUES (1,'movie',1,'2026-04-01',5000,'Original','["History"]'),
          (1,'movie',2,'2026-04-02',4000,'Old title','["Fantasy"]'),
          (1,'movie',3,'2026-04-03',5000,'Deleted','["Comedy"]');`);
    vi.resetModules();
    const db = await open();
    await db.enrichDiscoveryHistory(1, { kind: 'movie', id: 10, keywords: ['explorer'], language: 'fr' } as never);
    expect(await db.recommendationHistory(1)).toMatchObject([
      { title: 'Deleted', tmdbId: null, genres: ['Comedy'] },
      { title: 'Old title', tmdbId: null, genres: ['Fantasy'] },
      { title: 'Original', tmdbId: 10, duration: 5400, keywords: ['explorer'], language: 'fr' },
    ]);
  } finally { await host.close(); }
});

it('sends one metadata snapshot per identified series while preserving individual viewing times', async () => {
  vi.resetModules();
  const host = await desktopHost();
  const sqlite = host.db;
  const { invoke } = await import('@tauri-apps/api/core');
  vi.mocked(invoke).mockImplementation(host.invoke as never);
  try {
    const { default: Database } = await import('@tauri-apps/plugin-sql');
    vi.mocked(Database.load).mockResolvedValue(sqlite as never);
    const db = await import('../src/services/db');
    await db.getDb();
    sqlite.raw.exec(`
      INSERT INTO watch_log(profile_id,media_type,media_id,day,seconds,title,series_title,season_number,episode_number,recommendation)
        VALUES (1,'episode',1,'2026-05-01',500,'Pilot','Show',1,1,'{"tmdbId":42,"duration":2000}'),
               (1,'episode',1,'2026-05-04',900,'Pilot','Show',1,1,'{"tmdbId":42,"duration":2050}'),
               (1,'episode',2,'2026-05-02',2000,'Second','Show',1,2,'{"tmdbId":42,"duration":2400}'),
               (1,'episode',3,'2026-05-03',100,'Third','Other',2,3,'{"tmdbId":55,"duration":800}'),
               (1,'movie',1,'2026-05-05',4000,'Movie',NULL,NULL,NULL,'{"tmdbId":42,"duration":6000}'),
               (2,'episode',1,'2026-05-10',1800,'Private','Private',1,1,'{"tmdbId":42,"duration":2050}');
    `);
    const read = vi.spyOn(sqlite, 'select');
    const history = await db.recommendationHistory(1);
    expect(history).toMatchObject([
      { title: 'Movie', kind: 'movie', seconds: 4000, duration: 6000 },
      { title: 'Show', day: '2026-05-04', episode: 1, seconds: 1400, duration: 2050 },
      { title: 'Other', day: '2026-05-03', episode: 3, seconds: 100, duration: 800 },
      { title: 'Show', day: '2026-05-02', episode: 2, seconds: 2000, duration: 2400 },
    ]);
    expect(await read.mock.results[0].value).toHaveLength(3);
  } finally { await host.close(); }
});
