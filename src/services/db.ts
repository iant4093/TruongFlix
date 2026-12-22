import { inside } from '../lib/videoAccess';
import { invoke } from '@tauri-apps/api/core';
import Database from '@tauri-apps/plugin-sql';
import { hashPin, isPlainPin, storedPin } from './pin';
import { seriesTitleKey, syntheticSeriesId } from './parser';
import { parseTvMode } from '../lib/tvMode';
import { missingFileMatcher } from '../lib/relink';
import type { Feedback, FeedbackSignal, HistorySignal } from '../types/recommendations';
import type { SearchResult } from './tmdb';
import type { SavedBrowseTitle } from '../types/browse';
import type { LivePlaylist, LivePreferences } from '../types/live';
import type {
  CollectionPart,
  CollectionRow,
  EpisodeRow,
  MediaInfo,
  MediaKind,
  MovieRow,
  NextEpisode,
  PlayableType,
  Profile,
  ProfileInput,
  SeasonEpisodeInfo,
  Segment,
  SeriesRow,
  Settings,
  ShareInfo,
  SubtitleRow,
  SubtitleStyle,
  TechInfo,
  TorrentMode,
  TorrentPurpose,
  TorrentRecord,
  TorrentAddOptions,
  TrashRow,
  TrashSnapshot,
  WatchLogRow,
} from '../types/media';

const DB_URL = 'sqlite:truongflix.db';

// Note: movies.tmdb_id is indexed rather than UNIQUE so that several versions of the
// same film (e.g. a 1080p and a 4K remux) can coexist; the UI de-duplicates them.
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS live_data (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS live_viewing (profile_id INTEGER NOT NULL, day TEXT NOT NULL, seconds REAL NOT NULL DEFAULT 0, PRIMARY KEY (profile_id, day))`,
  `CREATE TABLE IF NOT EXISTS movies (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tmdb_id INTEGER,
    file_path TEXT UNIQUE NOT NULL,
    raw_filename TEXT NOT NULL,
    file_mtime INTEGER NOT NULL,
    title TEXT NOT NULL,
    original_title TEXT,
    year INTEGER,
    overview TEXT,
    tagline TEXT,
    runtime INTEGER,
    vote_average REAL,
    genres TEXT,
    cast_crew TEXT,
    poster_path TEXT,
    backdrop_path TEXT,
    logo_path TEXT,
    resolution TEXT,
    video_codec TEXT,
    hdr_format TEXT,
    audio_codec TEXT,
    progress_seconds INTEGER DEFAULT 0,
    duration_seconds INTEGER DEFAULT 0,
    watched BOOLEAN DEFAULT 0,
    my_list BOOLEAN DEFAULT 0,
    last_watched_at DATETIME,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE IF NOT EXISTS tv_series (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tmdb_id INTEGER UNIQUE NOT NULL,
    folder_path TEXT,
    title TEXT NOT NULL,
    year INTEGER,
    overview TEXT,
    vote_average REAL,
    genres TEXT,
    cast_crew TEXT,
    poster_path TEXT,
    backdrop_path TEXT,
    logo_path TEXT,
    number_of_seasons INTEGER DEFAULT 1,
    my_list BOOLEAN DEFAULT 0,
    last_watched_at DATETIME,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE IF NOT EXISTS episodes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    series_id INTEGER NOT NULL,
    tmdb_episode_id INTEGER,
    file_path TEXT UNIQUE NOT NULL,
    raw_filename TEXT NOT NULL,
    file_mtime INTEGER NOT NULL,
    season_number INTEGER NOT NULL,
    episode_number INTEGER NOT NULL,
    title TEXT NOT NULL,
    overview TEXT,
    still_path TEXT,
    air_date TEXT,
    runtime INTEGER,
    resolution TEXT,
    video_codec TEXT,
    hdr_format TEXT,
    audio_codec TEXT,
    progress_seconds INTEGER DEFAULT 0,
    duration_seconds INTEGER DEFAULT 0,
    watched BOOLEAN DEFAULT 0,
    last_watched_at DATETIME,
    FOREIGN KEY (series_id) REFERENCES tv_series(id) ON DELETE CASCADE
  )`,
  `CREATE TABLE IF NOT EXISTS subtitles (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    media_type TEXT NOT NULL,         -- 'movie' | 'episode'
    media_id INTEGER NOT NULL,
    language TEXT NOT NULL,
    file_path TEXT NOT NULL,
    source TEXT NOT NULL,             -- 'opensubtitles' | 'local'
    release_name TEXT,
    hash_match BOOLEAN DEFAULT 0,
    opensubtitles_file_id INTEGER,
    selected BOOLEAN DEFAULT 0,       -- passed to VLC via --sub-file
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (media_type, media_id, file_path)
  )`,
  `CREATE TABLE IF NOT EXISTS trash (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    label TEXT NOT NULL,
    kind TEXT NOT NULL,               -- 'movie' | 'tv' | 'episode' | 'song' | 'album'
    poster_path TEXT,
    entry_dir TEXT NOT NULL,          -- <media root>/.truongflix-trash/<entry>
    items TEXT NOT NULL,              -- JSON [{from, to}] file moves to undo on restore
    snapshot TEXT NOT NULL,           -- JSON library rows (progress, My List, matches) to re-insert
    size_bytes INTEGER DEFAULT 0,
    deleted_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    pending INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS profiles (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    color TEXT NOT NULL,
    maturity TEXT NOT NULL DEFAULT 'all',  -- 'kids' | 'teen' | 'all'
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE IF NOT EXISTS profile_sync (
    profile_id INTEGER PRIMARY KEY REFERENCES profiles(id) ON DELETE CASCADE,
    revision TEXT NOT NULL, queue_revision TEXT NOT NULL, data TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS library_preferences (
    profile_id INTEGER PRIMARY KEY REFERENCES profiles(id) ON DELETE CASCADE, settings TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS favorite_people (
    profile_id INTEGER REFERENCES profiles(id) ON DELETE CASCADE, person TEXT NOT NULL, data TEXT NOT NULL,
    PRIMARY KEY(profile_id, person)
  )`,
  `CREATE TABLE IF NOT EXISTS user_collections (
    id INTEGER PRIMARY KEY AUTOINCREMENT, profile_id INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    shared INTEGER NOT NULL, version INTEGER NOT NULL DEFAULT 1, data TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS metadata_overrides (item TEXT PRIMARY KEY, data TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS server_tasks (task TEXT PRIMARY KEY, stamp INTEGER NOT NULL DEFAULT 0, data TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS video_libraries (root TEXT PRIMARY KEY, name TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS artwork_overrides (item TEXT PRIMARY KEY, data TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS library_studios (item TEXT PRIMARY KEY, studios TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS browse_saved (
    profile_id INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('movie', 'tv')),
    tmdb_id INTEGER NOT NULL,
    title TEXT NOT NULL,
    year INTEGER,
    overview TEXT NOT NULL,
    poster TEXT,
    backdrop TEXT,
    vote_average REAL NOT NULL,
    release_date TEXT,
    saved_at INTEGER NOT NULL,
    PRIMARY KEY (profile_id, kind, tmdb_id)
  )`,
  `CREATE TABLE IF NOT EXISTS browse_feedback (
    profile_id INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('movie', 'tv')),
    tmdb_id INTEGER NOT NULL,
    item TEXT NOT NULL,
    value TEXT NOT NULL CHECK (value IN ('like', 'love', 'dislike', 'hide')),
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (profile_id, kind, tmdb_id)
  )`,
  `CREATE TABLE IF NOT EXISTS local_discovery_cache (
    key TEXT PRIMARY KEY, time INTEGER NOT NULL, items TEXT NOT NULL
  )`,
  // Per-profile watch state; the matching columns on movies/episodes/tv_series are legacy.
  `CREATE TABLE IF NOT EXISTS profile_state (
    profile_id INTEGER NOT NULL,
    media_type TEXT NOT NULL,              -- 'movie' | 'episode' | 'tv'
    media_id INTEGER NOT NULL,
    progress_seconds INTEGER DEFAULT 0,
    duration_seconds INTEGER DEFAULT 0,
    watched INTEGER DEFAULT 0,
    my_list INTEGER DEFAULT 0,
    last_watched_at DATETIME,
    watch_changed_at DATETIME,
    PRIMARY KEY (profile_id, media_type, media_id)
  )`,
  // Seconds watched per title per day (Wrapped + Viewing Activity). Titles are copied in so
  // history survives deleting the files.
  `CREATE TABLE IF NOT EXISTS watch_log (
    profile_id INTEGER NOT NULL,
    media_type TEXT NOT NULL,
    media_id INTEGER NOT NULL,
    day TEXT NOT NULL,
    seconds REAL NOT NULL DEFAULT 0,
    title TEXT,
    series_id INTEGER,
    series_title TEXT,
    genres TEXT,
    season_number INTEGER,
    episode_number INTEGER,
    poster TEXT,
    PRIMARY KEY (profile_id, media_type, media_id, day)
  )`,
  `CREATE TABLE IF NOT EXISTS collections (
    id INTEGER PRIMARY KEY,                -- TMDB collection id
    name TEXT,
    overview TEXT,
    poster_path TEXT,
    backdrop_path TEXT,
    parts TEXT,                            -- JSON CollectionPart[] in release order
    fetched_at DATETIME
  )`,
  `CREATE TABLE IF NOT EXISTS season_cache (
    series_tmdb_id INTEGER NOT NULL,
    season_number INTEGER NOT NULL,
    episodes TEXT NOT NULL,                -- JSON SeasonEpisodeInfo[]
    fetched_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (series_tmdb_id, season_number)
  )`,
  `CREATE TABLE IF NOT EXISTS rename_batches (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    label TEXT,
    moves TEXT NOT NULL,                   -- JSON FileMove[] actually applied
    roots TEXT NOT NULL,
    undone INTEGER DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS torrents (
    info_hash TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    source TEXT NOT NULL,
    mode TEXT NOT NULL,                    -- 'stream' | 'download'
    save_path TEXT NOT NULL,
    delete_on_complete INTEGER NOT NULL DEFAULT 0,
    cache_hours INTEGER,
    expires_at TEXT,
    media_kind TEXT,                       -- 'movie' | 'tv' | NULL
    tmdb_id INTEGER,
    series_id INTEGER,
    movie_id INTEGER,
    file_paths TEXT NOT NULL DEFAULT '[]', -- JSON string[]
    total_bytes INTEGER NOT NULL DEFAULT 0,
    completed_at TEXT,
    seeding_stopped INTEGER NOT NULL DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`,
  // Movies and episodes whose files were deleted outside the app, with their match, progress and
  // My List (a Recently Deleted snapshot of the one file), so a file that comes back gets them back.
  `CREATE TABLE IF NOT EXISTS missing_media (
    file_path TEXT NOT NULL,
    file_size INTEGER,
    removed_at INTEGER NOT NULL,
    snapshot TEXT NOT NULL,
    restore_path TEXT,
    restore_size INTEGER,
    restore_mtime INTEGER,
    fingerprint TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (file_path, fingerprint)
  )`,
  'CREATE TABLE IF NOT EXISTS local_recovery_generation (slot INTEGER PRIMARY KEY, generation TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS local_removed_media_folders (path TEXT PRIMARY KEY)',
  'CREATE TABLE IF NOT EXISTS local_file_identity (path TEXT PRIMARY KEY, mtime INTEGER NOT NULL, size INTEGER NOT NULL, identity TEXT)',
  `CREATE INDEX IF NOT EXISTS idx_state_media ON profile_state(media_type, media_id)`,
  `CREATE INDEX IF NOT EXISTS idx_movies_tmdb ON movies(tmdb_id)`,
  `CREATE INDEX IF NOT EXISTS idx_episodes_series ON episodes(series_id, season_number, episode_number)`,
];

/** Columns added after the first release; created on startup if an older database lacks them. */
const ADDED_COLUMNS: Record<string, [string, string][]> = {
  browse_saved: [['season_number', 'INTEGER'], ['episode_number', 'INTEGER']],
  movies: [
    ['awaiting_download', 'INTEGER NOT NULL DEFAULT 0'],
    ['imdb_id', 'TEXT'], // NULL = not looked up yet, '' = TMDB has no IMDb id
    ['imdb_rating', 'REAL'],
    ['imdb_votes', 'INTEGER'],
    ['certification', 'TEXT'], // NULL = not fetched yet, '' = none
    ['collection_id', 'INTEGER'], // NULL = not fetched yet, 0 = not part of a collection
    ['collection_name', 'TEXT'],
    ['trailer_key', 'TEXT'], // YouTube key; '' = none
    ['file_size', 'INTEGER'],
    ['media_info', 'TEXT'], // JSON MediaInfo from media_probe
    ['segments', 'TEXT'], // JSON Segment[] (intro/recap/credits)
    ['probed_mtime', 'INTEGER'], // file_mtime when media_info was read
    ['enriched_at', 'DATETIME'], // TMDB extras (rating, collection, trailer) fetched
    ['probe_error', 'TEXT'], // file exists but couldn't be opened/decoded
    ['rt_score', 'INTEGER'], // Rotten Tomatoes critics %, from OMDb
    ['metacritic', 'INTEGER'],
    ['omdb_at', 'DATETIME'],
    ['stinger', 'TEXT'], // 'during' | 'after' | 'both' | '' — scene during/after the credits
    ['subs_auto_at', 'DATETIME'], // automatic subtitle download attempted
    ['subs_auto_result', 'TEXT'], // 'found' | 'none'
    ['subs_auto_language', 'TEXT'],
  ],
  tv_series: [
    ['imdb_id', 'TEXT'],
    ['imdb_rating', 'REAL'],
    ['imdb_votes', 'INTEGER'],
    ['imdb_season_ratings', 'TEXT'], // JSON {"1": {"rating": 8.4, "count": 9}}
    ['rt_score', 'INTEGER'],
    ['metacritic', 'INTEGER'],
    ['omdb_at', 'DATETIME'],
    ['certification', 'TEXT'],
    ['trailer_key', 'TEXT'],
    ['tmdb_status', 'TEXT'],
    ['next_episode', 'TEXT'], // JSON NextEpisode
    ['enriched_at', 'DATETIME'],
  ],
  episodes: [
    ['awaiting_download', 'INTEGER NOT NULL DEFAULT 0'],
    ['imdb_id', 'TEXT'],
    ['imdb_rating', 'REAL'],
    ['imdb_votes', 'INTEGER'],
    ['file_size', 'INTEGER'],
    ['media_info', 'TEXT'],
    ['segments', 'TEXT'],
    ['probed_mtime', 'INTEGER'],
    ['intro_checked', 'INTEGER'], // INTRO_CHECK_VERSION once audio intro detection ran
    ['probe_error', 'TEXT'],
    ['subs_auto_at', 'DATETIME'],
    ['subs_auto_result', 'TEXT'],
    ['subs_auto_language', 'TEXT'],
  ],
};

ADDED_COLUMNS.torrents = [
  ['requested_by', 'INTEGER'],
  ['display_title', 'TEXT'],
  ['purpose', "TEXT NOT NULL DEFAULT 'media'"],
  // Bytes uploaded over the torrent's whole life (the engine's own count restarts with every
  // pause, app start or network change, so a seed-ratio limit could never be reached).
  ['uploaded_total', 'INTEGER NOT NULL DEFAULT 0'],
  ['pending_add', 'TEXT'],
  ['pending_ingest', 'INTEGER NOT NULL DEFAULT 0'],
  ['pending_move', 'INTEGER'],
  ['deleting_files', 'INTEGER NOT NULL DEFAULT 0'],
];

// Today's entries removed from Viewing activity are hidden, not deleted: they still count toward
// the profile's daily limit (deleting them used to reset it).
ADDED_COLUMNS.watch_log = [
  ['hidden', 'INTEGER NOT NULL DEFAULT 0'],
  ['recommendation', 'TEXT'],
  ['discovery_tags', 'TEXT'],
  ['excluded_seconds', 'REAL NOT NULL DEFAULT 0'],
];

// Profile limits (added after profiles shipped).
ADDED_COLUMNS.profiles = [
  ['video_access', 'TEXT'],
  ['download_mask', 'INTEGER NOT NULL DEFAULT 7'],
  ['role', "TEXT NOT NULL DEFAULT 'user'"],
  ['daily_limit', 'INTEGER NOT NULL DEFAULT 0'],
  ['bedtime', "TEXT NOT NULL DEFAULT ''"],
  ['wake_time', "TEXT NOT NULL DEFAULT '07:00'"],
  ['pin', "TEXT NOT NULL DEFAULT ''"],
];
ADDED_COLUMNS.profile_state = [['watch_changed_at', 'DATETIME']];
ADDED_COLUMNS.local_file_identity = [['fingerprint', 'TEXT']];
ADDED_COLUMNS.trash = [['pending', 'INTEGER NOT NULL DEFAULT 0']];
ADDED_COLUMNS.missing_media = [['restore_path', 'TEXT'], ['restore_size', 'INTEGER'], ['restore_mtime', 'INTEGER'], ['fingerprint', 'TEXT']];

import { PROFILE_COLORS } from '../lib/profileColors';

// Snapshot the original film or series alongside its day's watch time in the same
// SQL write, regardless of whether it came from the desktop, casting or a browser.
// During upgrades only trust the original local row with matching title and episode.
function watchSnapshot(backfill: boolean) {
  const profile = backfill ? 'watch_log.profile_id' : '$1';
  const type = backfill ? 'watch_log.media_type' : '$2';
  const id = backfill ? 'watch_log.media_id' : '$3';
  const movieMatch = backfill ? 'AND m.title = watch_log.title' : '';
  const episodeMatch = backfill ? `AND s.id = watch_log.series_id AND s.title = watch_log.series_title
      AND e.season_number = watch_log.season_number AND e.episode_number = watch_log.episode_number` : '';
  const details = (title: 'm' | 's', file: 'm' | 'e') => `json_object(
    'tmdbId', CASE WHEN ${title}.tmdb_id > 0 THEN ${title}.tmdb_id END,
    'year', ${title}.year, 'overview', ${title}.overview, 'genres', ${title}.genres,
    'duration', COALESCE(NULLIF(ps.duration_seconds, 0),
      CASE WHEN json_valid(${file}.media_info) THEN NULLIF(json_extract(${file}.media_info, '$.duration'), 0) END,
      NULLIF(${file}.runtime, 0) * 60),
    'people', json((SELECT json_group_array(CASE WHEN type = 'object' THEN json_extract(value, '$.name') END)
      FROM json_each(CASE WHEN json_valid(${title}.cast_crew) THEN ${title}.cast_crew END))))`;
  return `COALESCE(CASE ${type}
    WHEN 'movie' THEN (SELECT ${details('m', 'm')} FROM movies m
      LEFT JOIN profile_state ps ON ps.profile_id = ${profile} AND ps.media_type = 'movie' AND ps.media_id = m.id
      WHERE m.id = ${id} ${movieMatch})
    WHEN 'episode' THEN (SELECT ${details('s', 'e')} FROM episodes e JOIN tv_series s ON s.id = e.series_id
      LEFT JOIN profile_state ps ON ps.profile_id = ${profile} AND ps.media_type = 'episode' AND ps.media_id = e.id
      WHERE e.id = ${id} ${episodeMatch})
    END, '{}')`;
}

async function migrate(db: Database) {
  for (const [table, columns] of Object.entries(ADDED_COLUMNS)) {
    const existing = new Set((await db.select<{ name: string }[]>(`PRAGMA table_info(${table})`)).map((c) => c.name));
    for (const [name, type] of columns) {
      if (!existing.has(name)) await db.execute(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
    }
  }
  // Rows from older backups also arrive without snapshots. Leave deleted titles
  // with their recorded genres instead of guessing an ID from a title search.
  await db.execute(`UPDATE watch_log SET recommendation = ${watchSnapshot(true)},
      excluded_seconds = CASE WHEN hidden = 1 THEN seconds ELSE 0 END WHERE recommendation IS NULL`);
  await migrateRecoveryCheckpoints(db, 'missing_media');
  await db.execute('CREATE INDEX IF NOT EXISTS idx_movies_imdb ON movies(imdb_id)');
  await db.execute(`UPDATE torrents SET pending_move = CASE WHEN mode = 'download' AND (
    CASE WHEN json_valid(pending_add) THEN json_extract(pending_add, '$.is_stream') = 1 ELSE 0 END
    OR EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(file_paths) THEN file_paths ELSE '[]' END)
      WHERE instr(lower(replace(value, char(92), '/')), '/stream-cache/' || lower(info_hash) || '/') > 0))
    THEN 1 ELSE 0 END WHERE pending_move IS NULL`);

  // First run with profiles: create the default profile and move existing watch state into it.
  const profiles = await db.select<{ n: number }[]>('SELECT COUNT(*) AS n FROM profiles');
  if (!profiles[0]?.n) {
    await db.execute('INSERT INTO profiles (name, color, maturity) VALUES ($1, $2, $3)', ['You', PROFILE_COLORS[0], 'all']);
    const [{ id }] = await db.select<{ id: number }[]>('SELECT id FROM profiles ORDER BY id LIMIT 1');
    await db.execute(
      `INSERT OR IGNORE INTO profile_state (profile_id, media_type, media_id, progress_seconds, duration_seconds, watched, my_list, last_watched_at)
       SELECT $1, 'movie', id, progress_seconds, duration_seconds, watched, my_list, last_watched_at FROM movies
       WHERE progress_seconds > 0 OR watched = 1 OR my_list = 1 OR last_watched_at IS NOT NULL`,
      [id],
    );
    await db.execute(
      `INSERT OR IGNORE INTO profile_state (profile_id, media_type, media_id, progress_seconds, duration_seconds, watched, last_watched_at)
       SELECT $1, 'episode', id, progress_seconds, duration_seconds, watched, last_watched_at FROM episodes
       WHERE progress_seconds > 0 OR watched = 1 OR last_watched_at IS NOT NULL`,
      [id],
    );
    await db.execute(
      `INSERT OR IGNORE INTO profile_state (profile_id, media_type, media_id, my_list, last_watched_at)
       SELECT $1, 'tv', id, my_list, last_watched_at FROM tv_series WHERE my_list = 1 OR last_watched_at IS NOT NULL`,
      [id],
    );
  }
  // Assign ownership once, including when restoring a pre-v3 database.
  // Keep one existing owner, preferring an already protected profile.
  await db.execute(`UPDATE profiles SET role='user' WHERE role='admin' AND (maturity!='all' OR id NOT IN
    (SELECT id FROM profiles WHERE role='admin' AND maturity='all' ORDER BY (COALESCE(pin,'') <> '') DESC, id LIMIT 1))`);
  await db.execute("CREATE UNIQUE INDEX IF NOT EXISTS one_admin ON profiles(role) WHERE role='admin'");
  // Never relax a child's maturity rating to create the administrator.
  await db.execute(`UPDATE profiles SET role='admin' WHERE id=(
    SELECT id FROM profiles WHERE maturity='all' ORDER BY (COALESCE(pin,'') <> '') DESC, id LIMIT 1
  ) AND NOT EXISTS (SELECT 1 FROM profiles WHERE role='admin' AND maturity='all')`);
  await db.execute(`INSERT INTO profiles (name, color, maturity, role)
    SELECT 'Admin', '#E50914', 'all', 'admin' WHERE NOT EXISTS (SELECT 1 FROM profiles WHERE role='admin' AND maturity='all')`);

  // Keep legacy lists and episode selections. Store a snapshot so removing
  // the local copy won't also remove a matched title from My List.
  for (const [table, kind] of [['movies', 'movie'], ['tv_series', 'tv']]) {
    await db.execute(`INSERT OR IGNORE INTO browse_saved
      (profile_id,kind,tmdb_id,title,year,overview,poster,backdrop,vote_average,saved_at)
      SELECT ps.profile_id,'${kind}',m.tmdb_id,m.title,m.year,COALESCE(m.overview,''),m.poster_path,m.backdrop_path,COALESCE(m.vote_average,0),0
      FROM profile_state ps JOIN ${table} m ON m.id=ps.media_id JOIN profiles p ON p.id=ps.profile_id
      WHERE ps.media_type='${kind}' AND ps.my_list=1 AND m.tmdb_id>0`);
  }
}

export async function migrateRecoveryCheckpoints(db: Database, table: 'missing_media' | 'music_missing') {
  const columns = await db.select<{ name: string; pk: number }[]>(`PRAGMA table_info(${table})`);
  if (columns.some((column) => column.name === 'fingerprint' && column.pk === 0)) {
    await invoke('migrate_recovery_checkpoints', { music: table === 'music_missing' });
  }
}

/** Hashes PINs saved in plaintext by earlier versions. */
export async function migratePins(db: Database) {
  try {
    const rows = await db.select<{ id: number; pin: string | null }[]>('SELECT * FROM profiles ORDER BY id');
    for (const { id, pin } of rows) {
      if (pin && isPlainPin(pin)) await db.execute('UPDATE profiles SET pin = $2 WHERE id = $1 AND pin = $3', [id, await hashPin(pin), pin]);
    }
  } catch (error) {
    console.warn('Could not secure the saved profile PINs', error);
  }
}

/**
 * Moves API keys and passwords from the settings table into the system keychain. A row is only
 * deleted after the keychain wrote it and gave the same value back.
 */
export async function migrateSecrets(db: Database) {
  try {
    const rows = await db.select<{ key: string; value: string }[]>(
      `SELECT key, value FROM settings WHERE key IN (${SECRET_SETTINGS.map((k) => `'${k}'`).join(', ')})`,
    );
    for (const { key, value } of rows.filter((r) => isSecretSetting(r.key))) {
      if (value) {
        await invoke('secret_set', { key, value });
        if ((await invoke<string | null>('secret_get', { key })) !== value) throw new Error(`The keychain did not return ${key} as saved`);
      } else {
        await invoke('secret_delete', { key });
      }
      await db.execute('DELETE FROM settings WHERE key = $1', [key]);
    }
  } catch (error) {
    keychainUnavailable(error);
  }
}

/** Runs after native startup restore as well as on upgrade. Missing source kinds are IPTV. */
export async function retireWebChannels(db: Database) {
  const [saved] = await db.select<{ value: string }[]>("SELECT value FROM live_data WHERE key = 'playlists'");
  if (!saved) return;
  let playlists: (LivePlaylist & { kind?: string })[];
  try { playlists = JSON.parse(saved.value); } catch { return; }
  if (!Array.isArray(playlists)) return;
  const retired = new Set(playlists.filter((playlist) => playlist?.kind === 'web').map((playlist) => playlist.id));
  if (!retired.size) return;
  const profiles = await db.select<{ key: string; value: string }[]>("SELECT key, value FROM live_data WHERE key LIKE 'profile:%'");
  const retiredChannel = (key: unknown) => typeof key === 'string' && retired.has(key.split('/', 1)[0]);
  for (const { key, value } of profiles) {
    let prefs: Partial<LivePreferences>;
    try { prefs = JSON.parse(value); } catch { continue; }
    if (!prefs || typeof prefs !== 'object') continue;
    if (prefs.playlist && retired.has(prefs.playlist)) prefs.playlist = '';
    if (Array.isArray(prefs.favourites)) prefs.favourites = prefs.favourites.filter((channel) => !retiredChannel(channel));
    if (prefs.matches) prefs.matches = Object.fromEntries(Object.entries(prefs.matches).filter(([, channel]) => !retiredChannel(channel)));
    const updated = JSON.stringify(prefs);
    if (updated !== value) await db.execute('UPDATE live_data SET value = $2 WHERE key = $1', [key, updated]);
  }
  await db.execute("UPDATE live_data SET value = $1 WHERE key = 'playlists'", [JSON.stringify(playlists.filter((playlist) => playlist?.kind !== 'web'))]);
}

async function removeOrphanedMusic(db: Database) {
  const tables = await db.select<{ name: string }[]>("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'music_%'");
  const existing = new Set(tables.map(({ name }) => name));
  for (const table of ['music_plays', 'music_favourites', 'music_pins', 'music_playlists']) {
    if (existing.has(table)) await db.execute(`DELETE FROM ${table} WHERE profile_id NOT IN (SELECT id FROM profiles)`);
  }
  if (existing.has('music_playlist_tracks') && existing.has('music_playlists')) {
    await db.execute('DELETE FROM music_playlist_tracks WHERE playlist_id NOT IN (SELECT id FROM music_playlists)');
  }
  if (existing.has('music_playlist_imports')) {
    await db.execute(`DELETE FROM music_playlist_imports WHERE CASE WHEN json_valid(value) THEN
      json_extract(value, '$.profileId') NOT IN (SELECT id FROM profiles) ELSE 0 END`);
  }
}

let dbPromise: Promise<Database> | null = null;

export function getDb(): Promise<Database> {
  if (!dbPromise) {
    dbPromise = (async () => {
      // Resolve migration and restore before the SQL plugin is allowed to create a file.
      const url = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
        ? await invoke<string>('library_db_url')
        : DB_URL;
      const db = await Database.load(url);
      // A restored snapshot uses DELETE journaling. Return it to the same mode
      // as a new library before migrations and concurrent playback writes.
      await db.select('PRAGMA journal_mode = WAL').catch(() => undefined);
      for (const stmt of SCHEMA) await db.execute(stmt);
      await removeOrphanedMusic(db);
      await migrate(db);
      await retireWebChannels(db);
      await migratePins(db);
      await migrateSecrets(db);
      await db.execute('PRAGMA foreign_keys = ON');
      return db;
    })();
    dbPromise.catch(() => (dbPromise = null));
  }
  return dbPromise;
}

export async function rememberRemovedMediaFolders(paths: string[]) {
  for (const path of paths) await exec('INSERT OR IGNORE INTO local_removed_media_folders (path) VALUES ($1)', [path]);
}

export async function pendingRemovedMediaFolders() {
  return (await select<{ path: string }[]>('SELECT path FROM local_removed_media_folders')).map(({ path }) => path);
}

export async function forgetRemovedMediaFolders(paths: string[]) {
  for (const path of paths) await exec('DELETE FROM local_removed_media_folders WHERE path = $1', [path]);
}

async function exec(sql: string, params: unknown[] = []) {
  const db = await getDb();
  return db.execute(sql, params);
}

async function select<T>(sql: string, params: unknown[] = []): Promise<T> {
  const db = await getDb();
  return db.select<T>(sql, params);
}

const json = (v: unknown) => (v == null ? null : JSON.stringify(v));

/** `$1, $2, …` for IN lists / batched statements. */
const placeholders = (n: number, from = 1) => Array.from({ length: n }, (_, i) => `$${i + from}`).join(', ');

/** Splits ids into batches well under SQLite's bound-parameter limit. */
function chunks<T>(list: T[], size = 400): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

/**
 * API keys, passwords and the browser access code live in the system keychain (see secrets.rs).
 * A row in the settings table wins: it is either not migrated yet or was written while the
 * keychain was unavailable, and is moved into the keychain at the next startup.
 */
export const SECRET_SETTINGS = [
  'tmdb_api_key',
  'omdb_api_key',
  'opensubtitles_api_key',
  'opensubtitles_username',
  'opensubtitles_password',
  'soulseek_username',
  'soulseek_password',
  'remote_code',
] as const satisfies readonly (keyof Settings)[];

export const isSecretSetting = (key: string): key is (typeof SECRET_SETTINGS)[number] => (SECRET_SETTINGS as readonly string[]).includes(key);

let keychainWarned = false;
function keychainUnavailable(error: unknown) {
  if (keychainWarned) return;
  keychainWarned = true;
  console.warn('The system keychain is unavailable; API keys stay in the local database.', error);
}

async function readSecrets(map: Record<string, string>) {
  await Promise.all(
    SECRET_SETTINGS.filter((key) => map[key] == null).map(async (key) => {
      try {
        const value = await invoke<string | null>('secret_get', { key });
        if (value != null) map[key] = value;
      } catch (error) {
        keychainUnavailable(error);
      }
    }),
  );
}

export async function getSettings(): Promise<Settings> {
  const rows = await select<{ key: string; value: string }[]>('SELECT key, value FROM settings');
  const map: Record<string, string> = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  await readSecrets(map);
  let dirs: string[] = [];
  try {
    dirs = JSON.parse(map.media_directories ?? '[]');
  } catch {
    dirs = [];
  }
  return {
    browse_source_url: map.browse_source_url ?? '',
    tmdb_api_key: map.tmdb_api_key ?? '',
    vlc_executable_path: map.vlc_executable_path ?? '',
    media_directories: Array.isArray(dirs) ? dirs : [],
    opensubtitles_api_key: map.opensubtitles_api_key ?? '',
    opensubtitles_username: map.opensubtitles_username ?? '',
    opensubtitles_password: map.opensubtitles_password ?? '',
    subtitle_language: map.subtitle_language || 'en',
    organize_loose_files: map.organize_loose_files !== 'false',
    public_scores: map.public_scores !== 'false',
    imdb_enabled: map.imdb_enabled !== 'false',
    imdb_last_sync: map.imdb_last_sync ?? '',
    player_engine: map.player_engine === 'vlc' ? 'vlc' : 'builtin',
    updates_auto_check: map.updates_auto_check !== 'false',
    updates_last_check: map.updates_last_check ?? '',
    subtitle_style: parseStyle(map.subtitle_style),
    audio_night: map.audio_night === 'true',
    audio_dialogue: map.audio_dialogue === 'true',
    intro_detection: map.intro_detection !== 'false',
    skip_intro_auto: map.skip_intro_auto === 'true',
    watch_folders: map.watch_folders !== 'false',
    trailers_autoplay: map.trailers_autoplay !== 'false',
    launch_intro: map.launch_intro !== 'false',
    launch_intro_sound: map.launch_intro_sound !== 'false',
    hover_stills: map.hover_stills !== 'false',
    tv_mode: parseTvMode(map.tv_mode),
    ask_profile: map.ask_profile !== 'false',
    active_profile: Number(map.active_profile) || 0,
    still_watching_after: map.still_watching_after != null ? Number(map.still_watching_after) : 3,
    audio_device: map.audio_device || 'auto',
    audio_passthrough: map.audio_passthrough === 'true',
    audio_delays: parseObject<Record<string, number>>(map.audio_delays),
    pause_on_lock: map.pause_on_lock !== 'false',
    automation: map.automation ?? '',
    keep_running_in_background: map.keep_running_in_background === 'true',
    omdb_api_key: map.omdb_api_key ?? '',
    network_shares: parseObject<Record<string, ShareInfo>>(map.network_shares),
    subtitles_auto: map.subtitles_auto === 'true',
    subtitles_auto_sync: map.subtitles_auto_sync !== 'false',
    subtitles_auto_paused: map.subtitles_auto_paused ?? '',
    remote_downloads: map.remote_downloads === 'true',
    remote_access: map.remote_access === 'true',
    remote_code: map.remote_code ?? '',
    remote_port: Number(map.remote_port) || 8732,
    torrent_default_mode: map.torrent_default_mode === 'stream' ? 'stream' : 'download',
    always_confirm_downloads: map.always_confirm_downloads === 'true',
    torrent_delete_after_complete: map.torrent_delete_after_complete === 'true',
    torrent_history_days: Math.max(0, Math.floor(Number(map.torrent_history_days) || 0)),
    torrent_seed_ratio_limit: map.torrent_seed_ratio_limit != null ? Number(map.torrent_seed_ratio_limit) || 0 : 0,
    torrent_seed_time_mins: map.torrent_seed_time_mins != null ? Number(map.torrent_seed_time_mins) || 0 : 0,
    torrent_stream_cache_hours: map.torrent_stream_cache_hours != null ? Math.max(1, Number(map.torrent_stream_cache_hours) || 72) : 72,
    torrent_listen_port: map.torrent_listen_port != null ? Math.max(0, Number(map.torrent_listen_port) || 0) : 0,
    torrent_upnp: map.torrent_upnp !== 'false',
    torrent_dht: map.torrent_dht !== 'false',
    torrent_lsd: map.torrent_lsd !== 'false',
    torrent_trackers: map.torrent_trackers !== 'false',
    torrent_max_download_kbps: map.torrent_max_download_kbps != null ? Math.max(0, Number(map.torrent_max_download_kbps) || 0) : 0,
    torrent_max_upload_kbps: map.torrent_max_upload_kbps != null ? Math.max(0, Number(map.torrent_max_upload_kbps) || 0) : 0,
    torrent_peer_limit: map.torrent_peer_limit != null ? Math.max(8, Number(map.torrent_peer_limit) || 128) : 128,
    torrent_movies_dir: map.torrent_movies_dir ?? '',
    torrent_tv_dir: map.torrent_tv_dir ?? '',
    music_directories: parseList(map.music_directories),
    music_lyrics_online: map.music_lyrics_online !== 'false',
    soulseek_username: map.soulseek_username ?? '',
    soulseek_password: map.soulseek_password ?? '',
    soulseek_port: map.soulseek_port != null ? Math.min(65535, Math.max(0, Math.trunc(Number(map.soulseek_port)) || 0)) : 2234,
    soulseek_quality: map.soulseek_quality === 'mp3' || map.soulseek_quality === 'any' ? map.soulseek_quality : 'lossless',
    soulseek_share: map.soulseek_share === 'true',
    soulseek_made_up: map.soulseek_made_up === 'true',
    music_download_dir: map.music_download_dir ?? '',
  };
}

const DEFAULT_STYLE: SubtitleStyle = { size: 'medium', color: 'white', background: 'shadow', font: 'sans' };

function parseObject<T extends object>(raw: string | undefined): T {
  try {
    const v = raw ? JSON.parse(raw) : {};
    return (v && typeof v === 'object' ? v : {}) as T;
  } catch {
    return {} as T;
  }
}

function parseList(raw: string | undefined): string[] {
  try {
    const v = JSON.parse(raw ?? '[]');
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function parseStyle(raw: string | undefined): SubtitleStyle {
  try {
    return { ...DEFAULT_STYLE, ...(raw ? JSON.parse(raw) : {}) };
  } catch {
    return DEFAULT_STYLE;
  }
}

/** Whether a setting was ever saved (not just its default). */
export async function hasSetting(key: keyof Settings): Promise<boolean> {
  const rows = await select<{ n: number }[]>('SELECT COUNT(*) AS n FROM settings WHERE key = $1', [key]);
  return (rows[0]?.n ?? 0) > 0;
}

export async function saveSetting(key: keyof Settings, value: string | string[] | boolean | number | object) {
  const stored = typeof value === 'object' ? JSON.stringify(value) : String(value);
  if (isSecretSetting(key)) {
    try {
      if (stored) await invoke('secret_set', { key, value: stored });
      else await invoke('secret_delete', { key });
      await exec('DELETE FROM settings WHERE key = $1', [key]);
      return;
    } catch (error) {
      keychainUnavailable(error);
    }
  }
  await exec(
    'INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    [key, stored],
  );
}

// ---------------------------------------------------------------------------
// Library reads
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Profiles
// ---------------------------------------------------------------------------

let activeProfile = 1;

export function setActiveProfile(id: number) {
  activeProfile = id;
}

export async function listProfiles() {
  return select<Profile[]>('SELECT * FROM profiles ORDER BY id');
}

export async function protectAdmin(id: number, pin: string) {
  if (!/^[0-9]{4}$/.test(pin)) throw new Error('Use a four-digit PIN.');
  const result = await exec("UPDATE profiles SET pin = $2 WHERE id = $1 AND role = 'admin' AND COALESCE(pin, '') = ''", [id, await storedPin(pin)]);
  if (!result.rowsAffected) throw new Error('The admin profile changed. Open profiles again.');
}

/** `p.pin` is a new 4-digit PIN (stored hashed), the profile's stored PIN unchanged, or '' for none. */
export async function createProfile(p: ProfileInput): Promise<number> {
  const role = p.role === 'admin' && p.maturity === 'all' ? 'admin' : 'user';
  if ((await listProfiles()).some(profile => profile.role === 'admin' && !profile.pin)) throw new Error('Set an admin PIN before adding another profile.');
  if (role === 'admin') throw new Error('This device already has an admin.');
  const res = await exec('INSERT INTO profiles (name, color, maturity, daily_limit, bedtime, wake_time, pin, role, download_mask) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)', [
    p.name, p.color, p.maturity, p.daily_limit, p.bedtime, p.wake_time, await storedPin(p.pin), role, p.download_mask ?? 7,
  ]);
  return res.lastInsertId ?? (await select<{ id: number }[]>('SELECT MAX(id) AS id FROM profiles'))[0].id;
}

export async function updateProfile(id: number, p: ProfileInput) {
  const role = p.role === 'admin' && p.maturity === 'all' ? 'admin' : 'user';
  const profiles = await listProfiles();
  if (role === 'admin' && !profiles.some(other => other.id === id && other.role === 'admin')) throw new Error('This device already has an admin.');
  if (role === 'admin' && profiles.length > 1 && !p.pin) throw new Error('Keep an admin PIN while sharing this device.');
  if (role !== 'admin' && !profiles.some(other => other.id !== id && other.role === 'admin')) throw new Error('The admin profile cannot be demoted.');
  await exec('UPDATE profiles SET name = $2, color = $3, maturity = $4, daily_limit = $5, bedtime = $6, wake_time = $7, pin = $8, role = $9, download_mask = $10 WHERE id = $1', [
    id, p.name, p.color, p.maturity, p.daily_limit, p.bedtime, p.wake_time, await storedPin(p.pin), role, p.download_mask ?? 7,
  ]);
}

/** Seconds this profile watched today (local date). */
export async function secondsWatchedToday(profileId = activeProfile): Promise<number> {
  const d = new Date();
  const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const rows = await select<{ total: number | null }[]>('SELECT SUM(seconds) AS total FROM watch_log WHERE profile_id = $1 AND day = $2', [profileId, day]);
  const live = await select<{ total: number | null }[]>('SELECT SUM(seconds) AS total FROM live_viewing WHERE profile_id = $1 AND day = $2', [profileId, day]);
  return (rows[0]?.total ?? 0) + (live[0]?.total ?? 0);
}

/** Live settings/cache share SQLite, but never create synthetic movie or episode rows. */
export async function readLiveData<T>(key: string, fallback: T): Promise<T> {
  const rows = await select<{ value: string }[]>('SELECT value FROM live_data WHERE key = $1', [key]);
  try { return rows.length ? JSON.parse(rows[0].value) as T : fallback; } catch { return fallback; }
}

export async function writeLiveData(key: string, value: unknown) {
  await exec('INSERT INTO live_data (key, value) VALUES ($1,$2) ON CONFLICT(key) DO UPDATE SET value = excluded.value', [key, JSON.stringify(value)]);
}

export async function logLiveViewing(profileId: number, seconds: number) {
  if (!(seconds > 0)) return;
  const d = new Date();
  const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  await exec('INSERT INTO live_viewing (profile_id, day, seconds) VALUES ($1,$2,$3) ON CONFLICT(profile_id, day) DO UPDATE SET seconds = seconds + excluded.seconds', [profileId, day, seconds]);
}

export async function saveOmdbRatings(table: 'movies' | 'tv_series', imdbId: string, rt: number | null, metacritic: number | null) {
  await exec(`UPDATE ${table} SET rt_score = $2, metacritic = $3, omdb_at = CURRENT_TIMESTAMP WHERE imdb_id = $1`, [imdbId, rt, metacritic]);
}

export async function deleteProfile(id: number) {
  if (!(await listProfiles()).some(other => other.id !== id && other.role === 'admin')) throw new Error('Keep at least one admin profile.');
  await exec('DELETE FROM live_viewing WHERE profile_id = $1', [id]);
  await exec('DELETE FROM live_data WHERE key = $1', [`profile:${id}`]);
  await exec('DELETE FROM browse_saved WHERE profile_id = $1', [id]);
  await exec('DELETE FROM browse_feedback WHERE profile_id = $1', [id]);
  await exec('DELETE FROM profile_state WHERE profile_id = $1', [id]);
  await exec('DELETE FROM watch_log WHERE profile_id = $1', [id]);
  for (const table of ['user_collections', 'favorite_people', 'library_preferences', 'profile_sync']) {
    await exec(`DELETE FROM ${table} WHERE profile_id = $1`, [id]);
  }
  await exec('DELETE FROM profiles WHERE id = $1', [id]);
  await removeOrphanedMusic(await getDb());
}

export { nextProfileColor } from '../lib/profileColors';
export const PROFILE_PALETTE = PROFILE_COLORS;

export async function listSavedBrowseTitles(profileId: number) {
  const rows = await select<(SavedBrowseTitle & { season: number | null; episode: number | null })[]>(
    `SELECT tmdb_id AS id, kind, title, year, overview, poster, backdrop,
       vote_average AS voteAverage, release_date AS releaseDate, season_number AS season, episode_number AS episode
     FROM browse_saved WHERE profile_id = $1 ORDER BY saved_at DESC, rowid DESC`,
    [profileId],
  );
  return rows.map(({ season, episode, ...item }) => season != null && episode != null
    ? { ...item, selection: { season, episode } }
    : item);
}

export async function setSavedBrowseTitle(profileId: number, item: SavedBrowseTitle, saved: boolean) {
  if (!saved) {
    const table = item.kind === 'movie' ? 'movies' : 'tv_series';
    await exec(`UPDATE profile_state SET my_list=0 WHERE profile_id=$1 AND media_type=$2 AND my_list=1
      AND media_id IN (SELECT id FROM ${table} WHERE tmdb_id=$3)`, [profileId, item.kind, item.id]);
    await exec('DELETE FROM browse_saved WHERE profile_id = $1 AND kind = $2 AND tmdb_id = $3', [profileId, item.kind, item.id]);
    return;
  }
  await exec(
    `INSERT INTO browse_saved (profile_id, kind, tmdb_id, title, year, overview, poster, backdrop, vote_average, release_date, saved_at, season_number, episode_number)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
     ON CONFLICT(profile_id, kind, tmdb_id) DO UPDATE SET
       season_number = excluded.season_number, episode_number = excluded.episode_number, saved_at = excluded.saved_at
     WHERE excluded.episode_number IS NOT NULL`,
    [profileId, item.kind, item.id, item.title, item.year, item.overview, item.poster, item.backdrop, item.voteAverage, item.releaseDate ?? null, Date.now(), item.selection?.season ?? null, item.selection?.episode ?? null],
  );
}

// ---------------------------------------------------------------------------
// Library reads
// ---------------------------------------------------------------------------

interface StateCols {
  ps_progress: number | null;
  ps_duration: number | null;
  ps_watched: number | null;
  ps_my_list: number | null;
  ps_last: string | null;
  ps_changed_at: string | null;
}

const STATE_SELECT = `ps.progress_seconds AS ps_progress, ps.duration_seconds AS ps_duration, ps.watched AS ps_watched,
  ps.my_list AS ps_my_list, ps.last_watched_at AS ps_last, ps.watch_changed_at AS ps_changed_at`;

/** Overlays the active profile's watch state onto the row (legacy columns are ignored). */
function withState<T extends object>(row: T & StateCols, media_duration?: number | null) {
  const { ps_progress, ps_duration, ps_watched, ps_my_list, ps_last, ps_changed_at, ...rest } = row;
  return {
    ...rest,
    progress_seconds: ps_progress ?? 0,
    duration_seconds: ps_duration || media_duration || 0,
    watched: ps_watched ?? 0,
    my_list: ps_my_list ?? 0,
    last_watched_at: ps_last ?? null,
    watch_changed_at: ps_changed_at ?? null,
  } as unknown as T;
}

// Durations parsed from media_info JSON, carried between library loads so reloads skip re-parsing.
let durationCache = new Map<string, number | null>();

const mediaDuration = (json: string | null, cache?: Map<string, number | null>) => {
  if (!json) return null;
  let value = durationCache.get(json);
  if (value === undefined) {
    try {
      value = Math.round((JSON.parse(json) as MediaInfo).duration) || null;
    } catch {
      value = null;
    }
  }
  cache?.set(json, value);
  return value;
};

export type LibraryScope = { type: 'movie' | 'tv' | 'episode'; id: number };

function titleState(kind: 'movie' | 'tv', alias: 'm' | 's') {
  return STATE_SELECT.replace('ps.my_list AS ps_my_list', `CASE WHEN ps.my_list=1 OR EXISTS
    (SELECT 1 FROM browse_saved b WHERE b.profile_id=$1 AND b.kind='${kind}' AND b.tmdb_id=${alias}.tmdb_id)
    THEN 1 ELSE 0 END AS ps_my_list`);
}

export async function loadLibrary(p = activeProfile, scope?: LibraryScope) {
  const movieFilter = scope ? 'AND (m.id = $2 OR m.tmdb_id = (SELECT tmdb_id FROM movies WHERE id = $2))' : '';
  const seriesId = scope?.type === 'episode' ? '(SELECT series_id FROM episodes WHERE id = $2)' : '$2';
  const seriesFilter = scope ? `AND s.id = ${seriesId}` : '';
  const episodeFilter = scope ? `AND e.series_id = ${seriesId}` : '';
  const params = scope ? [p, scope.id] : [p];
  const [movies, series, episodes] = await Promise.all([
    !scope || scope.type === 'movie' ? select<(MovieRow & StateCols)[]>(
      `SELECT m.*, ${titleState('movie','m')} FROM movies m
       LEFT JOIN profile_state ps ON ps.profile_id = $1 AND ps.media_type = 'movie' AND ps.media_id = m.id
       WHERE m.awaiting_download = 0 ${movieFilter}`,
      params,
    ) : [],
    scope?.type !== 'movie' ? select<(SeriesRow & StateCols)[]>(
      `SELECT s.*, ${titleState('tv','s')} FROM tv_series s
       LEFT JOIN profile_state ps ON ps.profile_id = $1 AND ps.media_type = 'tv' AND ps.media_id = s.id
       WHERE (NOT EXISTS (SELECT 1 FROM episodes WHERE series_id = s.id AND awaiting_download = 1)
         OR EXISTS (SELECT 1 FROM episodes WHERE series_id = s.id AND awaiting_download = 0)) ${seriesFilter}`,
      params,
    ) : [],
    scope?.type !== 'movie' ? select<(EpisodeRow & StateCols)[]>(
      `SELECT e.*, ${STATE_SELECT} FROM episodes e
       LEFT JOIN profile_state ps ON ps.profile_id = $1 AND ps.media_type = 'episode' AND ps.media_id = e.id
       WHERE e.awaiting_download = 0 ${episodeFilter} ORDER BY e.series_id, e.season_number, e.episode_number`,
      params,
    ) : [],
  ]);
  const [overrides,folders] = await Promise.all([
    select<{item:string;data:string}[]>('SELECT item,data FROM metadata_overrides'),
    select<{root:string;name:string}[]>('SELECT root,name FROM video_libraries'),
  ]);
  const edits = new Map(overrides.map(r=>[r.item,r.data]));
  for (const row of [...movies,...episodes]) row.libraries=folders.filter(f=>inside(row.file_path,f.root)).map(f=>f.name);
  for (const [kind,rows] of [['movie', movies],['tv',series]] as const) for (const row of rows) {
    const data=edits.get(row.tmdb_id && row.tmdb_id>0 ? kind+':'+row.tmdb_id : kind+'-'+row.id);
    if(!data) continue;
    try {
      const value:import('../lib/library').Edits=JSON.parse(data);
      if(value.title) row.title=value.title;
      if(value.overview) row.overview=value.overview;
      if(value.year) row.year=value.year;
      if(value.genres) row.genres=JSON.stringify(value.genres);
      row.metadata=value;
    } catch { /* ignore damaged metadata in an imported library */ }
  }
  // Keep user artwork independent of provider refreshes and file versions.
  const art = new Map((await select<{item: string; data: string}[]>(
    'SELECT item, data FROM artwork_overrides', [],
  )).map(row => [row.item, row.data]));
  if (art.size) for (const [kind, rows] of [['movie', movies], ['tv', series]] as const) {
    for (const row of rows) {
      const chosen = art.get(row.tmdb_id&&row.tmdb_id>0?kind+':'+row.tmdb_id:kind+'-'+row.id);
      if (!chosen) continue;
      let paths: import('../lib/library').Art;
      try { paths = JSON.parse(chosen); } catch { continue; }
      if (!paths) continue;
      if (paths.poster) row.poster_path = paths.poster;
      if (paths.backdrop) row.backdrop_path = paths.backdrop;
      if (paths.logo) row.logo_path = paths.logo;
    }
  }
  const nextDurationCache = scope ? undefined : new Map<string, number | null>();
  const result = {
    movies: movies.map((m) => withState<MovieRow>(m, mediaDuration(m.media_info, nextDurationCache))),
    series: series.map((s) => withState<SeriesRow>(s)),
    episodes: episodes.map((e) => withState<EpisodeRow>(e, mediaDuration(e.media_info, nextDurationCache))),
  };
  if (nextDurationCache) durationCache = nextDurationCache;
  return result;
}

export interface IndexedFile {
  type: 'movie' | 'episode';
  id: number;
  awaitingDownload?: boolean;
  mtime: number;
  size: number;
}

type ScannedFile = { file_path: string; mtime: number; file_size: number };
type FileIdentity = { identity: string | null; fingerprint: string | null; size: number; mtime: number };

export async function probeFileIdentities(files: ScannedFile[]) {
  const result = new Map<string, FileIdentity>();
  for (const batch of chunks(files, 90)) {
    const observations = await invoke<(FileIdentity | null)[]>('scan_file_identities', { paths: batch.map((file) => file.file_path) }).catch(() => null);
    if (!observations || observations.length !== batch.length) continue;
    for (const [index, file] of batch.entries()) {
      const observed = observations[index];
      if (observed?.mtime === file.mtime && observed.size === file.file_size) result.set(file.file_path, observed);
    }
  }
  return result;
}

const fingerprintBackfill = new Map<string, ScannedFile>();
let fingerprintBackfillRunning = false;

function backfillFingerprints(files: ScannedFile[]) {
  if (!files.length) return;
  for (const file of files) fingerprintBackfill.set(file.file_path, file);
  if (fingerprintBackfillRunning) return;
  fingerprintBackfillRunning = true;
  void (async () => {
    try {
      while (fingerprintBackfill.size) {
        const batch: ScannedFile[] = [];
        for (const [path, file] of fingerprintBackfill) {
          batch.push(file);
          fingerprintBackfill.delete(path);
          if (batch.length === 32) break;
        }
        const observations = await probeFileIdentities(batch);
        for (const [path, { fingerprint, mtime, size }] of observations) {
          await exec('UPDATE local_file_identity SET fingerprint = $2 WHERE path = $1 AND mtime = $3 AND size = $4 AND fingerprint IS NULL',
            [path, fingerprint ?? '', mtime, size]);
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    } catch (error) {
      console.warn('[scan] could not backfill file fingerprints', error);
    } finally {
      fingerprintBackfillRunning = false;
    }
  })();
}

/** Reads saved filesystem identities and probes only new or changed files. */
export async function observeFileIdentities(
  files: ScannedFile[],
  keepReplaced: ReadonlySet<string> = new Set(),
  completedDownloads?: ReadonlyMap<string, number>,
) {
  const before = new Map((await select<({ path: string } & FileIdentity)[]>(
    'SELECT path, mtime, size, identity, fingerprint FROM local_file_identity',
  )).map((row) => [row.path, row]));
  const current = new Map<string, FileIdentity>();
  const changed: ScannedFile[] = [];
  const backfill: ScannedFile[] = [];
  for (const file of files) {
    const saved = before.get(file.file_path);
    if (saved?.mtime === file.mtime && saved.size === file.file_size) {
      current.set(file.file_path, saved);
      if (saved.fingerprint == null) backfill.push(file);
    } else {
      changed.push(file);
    }
  }
  const observations = await probeFileIdentities(changed);
  const replaced = new Map<string, FileIdentity>();
  for (const [path, file] of observations) {
    current.set(path, file);
    const old = before.get(path);
    if (!old?.fingerprint || !keepReplaced.has(path) || file.fingerprint === old.fingerprint) continue;
    // Older scans fingerprinted preallocated files while the download was still filling them.
    const completed = completedDownloads?.get(path);
    if (file.fingerprint && completed != null && old.mtime < file.mtime && file.mtime <= completed && old.identity === file.identity) continue;
    observations.delete(path);
    // Keep the old fingerprint until its metadata and personal state are safely checkpointed.
    // A failed read is retried without replacing the last known identity with an empty value.
    if (file.fingerprint) replaced.set(path, file);
  }
  await recordFileIdentities(observations);
  backfillFingerprints(backfill);
  return { before, current, replaced };
}

export async function recordFileIdentities(observations: ReadonlyMap<string, FileIdentity>) {
  for (const batch of chunks([...observations], 90)) {
    const params: unknown[] = [];
    const tuples = batch.map(([path, file]) => {
      const tuple = `(${placeholders(5, params.length + 1)})`;
      params.push(path, file.mtime, file.size, file.identity, file.fingerprint ?? '');
      return tuple;
    });
    await exec(`INSERT INTO local_file_identity (path, mtime, size, identity, fingerprint) VALUES ${tuples.join(', ')}
      ON CONFLICT(path) DO UPDATE SET mtime = excluded.mtime, size = excluded.size, identity = excluded.identity, fingerprint = excluded.fingerprint`, params);
  }
}

export async function forgetFileIdentities(paths: string[]) {
  for (const batch of chunks(paths)) await exec(`DELETE FROM local_file_identity WHERE path IN (${placeholders(batch.length)})`, batch);
}

/** file_path -> existing row, used for incremental diffing. */
export async function getFileIndex(): Promise<Map<string, IndexedFile>> {
  const [movies, episodes] = await Promise.all([
    select<{ id: number; file_path: string; file_mtime: number; file_size: number | null; awaiting_download: number }[]>('SELECT id, file_path, file_mtime, file_size, awaiting_download FROM movies'),
    select<{ id: number; file_path: string; file_mtime: number; file_size: number | null; awaiting_download: number }[]>('SELECT id, file_path, file_mtime, file_size, awaiting_download FROM episodes'),
  ]);
  const map = new Map<string, IndexedFile>();
  for (const m of movies) map.set(m.file_path, { type: 'movie', id: m.id, mtime: m.file_mtime, size: m.file_size ?? 0, ...(m.awaiting_download ? { awaitingDownload: true } : {}) });
  for (const e of episodes) map.set(e.file_path, { type: 'episode', id: e.id, mtime: e.file_mtime, size: e.file_size ?? 0, ...(e.awaiting_download ? { awaitingDownload: true } : {}) });
  return map;
}

/** Restore keeps watch state, but waits for a scan to see the finished file on this computer. */
export async function releaseRestoredDownloads(paths: string[]) {
  for (const batch of chunks(paths)) {
    for (const table of ['movies', 'episodes']) {
      await exec(`UPDATE ${table} SET awaiting_download = 0 WHERE awaiting_download = 1 AND file_path IN (${placeholders(batch.length)})`, batch);
    }
  }
}

export interface MatchHint {
  kind: 'movie' | 'tv';
  /** Absent: the kind is known, the title is matched again (a moved file in a renamed folder). */
  tmdbId?: number;
}

/** file_path -> previously resolved TMDB id, so refreshes keep manual Fix Match choices. */
export async function getMatchHints(): Promise<Map<string, MatchHint>> {
  const [movies, episodes] = await Promise.all([
    select<{ file_path: string; tmdb_id: number }[]>('SELECT file_path, tmdb_id FROM movies WHERE tmdb_id IS NOT NULL'),
    select<{ file_path: string; tmdb_id: number }[]>(
      'SELECT e.file_path, s.tmdb_id FROM episodes e JOIN tv_series s ON s.id = e.series_id WHERE s.tmdb_id > 0',
    ),
  ]);
  const map = new Map<string, MatchHint>();
  for (const m of movies) map.set(m.file_path, { kind: 'movie', tmdbId: m.tmdb_id });
  for (const e of episodes) map.set(e.file_path, { kind: 'tv', tmdbId: e.tmdb_id });
  return map;
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

export interface MovieMetadata {
  tmdb_id: number | null;
  title: string;
  original_title: string | null;
  year: number | null;
  overview: string | null;
  tagline: string | null;
  runtime: number | null;
  vote_average: number | null;
  genres: string[];
  cast_crew: unknown[];
  poster_path: string | null;
  backdrop_path: string | null;
  logo_path: string | null;
  /** From TMDB; null = unknown, '' = TMDB has none. */
  imdb_id: string | null;
  /** Age rating, collection and trailer (fetched with the details; null when unknown). */
  extras?: MovieExtras | null;
}

export interface MovieExtras {
  certification: string;
  collection_id: number;
  collection_name: string | null;
  trailer_key: string;
  stinger: string;
}

export interface SeriesExtras {
  certification: string;
  trailer_key: string;
  tmdb_status: string | null;
  next_episode: NextEpisode | null;
}

export interface FileInfo {
  file_path: string;
  raw_filename: string;
  file_mtime: number;
  file_size?: number | null;
}

export async function upsertMovie(file: FileInfo, meta: MovieMetadata, tech: TechInfo) {
  await exec(
    `INSERT INTO movies (tmdb_id, file_path, raw_filename, file_mtime, title, original_title, year, overview, tagline,
       runtime, vote_average, genres, cast_crew, poster_path, backdrop_path, logo_path,
       resolution, video_codec, hdr_format, audio_codec, imdb_id, file_size,
       certification, collection_id, collection_name, trailer_key, enriched_at, stinger)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,
       CASE WHEN $23 IS NULL THEN NULL ELSE CURRENT_TIMESTAMP END, $27)
     ON CONFLICT(file_path) DO UPDATE SET
       awaiting_download = 0,
       file_size = excluded.file_size, certification = excluded.certification,
       collection_id = excluded.collection_id, collection_name = excluded.collection_name,
       trailer_key = excluded.trailer_key, enriched_at = excluded.enriched_at, stinger = excluded.stinger,
       imdb_rating = CASE WHEN movies.imdb_id IS excluded.imdb_id THEN movies.imdb_rating END,
       imdb_votes = CASE WHEN movies.imdb_id IS excluded.imdb_id THEN movies.imdb_votes END,
       rt_score = CASE WHEN movies.imdb_id IS excluded.imdb_id THEN movies.rt_score END,
       metacritic = CASE WHEN movies.imdb_id IS excluded.imdb_id THEN movies.metacritic END,
       omdb_at = CASE WHEN movies.imdb_id IS excluded.imdb_id THEN movies.omdb_at END,
       subs_auto_at = CASE WHEN movies.tmdb_id IS excluded.tmdb_id THEN movies.subs_auto_at END,
       subs_auto_result = CASE WHEN movies.tmdb_id IS excluded.tmdb_id THEN movies.subs_auto_result END,
       subs_auto_language = CASE WHEN movies.tmdb_id IS excluded.tmdb_id THEN movies.subs_auto_language END,
       imdb_id = excluded.imdb_id,
       tmdb_id = excluded.tmdb_id, raw_filename = excluded.raw_filename, file_mtime = excluded.file_mtime,
       title = excluded.title, original_title = excluded.original_title, year = excluded.year,
       overview = excluded.overview, tagline = excluded.tagline, runtime = excluded.runtime,
       vote_average = excluded.vote_average, genres = excluded.genres, cast_crew = excluded.cast_crew,
       poster_path = excluded.poster_path, backdrop_path = excluded.backdrop_path, logo_path = excluded.logo_path,
       resolution = excluded.resolution, video_codec = excluded.video_codec,
       hdr_format = excluded.hdr_format, audio_codec = excluded.audio_codec`,
    [
      meta.tmdb_id, file.file_path, file.raw_filename, file.file_mtime, meta.title, meta.original_title, meta.year,
      meta.overview, meta.tagline, meta.runtime, meta.vote_average, json(meta.genres), json(meta.cast_crew),
      meta.poster_path, meta.backdrop_path, meta.logo_path,
      tech.resolution, tech.video_codec, tech.hdr_format, tech.audio_codec, meta.imdb_id, file.file_size ?? null,
      meta.extras?.certification ?? null, meta.extras?.collection_id ?? null, meta.extras?.collection_name ?? null,
      meta.extras?.trailer_key ?? null, meta.extras?.stinger ?? null,
    ],
  );
}

export async function updateMovieMetadata(id: number, meta: MovieMetadata) {
  await exec(
    `UPDATE movies SET tmdb_id=$1, title=$2, original_title=$3, year=$4, overview=$5, tagline=$6, runtime=$7,
       vote_average=$8, genres=$9, cast_crew=$10, poster_path=$11, backdrop_path=$12, logo_path=$13,
       imdb_id=$15, imdb_rating=NULL, imdb_votes=NULL, certification=$16, collection_id=$17, collection_name=$18,
       trailer_key=$19, stinger=$20, enriched_at=CASE WHEN $16 IS NULL THEN NULL ELSE CURRENT_TIMESTAMP END,
       rt_score=CASE WHEN imdb_id IS $15 THEN rt_score END,
       metacritic=CASE WHEN imdb_id IS $15 THEN metacritic END,
       omdb_at=CASE WHEN imdb_id IS $15 THEN omdb_at END,
       subs_auto_at=NULL, subs_auto_result=NULL, subs_auto_language=NULL
     WHERE id=$14`,
    [
      meta.tmdb_id, meta.title, meta.original_title, meta.year, meta.overview, meta.tagline, meta.runtime,
      meta.vote_average, json(meta.genres), json(meta.cast_crew), meta.poster_path, meta.backdrop_path,
      meta.logo_path, id, meta.imdb_id, meta.extras?.certification ?? null, meta.extras?.collection_id ?? null,
      meta.extras?.collection_name ?? null, meta.extras?.trailer_key ?? null, meta.extras?.stinger ?? null,
    ],
  );
}

export interface SeriesMetadata {
  tmdb_id: number;
  title: string;
  year: number | null;
  overview: string | null;
  vote_average: number | null;
  genres: string[];
  cast_crew: unknown[];
  poster_path: string | null;
  backdrop_path: string | null;
  logo_path: string | null;
  number_of_seasons: number;
  imdb_id: string | null;
  extras?: SeriesExtras | null;
}

/** Inserts or refreshes a series by TMDB id and returns its local row id. */
export async function upsertSeries(meta: SeriesMetadata, folderPath: string | null, deferSchedule = false): Promise<number> {
  let tmdbId = meta.tmdb_id;
  if (tmdbId < 0) {
    const legacyId = syntheticSeriesId(meta.title.toLowerCase().replace(/[^a-z0-9]/g, ''));
    if (legacyId !== tmdbId) {
      const candidates = await select<{ tmdb_id: number; title: string }[]>(
        'SELECT tmdb_id, title FROM tv_series WHERE tmdb_id IN ($1, $2)', [tmdbId, legacyId],
      );
      if (candidates.length === 1 && candidates[0].tmdb_id === legacyId &&
          seriesTitleKey(candidates[0].title) === seriesTitleKey(meta.title)) {
        tmdbId = legacyId;
      }
    }
  }
  await exec(
    `INSERT INTO tv_series (tmdb_id, folder_path, title, year, overview, vote_average, genres, cast_crew,
       poster_path, backdrop_path, logo_path, number_of_seasons, imdb_id,
       certification, trailer_key, tmdb_status, next_episode, enriched_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,
       CASE WHEN $14 IS NULL OR $18 THEN NULL ELSE CURRENT_TIMESTAMP END)
     ON CONFLICT(tmdb_id) DO UPDATE SET
       certification = COALESCE(excluded.certification, tv_series.certification),
       trailer_key = COALESCE(excluded.trailer_key, tv_series.trailer_key),
       tmdb_status = COALESCE(excluded.tmdb_status, tv_series.tmdb_status),
       next_episode = CASE WHEN excluded.enriched_at IS NULL THEN tv_series.next_episode ELSE excluded.next_episode END,
       enriched_at = COALESCE(excluded.enriched_at, tv_series.enriched_at),
       rt_score = CASE WHEN tv_series.imdb_id IS COALESCE(excluded.imdb_id, tv_series.imdb_id) THEN tv_series.rt_score END,
       metacritic = CASE WHEN tv_series.imdb_id IS COALESCE(excluded.imdb_id, tv_series.imdb_id) THEN tv_series.metacritic END,
       omdb_at = CASE WHEN tv_series.imdb_id IS COALESCE(excluded.imdb_id, tv_series.imdb_id) THEN tv_series.omdb_at END,
       imdb_id = COALESCE(excluded.imdb_id, tv_series.imdb_id),
       folder_path = COALESCE(tv_series.folder_path, excluded.folder_path), title = excluded.title,
       year = excluded.year, overview = excluded.overview, vote_average = excluded.vote_average,
       genres = excluded.genres, cast_crew = excluded.cast_crew, poster_path = excluded.poster_path,
       backdrop_path = excluded.backdrop_path, logo_path = excluded.logo_path,
       number_of_seasons = excluded.number_of_seasons`,
    [
      tmdbId, folderPath, meta.title, meta.year, meta.overview, meta.vote_average, json(meta.genres),
      json(meta.cast_crew), meta.poster_path, meta.backdrop_path, meta.logo_path, meta.number_of_seasons,
      meta.imdb_id, meta.extras?.certification ?? null, meta.extras?.trailer_key ?? null,
      meta.extras?.tmdb_status ?? null, json(meta.extras?.next_episode ?? null), deferSchedule ? 1 : 0,
    ],
  );
  const rows = await select<{ id: number }[]>('SELECT id FROM tv_series WHERE tmdb_id = $1', [tmdbId]);
  return rows[0].id;
}

export interface EpisodeMetadata {
  airTime?: number;
  tmdb_episode_id: number | null;
  season_number: number;
  episode_number: number;
  title: string;
  overview: string | null;
  still_path: string | null;
  air_date: string | null;
  runtime: number | null;
}

export async function upsertEpisode(seriesId: number, file: FileInfo, meta: EpisodeMetadata, tech: TechInfo) {
  await exec(
    `INSERT INTO episodes (series_id, tmdb_episode_id, file_path, raw_filename, file_mtime, season_number,
       episode_number, title, overview, still_path, air_date, runtime, resolution, video_codec, hdr_format, audio_codec, file_size)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
     ON CONFLICT(file_path) DO UPDATE SET
       awaiting_download = 0,
       series_id = excluded.series_id, tmdb_episode_id = excluded.tmdb_episode_id,
       raw_filename = excluded.raw_filename, file_mtime = excluded.file_mtime,
       season_number = excluded.season_number, episode_number = excluded.episode_number,
       title = excluded.title, overview = excluded.overview, still_path = excluded.still_path,
       air_date = excluded.air_date, runtime = excluded.runtime, resolution = excluded.resolution,
       video_codec = excluded.video_codec, hdr_format = excluded.hdr_format, audio_codec = excluded.audio_codec,
       file_size = excluded.file_size,
       subs_auto_at = CASE WHEN episodes.tmdb_episode_id IS excluded.tmdb_episode_id AND episodes.series_id = excluded.series_id THEN episodes.subs_auto_at END,
       subs_auto_result = CASE WHEN episodes.tmdb_episode_id IS excluded.tmdb_episode_id AND episodes.series_id = excluded.series_id THEN episodes.subs_auto_result END,
       subs_auto_language = CASE WHEN episodes.tmdb_episode_id IS excluded.tmdb_episode_id AND episodes.series_id = excluded.series_id THEN episodes.subs_auto_language END,
       intro_checked = CASE WHEN episodes.file_mtime = excluded.file_mtime AND episodes.file_size IS excluded.file_size THEN episodes.intro_checked END,
       probed_mtime = CASE WHEN episodes.file_mtime = excluded.file_mtime AND episodes.file_size IS excluded.file_size THEN episodes.probed_mtime END,
       segments = CASE WHEN episodes.file_mtime = excluded.file_mtime AND episodes.file_size IS excluded.file_size THEN episodes.segments
         WHEN json_valid(episodes.segments) THEN (SELECT json_group_array(json(value)) FROM json_each(episodes.segments)
           WHERE type = 'object' AND json_extract(value, '$.source') = 'manual') END`,
    [
      seriesId, meta.tmdb_episode_id, file.file_path, file.raw_filename, file.file_mtime, meta.season_number,
      meta.episode_number, meta.title, meta.overview, meta.still_path, meta.air_date, meta.runtime,
      tech.resolution, tech.video_codec, tech.hdr_format, tech.audio_codec, file.file_size ?? null,
    ],
  );
}

/** Deletes rows only (no clean-up of empty shows or orphaned state: safe while a scan is adding). */
export async function deleteByPaths(table: 'movies' | 'episodes', paths: string[]) {
  for (let i = 0; i < paths.length; i += 200) {
    const chunk = paths.slice(i, i + 200);
    const placeholders = chunk.map((_, j) => `$${j + 1}`).join(',');
    await exec(`DELETE FROM ${table} WHERE file_path IN (${placeholders})`, chunk);
  }
}

/** A profile may have watched only the copy that is leaving (including an expired stream).
 * Transfer the latest viewing decision as a unit. Mixing MAX(watched) with MAX(progress)
 * would mark a newer rewatch finished. Kind changes during Fix Match use deleteByPaths directly. */
async function removeCopies(table: 'movies' | 'episodes', column: 'file_path' | 'id', keys: string[] | number[]) {
  const type = table === 'movies' ? 'movie' : 'episode';
  const same = table === 'movies' ? 'dest.tmdb_id = src.tmdb_id'
    : 'dest.series_id = src.series_id AND dest.season_number = src.season_number AND dest.episode_number = src.episode_number';
  // A version added after "My List" was set can have newer progress but no list flag.
  // Preserve membership independently of which copy has the newest viewing decision.
  const newer = `COALESCE(excluded.watch_changed_at, excluded.last_watched_at, '') >
                 COALESCE(profile_state.watch_changed_at, profile_state.last_watched_at, '')`;
  const watchFields = ['progress_seconds', 'duration_seconds', 'watched', 'last_watched_at', 'watch_changed_at']
    .map((key) => `${key} = CASE WHEN ${newer} THEN excluded.${key} ELSE profile_state.${key} END`).join(', ');
  for (const batch of chunks<string | number>(keys)) {
    const params = placeholders(batch.length);
    await exec(
      `INSERT INTO profile_state (profile_id, media_type, media_id, progress_seconds, duration_seconds, watched, my_list, last_watched_at, watch_changed_at)
       SELECT ps.profile_id, ps.media_type, dest.id, ps.progress_seconds, ps.duration_seconds, ps.watched, ps.my_list, ps.last_watched_at, ps.watch_changed_at
       FROM ${table} src JOIN ${table} dest ON ${same}
       JOIN profile_state ps ON ps.media_type = '${type}' AND ps.media_id = src.id
       WHERE src.${column} IN (${params}) AND dest.${column} NOT IN (${params})
       ON CONFLICT(profile_id, media_type, media_id) DO UPDATE SET
         ${watchFields}, my_list = MAX(profile_state.my_list, excluded.my_list)
       WHERE ${newer} OR excluded.my_list > profile_state.my_list`, batch,
    );
    await exec(`DELETE FROM ${table} WHERE ${column} IN (${params})`, batch);
  }
}

export async function deleteMediaPaths(moviePaths: string[], episodePaths: string[]) {
  await removeCopies('movies', 'file_path', moviePaths);
  await removeCopies('episodes', 'file_path', episodePaths);
  await pruneEmptySeries();
  await pruneOrphanSubtitles();
  await pruneOrphanState();
}

/** The clean-up after rows were deleted with `deleteByPaths`. */
export async function pruneAfterDeletes() {
  await pruneEmptySeries();
  await pruneOrphanSubtitles();
  await pruneOrphanState();
}

export async function pruneEmptySeries() {
  await exec('DELETE FROM tv_series WHERE id NOT IN (SELECT DISTINCT series_id FROM episodes)');
}

/** When a profile last watched a title (ms since 1970), or null. */
export async function lastWatchedAt(profileId: number, type: 'movie' | 'episode', id: number): Promise<number | null> {
  const rows = await select<{ at: string | null }[]>('SELECT last_watched_at AS at FROM profile_state WHERE profile_id = $1 AND media_type = $2 AND media_id = $3', [profileId, type, id]);
  const at = rows[0]?.at;
  // UTC, with fractional seconds on recent progress writes.
  return at ? Date.parse(`${at.replace(' ', 'T')}Z`) || null : null;
}

/** The id of the movie or episode row for a file, if there is one. */
export async function mediaIdByPath(table: 'movies' | 'episodes', filePath: string): Promise<number | null> {
  const rows = await select<{ id: number }[]>(`SELECT id FROM ${table} WHERE file_path = $1`, [filePath]);
  return rows[0]?.id ?? null;
}

export async function allProfilesWatchedEpisode(id: number, before: string) {
  const [row] = await select<{ pending: number }[]>(`SELECT COUNT(*) AS pending FROM profiles p
    WHERE NOT EXISTS (SELECT 1 FROM profile_state s WHERE s.profile_id = p.id AND s.media_type = 'episode'
      AND s.media_id = $1 AND s.watched = 1 AND datetime(s.last_watched_at) <= datetime($2))`, [id, before]);
  return row?.pending === 0;
}

/**
 * Carries every profile's progress, watched mark and My List from one title to another (Fix Match
 * re-creates titles as movies or episodes with new ids; without this their history was dropped).
 * Where the new title already has state, the furthest progress and any My List win.
 */
export async function copyProfileState(from: { type: 'movie' | 'episode' | 'tv'; id: number }, to: { type: 'movie' | 'episode' | 'tv'; id: number }) {
  if (from.type === to.type && from.id === to.id) return;
  await exec(
    `INSERT INTO profile_state (profile_id, media_type, media_id, progress_seconds, duration_seconds, watched, my_list, last_watched_at)
     SELECT profile_id, $3, $4, progress_seconds, duration_seconds, watched, my_list, last_watched_at
       FROM profile_state WHERE media_type = $1 AND media_id = $2
     ON CONFLICT(profile_id, media_type, media_id) DO UPDATE SET
       progress_seconds = MAX(profile_state.progress_seconds, excluded.progress_seconds),
       duration_seconds = MAX(profile_state.duration_seconds, excluded.duration_seconds),
       watched = MAX(profile_state.watched, excluded.watched),
       my_list = MAX(profile_state.my_list, excluded.my_list),
       last_watched_at = MAX(COALESCE(profile_state.last_watched_at, ''), COALESCE(excluded.last_watched_at, ''))`,
    [from.type, from.id, to.type, to.id],
  );
}

export async function deleteMovie(id: number) {
  await exec('DELETE FROM movies WHERE id = $1', [id]);
  await pruneOrphanSubtitles();
}

/** Keep analysis and downloaded subtitle registrations with a video when its media kind changes. */
export async function copyVideoAnalysis(from: { type: PlayableType; id: number }, to: { type: PlayableType; id: number }) {
  const source = from.type === 'movie' ? 'movies' : 'episodes';
  const target = to.type === 'movie' ? 'movies' : 'episodes';
  const columns = 'file_size, media_info, segments, probed_mtime, probe_error';
  await exec(`UPDATE ${target} SET (${columns}) = (SELECT ${columns} FROM ${source} WHERE id = $1)
    WHERE id = $2 AND EXISTS (SELECT 1 FROM ${source} WHERE id = $1)`, [from.id, to.id]);
  await exec(`INSERT INTO subtitles (media_type, media_id, language, file_path, source, release_name, hash_match, opensubtitles_file_id, selected, created_at)
    SELECT $3, $4, language, file_path, source, release_name, hash_match, opensubtitles_file_id, selected, created_at
    FROM subtitles WHERE media_type = $1 AND media_id = $2
    ON CONFLICT(media_type, media_id, file_path) DO UPDATE SET selected = MAX(subtitles.selected, excluded.selected)`, [from.type, from.id, to.type, to.id]);
}

export async function deleteSeries(id: number) {
  await exec('DELETE FROM episodes WHERE series_id = $1', [id]);
  await exec('DELETE FROM tv_series WHERE id = $1', [id]);
  await pruneOrphanSubtitles();
}

export function rematchSeries(seriesId: number, priorTmdbId: number | null, series: SeriesMetadata, episodes: (EpisodeMetadata & { id: number })[]) {
  return invoke<number>('rematch_series', { seriesId, priorTmdbId, series, episodes });
}

export async function findSeriesIdByTmdb(tmdbId: number): Promise<number | null> {
  const rows = await select<{ id: number }[]>('SELECT id FROM tv_series WHERE tmdb_id = $1', [tmdbId]);
  return rows[0]?.id ?? null;
}

export async function getEpisodesForSeries(seriesId: number) {
  return select<EpisodeRow[]>('SELECT * FROM episodes WHERE series_id = $1', [seriesId]);
}

/** Re-points rows at files that were moved on disk, so progress and matches survive. */
export async function updateFilePaths(moves: { from: string; to: string; mtime?: number; size?: number }[]) {
  if (!moves.length) return;
  const moveMap = new Map(moves.map((m) => [m.from, m.to]));
  for (const { from, to, mtime, size } of moves) {
    for (const table of ['movies', 'episodes']) {
      await exec(`UPDATE ${table} SET file_path = $2, file_mtime = COALESCE($3, file_mtime), file_size = COALESCE($4, file_size) WHERE file_path = $1`,
        [from, to, mtime ?? null, size ?? null]);
    }
    await exec('UPDATE subtitles SET file_path = $2 WHERE file_path = $1', [from, to]);
  }
  const trows = await select<{ info_hash: string; file_paths: string }[]>('SELECT info_hash, file_paths FROM torrents');
  for (const tr of trows) {
    let list: unknown;
    try {
      list = JSON.parse(tr.file_paths);
    } catch {
      continue;
    }
    if (!Array.isArray(list) || !list.some((path) => moveMap.has(path))) continue;
    const next = list.map((path) => moveMap.get(path) ?? path);
    await exec('UPDATE torrents SET file_paths = $2 WHERE info_hash = $1', [tr.info_hash, JSON.stringify(next)]);
  }
}

export async function clearLibrary() {
  await exec('DELETE FROM subtitles');
  await exec('DELETE FROM episodes');
  await exec('DELETE FROM tv_series');
  await exec('DELETE FROM movies');
}

// ---------------------------------------------------------------------------
// User state
// ---------------------------------------------------------------------------

/** Upserts a profile's state for one item (the active profile by default). Only the given fields change. */
async function upsertState(
  mediaType: 'movie' | 'episode' | 'tv',
  id: number,
  fields: Partial<{ progress_seconds: number; duration_seconds: number; watched: number; my_list: number; last_watched_at: string | null; watch_changed_at: string }>,
  profileId = activeProfile,
  ordering?: 'viewing' | 'manual',
) {
  const cols = Object.keys(fields);
  const values = cols.map((c) => (fields as Record<string, unknown>)[c]);
  const valueSql = cols.map((_, i) => `$${i + 4}`);
  const params = [profileId, mediaType, id, ...values];
  const result = await exec(
    `INSERT INTO profile_state (profile_id, media_type, media_id, ${cols.join(', ')})
     VALUES ($1, $2, $3, ${valueSql.join(', ')})
     ON CONFLICT(profile_id, media_type, media_id) DO UPDATE SET ${cols.map((c) => `${c} = excluded.${c}`).join(', ')}
     ${ordering ? `WHERE COALESCE(profile_state.watch_changed_at, profile_state.last_watched_at, '') ${ordering === 'manual' ? '<=' : '<'} excluded.watch_changed_at` : ''}`,
    params,
  );
  return result.rowsAffected > 0;
}

async function seriesOf(episodeId: number): Promise<number | null> {
  const rows = await select<{ series_id: number }[]>('SELECT series_id FROM episodes WHERE id = $1', [episodeId]);
  return rows[0]?.series_id ?? null;
}

export async function setMyList(kind: 'movie' | 'tv', id: number, value: boolean, profileId = activeProfile) {
  const table = kind === 'movie' ? 'movies' : 'tv_series';
  const [match] = await select<SavedBrowseTitle[]>(`SELECT tmdb_id AS id, '${kind}' AS kind, title, year, COALESCE(overview,'') AS overview,
    poster_path AS poster, backdrop_path AS backdrop, COALESCE(vote_average,0) AS voteAverage FROM ${table} WHERE id=$1 AND tmdb_id>0`, [id]);
  if (match) return setSavedBrowseTitle(profileId, match, value);
  if (kind === 'tv') {
    await upsertState(kind, id, { my_list: value ? 1 : 0 }, profileId);
    return;
  }
  await exec(
    `INSERT INTO profile_state (profile_id, media_type, media_id, my_list)
     SELECT $1, 'movie', id, $3 FROM movies
     WHERE id = $2 OR tmdb_id = (SELECT tmdb_id FROM movies WHERE id = $2)
     ON CONFLICT(profile_id, media_type, media_id) DO UPDATE SET my_list = excluded.my_list`,
    [profileId, id, value ? 1 : 0],
  );
}

export const CONTINUE_MIN_SECONDS = 30;
export const COMPLETED_RATIO = 0.9;

export type ProgressOutcome = 'ignored' | 'progress' | 'completed';

export async function resetResume(profile:number,type:'movie'|'episode',ids:number[]) {
  const stamp=watchTimestamp(Date.now());
  for(const part of chunks(ids,400)) await exec(
    'UPDATE profile_state SET progress_seconds=0,last_watched_at=NULL,watch_changed_at=$1 WHERE profile_id=$2 AND media_type=$3 AND watched=0 AND media_id IN ('+part.map((_,j)=>'$'+(j+4)).join(',')+')',
    [stamp,profile,type,...part]
  );
}
function watchTimestamp(at: number): string {
  return new Date(at).toISOString().replace('T', ' ').slice(0, -1);
}

/** Applies the watch-state rules (30s minimum / 90% completion) for a movie or episode. */
export async function recordProgress(
  type: 'movie' | 'episode',
  id: number,
  time: number,
  length: number,
  profileId = activeProfile,
  at = Date.now(),
): Promise<ProgressOutcome> {
  if (!length || length <= 0) return 'ignored';
  const completed = time / length >= COMPLETED_RATIO;
  if (!completed && time <= CONTINUE_MIN_SECONDS) return 'ignored';
  const stamp = watchTimestamp(at);
  const applied = await upsertState(type, id, {
    watched: completed ? 1 : 0,
    progress_seconds: completed ? 0 : Math.floor(time),
    duration_seconds: Math.round(length),
    last_watched_at: stamp,
    watch_changed_at: stamp,
  }, profileId, 'viewing');
  if (!applied) return 'ignored';
  if (type === 'episode') {
    const series = await seriesOf(id);
    if (series != null) await upsertState('tv', series, { last_watched_at: stamp, watch_changed_at: stamp }, profileId, 'viewing');
  }
  return completed ? 'completed' : 'progress';
}

/**
 * Manually marks a movie/episode watched or unwatched. Watching bumps the series so "Next Up"
 * advances past it; unwatching clears its timestamp so "Next Up" falls back to the prior episode.
 */
export async function setWatched(type: 'movie' | 'episode', id: number, watched: boolean, profile = activeProfile) {
  const changedAt = watchTimestamp(Date.now());
  const applied = type === 'episode'
    ? (await setEpisodeVersionsWatched(id, watched, profile, changedAt)) > 0
    : await upsertState(type, id, { watched: watched ? 1 : 0, progress_seconds: 0, last_watched_at: watched ? changedAt : null, watch_changed_at: changedAt }, profile, 'manual');
  if (applied && watched && type === 'episode') {
    const series = await seriesOf(id);
    if (series != null) await upsertState('tv', series, { last_watched_at: changedAt, watch_changed_at: changedAt }, profile, 'manual');
  }
}

async function setEpisodeVersionsWatched(id: number, watched: boolean, profile: number, changedAt: string) {
  const result = await exec(
    `INSERT INTO profile_state (profile_id, media_type, media_id, watched, progress_seconds, last_watched_at, watch_changed_at)
     SELECT $1, 'episode', copy.id, $3, 0, CASE WHEN $3 = 1 THEN $4 END, $4
     FROM episodes original JOIN episodes copy ON copy.series_id = original.series_id
       AND copy.season_number = original.season_number AND copy.episode_number = original.episode_number
     WHERE original.id = $2
     ON CONFLICT(profile_id, media_type, media_id) DO UPDATE SET
       watched = excluded.watched,
       progress_seconds = CASE WHEN excluded.media_id <> $2 AND profile_state.watched = 0 THEN profile_state.progress_seconds ELSE 0 END,
       last_watched_at = CASE WHEN excluded.watched = 1 THEN excluded.last_watched_at
         WHEN excluded.media_id <> $2 AND profile_state.watched = 0 AND profile_state.progress_seconds > 0 THEN profile_state.last_watched_at END,
       watch_changed_at = excluded.watch_changed_at
     WHERE COALESCE(profile_state.watch_changed_at, profile_state.last_watched_at, '') <= excluded.watch_changed_at`,
    [profile, id, watched ? 1 : 0, changedAt],
  );
  return result.rowsAffected;
}
/** Adds naturally-watched seconds to today's Viewing Activity / Wrapped log. */
export async function logWatchTime(
  type: 'movie' | 'episode',
  id: number,
  seconds: number,
  meta: { title: string; series_id: number | null; series_title: string | null; genres: string[]; season: number | null; episode: number | null; poster: string | null },
  profileId = activeProfile,
) {
  if (!(seconds > 0)) return;
  const d = new Date();
  const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  await exec(
    `INSERT INTO watch_log (profile_id, media_type, media_id, day, seconds, title, series_id, series_title, genres,
       season_number, episode_number, poster, recommendation)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,${watchSnapshot(false)})
     ON CONFLICT(profile_id, media_type, media_id, day) DO UPDATE SET seconds = watch_log.seconds + excluded.seconds, hidden = 0,
       title = excluded.title,
       discovery_tags = CASE WHEN excluded.recommendation = '{}' OR
         json_extract(excluded.recommendation, '$.tmdbId') = json_extract(watch_log.recommendation, '$.tmdbId')
         THEN watch_log.discovery_tags END,
       recommendation = CASE WHEN excluded.recommendation = '{}' THEN watch_log.recommendation ELSE excluded.recommendation END,
       -- Details missing from one report never erase what another already gave.
       series_id = COALESCE(excluded.series_id, watch_log.series_id),
       series_title = COALESCE(excluded.series_title, watch_log.series_title),
       genres = CASE WHEN excluded.genres IS NULL OR excluded.genres IN ('[]', 'null') THEN watch_log.genres ELSE excluded.genres END,
       poster = COALESCE(excluded.poster, watch_log.poster)`,
    [profileId, type, id, day, seconds, meta.title, meta.series_id, meta.series_title, json(meta.genres), meta.season, meta.episode, meta.poster],
  );
}

// Aggregate repeated days before copying snapshots into the webview. The newest
// day's metadata wins, and the ranker caps the contribution of an entire show.
export async function recommendationHistory(profileId: number): Promise<HistorySignal[]> {
  // Send plot, cast and tags once per series across the native bridge.
  // Both aggregates use SQLite's single MAX rule for the newest snapshot.
  const rows = await select<(WatchLogRow & { recommendation?: string; discovery_tags?: string; views?: string })[]>(`
    SELECT w.media_type, w.title, w.series_title, w.genres, w.poster, w.recommendation, w.discovery_tags, grouped.views
    FROM watch_log w JOIN (
      SELECT newest, MAX(day) AS latest,
        json_group_array(json_array(day, seconds, duration, season_number, episode_number)) AS views
      FROM (
        SELECT rowid AS newest, media_type, media_id, MAX(day) AS day, SUM(seconds - excluded_seconds) AS seconds,
          season_number, episode_number, json_extract(recommendation, '$.tmdbId') AS tmdb_id,
          json_extract(recommendation, '$.duration') AS duration
        FROM watch_log WHERE profile_id = $1 AND hidden = 0
        GROUP BY media_type, media_id, tmdb_id
      )
      GROUP BY media_type, tmdb_id, CASE WHEN media_type = 'movie' OR tmdb_id IS NULL THEN media_id END
    ) grouped ON w.rowid = grouped.newest
    ORDER BY w.day DESC, w.media_type, w.media_id`, [profileId]);
  return rows.flatMap((r): HistorySignal[] => {
    const meta = parseObject<{ tmdbId?: number; year?: number; genres?: string; people?: string[]; overview?: string; duration?: number }>(r.recommendation);
    const tags = parseObject<{ keywords?: string[]; language?: string }>(r.discovery_tags);
    const tv = r.media_type === 'episode';
    const genres = parseList(meta.genres);
    const snapshot = {
      kind: tv ? 'tv' as const : 'movie' as const, tmdbId: meta.tmdbId ?? null,
      title: (tv ? r.series_title : r.title) || '', year: meta.year, overview: meta.overview || '',
      keywords: tags.keywords, language: tags.language,
      genres: genres.length ? genres : parseList(r.genres ?? undefined), poster: r.poster,
      people: Array.isArray(meta.people) ? meta.people.filter((name) => typeof name === 'string' && !!name) : [],
    };
    const views: [string, number, number | null, number | null, number | null][] = r.views
      ? JSON.parse(r.views) : [[r.day, r.seconds, meta.duration ?? null, r.season_number, r.episode_number]];
    return views.map(([day, seconds, duration, season, episode]) => ({ ...snapshot, day, seconds, duration, season, episode }));
  }).sort((a, b) => b.day.localeCompare(a.day));
}

export async function enrichDiscoveryHistory(profile: number, item: SearchResult) {
  await exec(`UPDATE watch_log SET discovery_tags = $4 WHERE profile_id = $1 AND media_type = $2
    AND hidden = 0 AND discovery_tags IS NULL AND json_extract(recommendation, '$.tmdbId') = $3`,
    [profile, item.kind === 'tv' ? 'episode' : 'movie', item.id, json({ keywords: item.keywords, language: item.language })]);
}

export async function recommendationFeedback(profileId: number): Promise<FeedbackSignal[]> {
  const rows = await select<{ item: string; value: Feedback }[]>(
    'SELECT item, value FROM browse_feedback WHERE profile_id = $1 ORDER BY updated_at DESC', [profileId]);
  return rows.flatMap(({ item: raw, value }) => {
    const item = parseObject<SearchResult>(raw);
    return item.id > 0 && (item.kind === 'movie' || item.kind === 'tv') ? [{ item, value }] : [];
  });
}

export async function titleFeedback(profileId: number, kind: SearchResult['kind'], id: number) {
  const [row] = await select<{ value: Feedback }[]>(
    'SELECT value FROM browse_feedback WHERE profile_id = $1 AND kind = $2 AND tmdb_id = $3', [profileId, kind, id]);
  return row?.value ?? null;
}

export async function setRecommendationFeedback(profileId: number, item: SearchResult, value: Feedback | null) {
  const key = [profileId, item.kind, item.id];
  if (!value) {
    await exec('DELETE FROM browse_feedback WHERE profile_id = $1 AND kind = $2 AND tmdb_id = $3', key);
    return;
  }
  // Drop episode lists, release IDs and other dialog-only data from the snapshot.
  const { kind, id, title, year, genres, people, overview, language, keywords, poster, backdrop, voteAverage, releaseDate } = item;
  const snapshot = { kind, id, title, year, genres, people, overview, language, keywords, poster, backdrop, voteAverage, releaseDate };
  await exec(`INSERT INTO browse_feedback (profile_id, kind, tmdb_id, item, value, updated_at)
    VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT(profile_id, kind, tmdb_id) DO UPDATE SET
    item = excluded.item, value = excluded.value, updated_at = excluded.updated_at`, [...key, json(snapshot), value, Date.now()]);
}

export async function readDiscoveryCache(key: string) {
  const [row] = await select<{ time: number; items: string }[]>('SELECT time, items FROM local_discovery_cache WHERE key = $1', [key]);
  if (!row) return null;
  const items: SearchResult[] = JSON.parse(row.items);
  return Array.isArray(items) ? { time: row.time, items } : null;
}

export async function writeDiscoveryCache(key: string, items: SearchResult[]) {
  await exec('INSERT OR REPLACE INTO local_discovery_cache(key, time, items) VALUES ($1,$2,$3)', [key, Date.now(), json(items)]);
  await exec('DELETE FROM local_discovery_cache WHERE rowid IN (SELECT rowid FROM local_discovery_cache ORDER BY time DESC, rowid DESC LIMIT -1 OFFSET 192)');
}

export async function listWatchLog(profileId = activeProfile) {
  return select<WatchLogRow[]>(`SELECT profile_id, media_type, media_id, day, seconds - excluded_seconds AS seconds, title, series_id, series_title, genres,
    season_number, episode_number, poster,
    CASE WHEN json_valid(recommendation) THEN json_extract(recommendation, '$.tmdbId') END AS tmdb_id,
    CASE WHEN json_valid(recommendation) THEN json_extract(recommendation, '$.year') END AS release_year
    FROM watch_log WHERE profile_id = $1 AND hidden = 0 ORDER BY day DESC`, [profileId]);
}

const localDay = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/** Removes an entry from Viewing activity. Today's time still counts toward the daily limit. */
export async function deleteWatchLogEntry(type: 'movie' | 'episode', id: number, day: string, profileId = activeProfile) {
  if (day === localDay()) await exec('UPDATE watch_log SET hidden = 1, excluded_seconds = seconds WHERE profile_id = $1 AND media_type = $2 AND media_id = $3 AND day = $4', [profileId, type, id, day]);
  else await exec('DELETE FROM watch_log WHERE profile_id = $1 AND media_type = $2 AND media_id = $3 AND day = $4', [profileId, type, id, day]);
}

// ---------------------------------------------------------------------------
// Media analysis, TMDB extras, collections, season cache, renames
// ---------------------------------------------------------------------------

type MediaRevision = Pick<EpisodeRow, 'id' | 'file_path' | 'file_mtime' | 'file_size'>;

export async function saveMediaInfo(table: 'movies' | 'episodes', row: MediaRevision, info: MediaInfo, tech: TechInfo, segments: Segment[], previous: string | null) {
  await exec(
    `UPDATE ${table} SET media_info = $2, probed_mtime = $3, resolution = $4, video_codec = $5, hdr_format = $6,
       audio_codec = $7, segments = $8, file_size = COALESCE($9, file_size), probe_error = NULL
       WHERE id = $1 AND file_mtime = $3 AND file_path = $10 AND file_size IS $11 AND segments IS $12`,
    [row.id, JSON.stringify(info), row.file_mtime, tech.resolution, tech.video_codec, tech.hdr_format, tech.audio_codec,
      JSON.stringify(segments), info.size ?? null, row.file_path, row.file_size ?? null, previous],
  );
}

export async function markProbeFailed(table: 'movies' | 'episodes', row: MediaRevision, error: string, size: number | null) {
  await exec(`UPDATE ${table} SET probed_mtime = $2, probe_error = $3, media_info = NULL, file_size = COALESCE($4, file_size)
    WHERE id = $1 AND file_mtime = $2 AND file_path = $5 AND file_size IS $6`, [
    row.id,
    row.file_mtime,
    error,
    size,
    row.file_path,
    row.file_size ?? null,
  ]);
}

/**
 * Stored in `episodes.intro_checked` once audio intro detection ran. Raised when detection changes,
 * so every episode is checked again (2: intros after a recap; files with chapters are checked too).
 */
export const INTRO_CHECK_VERSION = 2;

/** Replaces a title's skip markers (e.g. after fixing the intro by hand). */
export async function setSegments(table: 'movies' | 'episodes', id: number, segments: Segment[]) {
  const extra = table === 'episodes' ? `, intro_checked = ${INTRO_CHECK_VERSION}` : '';
  await exec(`UPDATE ${table} SET segments = $2${extra} WHERE id = $1`, [id, JSON.stringify(segments)]);
}

/** Marks many episodes watched/unwatched at once (a season or a whole show). */
export async function setEpisodesWatched(ids: number[], watched: boolean) {
  const profile = activeProfile;
  const changedAt = watchTimestamp(Date.now());
  if (!ids.length) return;
  // One SQLite statement for the whole selection, including shows beyond the bind limit.
  // An interrupted write must not clear the resume points for just half a season.
  const selection = JSON.stringify(ids);
  const result = await exec(
    `INSERT INTO profile_state (profile_id, media_type, media_id, watched, progress_seconds, last_watched_at, watch_changed_at)
     SELECT $1, 'episode', id, $2, 0, CASE WHEN $2 = 1 THEN $3 END, $3
     FROM episodes WHERE id IN (SELECT value FROM json_each($4))
     ON CONFLICT(profile_id, media_type, media_id) DO UPDATE SET
       watched = excluded.watched, progress_seconds = 0, last_watched_at = excluded.last_watched_at,
       watch_changed_at = excluded.watch_changed_at
     WHERE COALESCE(profile_state.watch_changed_at, profile_state.last_watched_at, '') <= excluded.watch_changed_at`,
    [profile, watched ? 1 : 0, changedAt, selection],
  );
  if (watched && result.rowsAffected) {
    await exec(
      `INSERT INTO profile_state (profile_id, media_type, media_id, last_watched_at, watch_changed_at)
       SELECT DISTINCT $1, 'tv', e.series_id, $2, $2 FROM episodes e
       JOIN profile_state ps ON ps.profile_id = $1 AND ps.media_type = 'episode' AND ps.media_id = e.id
       WHERE e.id IN (SELECT value FROM json_each($3)) AND ps.watch_changed_at = $2 AND ps.watched = 1
       ON CONFLICT(profile_id, media_type, media_id) DO UPDATE SET
         last_watched_at = excluded.last_watched_at, watch_changed_at = excluded.watch_changed_at
       WHERE COALESCE(profile_state.watch_changed_at, profile_state.last_watched_at, '') <= excluded.watch_changed_at`,
      [profile, changedAt, selection],
    );
  }
}

export async function markSubtitleAttempt(table: 'movies' | 'episodes', id: number, result: 'found' | 'none', language: string) {
  await exec(`UPDATE ${table} SET subs_auto_at = CURRENT_TIMESTAMP, subs_auto_result = $2, subs_auto_language = $3 WHERE id = $1`, [id, result, language]);
}

/** A title's markers as stored now (analysis runs for minutes; markers set by hand meanwhile must survive). */
export async function currentSegments(table: 'movies' | 'episodes', id: number): Promise<string | null | undefined> {
  const rows = await select<{ segments: string | null }[]>(`SELECT segments FROM ${table === 'movies' ? 'movies' : 'episodes'} WHERE id = $1`, [id]);
  return rows.length ? rows[0].segments : undefined;
}

export async function saveSegments(episode: MediaRevision, segments: Segment[], previous: string | null) {
  await exec(`UPDATE episodes SET segments = $5, intro_checked = $6
    WHERE id = $1 AND file_path = $2 AND file_mtime = $3 AND file_size IS $4 AND segments IS $7`,
    [episode.id, episode.file_path, episode.file_mtime, episode.file_size ?? null, JSON.stringify(segments), INTRO_CHECK_VERSION, previous]);
}

/** Chapter markers worked out again from the stored chapters; leaves the intro check as it is. */
export async function saveChapterSegments(table: 'movies' | 'episodes', row: MediaRevision, segments: Segment[], previous: string | null) {
  await exec(`UPDATE ${table} SET segments = $2 WHERE id = $1 AND file_path = $3 AND file_mtime = $4 AND file_size IS $5 AND segments IS $6`,
    [row.id, JSON.stringify(segments), row.file_path, row.file_mtime, row.file_size ?? null, previous]);
}

export async function markIntroChecked(episode: MediaRevision) {
  await exec(`UPDATE episodes SET intro_checked = $5 WHERE id = $1 AND file_path = $2 AND file_mtime = $3 AND file_size IS $4`,
    [episode.id, episode.file_path, episode.file_mtime, episode.file_size ?? null, INTRO_CHECK_VERSION]);
}

export async function saveMovieExtras(tmdbId: number, x: MovieExtras) {
  await exec(
    `UPDATE movies SET certification = $2, collection_id = $3, collection_name = $4, trailer_key = $5, stinger = $6,
       enriched_at = CURRENT_TIMESTAMP WHERE tmdb_id = $1`,
    [tmdbId, x.certification, x.collection_id, x.collection_name, x.trailer_key, x.stinger],
  );
}

export async function saveSeriesExtras(id: number, tmdbId: number, x: SeriesExtras) {
  await exec(
    `UPDATE tv_series SET certification = $2, trailer_key = $3, tmdb_status = $4, next_episode = $5,
       enriched_at = CURRENT_TIMESTAMP WHERE id = $1 AND tmdb_id = $6`,
    [id, x.certification, x.trailer_key, x.tmdb_status, json(x.next_episode), tmdbId],
  );
}

export async function listCollections() {
  return select<CollectionRow[]>('SELECT * FROM collections');
}

export async function saveCollection(c: { id: number; name: string; overview: string | null; poster_path: string | null; backdrop_path: string | null; parts: CollectionPart[] }) {
  await exec(
    `INSERT INTO collections (id, name, overview, poster_path, backdrop_path, parts, fetched_at)
     VALUES ($1,$2,$3,$4,$5,$6,CURRENT_TIMESTAMP)
     ON CONFLICT(id) DO UPDATE SET name = excluded.name, overview = excluded.overview, poster_path = excluded.poster_path,
       backdrop_path = excluded.backdrop_path, parts = excluded.parts, fetched_at = excluded.fetched_at`,
    [c.id, c.name, c.overview, c.poster_path, c.backdrop_path, JSON.stringify(c.parts)],
  );
}

export async function getSeasonCache(seriesTmdbId: number) {
  return select<{ season_number: number; episodes: string; fetched_at: string }[]>(
    'SELECT season_number, episodes, fetched_at FROM season_cache WHERE series_tmdb_id = $1',
    [seriesTmdbId],
  );
}

export async function saveSeasonCache(seriesTmdbId: number, season: number, episodes: SeasonEpisodeInfo[]) {
  await exec(
    `INSERT INTO season_cache (series_tmdb_id, season_number, episodes, fetched_at) VALUES ($1,$2,$3,CURRENT_TIMESTAMP)
     ON CONFLICT(series_tmdb_id, season_number) DO UPDATE SET episodes = excluded.episodes, fetched_at = excluded.fetched_at`,
    [seriesTmdbId, season, JSON.stringify(episodes)],
  );
}

export interface RenameBatch {
  id: number;
  created_at: string;
  label: string | null;
  moves: string;
  roots: string;
  undone: number;
}

export async function saveRenameBatch(label: string, moves: { from: string; to: string; stamp?: string }[], roots: string[]) {
  await exec('INSERT INTO rename_batches (label, moves, roots) VALUES ($1, $2, $3)', [label, JSON.stringify(moves), JSON.stringify(roots)]);
}

export async function listRenameBatches() {
  return select<RenameBatch[]>('SELECT * FROM rename_batches ORDER BY id DESC LIMIT 20');
}

export async function markRenameUndone(id: number) {
  await exec('UPDATE rename_batches SET undone = 1 WHERE id = $1', [id]);
}

// ---------------------------------------------------------------------------
// Subtitles
// ---------------------------------------------------------------------------

export async function listSubtitles(type: PlayableType, id: number) {
  return select<SubtitleRow[]>(
    'SELECT * FROM subtitles WHERE media_type = $1 AND media_id = $2 ORDER BY created_at DESC, id DESC',
    [type, id],
  );
}

export async function subtitleUsedByAnotherTitle(path: string, type: PlayableType, id: number): Promise<boolean> {
  const [row] = await select<{ shared: number }[]>(
    `SELECT EXISTS(SELECT 1 FROM subtitles WHERE lower(replace(file_path, char(92), '/')) = lower(replace($1, char(92), '/'))
      AND NOT (media_type = $2 AND media_id = $3)) AS shared`, [path, type, id],
  );
  return !!row?.shared;
}

export async function registeredSubtitles(type: PlayableType, ids: number[]) {
  const found: Pick<SubtitleRow, 'media_id' | 'file_path' | 'language'>[] = [];
  for (const batch of chunks(ids)) {
    found.push(...await select<typeof found>(
      `SELECT media_id, file_path, language FROM subtitles WHERE media_type = $1 AND media_id IN (${placeholders(batch.length, 2)})`,
      [type, ...batch],
    ));
  }
  return found;
}

export interface NewSubtitle {
  language: string;
  file_path: string;
  source: SubtitleRow['source'];
  release_name: string | null;
  hash_match: boolean;
  opensubtitles_file_id: number | null;
}

/** Records a subtitle file for a movie/episode and returns its row id. */
export async function addSubtitle(type: PlayableType, id: number, sub: NewSubtitle): Promise<number> {
  await exec(
    `INSERT INTO subtitles (media_type, media_id, language, file_path, source, release_name, hash_match, opensubtitles_file_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
     ON CONFLICT(media_type, media_id, file_path) DO UPDATE SET
       language = excluded.language, source = excluded.source, release_name = excluded.release_name,
       hash_match = excluded.hash_match, opensubtitles_file_id = excluded.opensubtitles_file_id`,
    [type, id, sub.language, sub.file_path, sub.source, sub.release_name, sub.hash_match ? 1 : 0, sub.opensubtitles_file_id],
  );
  const rows = await select<{ id: number }[]>(
    'SELECT id FROM subtitles WHERE media_type = $1 AND media_id = $2 AND file_path = $3',
    [type, id, sub.file_path],
  );
  return rows[0].id;
}

/** Makes one subtitle the active one for a movie/episode (null = subtitles off). */
export async function selectSubtitle(type: PlayableType, id: number, subtitleId: number | null) {
  await exec(
    'UPDATE subtitles SET selected = CASE WHEN id = $3 THEN 1 ELSE 0 END WHERE media_type = $1 AND media_id = $2',
    [type, id, subtitleId ?? -1],
  );
}

export async function getSelectedSubtitlePath(type: PlayableType, id: number): Promise<string | null> {
  const rows = await select<{ file_path: string }[]>(
    'SELECT file_path FROM subtitles WHERE media_type = $1 AND media_id = $2 AND selected = 1 LIMIT 1',
    [type, id],
  );
  return rows[0]?.file_path ?? null;
}

export async function deleteSubtitle(subtitleId: number) {
  await exec('DELETE FROM subtitles WHERE id = $1', [subtitleId]);
}

// ---------------------------------------------------------------------------
// IMDb
// ---------------------------------------------------------------------------

/** Stores an IMDb id resolved via TMDB ('' = TMDB has none, so we don't ask again). */
export async function setImdbId(table: 'movies' | 'tv_series', tmdbId: number, imdbId: string) {
  await exec(`UPDATE ${table} SET imdb_id = $2 WHERE tmdb_id = $1`, [tmdbId, imdbId]);
}

export async function setTitleImdbRating(table: 'movies' | 'tv_series', imdbId: string, rating: number | null, votes: number | null) {
  await exec(`UPDATE ${table} SET imdb_rating = $2, imdb_votes = $3 WHERE imdb_id = $1`, [imdbId, rating, votes]);
}

export async function setSeasonRatings(seriesId: number, showImdbId: string, ratings: Record<number, { rating: number; count: number }>) {
  await exec('UPDATE tv_series SET imdb_season_ratings = $3 WHERE id = $1 AND imdb_id = $2', [seriesId, showImdbId, JSON.stringify(ratings)]);
}

export async function setEpisodeImdb(episode: EpisodeRow, showImdbId: string, imdbId: string | null, rating: number | null, votes: number | null) {
  await exec(`UPDATE episodes SET imdb_id = $6, imdb_rating = $7, imdb_votes = $8
    WHERE id = $1 AND series_id = $2 AND season_number = $3 AND episode_number = $4
      AND EXISTS (SELECT 1 FROM tv_series WHERE id = $2 AND imdb_id = $5)`,
    [episode.id, episode.series_id, episode.season_number, episode.episode_number, showImdbId, imdbId, rating, votes]);
}

// ---------------------------------------------------------------------------
// Recently Deleted
// ---------------------------------------------------------------------------

export async function listTrash() {
  return select<TrashRow[]>('SELECT * FROM trash ORDER BY deleted_at DESC, id DESC');
}

export async function addTrash(entry: Omit<TrashRow, 'id' | 'deleted_at'>) {
  await exec(
    'INSERT INTO trash (label, kind, poster_path, entry_dir, items, snapshot, size_bytes) VALUES ($1,$2,$3,$4,$5,$6,$7)',
    [entry.label, entry.kind, entry.poster_path, entry.entry_dir, entry.items, entry.snapshot, entry.size_bytes],
  );
}

export async function deleteTrashRow(id: number) {
  await exec('DELETE FROM trash WHERE id = $1', [id]);
}

export async function finishTrashRow(id: number, items: string) {
  await exec('UPDATE trash SET pending = 0, items = $2 WHERE id = $1 AND pending = 1', [id, items]);
}

export async function snapshotFor(movieIds: number[], episodeIds: number[], seriesId: number | null): Promise<TrashSnapshot> {
  const inList = (ids: number[]) => (ids.length ? ids.join(',') : '-1'); // ids are integers from our own rows
  const [movies, episodes, series, subs] = await Promise.all([
    select<MovieRow[]>(`SELECT * FROM movies WHERE id IN (${inList(movieIds)})`),
    select<EpisodeRow[]>(`SELECT * FROM episodes WHERE id IN (${inList(episodeIds)})`),
    seriesId != null ? select<SeriesRow[]>('SELECT * FROM tv_series WHERE id = $1', [seriesId]) : Promise.resolve([]),
    select<SubtitleRow[]>(
      `SELECT * FROM subtitles WHERE (media_type = 'movie' AND media_id IN (${inList(movieIds)}))
         OR (media_type = 'episode' AND media_id IN (${inList(episodeIds)}))`,
    ),
  ]);
  const state = await select<ProfileStateRow[]>(
    `SELECT * FROM profile_state WHERE (media_type = 'movie' AND media_id IN (${inList(movieIds)}))
       OR (media_type = 'episode' AND media_id IN (${inList(episodeIds)}))
       OR (media_type = 'tv' AND media_id = $1)`,
    [seriesId ?? -1],
  );
  return { movies, episodes, series: series[0] ?? null, subtitles: subs, state };
}

interface ProfileStateRow {
  profile_id: number;
  media_type: string;
  media_id: number;
  progress_seconds: number;
  duration_seconds: number;
  watched: number;
  my_list: number;
  last_watched_at: string | null;
  watch_changed_at?: string | null;
}

export async function removeLibraryRows(movieIds: number[], episodeIds: number[]) {
  await removeCopies('movies', 'id', movieIds);
  await removeCopies('episodes', 'id', episodeIds);
  await pruneEmptySeries();
  await pruneOrphanSubtitles();
  await pruneOrphanState();
}

async function insertRow(table: string, row: object): Promise<void> {
  const entries = Object.entries(row).filter(([k]) => k !== 'id');
  const cols = entries.map(([k]) => k).join(', ');
  const placeholders = entries.map((_, i) => `$${i + 1}`).join(', ');
  await exec(`INSERT OR IGNORE INTO ${table} (${cols}) VALUES (${placeholders})`, entries.map(([, v]) => v));
}

export async function sameRecoveryGeneration(generation?: string): Promise<boolean> {
  if (generation == null) return true;
  return generation === await recoveryGeneration();
}

export async function recoveryGeneration(): Promise<string> {
  const current = await select<{ generation: string }[]>('SELECT generation FROM local_recovery_generation WHERE slot = 1');
  if (current.length) return current[0].generation;
  await exec('INSERT OR IGNORE INTO local_recovery_generation (slot, generation) VALUES (1, lower(hex(randomblob(16))))');
  const [local] = await select<{ generation: string }[]>('SELECT generation FROM local_recovery_generation WHERE slot = 1');
  return local.generation;
}

/** Re-inserts deleted rows (with their watch progress, My List flag and TMDB match). */
export async function restoreSnapshot(snap: TrashSnapshot, preserveCurrent = false) {
  const movieIds = new Map<number, number>();
  const episodeIds = new Map<number, number>();
  for (const m of snap.movies) {
    await insertRow('movies', m);
    const rows = await select<{ id: number }[]>('SELECT id FROM movies WHERE file_path = $1', [m.file_path]);
    if (rows[0]) movieIds.set(m.id, rows[0].id);
  }
  if (snap.series && snap.episodes.length) {
    let seriesId = await findSeriesIdByTmdb(snap.series.tmdb_id);
    if (seriesId == null) {
      await insertRow('tv_series', snap.series);
      seriesId = await findSeriesIdByTmdb(snap.series.tmdb_id);
    }
    for (const e of snap.episodes) {
      await insertRow('episodes', { ...e, series_id: seriesId });
      const rows = await select<{ id: number }[]>('SELECT id FROM episodes WHERE file_path = $1', [e.file_path]);
      if (rows[0]) episodeIds.set(e.id, rows[0].id);
    }
  }
  for (const s of snap.subtitles) {
    const newId = (s.media_type === 'movie' ? movieIds : episodeIds).get(s.media_id);
    if (newId != null) await insertRow('subtitles', { ...s, media_id: newId });
  }
  // Every profile's progress / My List for the restored rows (row ids change on restore).
  const newSeriesId = snap.series ? await findSeriesIdByTmdb(snap.series.tmdb_id) : null;
  const state = await sameRecoveryGeneration(snap.recoveryGeneration) ? snap.state : [];
  for (const st of (state ?? []) as ProfileStateRow[]) {
    const newId =
      st.media_type === 'movie' ? movieIds.get(st.media_id) : st.media_type === 'episode' ? episodeIds.get(st.media_id) : newSeriesId;
    if (newId == null) continue;
    // The show's own row, when the show is still here (an episode came back): what the profile did
    // with the show since stays (taken off My List stays off, a later watch isn't rewound).
    const update = st.media_type === 'tv'
      ? `last_watched_at = excluded.last_watched_at, watch_changed_at = excluded.watch_changed_at
         WHERE excluded.last_watched_at > COALESCE(profile_state.last_watched_at, '')`
      : `progress_seconds = excluded.progress_seconds, duration_seconds = excluded.duration_seconds, watched = excluded.watched,
         my_list = MAX(profile_state.my_list, excluded.my_list), last_watched_at = excluded.last_watched_at, watch_changed_at = excluded.watch_changed_at`;
    await exec(
      `INSERT INTO profile_state (profile_id, media_type, media_id, progress_seconds, duration_seconds, watched, my_list, last_watched_at, watch_changed_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       ON CONFLICT(profile_id, media_type, media_id) ${preserveCurrent && st.media_type !== 'tv' ? 'DO NOTHING' : `DO UPDATE SET ${update}`}`,
      [st.profile_id, st.media_type, newId, st.progress_seconds, st.duration_seconds, st.watched, st.my_list, st.last_watched_at, st.watch_changed_at ?? null],
    );
  }
}

export async function pruneOrphanState() {
  await exec("DELETE FROM profile_state WHERE media_type = 'movie' AND media_id NOT IN (SELECT id FROM movies)");
  await exec("DELETE FROM profile_state WHERE media_type = 'episode' AND media_id NOT IN (SELECT id FROM episodes)");
  await exec("DELETE FROM profile_state WHERE media_type = 'tv' AND media_id NOT IN (SELECT id FROM tv_series)");
}

export async function pruneOrphanSubtitles() {
  await exec("DELETE FROM subtitles WHERE media_type = 'movie' AND media_id NOT IN (SELECT id FROM movies)");
  await exec("DELETE FROM subtitles WHERE media_type = 'episode' AND media_id NOT IN (SELECT id FROM episodes)");
}

// ---------------------------------------------------------------------------
// Torrents
// ---------------------------------------------------------------------------

export interface UpsertTorrentInput {
  requested_by?: number | null;
  display_title?: string | null;
  info_hash: string;
  name: string;
  source: string;
  mode: TorrentMode;
  save_path: string;
  delete_on_complete: boolean;
  cache_hours: number | null;
  expires_at: string | null;
  media_kind: MediaKind | null;
  tmdb_id: number | null;
  series_id: number | null;
  movie_id: number | null;
  file_paths: string[];
  total_bytes: number;
  completed_at?: string | null;
  seeding_stopped?: boolean;
  purpose?: TorrentPurpose;
  pending_add?: TorrentAddOptions | null;
  pending_ingest?: boolean;
}

export async function listTorrentRecords(): Promise<TorrentRecord[]> {
  return select<TorrentRecord[]>('SELECT * FROM torrents ORDER BY created_at DESC');
}

export async function torrentMode(infoHash: string) {
  const [record] = await select<Pick<TorrentRecord, 'mode'>[]>('SELECT mode FROM torrents WHERE info_hash = $1', [infoHash.toLowerCase()]);
  return record?.mode;
}

export async function upsertTorrentRecord(t: UpsertTorrentInput, insertOnly = false) {
  const result = await exec(
    `INSERT INTO torrents (
       info_hash, name, source, mode, save_path, delete_on_complete, cache_hours, expires_at,
       media_kind, tmdb_id, series_id, movie_id, file_paths, total_bytes, completed_at, seeding_stopped, purpose, pending_add, pending_ingest, requested_by, display_title
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)
     ON CONFLICT(info_hash) DO UPDATE SET
       name = excluded.name,
       purpose = excluded.purpose,
       requested_by = CASE WHEN torrents.requested_by = excluded.requested_by THEN torrents.requested_by ELSE NULL END,
       display_title = COALESCE(excluded.display_title, torrents.display_title),
       source = excluded.source,
       mode = excluded.mode,
       save_path = excluded.save_path,
       delete_on_complete = excluded.delete_on_complete,
       cache_hours = excluded.cache_hours,
       expires_at = excluded.expires_at,
       media_kind = COALESCE(excluded.media_kind, torrents.media_kind),
       tmdb_id = COALESCE(excluded.tmdb_id, torrents.tmdb_id),
       series_id = COALESCE(excluded.series_id, torrents.series_id),
       movie_id = COALESCE(excluded.movie_id, torrents.movie_id),
       file_paths = excluded.file_paths,
       pending_add = excluded.pending_add,
       pending_ingest = excluded.pending_ingest,
       total_bytes = CASE WHEN excluded.total_bytes > 0 THEN excluded.total_bytes ELSE torrents.total_bytes END,
       completed_at = COALESCE(excluded.completed_at, torrents.completed_at),
       seeding_stopped = MAX(torrents.seeding_stopped, excluded.seeding_stopped)
     WHERE torrents.mode = excluded.mode AND $22 = 0`,
    [
      t.info_hash.toLowerCase(),
      t.name,
      t.source,
      t.mode,
      t.save_path,
      t.delete_on_complete ? 1 : 0,
      t.cache_hours,
      t.expires_at,
      t.media_kind,
      t.tmdb_id,
      t.series_id,
      t.movie_id,
      JSON.stringify(t.file_paths),
      t.total_bytes,
      t.completed_at ?? null,
      t.seeding_stopped ? 1 : 0,
      t.purpose ?? 'media',
      json(t.pending_add),
      t.pending_ingest ? 1 : 0,
      t.requested_by ?? null,
      t.display_title ?? null,
      insertOnly ? 1 : 0,
    ],
  );
  if (!insertOnly && result.rowsAffected === 0) {
    throw new Error(t.mode === 'stream'
      ? 'This torrent is already in your downloads. Play it from Downloads or your library.'
      : 'This torrent is already a stream. Use Keep in Library in Torrents to save it permanently.');
  }
  if (result.rowsAffected && t.completed_at && t.file_paths.length) await refreshCompletedFiles(t.file_paths);
}

async function refreshCompletedFiles(paths: string[]) {
  if (!paths.length) return;
  const stats = await invoke<([number, number] | null)[]>('completed_file_stats', { paths });
  const finished = paths.flatMap((path, index) => {
    const stat = stats[index];
    return stat && stat[0] > 0 ? [{ path, size: stat[0], mtime: stat[1] }] : [];
  });
  if (!finished.length) return;
  const data = JSON.stringify(finished);
  for (const table of ['movies', 'episodes']) {
    await exec(`UPDATE ${table} SET file_mtime = value->>'mtime' FROM json_each($1)
      WHERE file_path = value->>'path' AND file_size = value->>'size' AND file_mtime <> value->>'mtime'`, [data]);
  }
}

export async function updateTorrentRecord(
  infoHash: string,
  patch: Partial<{
    name: string;
    mode: TorrentMode;
    save_path: string;
    delete_on_complete: boolean;
    cache_hours: number | null;
    expires_at: string | null;
    media_kind: MediaKind | null;
    tmdb_id: number | null;
    series_id: number | null;
    movie_id: number | null;
    file_paths: string[];
    total_bytes: number;
    completed_at: string | null;
    seeding_stopped: boolean;
    uploaded_total: number;
    pending_add: TorrentAddOptions | null;
    pending_ingest: boolean;
    pending_move: boolean;
    deleting_files: boolean;
  }>,
  expectedMode?: TorrentMode,
) {
  const entries = Object.entries(patch).filter(([, v]) => v !== undefined);
  if (!entries.length) return;
  const sets: string[] = [];
  const params: unknown[] = [infoHash.toLowerCase()];
  for (const [k, v] of entries) {
    const val =
      k === 'file_paths' || k === 'pending_add'
        ? json(v)
        : k === 'delete_on_complete' || k === 'seeding_stopped' || k === 'pending_move' || k === 'deleting_files' || k === 'pending_ingest'
          ? v
            ? 1
            : 0
          : v;
    params.push(val);
    sets.push(`${k} = $${params.length}`);
  }
  const modeGuard = expectedMode ? ` AND mode = $${params.push(expectedMode)}` : '';
  if (patch.completed_at) {
    const paths = await select<{ path: string }[]>(`SELECT value AS path FROM torrents, json_each(torrents.file_paths)
      WHERE info_hash = $1 AND completed_at IS NULL AND json_valid(file_paths) AND ($2 IS NULL OR mode = $2)`,
      [infoHash.toLowerCase(), expectedMode ?? null]);
    await refreshCompletedFiles(paths.map(({ path }) => path));
    await exec(`DELETE FROM local_file_identity WHERE path IN (
      SELECT value FROM torrents, json_each(torrents.file_paths)
      WHERE info_hash = $1 AND completed_at IS NULL AND json_valid(file_paths) AND ($2 IS NULL OR mode = $2)
    )`, [infoHash.toLowerCase(), expectedMode ?? null]);
  }
  const result = await exec(`UPDATE torrents SET ${sets.join(', ')} WHERE info_hash = $1${modeGuard}`, params);
  if (expectedMode === 'stream' && patch.mode === 'download' && !result.rowsAffected) {
    throw new Error('The transfer changed. Check its current status in Torrents.');
  }
}

export async function deleteTorrentRecord(infoHash: string) {
  await exec('DELETE FROM torrents WHERE info_hash = $1', [infoHash.toLowerCase()]);
}

export async function findMovieIdByPath(filePath: string): Promise<number | null> {
  const rows = await select<{ id: number }[]>('SELECT id FROM movies WHERE file_path = $1 LIMIT 1', [filePath]);
  return rows[0]?.id ?? null;
}

/**
 * File paths managed by stream-cached or still-downloading torrents. The folder scanner must never
 * prune these as missing library files (stream cache lives outside `media_directories`, and magnet
 * files don't exist on disk until pieces arrive).
 */
export async function getTorrentProtectedPaths(): Promise<Set<string>> {
  return (await getTorrentScanPaths()).protectedPaths;
}

export async function getTorrentScanPaths() {
  const rows = await select<{ mode: string; completed_at: string | null; pending_move: number; file_paths: string }[]>(
    'SELECT mode, completed_at, pending_move, file_paths FROM torrents',
  );
  const protectedPaths = new Set<string>();
  const completedDownloads = new Map<string, number>();
  for (const r of rows) {
    try {
      const list = JSON.parse(r.file_paths) as string[];
      if (!Array.isArray(list)) continue;
      if (r.mode === 'stream' || r.completed_at == null || r.pending_move) {
        for (const path of list) protectedPaths.add(path);
      } else {
        const completed = Math.floor(Date.parse(r.completed_at) / 1000);
        for (const path of list) completedDownloads.set(path, completed);
      }
    } catch {
      /* ignore */
    }
  }
  return { protectedPaths, completedDownloads };
}

/** File paths belonging to torrents whose download hasn't reached 100% yet (skip `media_probe`). */
export async function getIncompleteTorrentPaths(): Promise<Set<string>> {
  const rows = await select<{ file_paths: string }[]>('SELECT file_paths FROM torrents WHERE completed_at IS NULL');
  const out = new Set<string>();
  for (const r of rows) {
    try {
      const list = JSON.parse(r.file_paths) as string[];
      if (Array.isArray(list)) for (const p of list) out.add(p);
    } catch {
      /* ignore */
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Files deleted outside the app
// ---------------------------------------------------------------------------

/** Movies and episodes that went missing are remembered this long. */
const MISSING_KEEP_MS = 365 * 86400_000;

async function saveMissing(path: string, size: number | null, mtime: number, snap: TrashSnapshot, now: number) {
  await exec(
    `INSERT INTO missing_media (file_path, file_size, removed_at, snapshot, fingerprint)
     VALUES ($1, $2, $3, $4, COALESCE((SELECT fingerprint FROM local_file_identity WHERE path = $1 AND size = $2 AND mtime = $5), ''))
     ON CONFLICT(file_path, fingerprint) DO UPDATE SET file_size = excluded.file_size, removed_at = excluded.removed_at, snapshot = excluded.snapshot
     WHERE missing_media.restore_path IS NULL`,
    [path, size, now, JSON.stringify(snap), mtime],
  );
}

/**
 * Keeps a snapshot of each movie and episode whose file was deleted outside the app (its match,
 * subtitles, and every profile's progress, watched mark and My List, the show's too), before the
 * scan removes them, so a file that comes back gets them back (`restoreMissingMedia`).
 */
export async function rememberMissingMedia(moviePaths: string[], episodePaths: string[], now = Date.now()) {
  const inList = (ids: number[]) => (ids.length ? ids.join(',') : '-1'); // ids are integers from our own rows
  for (const batch of chunks(moviePaths)) {
    const movies = await select<MovieRow[]>(`SELECT * FROM movies WHERE file_path IN (${placeholders(batch.length)})`, batch);
    if (!movies.length) continue;
    const ids = inList(movies.map((m) => m.id));
    const [subs, state] = await Promise.all([
      select<SubtitleRow[]>(`SELECT * FROM subtitles WHERE media_type = 'movie' AND media_id IN (${ids})`),
      select<ProfileStateRow[]>(`SELECT * FROM profile_state WHERE media_type = 'movie' AND media_id IN (${ids})`),
    ]);
    for (const m of movies) {
      const snap: TrashSnapshot = { movies: [m], series: null, episodes: [], subtitles: subs.filter((s) => s.media_id === m.id), state: state.filter((s) => s.media_id === m.id) };
      await saveMissing(m.file_path, m.file_size ?? null, m.file_mtime, snap, now);
    }
  }
  for (const batch of chunks(episodePaths)) {
    const episodes = await select<EpisodeRow[]>(`SELECT * FROM episodes WHERE file_path IN (${placeholders(batch.length)})`, batch);
    if (!episodes.length) continue;
    const ids = inList(episodes.map((e) => e.id));
    const seriesIds = inList([...new Set(episodes.map((e) => e.series_id))]);
    const [series, subs, state, showState] = await Promise.all([
      select<SeriesRow[]>(`SELECT * FROM tv_series WHERE id IN (${seriesIds})`),
      select<SubtitleRow[]>(`SELECT * FROM subtitles WHERE media_type = 'episode' AND media_id IN (${ids})`),
      select<ProfileStateRow[]>(`SELECT * FROM profile_state WHERE media_type = 'episode' AND media_id IN (${ids})`),
      select<ProfileStateRow[]>(`SELECT * FROM profile_state WHERE media_type = 'tv' AND media_id IN (${seriesIds})`),
    ]);
    for (const e of episodes) {
      const show = series.find((s) => s.id === e.series_id) ?? null;
      if (!show) continue;
      const snap: TrashSnapshot = {
        movies: [],
        series: show,
        episodes: [e],
        subtitles: subs.filter((s) => s.media_id === e.id),
        state: [...state.filter((s) => s.media_id === e.id), ...showState.filter((s) => s.media_id === e.series_id)],
      };
      await saveMissing(e.file_path, e.file_size ?? null, e.file_mtime, snap, now);
    }
  }
}

/**
 * Verified files that came back are put back as they were when they went missing, with every
 * profile's progress and My List. Leaves unreadable return candidates for a later scan.
 */
export async function restoreMissingMedia(
  files: (ScannedFile & { fingerprint?: string | null })[],
  now = Date.now(),
  indexed: ReadonlyMap<string, unknown> = new Map(),
) {
  await exec('DELETE FROM missing_media WHERE removed_at < $1', [now - MISSING_KEEP_MS]);
  const restored: { path: string; type: 'movie' | 'episode'; id: number; mtime: number; size: number }[] = [];
  const deferred = new Set<string>();
  if (!files.length) return { restored, deferred };
  const missing = await select<{ file_path: string; file_size: number | null; fingerprint: string; restore_path: string | null }[]>(
    "SELECT file_path, file_size, fingerprint, restore_path FROM missing_media WHERE fingerprint <> ''",
  );
  if (!missing.length) return { restored, deferred };
  const pending = new Map(missing.filter((row) => row.restore_path != null).map((row) => [row.restore_path, row]));
  const matcher = missingFileMatcher(missing.filter((row) => row.restore_path == null));
  const retries = await probeFileIdentities(files.filter((file) => pending.has(file.file_path)
    || (!file.fingerprint && !indexed.has(file.file_path) && matcher.mightMatch(file))));
  for (const f of files) {
    const retry = pending.get(f.file_path);
    const fresh = retries.get(f.file_path)?.fingerprint;
    const fingerprint = retry ? fresh : f.fingerprint || fresh;
    if (!fingerprint && !indexed.has(f.file_path) && (retry || matcher.mightMatch(f))) deferred.add(f.file_path);
    if (retry && fingerprint !== retry.fingerprint) {
      if (fingerprint) await exec('UPDATE missing_media SET restore_path = NULL, restore_size = NULL, restore_mtime = NULL WHERE file_path = $1 AND fingerprint = $2',
        [retry.file_path, retry.fingerprint]);
      continue;
    }
    const hit = retry ?? (indexed.has(f.file_path) ? undefined : matcher.find({ ...f, fingerprint }));
    if (!hit) continue;
    const identity = [hit.file_path, hit.fingerprint];
    const [row] = await select<{ snapshot: string }[]>('SELECT snapshot FROM missing_media WHERE file_path = $1 AND fingerprint = $2', identity);
    let snap: TrashSnapshot;
    try {
      snap = JSON.parse(row?.snapshot ?? '') as TrashSnapshot;
    } catch {
      await exec('DELETE FROM missing_media WHERE file_path = $1 AND fingerprint = $2', identity);
      continue; // unreadable: the file is matched as a new one
    }
    // At its path now, as it is now (a changed date would have it matched again).
    const now_ = { file_path: f.file_path, file_size: f.file_size, file_mtime: f.mtime };
    snap = { ...snap, movies: snap.movies.map((m) => ({ ...m, ...now_ })), episodes: snap.episodes.map((e) => ({ ...e, ...now_ })) };
    if (snap.episodes.length && !snap.series) continue;
    if (!retry) {
      await exec('UPDATE missing_media SET restore_path = $3, restore_size = $4, restore_mtime = $5 WHERE file_path = $1 AND fingerprint = $2',
        [...identity, f.file_path, f.file_size, f.mtime]);
    }
    await restoreSnapshot(snap, true);
    const type = snap.movies.length ? 'movie' : 'episode';
    const id = await mediaIdByPath(type === 'movie' ? 'movies' : 'episodes', f.file_path);
    if (id != null) {
      await exec('DELETE FROM missing_media WHERE file_path = $1 AND fingerprint = $2', identity);
      restored.push({ path: f.file_path, type, id, mtime: f.mtime, size: f.file_size });
    }
  }
  return { restored, deferred };
}
