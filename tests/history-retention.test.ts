import { expect, it } from 'vitest';
import { trimActivity } from '../src/services/historyRetention';
import { memoryDb } from './sqlite';

it('keeps the most recent activity per profile, including tied dates and restored profiles', async () => {
  const db = memoryDb();
  db.raw.exec(`
    CREATE TABLE watch_log(profile_id, day);
    CREATE TABLE music_plays(profile_id, played_at);
    CREATE TABLE games_play_sessions(profile_id, started_at);
    CREATE TABLE live_viewing(profile_id, day);
    CREATE TABLE media_state(profile_id, progress_seconds);
    INSERT INTO media_state VALUES(1, 120);
    INSERT INTO live_viewing VALUES(1,'2001-01-01'), (2,date('now'));
    INSERT INTO watch_log VALUES (2,'2001-01-01'), (1,'2001-01-01');
    INSERT INTO music_plays VALUES (1,1);
    INSERT INTO games_play_sessions VALUES (NULL,1);
    WITH RECURSIVE sequence(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM sequence WHERE i < 100000)
      INSERT INTO watch_log SELECT 1,'2026-01-01' FROM sequence;
    INSERT INTO games_play_sessions SELECT NULL,2 FROM watch_log LIMIT 50000;
    WITH RECURSIVE sequence(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM sequence WHERE i < 250000)
      INSERT INTO music_plays SELECT 1,2 FROM sequence;
  `);
  await trimActivity(db);
  await trimActivity(db);
  const counts = (table: string) => db.raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n;
  expect(counts('music_plays')).toBe(250000);
  expect(counts('watch_log')).toBe(100001);
  expect(counts('games_play_sessions')).toBe(50000);
  expect(db.raw.prepare('SELECT profile_id FROM watch_log WHERE rowid < 3').all()).toEqual([{ profile_id: 2 }]);
  expect(db.raw.prepare('SELECT profile_id FROM live_viewing').all()).toEqual([{ profile_id: 2 }]);
  expect(db.raw.prepare('SELECT progress_seconds FROM media_state').get()?.progress_seconds).toBe(120);
  db.raw.close();
});

it('works before optional music and game migrations', async () => {
  const db = memoryDb();
  db.raw.exec("CREATE TABLE games_play_sessions(started_at); INSERT INTO games_play_sessions VALUES ('2024')");
  await trimActivity(db);
  expect(db.raw.prepare('SELECT started_at FROM games_play_sessions').get()?.started_at).toBe('2024');
  db.raw.close();
});
