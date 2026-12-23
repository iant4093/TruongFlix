import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';
import type { Profile, WatchLogRow } from '../src/types/media';
import { MUSIC_SCHEMA, type MusicPlayRow } from '../src/services/musicdb';
import { migrateGamesDb, type PlaySession } from '../src/games/library';
import { localMedia } from '../src/services/libraryHost';
import { desktopHost, type TestDesktop } from './desktopHost';
import { useLibraryStore } from '../src/store/useLibraryStore';
import WrappedModal from '../src/components/modals/WrappedModal';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(), convertFileSrc: (p: string) => p }));
let host: TestDesktop;
const viewer = localMedia(() => 1);
beforeAll(async () => {
  host = await desktopHost();
  vi.mocked(invoke).mockImplementation(host.invoke as never);
  for (const sql of MUSIC_SCHEMA) await host.db.execute(sql);
  await host.db.execute('ALTER TABLE music_plays ADD COLUMN seconds REAL');
  await migrateGamesDb(host.db);
});
afterAll(() => host.close());

const Y = new Date().getFullYear();
const day = (m: number, d: number) => `${Y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;

const episode = (d: string, seconds = 2400): WatchLogRow => ({
  profile_id: 1, media_type: 'episode', media_id: Number(d.replace(/-/g, '')), day: d, seconds, title: 'Pilot', series_id: 7,
  series_title: 'Harbour Watch', genres: '["Drama"]', season_number: 1, episode_number: 1, poster: null,
} as WatchLogRow);

const play = (title: string, m: number, d: number, extra: Partial<MusicPlayRow> = {}): MusicPlayRow => ({
  trackId: title.charCodeAt(0), title, artist: 'Luma Vale', artistId: 1, album: 'Neon Harbour', albumId: 1, albumArtist: 'Luma Vale',
  genre: 'Synth Pop', art: null, duration: 200, playedAt: new Date(Y, m - 1, d, 21).getTime(), seconds: 200, ...extra,
});

const session = (slug: string, m: number, d: number, seconds: number, profileId: number | null = 1): PlaySession => ({
  gameId: 1, slug, title: slug.toUpperCase(), cover: null, startedAt: new Date(Y, m - 1, d, 20).toISOString(), seconds, estimated: false, profileId, genres: ['Action'],
});

function setup({ log = [], plays = [], sessions = [], maturity = 'all' }: { log?: WatchLogRow[]; plays?: MusicPlayRow[]; sessions?: PlaySession[]; maturity?: Profile['maturity'] }) {
  const profile = { id: 1, name: 'Ian', color: '#E50914', maturity } as Profile;
  host.setProfiles([profile]);
  const db = host.db.raw;
  db.exec('DELETE FROM watch_log; DELETE FROM games_play_sessions; DELETE FROM music_plays; DELETE FROM music_tracks; DELETE FROM music_albums; DELETE FROM music_artists');
  const video = db.prepare(`INSERT INTO watch_log(profile_id,media_type,media_id,day,seconds,title,series_id,series_title,
    genres,season_number,episode_number,poster,recommendation) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  for (const r of log) video.run(r.profile_id, r.media_type, r.media_id, r.day, r.seconds, r.title, r.series_id, r.series_title,
    r.genres, r.season_number, r.episode_number, r.poster, JSON.stringify({ tmdbId: r.tmdb_id, year: r.release_year }));
  for (const p of plays) {
    db.prepare('INSERT OR IGNORE INTO music_artists(id,name,name_key) VALUES(?,?,?)').run(p.artistId, p.artist, p.artist.toLowerCase());
    db.prepare('INSERT OR IGNORE INTO music_albums(id,title,title_key,artist_id,created_at) VALUES(?,?,?,?,0)')
      .run(p.albumId,p.album,p.album.toLowerCase(),p.artistId);
    db.prepare(`INSERT OR IGNORE INTO music_tracks(id,file_path,file_mtime,title,artist_id,album_id,genre,duration,art,created_at)
      VALUES(?,?,0,?,?,?,?,?,?,0)`).run(p.trackId,p.title,p.title,p.artistId,p.albumId,p.genre,p.duration,p.art);
    db.prepare('INSERT INTO music_plays(profile_id,track_id,played_at,seconds) VALUES(1,?,?,?)').run(p.trackId,p.playedAt,p.seconds);
  }
  for (const g of sessions) db.prepare(`INSERT INTO games_play_sessions(slug,title,cover,started_at,seconds,estimated,profile_id)
    VALUES(?,?,?,?,?,?,?)`).run(g.slug,g.title,g.cover,g.startedAt,g.seconds,Number(g.estimated),g.profileId??null);
  useLibraryStore.setState({ activeProfile: profile });
  render(<WrappedModal />);
}

const heading = (name: string) => screen.queryByRole('heading', { level: 2, name });

beforeEach(() => {
  useLibraryStore.setState(useLibraryStore.getInitialState(), true);
});
afterEach(cleanup);

describe('Wrapped sections', () => {
  it('loads the chosen year from the native host and can return to a quiet current year', async () => {
    setup({ log: [episode(`${Y - 1}-03-14`)] });
    await screen.findByText(`Nothing to wrap up for ${Y} yet.`);
    const choose = async (year: number) => {
      fireEvent.click(screen.getByRole('button', { name: 'Year' }));
      fireEvent.click(await screen.findByRole('option', { name: String(year) }));
    };
    await choose(Y - 1);
    await screen.findByText(new RegExp(`In ${Y - 1} you watched`));
    await choose(Y);
    await screen.findByText(`Nothing to wrap up for ${Y} yet.`);
  });

  it('shows the empty card, and no sections, with nothing watched, played or listened to', async () => {
    setup({});
    expect(await screen.findByText(`Nothing to wrap up for ${Y} yet.`)).toBeTruthy();
    expect(heading('Music')).toBeNull();
    expect(heading('Games')).toBeNull();
    expect(screen.queryByText(/minutes? of music/)).toBeNull();
  });

  it('shows Music alone for someone who only listens, without any empty stat', async () => {
    setup({ plays: [play('Glass Tides', 3, 1, { seconds: 240, genre: null })] });
    expect(await screen.findByRole('heading', { level: 2, name: 'Music' })).toBeTruthy();
    expect(screen.getByText('minutes of music')).toBeTruthy();
    expect(screen.getByText('Your artist of the year')).toBeTruthy();
    expect(screen.getByText('Your song of the year')).toBeTruthy();
    // A single play has no streak, repeat, albums list, first song, busiest day or month chart.
    for (const missing of ['Top albums', 'On repeat', 'Longest streak', `First song of ${Y}`, 'Biggest listening day', 'Month by month', 'Your time of day', 'Top genres']) {
      expect(screen.queryByText(missing)).toBeNull();
    }
    expect(screen.queryByText(new RegExp(`In ${Y} you watched`))).toBeNull();
    expect(heading('Movies & TV')).toBeNull();
    expect(heading('Games')).toBeNull();
    expect(screen.queryByText(/Nothing to wrap up/)).toBeNull();
  });

  it('fills in the richer music cards when there is enough listening', async () => {
    setup({
      plays: [
        play('Glass Tides', 3, 1), play('Glass Tides', 3, 2), play('Glass Tides', 3, 2), play('Glass Tides', 3, 2),
        play('Copper Moon', 5, 3, { artist: 'The Quiet Orbit', artistId: 2, album: 'Paper Satellites', albumId: 2, albumArtist: 'The Quiet Orbit' }),
      ],
    });
    await screen.findByRole('heading', { level: 2, name: 'Music' });
    for (const shown of ['Top artists', 'Top songs', 'Top albums', 'On repeat', 'Longest streak', `First song of ${Y}`, 'Biggest listening day', 'Month by month', 'Your time of day', 'Top genres']) {
      expect(screen.getByText(shown)).toBeTruthy();
    }
    expect(screen.getByText('3 times')).toBeTruthy();
  });

  it('shows every section with headings when there is watching, music and games', async () => {
    setup({ log: [episode(day(2, 1)), episode(day(2, 2))], plays: [play('Glass Tides', 3, 1)], sessions: [session('a', 4, 1, 3600), session('b', 4, 2, 1800)] });
    expect(await screen.findByRole('heading', { level: 2, name: 'Movies & TV' })).toBeTruthy();
    expect(heading('Music')).toBeTruthy();
    expect(heading('Games')).toBeTruthy();
    // Only episodes were watched: no "0 movies" tile and no movie list.
    expect(screen.getByText('Episodes')).toBeTruthy();
    expect(screen.queryByText('Movies')).toBeNull();
    expect(screen.queryByText('Top movies')).toBeNull();
    // Sessions all belong to this profile.
    expect(screen.queryByText('On this PC')).toBeNull();
  });

  it('hides Games for profiles that can’t play them, and for sessions another profile played', async () => {
    setup({ plays: [play('Glass Tides', 3, 1)], sessions: [session('a', 4, 1, 3600)], maturity: 'kids' });
    await screen.findByRole('heading', { level: 2, name: 'Music' });
    expect(heading('Games')).toBeNull();
    expect((await viewer.wrapped(Y)).gameStats).toBeNull();
    cleanup();

    setup({ log: [episode(day(2, 1))], sessions: [session('a', 4, 1, 3600, 2)] });
    await screen.findByText(new RegExp(`In ${Y} you watched`));
    expect((await viewer.wrapped(Y)).gameStats).toBeNull();
    expect(heading('Games')).toBeNull();
    expect(heading('Movies & TV')).toBeNull();
  });

  it('marks games time from before sessions noted who played', async () => {
    setup({ sessions: [{ ...session('a', 4, 1, 3600, null), cover: 'local-cover.jpg' }] });
    expect(await screen.findByRole('heading', { level: 2, name: 'Games' })).toBeTruthy();
    expect(screen.getByText('On this PC')).toBeTruthy();
    expect((await viewer.wrapped(Y)).gameStats?.topGames[0].cover).toBe('local-cover.jpg');
  });
});

it('combines reimports before ranking while keeping time and distinct episode and binge counts', async () => {
  const base = episode(day(4, 7), 200);
  const log = [
    { ...base, tmdb_id: 71, release_year: 2024 },
    { ...base, media_id: 3, series_id: 12, series_title: ' harbour  WATCH ' },
    { ...base, media_id: 4, series_id: 13, tmdb_id: 71, episode_number: 2, seconds: 320, poster: 'cover' },
    { ...base, media_id: 5, series_id: 15, series_title: 'Another show', seconds: 600 },
  ];
  setup({ log });
  const { stats } = await viewer.wrapped(Y);
  expect(stats).toMatchObject({ shows: 2, episodes: 3, seconds: 1320, binge: { episodes: 2 } });
  expect(stats.topShows[0]).toMatchObject({ title: 'Harbour Watch', seconds: 720, episodes: 2, poster: 'cover' });
  expect((await screen.findByRole('list', { name: 'More top shows' })).textContent).toContain('Another show');
  expect(screen.getByText('1 episode · 10m')).toBeTruthy();
});

it('separates remakes, seasons and movie versions with distinct catalog identities', async () => {
  const base = episode(day(3, 6));
  setup({ log: [
    { ...base, tmdb_id: 1, release_year: 1992 },
    { ...base, media_id: 4, series_id: 8, tmdb_id: 2, release_year: 2024 },
    { ...base, media_id: 5, series_id: 9, season_number: 2, release_year: 2024 },
    { ...base, media_type: 'movie', tmdb_id: 1 },
    { ...base, media_type: 'movie', tmdb_id: 1, media_id: 2 },
  ]});
  const { stats } = await viewer.wrapped(Y);
  expect(stats).toMatchObject({ shows: 2, episodes: 3, movies: 1 });
  expect(stats.topShows[0].episodes).toBe(2);
  expect(stats.topMovies[0].seconds).toBe(4800);
});
