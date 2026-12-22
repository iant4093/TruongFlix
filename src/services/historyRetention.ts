import type Database from '@tauri-apps/plugin-sql';

// Per profile. These are detailed activity rows, independent of library state,
// playback positions, favourites, ratings, playlists and download records.
const details = [
  ['watch_log', 'day', 100_000],
  ['music_plays', 'played_at', 250_000],
  ['games_play_sessions', 'started_at', 50_000],
] as const;

export async function trimActivity(db: Pick<Database, 'select' | 'execute'>) {
  const present = new Set((await db.select<{ name: string }[]>(
    "SELECT name FROM sqlite_master WHERE type='table'"
  )).map(r => r.name));
  // Live TV uses this counter only to enforce the daily viewing limit.
  if (present.has('live_viewing')) {
    await db.execute("DELETE FROM live_viewing WHERE day < date('now','localtime','-31 days')");
  }
  for (const [table, column, limit] of details) {
    if (!present.has(table)) continue;
    // Music and game tables migrate lazily. An old backup may lack profile_id.
    const fields = await db.select<{ name: string }[]>(`PRAGMA table_info(${table})`);
    if (!fields.some(f => f.name === 'profile_id')) continue;
    // Avoid sorting the history of ordinary libraries, and never load it into JS.
    const overflow = await db.select<unknown[]>(`SELECT 1 FROM ${table} LIMIT 1 OFFSET ${limit}`);
    if (!overflow.length) continue;
    const profiles = await db.select<{ profile_id: number | null }[]>(
      `SELECT profile_id FROM ${table} GROUP BY profile_id HAVING COUNT(*) > ${limit}`
    );
    for (const { profile_id } of profiles) {
      await db.execute(`DELETE FROM ${table} WHERE rowid IN (
        SELECT rowid FROM ${table} WHERE profile_id IS $1
        ORDER BY ${column} DESC, rowid DESC LIMIT -1 OFFSET ${limit}
      )`, [profile_id]);
    }
  }
}
