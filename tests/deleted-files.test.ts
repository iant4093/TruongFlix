import { beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { memoryDb } from './sqlite';

// Files deleted outside the app (File Explorer, Finder) leave the library; a folder that's missing,
// or isn't the folder it was, empties nothing; files that come back get back what they had.

let conn = memoryDb();
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(), convertFileSrc: (p: string) => p }));
vi.mock('@tauri-apps/plugin-sql', () => ({ default: { load: vi.fn(async () => conn) } }));
vi.mock('../src/music/actions', () => ({ loadMusicLibrary: vi.fn(async () => {}) }));
vi.mock('../src/services/enrich', () => ({ startBackgroundAnalysis: vi.fn() }));
vi.mock('../src/services/nas', () => ({ reconnectOfflineShares: vi.fn(async () => []), refreshShares: vi.fn(async () => {}), hasNetworkFolders: () => false }));
vi.mock('../src/services/imdb', () => ({ imdbSyncDue: vi.fn(async () => false), syncImdbRatings: vi.fn() }));

type MusicFile = import('../src/services/musicdb').MusicFile;
const song = (path: string, n: number): MusicFile => ({
  file_path: path,
  file_size: 1000 + n,
  mtime: 1,
  title: `Song ${n}`,
  artist: 'Luma',
  album_artist: 'Luma',
  album: 'Neon',
  genre: null,
  track_no: n,
  track_total: null,
  disc_no: null,
  disc_total: null,
  year: 2023,
  duration: 200,
  codec: 'mp3',
  sample_rate: 44100,
  bit_depth: null,
  bitrate: 320000,
  channels: 2,
  cover: null,
  lyrics: null,
  lyrics_source: null,
  error: null,
});

/** The disk as the Rust side sees it. */
const disk = {
  /** Folders that are there (check_paths), and which folder each one is (folder_ids). */
  folders: new Map<string, { id: string; home?: boolean }>(),
  songs: new Map<string, MusicFile>(),
  videos: new Map<string, { file_path: string; filename: string; parent_folder_name: string; grandparent_folder_name: string; file_size: number; mtime: number }>(),
  fingerprints: new Map<string, string>(),
  recordings: new Map<string, string>(),
  unreadable: new Set<string>(),
};

function fakeRust() {
  vi.mocked(invoke).mockImplementation((async (cmd: string, args: Record<string, unknown> = {}) => {
    const paths = (args.paths as string[]) ?? [];
    const under = (p: string, root: string) => p.replace(/\\/g, '/').toLowerCase().startsWith(`${root.replace(/\\/g, '/').toLowerCase()}/`);
    switch (cmd) {
      case 'check_paths':
        return paths.map((p) => disk.folders.has(p) || disk.songs.has(p) || disk.videos.has(p));
      case 'folder_ids':
        return paths.map((p) => (disk.folders.has(p) ? { id: disk.folders.get(p)!.id, home: !!disk.folders.get(p)!.home } : { id: null, home: false }));
      case 'music_scan': {
        const known = args.known as Record<string, [number, number]>;
        const here = [...disk.songs.values()].filter((f) => paths.some((r) => under(f.file_path, r)));
        return { seen: here.map((f) => f.file_path), changed: here.filter((f) => args.force || known[f.file_path]?.[0] !== f.mtime || known[f.file_path]?.[1] !== f.file_size), unreadable: [] };
      }
      case 'scan_media_folders':
        return { files: [...disk.videos.values()].filter((f) => paths.some((r) => under(f.file_path, r))), unreadable: [] };
      case 'completed_file_stats':
        return paths.map((path) => {
          const file = disk.videos.get(path);
          return file ? [file.file_size, file.mtime] : null;
        });
      case 'subtitle_download_hashes':
        return paths.map(path => disk.fingerprints.get(path) ?? null);
      case 'scan_file_identities':
        return paths.map((path) => {
          const track = disk.songs.get(path);
          const video = disk.videos.get(path);
          const file = track ?? video;
          return file ? {
            identity: path,
            recording: track && !disk.unreadable.has(path) ? (disk.recordings.get(path) ?? track.title) : null,
            fingerprint: disk.unreadable.has(path) ? null : disk.fingerprints.get(path) ?? `${track?.title ?? video?.filename}|${file.file_size}`,
            size: file.file_size,
            mtime: file.mtime,
          } : null;
        });
      default:
        return null;
    }
  }) as never);
}

beforeEach(async () => {
  conn = memoryDb([1, 2]);
  vi.resetModules();
  disk.folders.clear();
  disk.songs.clear();
  disk.videos.clear();
  disk.fingerprints.clear();
  disk.recordings.clear();
  disk.unreadable.clear();
  fakeRust();
});

describe('which folders may be emptied', () => {
  it('only a folder that is still the folder its files were in', async () => {
    const { heldRoots } = await import('../src/services/libraryRoots');
    const had = () => 30;
    const all = () => 30;
    const some = () => 3;
    const ids = (id: string | null, home = false) => new Map([['D:\\Music', { id, home }]]);
    const was = new Map([['d:/music', 'disk1-folder7']]);
    // Every file deleted from the same folder: emptied.
    expect(heldRoots(['D:\\Music'], had, all, ids('disk1-folder7'), was)).toEqual([]);
    // Another folder at its path (an empty mount point, another disk on D:): held, however few.
    expect(heldRoots(['D:\\Music'], had, all, ids('disk2-folder1'), was)).toEqual(['D:\\Music']);
    expect(heldRoots(['D:\\Music'], () => 2, () => 2, ids('disk2-folder1'), was)).toEqual(['D:\\Music']);
    // Not all of them gone: nothing to hold.
    expect(heldRoots(['D:\\Music'], had, some, ids('disk2-folder1'), was)).toEqual([]);
    // Never seen before: on the system disk it can't be another disk; elsewhere many are held.
    expect(heldRoots(['D:\\Music'], had, all, ids('disk1-folder7', true), new Map())).toEqual([]);
    expect(heldRoots(['D:\\Music'], had, all, ids('disk3-folder2'), new Map())).toEqual(['D:\\Music']);
    expect(heldRoots(['D:\\Music'], () => 5, () => 5, ids(null), new Map())).toEqual([]);
    // A full rescan the user asked for empties it anyway.
    expect(heldRoots(['D:\\Music'], had, all, ids('disk2-folder1'), was, true)).toEqual([]);
  });

  it('keeps holding a folder while the items it held are all still missing', async () => {
    const { heldRoots } = await import('../src/services/libraryRoots');
    const ids = (id: string) => new Map([['D:\\Music', { id, home: false }]]);
    const was = new Map([['d:/music', 'disk1-folder7']]);
    const heldBefore = new Map([['d:/music', 30]]);
    // The other disk's 10 songs joined the library meanwhile: the 30 are still all missing.
    expect(heldRoots(['D:\\Music'], () => 40, () => 30, ids('disk2-folder1'), was, false, heldBefore)).toEqual(['D:\\Music']);
    // Some came back: the library's folder again, what's still missing goes.
    expect(heldRoots(['D:\\Music'], () => 40, () => 12, ids('disk2-folder1'), was, false, heldBefore)).toEqual([]);
    // The old disk is back.
    expect(heldRoots(['D:\\Music'], () => 40, () => 10, ids('disk1-folder7'), was, false, heldBefore)).toEqual([]);
  });

  it('never drops songs of a folder that is offline', async () => {
    const { goneMusicPaths } = await import('../src/services/music');
    const album = Array.from({ length: 30 }, (_, i) => `E:\\Music\\${i}.mp3`);
    expect(goneMusicPaths(album, new Set(), ['E:\\Music'], ['E:\\Music'])).toEqual([]);
    // The same folder as before, with every song deleted: all go.
    const ids = new Map([['E:\\Music', { id: 'v1-f1', home: false }]]);
    expect(goneMusicPaths(album, new Set(), ['E:\\Music'], [], [], false, ids, new Map([['e:/music', 'v1-f1']]))).toEqual(album);
    expect(goneMusicPaths(album, new Set(), ['E:\\Music'], [], [], false, ids, new Map([['e:/music', 'v9-f9']]))).toEqual([]);
  });
});

describe('music', () => {
  const ROOT = 'D:\\Music';
  const paths = Array.from({ length: 25 }, (_, i) => `${ROOT}\\Luma\\Neon\\${String(i + 1).padStart(2, '0')} Song.mp3`);

  async function setup() {
    const { useLibraryStore } = await import('../src/store/useLibraryStore');
    useLibraryStore.setState((s) => ({ settings: { ...s.settings, music_directories: [ROOT], media_directories: [] }, activeProfile: { id: 1 } as never }));
    const music = await import('../src/services/music');
    const mdb = await import('../src/services/musicdb');
    disk.folders.set(ROOT, { id: 'vol1-f42' });
    paths.forEach((p, i) => disk.songs.set(p, song(p, i + 1)));
    await music.runMusicScan({ quiet: true });
    const lib = await mdb.loadMusic(1);
    expect(lib.tracks).toHaveLength(25);
    const id = (n: number) => lib.tracks.find((t) => t.title === `Song ${n}`)!.id;
    const pl = await mdb.createPlaylist(1, 'Mix', [id(1), id(2), id(3)]);
    await mdb.setFavourite(1, id(2), true);
    await mdb.recordPlay(1, id(3), 1000);
    return { music, mdb, pl, useLibraryStore };
  }

  it('drops songs deleted from a folder that is there, and keeps their playlists', async () => {
    const { music, mdb, pl } = await setup();
    // One song deleted.
    disk.songs.delete(paths[0]);
    await music.runMusicScan({ quiet: true });
    let lib = await mdb.loadMusic(1);
    expect(lib.tracks).toHaveLength(24);
    expect(lib.playlists.find((p) => p.id === pl.id)!.trackIds).toHaveLength(2);
    // Every song deleted, folder still there (and the same folder): all go, albums and artists too.
    disk.songs.clear();
    await music.runMusicScan({ quiet: true });
    lib = await mdb.loadMusic(1);
    expect(lib.tracks).toEqual([]);
    expect(lib.albums).toEqual([]);
    expect(lib.artists).toEqual([]);
    // The playlist stays, empty.
    expect(lib.playlists.find((p) => p.id === pl.id)).toMatchObject({ name: 'Mix', trackIds: [] });
  });

  it('removes nothing when the folder is missing or is another folder', async () => {
    const { music, mdb } = await setup();
    // An unplugged drive, an offline share: the folder isn't there.
    disk.folders.delete(ROOT);
    await music.runMusicScan({ quiet: true });
    expect((await mdb.loadMusic(1)).tracks).toHaveLength(25);
    // An empty mount point, or another disk on D:, at the same path.
    disk.folders.set(ROOT, { id: 'vol2-f1' });
    disk.songs.clear();
    await music.runMusicScan({ quiet: true });
    expect((await mdb.loadMusic(1)).tracks).toHaveLength(25);
  });

  it('keeps the songs of a swapped disk scan after scan, and its songs join them', async () => {
    const { music, mdb } = await setup();
    // Another disk on D:, with songs of its own in the music folder.
    disk.folders.set(ROOT, { id: 'vol2-f1' });
    disk.songs.clear();
    const other = Array.from({ length: 3 }, (_, i) => `${ROOT}\\Other\\Album\\${i + 1}.mp3`);
    other.forEach((p, i) => disk.songs.set(p, { ...song(p, 100 + i), artist: 'Other', album_artist: 'Other', album: 'Album' }));
    for (let scan = 0; scan < 3; scan++) {
      await music.runMusicScan({ quiet: true });
      expect((await mdb.loadMusic(1)).tracks).toHaveLength(28);
    }
    // The library's disk is back: its songs are all there; the other disk's are gone with it.
    disk.folders.set(ROOT, { id: 'vol1-f42' });
    disk.songs.clear();
    paths.forEach((p, i) => disk.songs.set(p, song(p, i + 1)));
    await music.runMusicScan({ quiet: true });
    expect((await mdb.loadMusic(1)).tracks).toHaveLength(25);
  });

  it('gives songs that come back their playlist places, favourites and plays', async () => {
    const { music, mdb, pl } = await setup();
    const before = await mdb.loadMusic(1);
    disk.songs.clear();
    await music.runMusicScan({ quiet: true });
    expect((await mdb.loadMusic(1)).tracks).toEqual([]);
    // Put back (copied back, or downloaded again to the same place).
    paths.forEach((p, i) => disk.songs.set(p, song(p, i + 1)));
    await music.runMusicScan({ quiet: true });
    const lib = await mdb.loadMusic(1);
    expect(lib.tracks).toHaveLength(25);
    const t = (n: number) => lib.tracks.find((x) => x.title === `Song ${n}`)!;
    expect(lib.playlists.find((p) => p.id === pl.id)!.trackIds).toEqual([t(1).id, t(2).id, t(3).id]);
    expect(t(2).favourite).toBe(true);
    expect(t(3).plays).toBe(1);
    expect(lib.albums).toHaveLength(1);
    expect(before.tracks.length).toBe(25);
    // Nothing left waiting to come back.
    expect(await conn.select<{ n: number }[]>('SELECT COUNT(*) AS n FROM music_missing')).toEqual([{ n: 0 }]);
  });

  it('recovers a favourite on the next scan if the returning song was already indexed', async () => {
    const { music, mdb, pl } = await setup();
    disk.songs.delete(paths[1]);
    await music.runMusicScan({ quiet: true });
    await conn.execute("CREATE TRIGGER interrupt_music_recovery BEFORE INSERT ON music_favourites BEGIN SELECT RAISE(ABORT, 'Interrupted scan'); END");
    disk.songs.set(paths[1], song(paths[1], 2));
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    await music.runMusicScan({ quiet: true });
    log.mockRestore();
    const findSong = (tracks: Awaited<ReturnType<typeof mdb.loadMusic>>['tracks']) => tracks.find((t) => t.title === 'Song 2');
    expect(findSong((await mdb.loadMusic(1)).tracks)?.favourite).toBe(false);

    await conn.execute('DROP TRIGGER interrupt_music_recovery');
    await music.runMusicScan({ quiet: true });
    const restored = await mdb.loadMusic(1);
    const track = findSong(restored.tracks);
    expect(track?.favourite).toBe(true);
    expect(restored.playlists.find((p) => p.id === pl.id)?.trackIds[1]).toBe(track?.id);
    expect(await conn.select('SELECT file_path FROM music_missing')).toEqual([]);
  });

  it('preserves a retagged recording across profiles but separates a replacement with identical tags', async () => {
    const { music, mdb, pl } = await setup();
    const path = paths[1];
    const id = pl.trackIds[1];
    await mdb.recordPlay(1, id, 1000);
    await mdb.setFavourite(2, id, true);
    const original = disk.songs.get(path)!;
    disk.fingerprints.set(path, 'new art and genre');
    disk.songs.set(path, { ...original, mtime: 2, file_size: original.file_size + 1000, genre: 'Folk' });
    await music.runMusicScan({ quiet: true });
    const lib = await mdb.loadMusic(1);
    expect(lib.tracks.find(t => t.id === id)).toMatchObject({ genre: 'Folk', favourite: true, plays: 1 });
    expect(lib.playlists.find(p => p.id === pl.id)?.trackIds).toEqual(pl.trackIds);
    expect((await mdb.loadMusic(2)).tracks.find(t => t.id === id)?.favourite).toBe(true);
    disk.fingerprints.set(path, 'different file, same tags');
    disk.recordings.set(path, 'different recording');
    await music.runMusicScan({ quiet: true, changedPaths: [path] });
    const replacement = (await mdb.loadMusic(1)).tracks.find(t => t.title === 'Song 2')!;
    expect(replacement.id).not.toBe(id);
    expect(replacement).toMatchObject({ favourite: false, plays: 0 });
    expect((await mdb.loadMusic(2)).tracks.find(t => t.id === replacement.id)?.favourite).toBe(false);
  });

  it.each(['mtime', 'size', 'watcher', 'force'])('separates in-place song replacements on a %s change and recovers the original', async (mode) => {
    const { music, mdb, pl } = await setup();
    const original = song(paths[1], 2);
    const first = (await mdb.loadMusic(1)).tracks.find(t => t.title === 'Song 2')!;
    await mdb.recordPlay(1, first.id, 1234);
    disk.songs.set(paths[1], { ...original, title: 'Replacement', mtime: mode === 'mtime' ? 2 : 1,
      file_size: original.file_size + (mode === 'size' ? 5 : 0) });
    await music.runMusicScan({ quiet: true, force: mode === 'force', changedPaths: mode === 'watcher' ? [paths[1]] : undefined });
    const lib = await mdb.loadMusic(1);
    const replacement = lib.tracks.find(t => t.title === 'Replacement')!;
    expect(replacement.id).not.toBe(first.id);
    expect(replacement).toMatchObject({ favourite: false, plays: 0 });
    expect(lib.playlists.find(p => p.id === pl.id)?.trackIds).not.toContain(replacement.id);
    disk.songs.set(paths[1], original);
    await music.runMusicScan({ quiet: true, force: true });
    const restored = await mdb.loadMusic(1);
    const back = restored.tracks.find(t => t.title === 'Song 2')!;
    expect(back).toMatchObject({ favourite: true, plays: 1 });
    expect(restored.playlists.find(p => p.id === pl.id)?.trackIds[1]).toBe(back.id);
  });

  it('retries an unreadable changed song without destroying its previous checkpoint', async () => {
    const { music, mdb } = await setup();
    disk.songs.set(paths[1], { ...song(paths[1], 2), title: 'Replacement', mtime: 3 });
    disk.unreadable.add(paths[1]);
    await music.runMusicScan({ quiet: true });
    expect((await mdb.loadMusic(1)).tracks.find(t => t.title === 'Song 2')?.favourite).toBe(true);
    disk.unreadable.clear();
    await music.runMusicScan({ quiet: true });
    expect((await mdb.loadMusic(1)).tracks.find(t => t.title === 'Replacement')?.favourite).toBe(false);
  });

  it('indexes a different song at the old path without replaying the missing song’s history', async () => {
    const { music, mdb, pl } = await setup();
    disk.songs.delete(paths[1]);
    await music.runMusicScan({ quiet: true });
    disk.songs.set(paths[1], { ...song(paths[1], 2), title: 'Different Song' });
    await music.runMusicScan({ quiet: true });
    const library = await mdb.loadMusic(1);
    const replacement = library.tracks.find((track) => track.title === 'Different Song');
    expect(replacement?.favourite).toBe(false);
    expect(library.playlists.find((playlist) => playlist.id === pl.id)?.trackIds).not.toContain(replacement?.id);
    expect(await conn.select('SELECT restore_path FROM music_missing')).toEqual([{ restore_path: null }]);
  });

  it('recovers a returning song after a temporary read failure', async () => {
    const { music, mdb } = await setup();
    disk.songs.delete(paths[1]);
    await music.runMusicScan({ quiet: true });
    disk.songs.set(paths[1], song(paths[1], 2));
    disk.unreadable.add(paths[1]);
    await music.runMusicScan({ quiet: true });
    expect((await mdb.loadMusic(1)).tracks.some((track) => track.title === 'Song 2')).toBe(false);
    disk.unreadable.clear();
    await music.runMusicScan({ quiet: true });
    expect((await mdb.loadMusic(1)).tracks.find((track) => track.title === 'Song 2')?.favourite).toBe(true);
  });

  it('puts a song back at the end of a playlist that changed meanwhile, and not into a deleted one', async () => {
    const { music, mdb, pl } = await setup();
    const other = await mdb.createPlaylist(1, 'Other', [(await mdb.loadMusic(1)).tracks.find((t) => t.title === 'Song 1')!.id]);
    disk.songs.delete(paths[0]);
    await music.runMusicScan({ quiet: true });
    const lib = await mdb.loadMusic(1);
    const s5 = lib.tracks.find((t) => t.title === 'Song 5')!.id;
    // Reordered meanwhile: Song 1's place is taken.
    await mdb.setPlaylistTracks(1, pl.id, [s5, ...lib.playlists.find((p) => p.id === pl.id)!.trackIds]);
    await mdb.deletePlaylist(1, other.id);
    disk.songs.set(paths[0], song(paths[0], 1));
    await music.runMusicScan({ quiet: true });
    const after = await mdb.loadMusic(1);
    const s1 = after.tracks.find((t) => t.title === 'Song 1')!.id;
    expect(after.playlists.find((p) => p.id === pl.id)!.trackIds.at(-1)).toBe(s1);
    expect(after.playlists.find((p) => p.id === other.id)).toBeUndefined();
  });

  it('an import does not count a deleted song as owned', async () => {
    const { music, mdb, useLibraryStore } = await setup();
    const { ownedSong } = await import('../src/services/playlistImport');
    const tracks = (await mdb.loadMusic(1)).tracks;
    const want = { title: 'Song 4', artists: ['Luma'] };
    expect((await ownedSong(want, null, tracks))?.title).toBe('Song 4');
    // Deleted in File Explorer; the library (in memory) still lists it.
    disk.songs.delete(paths[3]);
    expect(await music.songFileGone(tracks.find((t) => t.title === 'Song 4')!.id)).toBe(true);
    expect(await ownedSong(want, null, tracks)).toBeNull();
    // A song in a folder that's offline is still owned.
    disk.folders.delete(ROOT);
    expect((await ownedSong({ title: 'Song 6', artists: ['Luma'] }, null, tracks))?.title).toBe('Song 6');
    expect(useLibraryStore.getState().settings.music_directories).toEqual([ROOT]);
  });
});

describe('movies and TV', () => {
  it('keeps unmatched shows from older libraries without merging different titles', async () => {
    const db = await import('../src/services/db');
    const { syntheticSeriesId } = await import('../src/services/parser');
    const connection = await db.getDb();
    await connection.execute("INSERT INTO tv_series (tmdb_id, title) VALUES (-1, '三体')");
    const save = (title: string) => db.upsertSeries({
      title, tmdb_id: syntheticSeriesId(title), year: null, overview: null, vote_average: null,
      genres: [], cast_crew: [], poster_path: null, backdrop_path: null, logo_path: null,
      number_of_seasons: 1, imdb_id: null,
    }, null);
    expect(await save('三体')).toBe(1);
    expect(await save('鬼滅の刃')).not.toBe(1);
    expect(await save('三体')).toBe(1);
  });

  const ROOT = 'D:\\Videos';
  const moviePath = `${ROOT}\\Inception (2010)\\Inception.mkv`;
  const episodePaths = [1, 2].map((n) => `${ROOT}\\Severance\\Season 1\\Severance S01E0${n}.mkv`);
  const extras = Array.from({ length: 25 }, (_, i) => `${ROOT}\\Shorts\\Short ${i}.mkv`);

  const video = (file_path: string, size = 5_000_000) => {
    const parts = file_path.split('\\');
    return { file_path, filename: parts.at(-1)!, parent_folder_name: parts.at(-2)!, grandparent_folder_name: parts.at(-3)!, file_size: size, mtime: 7 };
  };

  async function setup() {
    const db = await import('../src/services/db');
    const conn_ = await db.getDb();
    await conn_.execute("INSERT INTO movies (tmdb_id, file_path, raw_filename, file_mtime, file_size, title) VALUES (27205, $1, 'Inception.mkv', 7, 5000000, 'Inception')", [moviePath]);
    await conn_.execute("INSERT INTO tv_series (tmdb_id, title) VALUES (95396, 'Severance')");
    for (const [i, p] of episodePaths.entries()) {
      await conn_.execute(
        "INSERT INTO episodes (series_id, file_path, raw_filename, file_mtime, file_size, season_number, episode_number, title) VALUES (1, $1, $2, 7, 5000000, 1, $3, $4)",
        [p, p.split('\\').at(-1), i + 1, `Episode ${i + 1}`],
      );
    }
    for (const [i, p] of extras.entries()) {
      await conn_.execute("INSERT INTO movies (tmdb_id, file_path, raw_filename, file_mtime, file_size, title) VALUES ($1, $2, 'x.mkv', 7, $3, 'Short')", [1000 + i, p, 1000 + i]);
    }
    // Watched Inception, half way through episode 1, the show on My List.
    await conn_.execute("INSERT INTO profile_state (profile_id, media_type, media_id, progress_seconds, duration_seconds, watched) VALUES (1, 'movie', 1, 8800, 8880, 1)");
    await conn_.execute("INSERT INTO profile_state (profile_id, media_type, media_id, progress_seconds, duration_seconds) VALUES (1, 'episode', 1, 1500, 3000)");
    await conn_.execute("INSERT INTO profile_state (profile_id, media_type, media_id, my_list) VALUES (1, 'tv', 1, 1)");
    disk.folders.set(ROOT, { id: 'vol1-f9' });
    for (const p of [moviePath, ...episodePaths, ...extras]) disk.videos.set(p, video(p, p.includes('Short') ? 1000 + extras.indexOf(p) : 5_000_000));

    const { useLibraryStore } = await import('../src/store/useLibraryStore');
    useLibraryStore.setState((s) => ({
      settings: { ...s.settings, tmdb_api_key: 'key', media_directories: [ROOT], music_directories: [], organize_loose_files: false, imdb_enabled: false },
      reload: vi.fn(async () => {}),
    }));
    const scanner = await import('../src/services/scanner');
    // A first scan with everything there notes which folder D:\Videos is.
    await scanner.runScan({ quiet: true });
    const rows = async () => ({
      movies: (await conn_.select<{ id: number; file_path: string }[]>('SELECT id, file_path FROM movies ORDER BY id')).map((r) => r.file_path),
      episodes: (await conn_.select<{ file_path: string }[]>('SELECT file_path FROM episodes ORDER BY id')).map((r) => r.file_path),
      series: await conn_.select<{ title: string }[]>('SELECT title FROM tv_series'),
    });
    expect((await rows()).movies).toHaveLength(26);
    return { scanner, rows, conn_ };
  }

  it('restores deletion rights only for the original subtitle download', async () => {
    const { scanner, conn_ } = await setup();
    const db = await import('../src/services/db');
    const { removeSubtitle } = await import('../src/services/subtitles');
    for (const name of ['untouched', 'changed', 'missing', 'legacy']) {
      await db.addSubtitle('movie', 1, {
        file_path: name + '.srt', language: 'en', source: 'opensubtitles',
        release_name: name, hash_match: true, opensubtitles_file_id: 3,
        download_hash: name === 'legacy' ? null : 'original',
      });
    }
    disk.videos.delete(moviePath);
    await scanner.runScan({ quiet: true });
    disk.fingerprints.set('untouched.srt', 'original');
    disk.fingerprints.set('changed.srt', 'my own file');
    disk.videos.set(moviePath, video(moviePath));
    await scanner.runScan({ quiet: true });
    const [{ id }] = await conn_.select<{id:number}[]>('SELECT id FROM movies WHERE file_path=$1', [moviePath]);
    const subtitles = await db.listSubtitles('movie', id);
    expect(subtitles.map(s => [s.file_path, s.source]).sort()).toEqual([
      ['legacy.srt', 'local'], ['untouched.srt', 'opensubtitles'],
    ]);
    vi.mocked(invoke).mockClear();
    for (const sub of subtitles) await removeSubtitle(sub);
    expect(vi.mocked(invoke).mock.calls.filter(([command]) => command === 'delete_subtitle_file'))
      .toEqual([['delete_subtitle_file', { path: 'untouched.srt', downloadHash: 'original' }]]);
  });

  it('hides restored partial titles and recovers their progress on the first complete scan', async () => {
    const { scanner, conn_ } = await setup();
    const db = await import('../src/services/db');
    await conn_.execute('UPDATE movies SET awaiting_download = 1 WHERE file_path = $1', [moviePath]);
    await conn_.execute('UPDATE episodes SET awaiting_download = 1');
    const pending = await db.loadLibrary(1);
    expect(pending.movies.some((movie) => movie.file_path === moviePath)).toBe(false);
    expect(pending.episodes).toHaveLength(0);
    expect(pending.series).toHaveLength(0);
    await scanner.runScan({ quiet: true });
    const ready = await db.loadLibrary(1);
    expect(ready.movies.find((movie) => movie.file_path === moviePath)?.watched).toBe(1);
    expect(ready.episodes).toHaveLength(2);
  });

  it('drops deleted movies and episodes, then an empty show', async () => {
    const { scanner, rows } = await setup();
    disk.videos.delete(moviePath);
    disk.videos.delete(episodePaths[0]);
    await scanner.runScan({ quiet: true });
    let now = await rows();
    expect(now.movies).not.toContain(moviePath);
    expect(now.episodes).toEqual([episodePaths[1]]);
    disk.videos.delete(episodePaths[1]);
    await scanner.runScan({ quiet: true });
    now = await rows();
    expect(now.episodes).toEqual([]);
    expect(now.series).toEqual([]);
    // Everything deleted from the same folder: it all goes.
    disk.videos.clear();
    await scanner.runScan({ quiet: true });
    expect((await rows()).movies).toEqual([]);
  });

  it('removes nothing when the folder is missing or is another folder', async () => {
    const { scanner, rows } = await setup();
    disk.folders.delete(ROOT);
    await scanner.runScan({ quiet: true });
    expect((await rows()).movies).toHaveLength(26);
    disk.folders.set(ROOT, { id: 'vol5-f1' });
    disk.videos.clear();
    await scanner.runScan({ quiet: true });
    expect((await rows()).movies).toHaveLength(26);
    expect((await rows()).episodes).toHaveLength(2);
  });

  it('keeps the titles of a swapped disk on the scans after the first', async () => {
    const { scanner, rows } = await setup();
    // Another disk on D:, with a video of its own in the folder.
    disk.folders.set(ROOT, { id: 'vol5-f1' });
    disk.videos.clear();
    const stranger = `${ROOT}\\Stranger (2001)\\Stranger.mkv`;
    disk.videos.set(stranger, video(stranger, 42));
    for (let scan = 0; scan < 3; scan++) {
      await scanner.runScan({ quiet: true });
      expect((await rows()).movies).toContain(moviePath);
      expect((await rows()).episodes).toHaveLength(2);
    }
  });

  it('relinks an episode in the current queues, manual collections and covers exactly once', async () => {
    const { conn_, scanner } = await setup();
    await conn_.execute(`INSERT INTO profile_sync VALUES
      (1,'old','old','{"speed":1.25,"queue":["movie-1","episode-1","episode-2"]}'),
      (2,'saved','saved','{"queue":["episode-2"]}')`);
    await conn_.execute(`INSERT INTO user_collections (profile_id, shared, data) VALUES
      (1,1,'{"name":"episode-1","members":["episode-2","episode-1"],"cover":"episode-1"}'),
      (2,0,'{"name":"Retained","members":["episode-2"]}')`);
    disk.videos.delete(episodePaths[0]);
    await scanner.runScan({ quiet: true });
    disk.videos.set(episodePaths[0], video(episodePaths[0]));
    await scanner.runScan({ quiet: true });
    const [{ id }] = await conn_.select<{id:number}[]>('SELECT id FROM episodes WHERE file_path=$1', [episodePaths[0]]);
    expect(id).not.toBe(1);
    const key = 'episode-' + id;
    const [owner, other] = await conn_.select<{data:string;revision:string;queue_revision:string}[]>('SELECT * FROM profile_sync ORDER BY profile_id');
    expect(owner.revision).not.toBe('old');
    expect(owner.queue_revision).not.toBe('old');
    expect(JSON.parse(owner.data)).toEqual({ speed: 1.25, queue: ['movie-1', key, 'episode-2'] });
    expect(other.revision).toBe('saved');
    const [list, untouched] = await conn_.select<{data:string;version:number}[]>('SELECT * FROM user_collections ORDER BY id');
    expect(list.version).toBe(2);
    expect(JSON.parse(list.data)).toEqual({ name: 'episode-1', members: ['episode-2', key], cover: key });
    expect(untouched.version).toBe(1);
    expect(invoke).toHaveBeenCalledWith('library_collections_changed');
    expect(await conn_.select("SELECT progress_seconds FROM profile_state WHERE media_type='episode' AND media_id=$1", [id]))
      .toEqual([{ progress_seconds: 1500 }]);
  });

  it('an episode that comes back leaves what the profile did with its show since', async () => {
    const { scanner, conn_ } = await setup();
    await conn_.execute("UPDATE profile_state SET last_watched_at = '2026-01-01 10:00:00' WHERE media_type = 'tv'");
    disk.videos.delete(episodePaths[0]);
    await scanner.runScan({ quiet: true });
    // Meanwhile the show was taken off My List and its other episode watched.
    await conn_.execute("UPDATE profile_state SET my_list = 0, last_watched_at = '2026-03-01 10:00:00' WHERE media_type = 'tv'");
    disk.videos.set(episodePaths[0], video(episodePaths[0]));
    await scanner.runScan({ quiet: true });
    const show = await conn_.select<{ my_list: number; last_watched_at: string }[]>("SELECT my_list, last_watched_at FROM profile_state WHERE media_type = 'tv'");
    expect(show).toEqual([{ my_list: 0, last_watched_at: '2026-03-01 10:00:00' }]);
    // The episode's own progress is back.
    const ep = await conn_.select<{ progress_seconds: number }[]>(
      "SELECT progress_seconds FROM profile_state WHERE media_type = 'episode' AND media_id = (SELECT id FROM episodes WHERE file_path = $1)",
      [episodePaths[0]],
    );
    expect(ep).toEqual([{ progress_seconds: 1500 }]);
  });

  it('a download in progress in the folder does not lift the hold', async () => {
    const { scanner, rows, conn_ } = await setup();
    const partial = `${ROOT}\\Arrival (2016)\\Arrival.mkv`;
    await conn_.execute("INSERT INTO movies (tmdb_id, file_path, raw_filename, file_mtime, file_size, title) VALUES (329865, $1, 'Arrival.mkv', 7, 1, 'Arrival')", [partial]);
    await conn_.execute("INSERT INTO torrents (info_hash, name, source, mode, save_path, file_paths) VALUES ('abc', 'Arrival', 'magnet:', 'download', $1, $2)", [ROOT, JSON.stringify([partial])]);
    disk.folders.set(ROOT, { id: 'vol5-f1' });
    disk.videos.clear();
    await scanner.runScan({ quiet: true });
    expect((await rows()).movies).toHaveLength(27);
    expect((await rows()).episodes).toHaveLength(2);
  });

  it.each([false, true])('retries a renamed folder after an outage unless manually fixed (manual=%s)', async (manual) => {
    const { scanner, conn_ } = await setup();
    const db = await import('../src/services/db');
    const tmdb = await import('../src/services/tmdb');
    const metadata = {
      tmdb_id: 99, title: 'Corrected', year: 2010, original_title: null, tagline: null, overview: null, runtime: null,
      vote_average: null, genres: [], cast_crew: [], poster_path: null, backdrop_path: null, logo_path: null, imdb_id: null,
    };
    const lookup = vi.spyOn(tmdb, 'findMovie').mockRejectedValueOnce(new tmdb.TmdbError('Offline', null, true)).mockResolvedValue(99);
    const details = vi.spyOn(tmdb, 'getMovieDetails').mockResolvedValue(metadata);
    try {
      const moved = moviePath.replace('Inception (2010)', 'Corrected (2010)');
      disk.videos.delete(moviePath);
      disk.videos.set(moved, video(moved));
      await scanner.runScan({ quiet: true });
      expect((await db.getFileIndex()).get(moved)).toMatchObject({ id: 1, pendingMatch: true });
      // Scheduled refresh of the old metadata must not consume the pending lookup.
      await db.updateMovieMetadata(1, manual ? metadata : { ...metadata, tmdb_id: 27205 }, manual);
      await scanner.runScan({ quiet: true });
      await scanner.runScan({ quiet: true });
      expect(lookup).toHaveBeenCalledTimes(manual ? 1 : 2);
      expect(details).toHaveBeenCalledTimes(manual ? 0 : 1);
      expect(await conn_.select('SELECT id, tmdb_id, pending_match FROM movies WHERE file_path=$1', [moved]))
        .toEqual([{ id: 1, tmdb_id: 99, pending_match: 0 }]);
      expect(await conn_.select("SELECT watched FROM profile_state WHERE media_type='movie' AND media_id=1")).toEqual([{ watched: 1 }]);
    } finally {
      lookup.mockRestore();
      details.mockRestore();
    }
  });

  it.each(['active', 'previously completed'])('keeps the match and history of a %s torrent after its last pieces arrive', async (stage) => {
    const { scanner, conn_ } = await setup();
    const db = await import('../src/services/db');
    const tmdb = await import('../src/services/tmdb');
    const details = vi.spyOn(tmdb, 'getMovieDetails').mockImplementation(async (id) => ({
      tmdb_id: id, title: 'Inception', year: 2010, original_title: null, tagline: null, overview: null, runtime: null,
      vote_average: null, genres: [], cast_crew: [], poster_path: null, backdrop_path: null, logo_path: null, imdb_id: null,
    }));
    const match = vi.spyOn(tmdb, 'findMovie').mockResolvedValue(null);
    try {
      await conn_.execute("INSERT INTO torrents (info_hash, name, source, mode, save_path, file_paths, movie_id) VALUES ('abc', 'Inception', 'magnet:', 'download', $1, $2, 1)", [ROOT, JSON.stringify([moviePath])]);
      const completed = new Date(10000).toISOString();
      if (stage === 'active') {
        disk.fingerprints.set(moviePath, 'partial');
        disk.videos.set(moviePath, { ...video(moviePath), mtime: 8 });
        await scanner.runScan({ quiet: true });
        expect(details).not.toHaveBeenCalled();
        expect(await conn_.select('SELECT mtime FROM local_file_identity WHERE path = $1', [moviePath])).toEqual([{ mtime: 7 }]);
        disk.videos.set(moviePath, { ...video(moviePath), mtime: 9 });
        await db.updateTorrentRecord('abc', { completed_at: completed });
        expect(await conn_.select('SELECT file_mtime FROM movies WHERE id = 1')).toEqual([{ file_mtime: 9 }]);
        expect(await conn_.select('SELECT mtime FROM local_file_identity WHERE path = $1', [moviePath])).toEqual([]);
      } else {
        await conn_.execute('UPDATE torrents SET completed_at = $1', [completed]);
      }
      disk.fingerprints.set(moviePath, 'finished');
      disk.videos.set(moviePath, { ...video(moviePath), mtime: 9 });
      await scanner.runScan({ quiet: true });
      expect(await conn_.select('SELECT id, tmdb_id, file_mtime FROM movies WHERE file_path = $1', [moviePath])).toEqual([{ id: 1, tmdb_id: 27205, file_mtime: 9 }]);
      expect(await conn_.select("SELECT progress_seconds FROM profile_state WHERE media_type = 'movie'")).toEqual([{ progress_seconds: 8800 }]);
      expect(match).not.toHaveBeenCalled();
      disk.fingerprints.set(moviePath, 'unrelated');
      disk.videos.set(moviePath, { ...video(moviePath), mtime: 11 });
      await scanner.runScan({ quiet: true });
      expect(match).toHaveBeenCalled();
      expect(await conn_.select("SELECT * FROM profile_state WHERE media_type = 'movie'")).toEqual([]);
    } finally {
      details.mockRestore();
      match.mockRestore();
    }
  });

  it('puts back files that come back as they were: match, progress and My List', async () => {
    const { scanner, rows, conn_ } = await setup();
    disk.videos.delete(moviePath);
    for (const p of episodePaths) disk.videos.delete(p);
    await scanner.runScan({ quiet: true });
    expect((await rows()).series).toEqual([]);
    expect(await conn_.select("SELECT * FROM profile_state WHERE media_type IN ('movie', 'tv') AND my_list + watched > 0")).toEqual([]);
    // Back: the movie where it was, the episodes moved to another folder.
    disk.videos.set(moviePath, video(moviePath));
    for (const p of episodePaths) {
      const moved = p.replace('Season 1', 'S1');
      disk.videos.set(moved, { ...video(moved), mtime: 9 });
    }
    await scanner.runScan({ quiet: true });
    const movie = await conn_.select<{ id: number; tmdb_id: number }[]>('SELECT id, tmdb_id FROM movies WHERE file_path = $1', [moviePath]);
    expect(movie[0].tmdb_id).toBe(27205);
    const state = await conn_.select<{ media_type: string; media_id: number; progress_seconds: number; watched: number; my_list: number }[]>(
      'SELECT media_type, media_id, progress_seconds, watched, my_list FROM profile_state WHERE profile_id = 1 ORDER BY media_type',
    );
    const episodes = await conn_.select<{ id: number; file_path: string; file_mtime: number }[]>('SELECT id, file_path, file_mtime FROM episodes ORDER BY episode_number');
    expect(episodes.map((e) => e.file_path)).toEqual(episodePaths.map((p) => p.replace('Season 1', 'S1')));
    // As the file is now, so it isn't matched again next scan.
    expect(episodes[0].file_mtime).toBe(9);
    const show = await conn_.select<{ id: number }[]>("SELECT id FROM tv_series WHERE tmdb_id = 95396");
    expect(state).toEqual([
      { media_type: 'episode', media_id: episodes[0].id, progress_seconds: 1500, watched: 0, my_list: 0 },
      { media_type: 'movie', media_id: movie[0].id, progress_seconds: 8800, watched: 1, my_list: 0 },
      { media_type: 'tv', media_id: show[0].id, progress_seconds: 0, watched: 0, my_list: 1 },
    ]);
    expect(await conn_.select('SELECT file_path FROM missing_media')).toEqual([]);
  });

  it('resumes a failed history restore even after the file is already indexed', async () => {
    const { scanner, rows, conn_ } = await setup();
    disk.videos.delete(moviePath);
    await scanner.runScan({ quiet: true });
    disk.videos.set(moviePath, video(moviePath));
    await conn_.execute("CREATE TRIGGER fail_history BEFORE INSERT ON profile_state BEGIN SELECT RAISE(ABORT, 'retry test'); END");
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await scanner.runScan({ quiet: true });
      expect((await rows()).movies).toContain(moviePath);
      expect(await conn_.select('SELECT restore_path FROM missing_media')).toEqual([{ restore_path: moviePath }]);
      await conn_.execute('DROP TRIGGER fail_history');
      await scanner.runScan({ quiet: true });
      expect(await conn_.select('SELECT restore_path FROM missing_media')).toEqual([]);
      expect(await conn_.select("SELECT progress_seconds FROM profile_state WHERE media_type = 'movie'")).toEqual([{ progress_seconds: 8800 }]);
    } finally {
      log.mockRestore();
    }
  });

  it('matches a replacement video afresh even at the same path, size and timestamp', async () => {
    const { scanner, conn_ } = await setup();
    const tmdb = await import('../src/services/tmdb');
    const match = vi.spyOn(tmdb, 'findMovie').mockResolvedValue(null);
    try {
      await conn_.execute("UPDATE movies SET certification = 'PG' WHERE file_path = $1", [moviePath]);
      disk.videos.delete(moviePath);
      await scanner.runScan({ quiet: true });
      disk.videos.set(moviePath, video(moviePath));
      disk.fingerprints.set(moviePath, 'different-video');
      await scanner.runScan({ quiet: true });
      expect(match).toHaveBeenCalled();
      expect(await conn_.select('SELECT tmdb_id, certification FROM movies WHERE file_path = $1', [moviePath])).toEqual([{ tmdb_id: null, certification: null }]);
      expect(await conn_.select("SELECT * FROM profile_state WHERE media_type = 'movie'")).toEqual([]);
      expect(await conn_.select('SELECT restore_path FROM missing_media')).toEqual([{ restore_path: null }]);
    } finally {
      match.mockRestore();
    }
  });

  it('recovers a verified copy deleted immediately after a move and a temporarily unreadable return', async () => {
    const { scanner, conn_ } = await setup();
    const moved = moviePath.replace('Videos\\', 'Videos\\Archive\\');
    disk.videos.delete(moviePath);
    disk.videos.set(moved, { ...video(moved), mtime: 9 });
    await scanner.runScan({ quiet: true });
    expect(await conn_.select('SELECT id, file_mtime FROM movies WHERE file_path = $1', [moved])).toEqual([{ id: 1, file_mtime: 9 }]);

    disk.videos.delete(moved);
    await scanner.runScan({ quiet: true });
    disk.videos.set(moved, { ...video(moved), mtime: 9 });
    disk.unreadable.add(moved);
    await scanner.runScan({ quiet: true });
    expect(await conn_.select('SELECT id FROM movies WHERE file_path = $1', [moved])).toEqual([]);
    disk.unreadable.clear();
    await scanner.runScan({ quiet: true });
    expect(await conn_.select("SELECT progress_seconds FROM profile_state WHERE media_type = 'movie'")).toEqual([{ progress_seconds: 8800 }]);
  });

  it('restores video metadata without applying state from an earlier backup generation', async () => {
    const { scanner, rows, conn_ } = await setup();
    disk.videos.delete(moviePath);
    await scanner.runScan({ quiet: true });
    await conn_.execute("UPDATE missing_media SET snapshot = json_set(snapshot, '$.recoveryGeneration', 'older')");
    await conn_.execute("INSERT INTO local_recovery_generation VALUES (1, 'active')");
    disk.videos.set(moviePath, video(moviePath));
    await scanner.runScan({ quiet: true });
    expect((await rows()).movies).toContain(moviePath);
    expect(await conn_.select("SELECT progress_seconds FROM profile_state WHERE media_type = 'movie'")).toEqual([]);
  });
});
