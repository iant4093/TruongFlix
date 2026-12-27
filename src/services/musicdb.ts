import type Database from '@tauri-apps/plugin-sql';
import { getDb, migrateRecoveryCheckpoints, probeFileIdentities, sameRecoveryGeneration } from './db';
import { missingFileMatcher } from '../lib/relink';
import { assembleLibrary, PLAYLIST_DESCRIPTION_MAX } from '../music/library';
import { albumFolder, albumKey, guessFromPath, nameKey, primaryArtist, resolveTags, settleAlbumArtist } from '../music/match';
import type { MusicLibrary, MusicPin, MusicPinKind, MusicPlaylist, MusicTrack } from '../music/types';

/**
 * Music library tables. Songs, albums and artists are shared by every profile; plays, favourites,
 * playlists and pins belong to one profile. Created on first use, in the same style as `db.ts`.
 */
export const MUSIC_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS music_artists (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    name_key TEXT NOT NULL UNIQUE          -- lower-cased name, so "ABBA" and "Abba" are one artist
  )`,
  `CREATE TABLE IF NOT EXISTS music_albums (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    title_key TEXT NOT NULL,
    artist_id INTEGER NOT NULL,            -- album artist
    created_at INTEGER NOT NULL,
    UNIQUE (artist_id, title_key)
  )`,
  `CREATE TABLE IF NOT EXISTS music_tracks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    file_path TEXT UNIQUE NOT NULL,
    file_mtime INTEGER NOT NULL,
    file_size INTEGER,
    title TEXT NOT NULL,
    artist_id INTEGER NOT NULL,
    album_id INTEGER NOT NULL,
    track_no INTEGER,
    disc_no INTEGER,
    year INTEGER,
    genre TEXT,
    duration REAL NOT NULL DEFAULT 0,
    codec TEXT,
    sample_rate INTEGER,
    bit_depth INTEGER,
    bitrate INTEGER,
    art TEXT,                              -- cached cover file name (music-art folder)
    lyrics TEXT,                           -- embedded or sidecar LRC / plain text
    lyrics_source TEXT,                    -- 'embedded' | 'sidecar'
    created_at INTEGER NOT NULL
  )`,
  // Online lyrics answers (including "not found"), so each song is looked up once.
  `CREATE TABLE IF NOT EXISTS music_lyrics_cache (
    track_id INTEGER PRIMARY KEY,
    synced TEXT,
    plain TEXT,
    instrumental INTEGER NOT NULL DEFAULT 0,
    fetched_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS music_playlists (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    profile_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS music_playlist_tracks (
    playlist_id INTEGER NOT NULL,
    position INTEGER NOT NULL,
    track_id INTEGER NOT NULL,
    PRIMARY KEY (playlist_id, position)
  )`,
  `CREATE TABLE IF NOT EXISTS music_plays (
    profile_id INTEGER NOT NULL,
    track_id INTEGER NOT NULL,
    played_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS music_favourites (
    profile_id INTEGER NOT NULL,
    track_id INTEGER NOT NULL,
    added_at INTEGER NOT NULL,
    PRIMARY KEY (profile_id, track_id)
  )`,
  // Albums and playlists pinned to the top of Listen Now, shown in the order they were pinned.
  `CREATE TABLE IF NOT EXISTS music_pins (
    profile_id INTEGER NOT NULL,
    kind TEXT NOT NULL,                    -- 'album' | 'playlist'
    item_id INTEGER NOT NULL,
    pinned_at INTEGER NOT NULL,
    PRIMARY KEY (profile_id, kind, item_id)
  )`,
  // Songs whose files were deleted outside the app, with what each profile had of them (plays,
  // favourites, places in playlists, a pinned album), so a song that comes back gets them back.
  `CREATE TABLE IF NOT EXISTS music_missing (
    file_path TEXT NOT NULL,
    file_size INTEGER,
    removed_at INTEGER NOT NULL,
    state TEXT NOT NULL,                    -- JSON MissingSong
    restore_path TEXT,
    restore_size INTEGER,
    restore_mtime INTEGER,
    fingerprint TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (file_path, fingerprint)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_music_tracks_album ON music_tracks(album_id)`,
  `CREATE INDEX IF NOT EXISTS idx_music_plays ON music_plays(profile_id, track_id)`,
  `CREATE INDEX IF NOT EXISTS idx_music_playlists_profile ON music_playlists(profile_id)`,
];

/** Columns added to music tables after they first shipped. */
const MUSIC_ADDED_COLUMNS: Record<string, [string, string][]> = {
  music_missing: [['restore_path', 'TEXT'], ['restore_size', 'INTEGER'], ['restore_mtime', 'INTEGER'], ['fingerprint', 'TEXT']],
  // Which service answered ('kugou' | 'netease' | 'lrclib' | 'none'), and which version of the
  // lookup asked (rows from an older one are looked up again once).
  music_lyrics_cache: [
    ['provider', 'TEXT'],
    ['lookup', 'INTEGER'],
  ],
  // How long the play was actually listened to (set when the song is left). Older plays and plays
  // cut short by quitting have none; Wrapped counts those as the song's length.
  music_plays: [['seconds', 'REAL']],
  // A short description, the cover the user picked, and the artwork of the playlist it was imported
  // from (with the address it came from, so importing again doesn't fetch the same picture again).
  // Covers are cached cover names (music-art folder). Older playlists have none: a mosaic, as before.
  music_playlists: [
    ['description', 'TEXT'],
    ['cover', 'TEXT'],
    ['import_cover', 'TEXT'],
    ['import_cover_url', 'TEXT'],
    ['source_import_id', 'TEXT'],
  ],
};

let ready: Promise<Database> | null = null;

export function musicDb(): Promise<Database> {
  if (!ready) {
    ready = (async () => {
      const db = await getDb();
      for (const stmt of MUSIC_SCHEMA) await db.execute(stmt);
      for (const [table, columns] of Object.entries(MUSIC_ADDED_COLUMNS)) {
        const existing = new Set((await db.select<{ name: string }[]>(`PRAGMA table_info(${table})`)).map((c) => c.name));
        for (const [name, type] of columns) if (!existing.has(name)) await db.execute(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
      }
      await migrateRecoveryCheckpoints(db, 'music_missing');
      await db.execute('CREATE UNIQUE INDEX IF NOT EXISTS idx_music_playlists_source_import ON music_playlists(profile_id, source_import_id)');
      return db;
    })();
    ready.catch(() => (ready = null));
  }
  return ready;
}

/** For tests: forget the schema check (a fresh database). */
export function resetMusicDb() {
  ready = null;
}

const placeholders = (n: number, from = 1) => Array.from({ length: n }, (_, i) => `$${i + from}`).join(', ');

function chunks<T>(list: T[], size = 300): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

const key = (s: string) => s.trim().toLocaleLowerCase();

// ---------------------------------------------------------------------------
// Scanning
// ---------------------------------------------------------------------------

/** One file as read by the Rust scanner (`music_scan`). */
export interface MusicFile {
  file_path: string;
  file_size: number;
  mtime: number;
  title: string | null;
  artist: string | null;
  album_artist: string | null;
  album: string | null;
  genre: string | null;
  track_no: number | null;
  track_total: number | null;
  disc_no: number | null;
  disc_total: number | null;
  year: number | null;
  duration: number;
  codec: string;
  sample_rate: number | null;
  bit_depth: number | null;
  bitrate: number | null;
  channels: number | null;
  cover: string | null;
  lyrics: string | null;
  lyrics_source: string | null;
  error: string | null;
}

export async function musicFileIndex(): Promise<Map<string, { id: number; mtime: number; size: number }>> {
  const db = await musicDb();
  const rows = await db.select<{ id: number; file_path: string; file_mtime: number; file_size: number | null }[]>('SELECT id, file_path, file_mtime, file_size FROM music_tracks');
  return new Map(rows.map((r) => [r.file_path, { id: r.id, mtime: r.file_mtime, size: r.file_size ?? 0 }]));
}

/** A song moved or renamed: its row (playlists, plays, favourites) follows it to the new path. */
export async function relinkMusicPaths(moves: { from: string; to: string }[]) {
  const db = await musicDb();
  for (const { from, to } of moves) await db.execute('UPDATE music_tracks SET file_path = $2 WHERE file_path = $1', [from, to]);
}

async function ensureArtist(db: Database, cache: Map<string, number>, name: string): Promise<number> {
  const k = nameKey(name) || key(name);
  const hit = cache.get(k);
  if (hit) return hit;
  await db.execute('INSERT INTO music_artists (name, name_key) VALUES ($1, $2) ON CONFLICT(name_key) DO NOTHING', [name.trim(), k]);
  const [row] = await db.select<{ id: number }[]>('SELECT id FROM music_artists WHERE name_key = $1', [k]);
  cache.set(k, row.id);
  return row.id;
}

async function ensureAlbum(db: Database, cache: Map<string, number>, title: string, artistId: number, now: number): Promise<number> {
  const tk = albumKey(title) || key(title);
  const k = `${artistId}|${tk}`;
  const hit = cache.get(k);
  if (hit) return hit;
  await db.execute('INSERT INTO music_albums (title, title_key, artist_id, created_at) VALUES ($1, $2, $3, $4) ON CONFLICT(artist_id, title_key) DO NOTHING', [title.trim(), tk, artistId, now]);
  const [row] = await db.select<{ id: number }[]>('SELECT id FROM music_albums WHERE artist_id = $1 AND title_key = $2', [artistId, tk]);
  cache.set(k, row.id);
  return row.id;
}

type FolderSong = { file_path: string; artist: string; album: string };

/**
 * Songs already in the library by album folder, loaded with one query per import (a search over
 * every song for each album made big imports and rescans crawl).
 */
async function songsByFolder(db: Database): Promise<Map<string, FolderSong[]>> {
  const rows = await db.select<FolderSong[]>(
    `SELECT t.file_path, aa.name AS artist, al.title AS album FROM music_tracks t
     JOIN music_albums al ON al.id = t.album_id JOIN music_artists aa ON aa.id = al.artist_id`,
  );
  const byFolder = new Map<string, FolderSong[]>();
  for (const r of rows) {
    const folder = albumFolder(r.file_path);
    const list = byFolder.get(folder);
    if (list) list.push(r);
    else byFolder.set(folder, [r]);
  }
  return byFolder;
}

/** Album artists of songs already in the library from the same album folder (not in this batch), so new songs join their album. */
function folderArtists(byFolder: Map<string, FolderSong[]>, folder: string, album: string, skip: Set<string>): string[] {
  if (!folder) return [];
  const k = albumKey(album);
  return (byFolder.get(folder) ?? []).filter((r) => !skip.has(r.file_path) && albumKey(r.album) === k).map((r) => r.artist);
}

/**
 * Adds new and updates changed files. Missing tags are filled from the file and folder names;
 * songs without an album artist are grouped by album folder (featured guests don't split an album,
 * and mixed-artist albums become "Various Artists"). `roots` are the music folders.
 */
export async function upsertMusicFiles(files: MusicFile[], now = Date.now(), roots: string[] = []) {
  if (!files.length) return;
  const db = await musicDb();
  const artists = new Map<string, number>();
  const albums = new Map<string, number>();
  const resolved = files.map((f) => ({ f, tags: resolveTags(f, roots), folder: albumFolder(f.file_path) }));

  // Album artist for untagged albums, decided once per album folder.
  const groups = new Map<string, typeof resolved>();
  for (const r of resolved) {
    if (r.tags.albumArtistTagged) continue;
    const g = `${r.folder}|${albumKey(r.tags.album)}`;
    groups.set(g, [...(groups.get(g) ?? []), r]);
  }
  const batch = new Set(files.map((f) => f.file_path));
  const byFolder = groups.size ? await songsByFolder(db) : new Map<string, FolderSong[]>();
  for (const list of groups.values()) {
    const first = list[0];
    const others = first.tags.album === 'Unknown Album' ? [] : folderArtists(byFolder, first.folder, first.tags.album, batch);
    const folderArtist = guessFromPath(first.f.file_path, roots).albumArtist;
    const albumArtist = first.tags.album === 'Unknown Album' ? null : settleAlbumArtist(list.map((r) => r.tags.artist), others, folderArtist);
    for (const r of list) r.tags.albumArtist = albumArtist ?? primaryArtist(r.tags.artist);
  }

  // Written 40 songs per statement: one database call per song made a first import of a big
  // collection take minutes.
  const rows: unknown[][] = [];
  for (const { f, tags } of resolved) {
    const artistId = await ensureArtist(db, artists, tags.artist);
    const albumArtistId = await ensureArtist(db, artists, tags.albumArtist || tags.artist);
    const albumId = await ensureAlbum(db, albums, tags.album, albumArtistId, now);
    rows.push([
      f.file_path,
      f.mtime,
      f.file_size,
      tags.title,
      artistId,
      albumId,
      tags.trackNo,
      tags.discNo,
      tags.year,
      f.genre,
      f.duration || 0,
      f.codec,
      f.sample_rate,
      f.bit_depth,
      f.bitrate,
      f.cover,
      f.lyrics,
      f.lyrics_source,
      now,
    ]);
  }
  const PER_STATEMENT = 40;
  // Songs whose title, artist or length changed lose their cached online lyrics (they were looked
  // up for the old tags, so a wrong match used to stay after the tags were fixed).
  const retagged: number[] = [];
  for (let i = 0; i < rows.length; i += PER_STATEMENT) {
    const chunk = rows.slice(i, i + PER_STATEMENT);
    const before = await db.select<{ id: number; file_path: string; title: string; artist_id: number; duration: number }[]>(
      `SELECT id, file_path, title, artist_id, duration FROM music_tracks WHERE file_path IN (${chunk.map((_, k) => `$${k + 1}`).join(', ')})`,
      chunk.map((r) => r[0]),
    );
    const old = new Map(before.map((r) => [r.file_path, r]));
    for (const r of chunk) {
      const o = old.get(r[0] as string);
      if (o && (o.title !== r[3] || o.artist_id !== r[4] || Math.abs((o.duration || 0) - (r[10] as number)) > 2)) retagged.push(o.id);
    }
  }
  for (let i = 0; i < rows.length; i += PER_STATEMENT) {
    const chunk = rows.slice(i, i + PER_STATEMENT);
    const width = chunk[0].length;
    const values = chunk.map((_, r) => `(${Array.from({ length: width }, (_, c) => `$${r * width + c + 1}`).join(', ')})`).join(', ');
    await db.execute(
      `INSERT INTO music_tracks (file_path, file_mtime, file_size, title, artist_id, album_id, track_no, disc_no, year, genre, duration, codec, sample_rate, bit_depth, bitrate, art, lyrics, lyrics_source, created_at)
       VALUES ${values}
       ON CONFLICT(file_path) DO UPDATE SET file_mtime = excluded.file_mtime, file_size = excluded.file_size, title = excluded.title,
         artist_id = excluded.artist_id, album_id = excluded.album_id, track_no = excluded.track_no, disc_no = excluded.disc_no,
         year = excluded.year, genre = excluded.genre, duration = excluded.duration, codec = excluded.codec, sample_rate = excluded.sample_rate,
         bit_depth = excluded.bit_depth, bitrate = excluded.bitrate, art = excluded.art, lyrics = excluded.lyrics, lyrics_source = excluded.lyrics_source`,
      chunk.flat(),
    );
  }
  // Changed lyrics may make a cached online lookup obsolete.
  await db.execute(`DELETE FROM music_lyrics_cache WHERE track_id IN (SELECT id FROM music_tracks WHERE lyrics IS NOT NULL)`);
  for (let i = 0; i < retagged.length; i += 500) {
    const ids = retagged.slice(i, i + 500);
    await db.execute(`DELETE FROM music_lyrics_cache WHERE track_id IN (${ids.map((_, k) => `$${k + 1}`).join(', ')})`, ids);
  }
}

/** What a song whose file went missing had, kept in `music_missing`. */
interface MissingSong {
  recoveryGeneration?: string;
  plays: { profile_id: number; played_at: number; seconds: number | null }[];
  favourites: { profile_id: number; added_at: number }[];
  playlists: { playlist_id: number; position: number }[];
  albumPins: { profile_id: number; pinned_at: number }[];
}

/** Songs that went missing are remembered this long. */
const MISSING_KEEP_MS = 365 * 86400_000;

/**
 * Removes songs whose files are gone, with their playlist entries, plays and favourites (their
 * playlists stay). With `remember` (files deleted outside the app), what each profile had of them is
 * kept, and comes back with the file (`restoreMissingMusic`).
 */
export async function removeMusicPaths(paths: string[], remember = false, now = Date.now()) {
  if (!paths.length) return;
  const db = await musicDb();
  for (const batch of chunks(paths)) {
    const tracks = await db.select<(SongRef & { file_mtime: number })[]>(
      `SELECT id, file_path, file_size, album_id, file_mtime FROM music_tracks WHERE file_path IN (${placeholders(batch.length)})`,
      batch,
    );
    const ids = tracks.map((r) => r.id);
    if (!ids.length) continue;
    const list = placeholders(ids.length);
    if (remember) await rememberMissing(db, tracks, list, ids, now);
    for (const table of ['music_playlist_tracks', 'music_plays', 'music_favourites', 'music_lyrics_cache']) await db.execute(`DELETE FROM ${table} WHERE track_id IN (${list})`, ids);
    await db.execute(`DELETE FROM music_tracks WHERE id IN (${list})`, ids);
  }
  await pruneMusic();
}

type SongRef = { id: number; file_path: string; file_size: number | null; album_id: number };

async function rememberMissing(db: Database, tracks: (SongRef & { file_mtime: number })[], list: string, ids: number[], now: number) {
  const states = await songStates(db, tracks, list, ids);
  for (const t of tracks) {
    await db.execute(
      `INSERT INTO music_missing (file_path, file_size, removed_at, state, fingerprint)
       VALUES ($1, $2, $3, $4, COALESCE((SELECT fingerprint FROM local_file_identity WHERE path = $1 AND size = $2 AND mtime = $5), ''))
       ON CONFLICT(file_path, fingerprint) DO UPDATE SET file_size = excluded.file_size, removed_at = excluded.removed_at, state = excluded.state
       WHERE music_missing.restore_path IS NULL`,
      [t.file_path, t.file_size, now, JSON.stringify(states.get(t.id)), t.file_mtime],
    );
  }
}

/** What each profile has of these songs (`list` holds placeholders for `ids`): plays, favourites, places in playlists, a pinned album. */
async function songStates(db: Database, tracks: SongRef[], list: string, ids: number[]): Promise<Map<number, MissingSong>> {
  const [plays, favourites, playlists] = await Promise.all([
    db.select<{ track_id: number; profile_id: number; played_at: number; seconds: number | null }[]>(`SELECT track_id, profile_id, played_at, seconds FROM music_plays WHERE track_id IN (${list})`, ids),
    db.select<{ track_id: number; profile_id: number; added_at: number }[]>(`SELECT track_id, profile_id, added_at FROM music_favourites WHERE track_id IN (${list})`, ids),
    db.select<{ track_id: number; playlist_id: number; position: number }[]>(`SELECT track_id, playlist_id, position FROM music_playlist_tracks WHERE track_id IN (${list})`, ids),
  ]);
  const albumIds = [...new Set(tracks.map((t) => t.album_id))];
  const pins = await db.select<{ item_id: number; profile_id: number; pinned_at: number }[]>(
    `SELECT item_id, profile_id, pinned_at FROM music_pins WHERE kind = 'album' AND item_id IN (${placeholders(albumIds.length)})`,
    albumIds,
  );
  return new Map(tracks.map((t) => [t.id, {
    plays: plays.filter((p) => p.track_id === t.id).map(({ profile_id, played_at, seconds }) => ({ profile_id, played_at, seconds })),
    favourites: favourites.filter((f) => f.track_id === t.id).map(({ profile_id, added_at }) => ({ profile_id, added_at })),
    playlists: playlists.filter((p) => p.track_id === t.id).map(({ playlist_id, position }) => ({ playlist_id, position })),
    albumPins: pins.filter((p) => p.item_id === t.album_id).map(({ profile_id, pinned_at }) => ({ profile_id, pinned_at })),
  }]));
}

/**
 * Gives a song back what it had (see `songStates`): plays, favourites, its places in playlists that
 * still exist (at the end of one that changed meanwhile), and a pinned album.
 */
async function applySongState(db: Database, track: { id: number; album_id: number }, state: Partial<MissingSong>) {
  // A play already there (given back once before) isn't counted twice.
  for (const p of state.plays ?? []) {
    await db.execute(
      `INSERT INTO music_plays (profile_id, track_id, played_at, seconds) SELECT $1, $2, $3, $4
       WHERE EXISTS (SELECT 1 FROM profiles WHERE id = $1)
         AND NOT EXISTS (SELECT 1 FROM music_plays WHERE profile_id = $1 AND track_id = $2 AND played_at = $3)`,
      [p.profile_id, track.id, p.played_at, p.seconds],
    );
  }
  for (const fav of state.favourites ?? []) {
    await db.execute('INSERT OR IGNORE INTO music_favourites (profile_id, track_id, added_at) SELECT $1, $2, $3 WHERE EXISTS (SELECT 1 FROM profiles WHERE id = $1)', [fav.profile_id, track.id, fav.added_at]);
  }
  const slots = new Map<number, number[]>();
  for (const { playlist_id, position } of state.playlists ?? []) {
    const positions = slots.get(playlist_id) ?? [];
    positions.push(position);
    slots.set(playlist_id, positions);
  }
  for (const [playlist, positions] of slots) {
    await onePlaylistAtATime(playlist, async () => {
      // Match occurrences, not just song IDs. Replaying an interrupted
      // restoration must not add another copy of an intentional repeat.
      const rows = await db.select<{ position: number; track_id: number }[]>(
        'SELECT position, track_id FROM music_playlist_tracks WHERE playlist_id = $1 ORDER BY position', [playlist]);
      const existing = rows.filter(row => row.track_id === track.id).length;
      const count = Math.min(positions.length - existing, PLAYLIST_TRACKS_MAX - rows.length);
      if (count <= 0) return;
      const occupied = new Set(rows.map(row => row.position));
      const free = positions.filter(pos => !occupied.has(pos)).sort((a, b) => a - b).slice(0, count);
      // New items in the saved slots are kept. Append any remaining repeats.
      let next = Math.max(rows.at(-1)?.position ?? -1, free.at(-1) ?? -1) + 1;
      while (free.length < count) free.push(next++);
      await db.execute(
        `INSERT OR IGNORE INTO music_playlist_tracks (playlist_id, position, track_id)
         SELECT $1, slot.value, $2 FROM json_each($3) slot WHERE EXISTS (SELECT 1 FROM music_playlists WHERE id = $1)
         LIMIT MAX(0, $4 - (SELECT COUNT(*) FROM music_playlist_tracks WHERE playlist_id = $1))`,
        [playlist, track.id, JSON.stringify(free), PLAYLIST_TRACKS_MAX]);
    });
  }
  for (const pin of state.albumPins ?? []) {
    await db.execute("INSERT OR IGNORE INTO music_pins (profile_id, kind, item_id, pinned_at) SELECT $1, 'album', $2, $3 WHERE EXISTS (SELECT 1 FROM profiles WHERE id = $1)", [pin.profile_id, track.album_id, pin.pinned_at]);
  }
}

type MusicRecoveryFile = Pick<MusicFile, 'file_path' | 'file_size' | 'mtime'> & { fingerprint?: string | null };

/** Binds a checkpoint before indexing a returning song, so retries can find it afterward. */
export async function stageMissingMusic(added: MusicRecoveryFile[], now = Date.now()) {
  const deferred = new Set<string>();
  if (!added.length) return deferred;
  const db = await musicDb();
  const checkpoints = await db.select<{ file_path: string; file_size: number | null; restore_path: string | null; fingerprint: string }[]>(
    "SELECT file_path, file_size, restore_path, fingerprint FROM music_missing WHERE removed_at >= $1 AND fingerprint <> ''",
    [now - MISSING_KEEP_MS],
  );
  if (!checkpoints.length) return deferred;
  const reserved = new Set(checkpoints.map((row) => row.restore_path));
  const matcher = missingFileMatcher(checkpoints.filter((row) => !row.restore_path));
  const retries = await probeFileIdentities(added.filter((file) => !file.fingerprint && matcher.mightMatch(file)));
  for (const file of added) {
    if (reserved.has(file.file_path)) continue;
    const fingerprint = file.fingerprint || retries.get(file.file_path)?.fingerprint;
    if (!fingerprint && matcher.mightMatch(file)) deferred.add(file.file_path);
    const hit = matcher.find({ ...file, fingerprint });
    if (!hit) continue;
    await db.execute('UPDATE music_missing SET restore_path = $3, restore_size = $4, restore_mtime = $5 WHERE file_path = $1 AND fingerprint = $2 AND restore_path IS NULL',
      [hit.file_path, hit.fingerprint, file.file_path, file.file_size, file.mtime]);
    reserved.add(file.file_path);
  }
  return deferred;
}

/** Replays pending recovery for files this scan actually saw, including already-indexed tracks. */
export async function restoreMissingMusic(seen: ReadonlySet<string>, now = Date.now()): Promise<number> {
  const db = await musicDb();
  await db.execute('DELETE FROM music_missing WHERE removed_at < $1', [now - MISSING_KEEP_MS]);
  if (!seen.size) return 0;
  const pending = (await db.select<{
    file_path: string; restore_path: string; state: string; id: number; album_id: number; fingerprint: string; mtime: number; file_size: number;
  }[]>(
    `SELECT m.file_path, m.restore_path, m.state, m.fingerprint, t.id, t.album_id, t.file_mtime AS mtime, t.file_size
     FROM music_missing m JOIN music_tracks t ON t.file_path = m.restore_path AND t.file_size = m.file_size
     WHERE m.fingerprint <> ''`,
  )).filter((row) => seen.has(row.restore_path));
  const observations = await probeFileIdentities(pending.map((row) => ({
    file_path: row.restore_path, mtime: row.mtime, file_size: row.file_size,
  })));
  const generations = new Map<string | undefined, boolean>([[undefined, true]]);
  let restored = 0;
  for (const hit of pending) {
    const fingerprint = observations.get(hit.restore_path)?.fingerprint;
    if (fingerprint !== hit.fingerprint) {
      if (fingerprint) await db.execute('UPDATE music_missing SET restore_path = NULL, restore_size = NULL, restore_mtime = NULL WHERE file_path = $1 AND fingerprint = $2',
        [hit.file_path, hit.fingerprint]);
      continue;
    }
    let state: Partial<MissingSong> = {};
    try {
      state = JSON.parse(hit.state) as MissingSong;
    } catch {
      /* unreadable: the song comes back without its history */
    }
    const generation = state.recoveryGeneration;
    if (!generations.has(generation)) generations.set(generation, await sameRecoveryGeneration(generation));
    if (generations.get(generation)) await applySongState(db, hit, state);
    await db.execute('DELETE FROM music_missing WHERE file_path = $1 AND fingerprint = $2', [hit.file_path, hit.fingerprint]);
    restored++;
  }
  return restored;
}

/** Albums and artists without songs. */
export async function pruneMusic() {
  const db = await musicDb();
  await db.execute('DELETE FROM music_albums WHERE id NOT IN (SELECT DISTINCT album_id FROM music_tracks)');
  await db.execute('DELETE FROM music_artists WHERE id NOT IN (SELECT DISTINCT artist_id FROM music_tracks) AND id NOT IN (SELECT DISTINCT artist_id FROM music_albums)');
  await db.execute("DELETE FROM music_pins WHERE kind = 'album' AND item_id NOT IN (SELECT id FROM music_albums)");
}

// ---------------------------------------------------------------------------
// Recently deleted (songs deleted in the app)
// ---------------------------------------------------------------------------

/** A song's row as it was, with the names its artist and album are found again by. */
type DeletedSongRow = Record<string, unknown> & SongRef & { created_at: number; artist_name: string; album_title: string; album_artist_name: string };

/** What a Recently deleted entry of songs keeps, to put them back as they were. */
export interface MusicTrashSnapshot {
  recoveryGeneration?: string;
  songs: { row: DeletedSongRow; state: MissingSong; lyrics: Record<string, unknown> | null }[];
}

export const isMusicSnapshot = (snap: unknown): snap is MusicTrashSnapshot =>
  !!snap && typeof snap === 'object' && Array.isArray((snap as MusicTrashSnapshot).songs);

/** These songs as they are now, with what every profile has of them (taken before their files move). */
export async function musicTrashSnapshot(ids: number[]): Promise<MusicTrashSnapshot> {
  const db = await musicDb();
  const songs: MusicTrashSnapshot['songs'] = [];
  for (const batch of chunks(ids.filter(Number.isInteger))) {
    const list = placeholders(batch.length);
    const rows = await db.select<DeletedSongRow[]>(
      `SELECT t.*, ar.name AS artist_name, al.title AS album_title, aa.name AS album_artist_name
       FROM music_tracks t JOIN music_artists ar ON ar.id = t.artist_id JOIN music_albums al ON al.id = t.album_id JOIN music_artists aa ON aa.id = al.artist_id
       WHERE t.id IN (${list})`,
      batch,
    );
    if (!rows.length) continue;
    const found = rows.map((r) => r.id);
    const lyrics = await db.select<(Record<string, unknown> & { track_id: number })[]>(`SELECT * FROM music_lyrics_cache WHERE track_id IN (${placeholders(found.length)})`, found);
    const states = await songStates(db, rows, placeholders(found.length), found);
    for (const row of rows) songs.push({ row, state: states.get(row.id)!, lyrics: lyrics.find((l) => l.track_id === row.id) ?? null });
  }
  return { songs };
}

/**
 * Puts restored songs back as they were: on their album (made again if it went), with their tags,
 * cover and lyrics, plays, favourites, places in playlists and a pinned album. A song a scan already
 * found again keeps its row and gets its history back. `only`: the songs whose files came back
 * (all when not given). Returns how many came back.
 */
export async function restoreMusicSnapshot(snap: MusicTrashSnapshot, only?: (path: string) => boolean): Promise<number> {
  const db = await musicDb();
  const artists = new Map<string, number>();
  const albums = new Map<string, number>();
  const personal = await sameRecoveryGeneration(snap.recoveryGeneration);
  let restored = 0;
  for (const { row, state, lyrics } of snap.songs) {
    if (only && !only(row.file_path)) continue;
    const { id: _id, artist_name, album_title, album_artist_name, ...columns } = row;
    const artistId = await ensureArtist(db, artists, artist_name);
    const albumId = await ensureAlbum(db, albums, album_title, await ensureArtist(db, artists, album_artist_name), row.created_at);
    const values: Record<string, unknown> = { ...columns, artist_id: artistId, album_id: albumId };
    const cols = Object.keys(values);
    await db.execute(`INSERT OR IGNORE INTO music_tracks (${cols.join(', ')}) VALUES (${placeholders(cols.length)})`, Object.values(values));
    const [track] = await db.select<{ id: number; album_id: number }[]>('SELECT id, album_id FROM music_tracks WHERE file_path = $1', [row.file_path]);
    if (!track) continue;
    if (personal) await applySongState(db, track, state ?? {});
    if (lyrics) {
      const cached: Record<string, unknown> = { ...lyrics, track_id: track.id };
      const keys = Object.keys(cached);
      await db.execute(`INSERT OR IGNORE INTO music_lyrics_cache (${keys.join(', ')}) VALUES (${placeholders(keys.length)})`, Object.values(cached));
    }
    restored++;
  }
  return restored;
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

interface TrackRow {
  id: number;
  title: string;
  artist_id: number;
  artist: string;
  album_id: number;
  album: string;
  album_artist_id: number;
  album_artist: string;
  track_no: number | null;
  disc_no: number | null;
  year: number | null;
  genre: string | null;
  duration: number;
  codec: string | null;
  sample_rate: number | null;
  bit_depth: number | null;
  bitrate: number | null;
  art: string | null;
  created_at: number;
  has_lyrics: number;
  favourite: number;
  plays: number | null;
  last_played: number | null;
}

const toTrack = (r: TrackRow): MusicTrack => ({
  id: r.id,
  title: r.title,
  artist: r.artist,
  artistId: r.artist_id,
  album: r.album,
  albumId: r.album_id,
  albumArtist: r.album_artist,
  albumArtistId: r.album_artist_id,
  trackNo: r.track_no,
  discNo: r.disc_no,
  year: r.year,
  genre: r.genre,
  duration: r.duration,
  codec: r.codec ?? '',
  sampleRate: r.sample_rate ?? null,
  bitDepth: r.bit_depth ?? null,
  bitrate: r.bitrate ?? null,
  art: r.art,
  favourite: !!r.favourite,
  plays: r.plays ?? 0,
  lastPlayed: r.last_played ?? null,
  addedAt: r.created_at,
  hasLyrics: !!r.has_lyrics,
});

export async function loadMusic(profileId: number): Promise<MusicLibrary> {
  const db = await musicDb();
  const rows = await db.select<TrackRow[]>(
    `SELECT t.id, t.title, t.artist_id, ar.name AS artist, t.album_id, al.title AS album, al.artist_id AS album_artist_id, aa.name AS album_artist,
            t.track_no, t.disc_no, t.year, t.genre, t.duration, t.codec, t.sample_rate, t.bit_depth, t.bitrate, t.art, t.created_at, (t.lyrics IS NOT NULL) AS has_lyrics,
            (f.track_id IS NOT NULL) AS favourite, p.plays, p.last_played
     FROM music_tracks t
     JOIN music_artists ar ON ar.id = t.artist_id
     JOIN music_albums al ON al.id = t.album_id
     JOIN music_artists aa ON aa.id = al.artist_id
     LEFT JOIN music_favourites f ON f.track_id = t.id AND f.profile_id = $1
     LEFT JOIN (SELECT track_id, COUNT(*) AS plays, MAX(played_at) AS last_played FROM music_plays WHERE profile_id = $1 GROUP BY track_id) p ON p.track_id = t.id`,
    [profileId],
  );
  return assembleLibrary(rows.map(toTrack), await listPlaylists(profileId), await listPins(profileId));
}

export interface MusicTrackFile {
  id: number;
  file_path: string;
  title: string;
  artist: string;
  album: string;
  duration: number;
  codec: string | null;
  lyrics: string | null;
  lyrics_source: string | null;
}

export async function musicTrackFile(id: number): Promise<MusicTrackFile | null> {
  if (!Number.isInteger(id)) return null;
  const db = await musicDb();
  const rows = await db.select<MusicTrackFile[]>(
    `SELECT t.id, t.file_path, t.title, ar.name AS artist, al.title AS album, t.duration, t.codec, t.lyrics, t.lyrics_source
     FROM music_tracks t JOIN music_artists ar ON ar.id = t.artist_id JOIN music_albums al ON al.id = t.album_id WHERE t.id = $1`,
    [id],
  );
  return rows[0] ?? null;
}

export interface CachedLyrics {
  synced: string | null;
  plain: string | null;
  instrumental: boolean;
  fetched_at: number;
  provider: string | null;
  lookup: number | null;
}

export async function cachedLyrics(trackId: number): Promise<CachedLyrics | null> {
  const db = await musicDb();
  const rows = await db.select<(Omit<CachedLyrics, 'instrumental'> & { instrumental: number })[]>('SELECT synced, plain, instrumental, fetched_at, provider, lookup FROM music_lyrics_cache WHERE track_id = $1', [trackId]);
  return rows[0] ? { ...rows[0], instrumental: !!rows[0].instrumental } : null;
}

export async function saveLyricsCache(trackId: number, l: { synced: string | null; plain: string | null; instrumental: boolean; provider: string; lookup: number }, now = Date.now()) {
  const db = await musicDb();
  await db.execute(
    `INSERT INTO music_lyrics_cache (track_id, synced, plain, instrumental, fetched_at, provider, lookup) VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT(track_id) DO UPDATE SET synced = excluded.synced, plain = excluded.plain, instrumental = excluded.instrumental, fetched_at = excluded.fetched_at, provider = excluded.provider, lookup = excluded.lookup`,
    [trackId, l.synced, l.plain, l.instrumental ? 1 : 0, now, l.provider, l.lookup],
  );
}

// ---------------------------------------------------------------------------
// Per-profile state
// ---------------------------------------------------------------------------

async function trackExists(db: Database, id: number) {
  return Number.isInteger(id) && (await db.select<{ id: number }[]>('SELECT id FROM music_tracks WHERE id = $1', [id])).length > 0;
}

export async function recordPlay(profileId: number, trackId: number, now = Date.now()) {
  const db = await musicDb();
  if (!Number.isInteger(trackId)) return false;
  const result = await db.execute(`INSERT INTO music_plays (profile_id, track_id, played_at) SELECT $1, $2, $3
    WHERE EXISTS (SELECT 1 FROM profiles WHERE id = $1) AND EXISTS (SELECT 1 FROM music_tracks WHERE id = $2)`, [profileId, trackId, now]);
  return result.rowsAffected > 0;
}

/**
 * How long the latest counted play of a song was listened to, sent when the song is left. Only a
 * play counted in the last stretch that has no time yet is changed (a late or repeated report never
 * rewrites an older play), and the time is capped at the song's length.
 */
export async function setPlaySeconds(profileId: number, trackId: number, seconds: number, now = Date.now()) {
  if (!Number.isInteger(trackId) || !Number.isFinite(seconds) || seconds <= 0) return false;
  const db = await musicDb();
  const [track] = await db.select<{ duration: number }[]>('SELECT duration FROM music_tracks WHERE id = $1', [trackId]);
  if (!track) return false;
  const secs = Math.round(Math.min(seconds, track.duration > 0 ? track.duration : 6 * 3600) * 10) / 10;
  const since = now - (secs + 600) * 1000;
  const result = await db.execute(
    `UPDATE music_plays SET seconds = $3 WHERE rowid = (
       SELECT rowid FROM music_plays WHERE profile_id = $1 AND track_id = $2 AND seconds IS NULL AND played_at >= $4 ORDER BY played_at DESC LIMIT 1)`,
    [profileId, trackId, secs, since],
  );
  return (result.rowsAffected ?? 0) > 0;
}

/** One play with its song, for Wrapped. */
export interface MusicPlayRow {
  trackId: number;
  title: string;
  artist: string;
  artistId: number;
  album: string;
  albumId: number;
  albumArtist: string;
  genre: string | null;
  art: string | null;
  /** Song length (seconds). */
  duration: number;
  /** Epoch ms. */
  playedAt: number;
  /** Listened seconds, when recorded. */
  seconds: number | null;
}

/** Every play by this profile, oldest first (songs since removed from the library are gone). */
export async function listMusicPlays(profileId: number): Promise<MusicPlayRow[]> {
  const db = await musicDb();
  const rows = await db.select<{
    track_id: number; title: string; artist: string; artist_id: number; album: string; album_id: number; album_artist: string;
    genre: string | null; art: string | null; duration: number; played_at: number; seconds: number | null;
  }[]>(
    `SELECT p.track_id, t.title, ar.name AS artist, t.artist_id, al.title AS album, t.album_id, aa.name AS album_artist,
            t.genre, t.art, t.duration, p.played_at, p.seconds
     FROM music_plays p
     JOIN music_tracks t ON t.id = p.track_id
     JOIN music_artists ar ON ar.id = t.artist_id
     JOIN music_albums al ON al.id = t.album_id
     JOIN music_artists aa ON aa.id = al.artist_id
     WHERE p.profile_id = $1
     ORDER BY p.played_at`,
    [profileId],
  );
  return rows.map((r) => ({
    trackId: r.track_id,
    title: r.title,
    artist: r.artist,
    artistId: r.artist_id,
    album: r.album,
    albumId: r.album_id,
    albumArtist: r.album_artist,
    genre: r.genre,
    art: r.art,
    duration: r.duration || 0,
    playedAt: r.played_at,
    seconds: r.seconds ?? null,
  }));
}

export async function setFavourite(profileId: number, trackId: number, value: boolean, now = Date.now()) {
  const db = await musicDb();
  if (value) {
    if (!(await trackExists(db, trackId))) return false;
    await db.execute('INSERT OR IGNORE INTO music_favourites (profile_id, track_id, added_at) SELECT $1, $2, $3 WHERE EXISTS (SELECT 1 FROM profiles WHERE id = $1)', [profileId, trackId, now]);
  } else {
    await db.execute('DELETE FROM music_favourites WHERE profile_id = $1 AND track_id = $2', [profileId, trackId]);
  }
  return true;
}

// ---------------------------------------------------------------------------
// Playlists
// ---------------------------------------------------------------------------

export class PlaylistNotFound extends Error {
  constructor() {
    super('Playlist not found');
  }
}

export const PLAYLIST_NAME_MAX = 120;
export { PLAYLIST_DESCRIPTION_MAX };
export const PLAYLIST_TRACKS_MAX = 10_000;

export function cleanPlaylistName(name: unknown): string {
  const s = String(name ?? '').replace(/\s+/g, ' ').trim().slice(0, PLAYLIST_NAME_MAX);
  return s || 'New Playlist';
}

/** One short paragraph (line breaks become spaces), capped; '' for none. */
export function cleanPlaylistDescription(text: unknown): string {
  return [...String(text ?? '').replace(/\s+/g, ' ').trim()].slice(0, PLAYLIST_DESCRIPTION_MAX).join('').trim();
}

/** A cached cover name as the Rust side makes them (32 hex digits and an image extension). */
export const isArtName = (name: unknown): name is string => typeof name === 'string' && /^[0-9a-f]{32}\.(jpg|png|webp|gif)$/.test(name);

export class PlaylistFull extends Error {
  constructor() {
    super('This would exceed the 10,000 song playlist limit. Select fewer songs or remove some first.');
  }
}

/** Reject oversized edits before saving any part of the requested order. */
export function cleanTrackIds(ids: unknown): number[] {
  if (!Array.isArray(ids)) return [];
  const valid = ids.map(Number).filter((n) => Number.isInteger(n) && n > 0);
  if (valid.length > PLAYLIST_TRACKS_MAX) throw new PlaylistFull();
  return valid;
}

export async function listPlaylists(profileId: number): Promise<MusicPlaylist[]> {
  const db = await musicDb();
  const lists = await db.select<PlaylistRow[]>('SELECT id, name, updated_at, description, cover, import_cover FROM music_playlists WHERE profile_id = $1 ORDER BY updated_at DESC', [profileId]);
  if (!lists.length) return [];
  const entries = await db.select<{ playlist_id: number; track_id: number }[]>(
    `SELECT pt.playlist_id, pt.track_id FROM music_playlist_tracks pt JOIN music_playlists p ON p.id = pt.playlist_id
     WHERE p.profile_id = $1 ORDER BY pt.playlist_id, pt.position`,
    [profileId],
  );
  const byList = new Map<number, number[]>();
  for (const e of entries) {
    const ids = byList.get(e.playlist_id);
    if (ids) ids.push(e.track_id);
    else byList.set(e.playlist_id, [e.track_id]);
  }
  return lists.map((l) => ({ id: l.id, name: l.name, updatedAt: l.updated_at, trackIds: byList.get(l.id) ?? [], ...playlistLook(l) }));
}

interface PlaylistRow {
  id: number;
  name: string;
  updated_at: number;
  description: string | null;
  cover: string | null;
  import_cover: string | null;
}

/** The description and the cover shown: the user's own picture, else the imported artwork. */
const playlistLook = (r: Pick<PlaylistRow, 'description' | 'cover' | 'import_cover'>) => ({
  description: r.description ?? '',
  cover: r.cover ?? r.import_cover ?? null,
  customCover: !!r.cover,
});

export async function privateCoverNames(): Promise<string[]> {
  const db = await musicDb();
  return (await db.select<{ name: string }[]>('SELECT cover AS name FROM music_playlists WHERE cover IS NOT NULL UNION SELECT import_cover FROM music_playlists WHERE import_cover IS NOT NULL'))
    .map(({ name }) => name).filter(isArtName);
}

export async function ownsPlaylistCover(profile: number, name: string): Promise<boolean> {
  if (!isArtName(name)) return false;
  const db = await musicDb();
  const [found] = await db.select<{ allowed: number }[]>('SELECT EXISTS(SELECT 1 FROM music_playlists WHERE profile_id = $1 AND COALESCE(cover, import_cover) = $2) AS allowed', [profile, name]);
  return !!found?.allowed;
}

async function ownPlaylist(db: Database, profileId: number, id: number) {
  if (!Number.isInteger(id)) throw new PlaylistNotFound();
  const rows = await db.select<{ id: number }[]>('SELECT id FROM music_playlists WHERE id = $1 AND profile_id = $2', [id, profileId]);
  if (!rows.length) throw new PlaylistNotFound();
}

export async function playlistOwner(id: number): Promise<number | null> {
  const db = await musicDb();
  const [row] = await db.select<{ profile_id: number }[]>('SELECT profile_id FROM music_playlists WHERE id = $1', [id]);
  return row?.profile_id ?? null;
}

export async function hasPlaylist(profileId: number, id: number): Promise<boolean> {
  const db = await musicDb();
  return ownPlaylist(db, profileId, id).then(
    () => true,
    () => false,
  );
}

/** Keeps only ids of songs that exist, in order. */
async function existingIds(db: Database, ids: number[]): Promise<number[]> {
  const found = new Set<number>();
  for (const batch of chunks([...new Set(ids)])) {
    for (const r of await db.select<{ id: number }[]>(`SELECT id FROM music_tracks WHERE id IN (${placeholders(batch.length)})`, batch)) found.add(r.id);
  }
  return ids.filter((id) => found.has(id));
}

async function writeEntries(db: Database, playlistId: number, ids: number[], from: number) {
  if (ids.length) await db.execute(`INSERT INTO music_playlist_tracks (playlist_id, position, track_id)
    SELECT $1, $2 + CAST(song.key AS INTEGER), song.value FROM json_each($3) song
    WHERE EXISTS (SELECT 1 FROM music_playlists WHERE id = $1)`, [playlistId, from, JSON.stringify(ids)]);
}

export async function createPlaylist(profileId: number, name: unknown, trackIds: unknown = [], now = Date.now()): Promise<MusicPlaylist> {
  const db = await musicDb();
  const clean = cleanPlaylistName(name);
  const ids = await existingIds(db, cleanTrackIds(trackIds));
  const result = await db.execute(`INSERT INTO music_playlists (profile_id, name, created_at, updated_at)
    SELECT $1, $2, $3, $3 WHERE EXISTS (SELECT 1 FROM profiles WHERE id = $1)`, [profileId, clean, now]);
  if (!result.rowsAffected) throw new PlaylistNotFound();
  const id = Number(result.lastInsertId);
  await writeEntries(db, id, ids, 0);
  return { id, name: clean, trackIds: ids, updatedAt: now, description: '', cover: null, customCover: false };
}

export async function playlistMadeByImport(profileId: number, importId: string): Promise<number | null> {
  const db = await musicDb();
  const [row] = await db.select<{ id: number }[]>('SELECT id FROM music_playlists WHERE profile_id = $1 AND source_import_id = $2', [profileId, importId]);
  return row?.id ?? null;
}

/** Claims a playlist for this import once and adds the initial order in one SQLite statement. */
export async function createImportPlaylist(profileId: number, importId: string, name: string, trackIds: number[], now = Date.now()) {
  const db = await musicDb();
  await db.execute(`INSERT INTO music_playlists (profile_id, name, created_at, updated_at, source_import_id)
    SELECT $1, $2, $3, $3, $4 WHERE EXISTS (SELECT 1 FROM profiles WHERE id = $1)
    ON CONFLICT(profile_id, source_import_id) DO NOTHING`, [profileId, cleanPlaylistName(name), now, importId]);
  const id = await playlistMadeByImport(profileId, importId);
  if (id == null) throw new Error('Could not open the playlist for this import.');
  return onePlaylistAtATime(id, async () => {
    await db.execute(`INSERT INTO music_playlist_tracks (playlist_id, position, track_id)
      SELECT $1, CAST(song.key AS INTEGER), track.id
      FROM json_each($2) song JOIN music_tracks track ON track.id = song.value
      WHERE EXISTS (SELECT 1 FROM music_playlists WHERE id = $1)
        AND NOT EXISTS (SELECT 1 FROM music_playlist_tracks WHERE playlist_id = $1)`, [id, JSON.stringify(cleanTrackIds(trackIds))]);
    const rows = await db.select<{ track_id: number }[]>(
      'SELECT track_id FROM music_playlist_tracks WHERE playlist_id = $1 ORDER BY position', [id],
    );
    return { id, trackIds: rows.map((row) => row.track_id) };
  });
}

export async function renamePlaylist(profileId: number, id: number, name: unknown, now = Date.now()) {
  const db = await musicDb();
  await ownPlaylist(db, profileId, id);
  await db.execute('UPDATE music_playlists SET name = $2, updated_at = $3 WHERE id = $1', [id, cleanPlaylistName(name), now]);
}

/** Sets the description ('' takes it off). Returns what was kept. */
export async function setPlaylistDescription(profileId: number, id: number, text: unknown, now = Date.now()) {
  const db = await musicDb();
  await ownPlaylist(db, profileId, id);
  const description = cleanPlaylistDescription(text);
  await db.execute('UPDATE music_playlists SET description = $2, updated_at = $3 WHERE id = $1', [id, description || null, now]);
  return description;
}

async function lookOf(db: Database, id: number) {
  const [row] = await db.select<Pick<PlaylistRow, 'description' | 'cover' | 'import_cover'>[]>('SELECT description, cover, import_cover FROM music_playlists WHERE id = $1', [id]);
  const { cover, customCover } = playlistLook(row);
  return { cover, customCover };
}

/**
 * Sets the user's own cover (a cached cover name), or takes it off (null): the playlist then shows
 * its imported artwork again, or the mosaic. Returns the cover now shown.
 */
export async function setPlaylistCover(profileId: number, id: number, art: string | null, now = Date.now()) {
  if (art != null && !isArtName(art)) throw new Error('Bad cover');
  const db = await musicDb();
  await ownPlaylist(db, profileId, id);
  await db.execute('UPDATE music_playlists SET cover = $2, updated_at = $3 WHERE id = $1', [id, art, now]);
  return lookOf(db, id);
}

/** The address of the artwork a playlist was imported with (null when none). */
export async function playlistImportCoverUrl(profileId: number, id: number): Promise<string | null> {
  const db = await musicDb();
  await ownPlaylist(db, profileId, id);
  const [row] = await db.select<{ import_cover_url: string | null; import_cover: string | null }[]>('SELECT import_cover_url, import_cover FROM music_playlists WHERE id = $1', [id]);
  return row.import_cover ? row.import_cover_url : null;
}

/**
 * Keeps the artwork of the playlist this one was imported from. A cover the user picked stays
 * shown (the artwork is there again if they take theirs off). Returns the cover now shown.
 */
export async function setPlaylistImportCover(profileId: number, id: number, art: string, url: string) {
  if (!isArtName(art)) throw new Error('Bad cover');
  const db = await musicDb();
  await ownPlaylist(db, profileId, id);
  await db.execute('UPDATE music_playlists SET import_cover = $2, import_cover_url = $3 WHERE id = $1', [id, art, url]);
  return lookOf(db, id);
}

export async function deletePlaylist(profileId: number, id: number) {
  return onePlaylistAtATime(id, async () => {
    const db = await musicDb();
    await ownPlaylist(db, profileId, id);
    await db.execute('DELETE FROM music_playlist_tracks WHERE playlist_id = $1', [id]);
    await db.execute("DELETE FROM music_pins WHERE kind = 'playlist' AND item_id = $1", [id]);
    await db.execute('DELETE FROM music_playlists WHERE id = $1', [id]);
  });
}

/** Replaces the songs (reorder, remove and add all use this). */
/**
 * Writes to one playlist run one after another. Two quick reorders (two taps on "Move down", or the
 * phone and the PC together) could interleave their steps, and the second one's clean-up then
 * removed every entry: an emptied playlist.
 */
const playlistWrites = new Map<number, Promise<unknown>>();
function onePlaylistAtATime<T>(id: number, work: () => Promise<T>): Promise<T> {
  const run = (playlistWrites.get(id) ?? Promise.resolve()).catch(() => {}).then(work);
  playlistWrites.set(id, run);
  void run.finally(() => playlistWrites.get(id) === run && playlistWrites.delete(id)).catch(() => {});
  return run;
}

export class PlaylistChanged extends Error {
  constructor() {
    super('This playlist changed on another device. Review the current order and try again.');
  }
}

export function setPlaylistTracks(profileId: number, id: number, trackIds: unknown, now = Date.now(), expected?: unknown) {
  return onePlaylistAtATime(id, () => rewritePlaylist(profileId, id, trackIds, now, expected));
}

async function rewritePlaylist(profileId: number, id: number, trackIds: unknown, now: number, expected?: unknown) {
  const db = await musicDb();
  await ownPlaylist(db, profileId, id);
  if (expected !== undefined) {
    const current = await db.select<{ track_id: number }[]>('SELECT track_id FROM music_playlist_tracks WHERE playlist_id = $1 ORDER BY position', [id]);
    if (!Array.isArray(expected) || current.length !== expected.length || current.some((row, i) => row.track_id !== expected[i])) throw new PlaylistChanged();
  }
  const ids = await existingIds(db, cleanTrackIds(trackIds));
  // The new order is written after the old one before the old one goes, then moved into place: a
  // failure (or quitting) half-way leaves extra entries, never an emptied playlist.
  const [{ last }] = await db.select<{ last: number | null }[]>('SELECT MAX(position) AS last FROM music_playlist_tracks WHERE playlist_id = $1', [id]);
  const base = (last ?? -1) + 1;
  await writeEntries(db, id, ids, base);
  await db.execute('DELETE FROM music_playlist_tracks WHERE playlist_id = $1 AND position < $2', [id, base]);
  if (base) await db.execute('UPDATE music_playlist_tracks SET position = position - $2 WHERE playlist_id = $1', [id, base]);
  await db.execute('UPDATE music_playlists SET updated_at = $2 WHERE id = $1', [id, now]);
  return ids;
}

export function addToPlaylist(profileId: number, id: number, trackIds: unknown, now = Date.now()) {
  return onePlaylistAtATime(id, () => appendToPlaylist(profileId, id, trackIds, now));
}

/** Adds tracks from a retry, preserving the playlist and avoiding duplicate work after a restart. */
export function appendImportedTracks(profileId: number, id: number, trackIds: number[], now = Date.now()) {
  return onePlaylistAtATime(id, () => appendToPlaylist(profileId, id, trackIds, now, true));
}

async function appendToPlaylist(profileId: number, id: number, trackIds: unknown, now: number, skipExisting = false) {
  const db = await musicDb();
  await ownPlaylist(db, profileId, id);
  const [{ n, last }] = await db.select<{ n: number; last: number | null }[]>('SELECT COUNT(*) AS n, MAX(position) AS last FROM music_playlist_tracks WHERE playlist_id = $1', [id]);
  const requested = cleanTrackIds(trackIds);
  let ids = await existingIds(db, requested);
  // An import must not mark a missing track as offered when it disappeared
  // between the scan and this write.
  if (ids.length !== requested.length) throw new PlaylistChanged();
  if (skipExisting) {
    const existing = new Set((await db.select<{ track_id: number }[]>('SELECT track_id FROM music_playlist_tracks WHERE playlist_id = $1', [id])).map((row) => row.track_id));
    ids = [...new Set(ids)].filter((track) => !existing.has(track));
  }
  if (ids.length > PLAYLIST_TRACKS_MAX - n) throw new PlaylistFull();
  if (!ids.length) return ids;
  await writeEntries(db, id, ids, (last ?? -1) + 1);
  await db.execute('UPDATE music_playlists SET updated_at = $2 WHERE id = $1', [id, now]);
  return ids;
}

// ---------------------------------------------------------------------------
// Pins (Listen Now)
// ---------------------------------------------------------------------------

export const isPinKind = (kind: unknown): kind is MusicPinKind => kind === 'album' || kind === 'playlist';

/** This profile's pins in the order they were pinned, leaving out albums and playlists that are gone. */
export async function listPins(profileId: number): Promise<MusicPin[]> {
  const db = await musicDb();
  const rows = await db.select<{ kind: MusicPinKind; item_id: number }[]>(
    `SELECT kind, item_id FROM music_pins
     WHERE profile_id = $1 AND ((kind = 'album' AND item_id IN (SELECT album_id FROM music_tracks))
       OR (kind = 'playlist' AND item_id IN (SELECT id FROM music_playlists WHERE profile_id = $1)))
     ORDER BY pinned_at, rowid`,
    [profileId],
  );
  return rows.map((r) => ({ kind: r.kind, id: r.item_id }));
}

/**
 * Pins an album or one of this profile's playlists (at the end of the row; pinning again keeps its
 * place), or unpins it. False when there's no such album or playlist to pin.
 */
export async function setPinned(profileId: number, kind: MusicPinKind, id: number, value: boolean, now = Date.now()): Promise<boolean> {
  const db = await musicDb();
  if (!value) {
    await db.execute('DELETE FROM music_pins WHERE profile_id = $1 AND kind = $2 AND item_id = $3', [profileId, kind, id]);
    return true;
  }
  const exists =
    kind === 'album'
      ? await db.select<unknown[]>('SELECT 1 FROM music_tracks WHERE album_id = $1 LIMIT 1', [id])
      : await db.select<unknown[]>('SELECT 1 FROM music_playlists WHERE id = $1 AND profile_id = $2', [id, profileId]);
  if (!exists.length) return false;
  await db.execute('INSERT OR IGNORE INTO music_pins (profile_id, kind, item_id, pinned_at) SELECT $1, $2, $3, $4 WHERE EXISTS (SELECT 1 FROM profiles WHERE id = $1)', [profileId, kind, id, now]);
  return true;
}
