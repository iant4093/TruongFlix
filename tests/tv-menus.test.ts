import { describe, expect, it, vi } from 'vitest';
import { stringParams, tvMenu } from '../src/lib/tv';
import type { TvApi, Menu, Page } from '../src/lib/tv/menu';
import { tvHome } from '../src/lib/shelfPlan';
import { defaults, empty, type Entry, type List } from '../src/lib/library';

const movie = {
  key: 'movie-1',
  kind: 'movie',
  title: 'Sun',
  year: 2021,
  tmdbId: 1,
  genres: ['Drama'],
  poster: '/image',
  runtime: 125,
} as Entry;
const tv = { ...movie, key: 'tv-2', kind: 'tv', title: 'Stars', year: 2025, tmdbId: 2 } as Entry;
const first = { label: 'Sun', key: 'movie:1', id: 1, type: 'movie', resume: 24 };
const second = { label: 'Stars S1 E1', key: 'tv:2', id: 40, type: 'episode', resume: 4 };
const collection: List = {
  id: 5,
  name: 'Home',
  members: ['movie:1'],
  owner: 9,
  version: 3,
  description: '',
  shared: false,
};
const songs = [12, 13, 14].map((id) => ({
  id,
  title: 'Song ' + id,
  artist: 'Art',
  genre: 'Pop',
  codec: 'aac',
  plays: 4,
}));
const music = {
  tracks: songs,
  albums: [],
  playlists: [{ name: 'Dance', id: 1, trackIds: [12, 13, 14], updatedAt: 58 }],
};
const sync = {
  revision: '12',
  queueRevision: '10',
  queue: [first, second],
  choices: { languages: { 'tv-2': { audio: 'jpn' } } },
};
function fixture(extra: Record<string, unknown> = {}) {
  const values: Record<string, unknown> = {
    '/library': {
      all: [movie, tv],
      shelves: [
        { id: 'recent', title: 'Recent' },
        { id: 'favorites', title: 'Favourites' },
      ],
    },
    '/title': { item: tv, play: second, episodes: [{ id: 40, season: 1, episode: 1, title: 'Sunrise' }] },
    '/shelves': { ...empty, lists: [collection] },
    '/shelves/index': { facts: {}, franchises: [] },
    '/shelves/queue': [first, second],
    '/shelves/browse': { rule: { filter: { genres: ['Drama'] }, sort: 'Title', desc: false } },
    '/shelves/files': [{ ...second, alternate: 'clip', resume: 0 }],
    '/sync': sync,
    '/music/library': music,
    '/catalog/title': {
      detail: { ...tv, id: 2, imdbId: 'tt007', seasons: [{ number: 1 }], cast: [] },
      season: 1,
      episodes: [{ episode_number: 1, title: 'Sunrise' }],
      enabled: true,
      configured: true,
      allowed: true,
      complete: true,
    },
    '/catalog/saved': [],
    '/catalog/ratings': [],
    '/catalog/following': { rules: [], can: ['tv'] },
    '/catalog/stream': second,
    ...extra,
  };
  const get = vi.fn(async (path: string) => values[path]);
  const post = vi.fn(async (path: string) => values[path] ?? { ok: true });
  const api = {
    profile: 9,
    admin: true,
    adult: true,
    get,
    post,
    fail: (message: string, status = 400) => {
      throw Object.assign(new Error(message), { status });
    },
  } as TvApi;
  return {
    api,
    get,
    post,
    read: (input: Page) => tvMenu(api, input) as Promise<Menu>,
    run: (input: Page) => tvMenu(api, input),
  };
}

describe('TV library menus', () => {
  it('keeps saved layout and sort rules while returning references to authorised titles only', () => {
    const home = tvHome(
      [movie, tv],
      [],
      { facts: {}, franchises: [] },
      { ...empty, settings: defaults, lists: [collection] },
      movie,
      {
        homeMode: 'All titles',
        homeRule: { filter: {}, sort: 'Release year', desc: true },
        layout: 'List',
        density: 'Large',
        tvMode: 'Shelves',
        moviesMode: 'Collections',
      }
    );
    expect(home.sections.home.keys).toEqual(['tv-2', 'movie-1']);
    expect(home.sections.tv.rows?.flatMap((row) => row.keys)).not.toContain('movie-1');
    expect(home.sections.movies.rows).toEqual([{ id: 'list-5', title: 'Home', keys: ['movie-1'] }]);
    expect(home.layout).toBe('List');
  });
  it('creates a smart collection from the selected section and refuses stale edits', async () => {
    const { read, run, post } = fixture();
    const picks = await read({ view: 'library.collections', section: 'movies', filters: { genre: 'Drama' } });
    await run({ ...picks.rows[1].run!, text: 'Weekend' });
    expect(post).toHaveBeenCalledWith('/shelves/browse', { section: 'movies', selections: { genre: 'Drama' } });
    expect(post.mock.calls[1][1].change.list.rule.filter).toEqual({ kind: 'movie', genres: ['Drama'] });
    await expect(run({ view: 'library.update', id: 5, version: 1, field: 'delete' })).rejects.toMatchObject({
      status: 409,
    });
    expect(post).toHaveBeenCalledTimes(2);
    const list = await read({ view: 'library.collection', id: 5 });
    expect(list.rows[0].group?.rows[0].local).toBe('movie-1');
    await run(list.rows.find((r) => r.label === 'Pin to Home')!.run!);
    expect(post.mock.calls.at(-1)?.[1].change.settings.pins).toEqual([5]);
  });
  it('sends exact episode keys, never treats a series ID as an episode, and preserves the alternate', async () => {
    const { read } = fixture();
    const page = await read({ view: 'library.title', item: 'tv-2', episode: 40 });
    expect(page.rows[0].group!.rows[0].run?.keys).toEqual(['episode-40']);
    expect(page.rows[1].group!.rows[0].run?.item).toBe('episode-40');
    await expect(read({ view: 'library.title', item: 'tv-2', episode: 42 })).rejects.toMatchObject({ status: 404 });
    expect((await read({ view: 'library.files', item: 'tv:2' })).rows[0].play?.alternate).toBe('clip');
  });
  it('uses the observed queue version and preserves episode identity after a cross-device edit', async () => {
    const { read, run, post } = fixture();
    const menu = await read({ view: 'queue.home' });
    await run(menu.rows[0].run!);
    expect(post).toHaveBeenCalledWith('/sync', { changes: { queue: ['episode-40'] }, expectedQueueRevision: '10' });
    await expect(
      run({ view: 'queue.edit', index: 0, type: 'movie', id: 2, version: '10', move: 'remove' })
    ).rejects.toMatchObject({ status: 409 });
    await expect(run({ view: 'queue.edit', version: '7', move: 'clear' })).rejects.toMatchObject({ status: 409 });
    await run({ view: 'queue.observe', type: 'episode', id: 40, start: true });
    expect(post).toHaveBeenLastCalledWith('/sync', { changes: { queue: ['movie:1'] }, expectedQueueRevision: '10' });
  });
  it('stores subtitles without replacing the audio language', async () => {
    const { run, post } = fixture();
    await run({ view: 'library.playback', scope: 'tv-2', kind: 'sub', language: 'fra' });
    expect(post).toHaveBeenCalledWith('/sync', { changes: { languages: { 'tv-2': { audio: 'jpn', sub: 'fra' } } } });
  });
  it('supports shared shelves, watched history and yearly stats', async () => {
    const { run, read, post } = fixture({
      '/activity': {
        count: 1,
        total: 99,
        rows: [
          {
            available: true,
            key: 'movie-1',
            title: 'Sun',
            media_type: 'movie',
            media_id: 1,
            seconds: 99,
            day: '2026-06-22',
          },
        ],
      },
      '/wrapped': {
        year: 2026,
        years: [2026, 2025],
        stats: {
          movies: 1,
          days: 1,
          episodes: 0,
          shows: 0,
          seconds: 99,
          topMovies: [{ title: 'Sun', seconds: 99 }],
          topShows: [],
          topGenres: [],
          months: [99],
        },
      },
    });
    const shelves = await read({ view: 'library.shelves' });
    await run(shelves.rows[0].run!);
    expect(post.mock.calls[0][1].change.settings.noHero).toBe(true);
    const history = await read({ view: 'activity.history' });
    const block = history.rows[1].group!;
    expect(block.rows[1].local).toBe('movie-1');
    expect(block.rows[2].confirm).toBeTruthy();
    await run(block.rows[2].run!);
    expect(post).toHaveBeenLastCalledWith('/activity/hide', { day: '2026-06-22', id: 1, type: 'movie' });
    const report = await read({ view: 'activity.wrapped' });
    expect(report.rows[0].group?.rows[1].open?.year).toBe(2025);
    expect(report.rows[2].label).toContain('Sun');
  });
});

describe('TV discovery and music', () => {
  it('offers whole seasons only for complete seasons and sends a single episode for streaming', async () => {
    const { read, run, post } = fixture();
    const page = await read({ view: 'catalog.title', kind: 'tv', id: 2 });
    const season = page.rows.find((row) => row.label === 'Season 1')!.group!;
    expect(season.rows[0].group?.rows.every((r) => r.confirm && r.run?.pack)).toBe(true);
    const result = await run({ ...season.rows[1].group!.rows[0].run!, request: 'session-1' });
    expect(result).toEqual({ play: second });
    expect(post).toHaveBeenCalledWith('/catalog/stream', {
      kind: 'tv',
      id: 2,
      quality: '1080p',
      season: 1,
      episode: 1,
      fullSeason: false,
      request: 'session-1',
    });
    await run(page.rows.find((r) => r.label === 'Rate this title')!.group!.rows[0].run!);
    expect(post).toHaveBeenLastCalledWith('/catalog/ratings', { id: 2, kind: 'tv', value: 'love' });
  });
  it('keeps verification out of the native URI and disallows unrelated server URLs', async () => {
    const { run } = fixture({ '/catalog/stream/status': { verification: 'example-id' } });
    const input = { view: 'catalog.monitor', stream: true, request: '1', origin: 'https://example.org:8732' };
    expect(await run(input)).toMatchObject({ state: 'verify', image: expect.stringMatching(/^R0lGOD/) });
    await expect(run({ ...input, origin: 'file://private' })).rejects.toThrow('valid server address');
    const { run: trailer } = fixture({ '/catalog/trailer': { videoUrl: 'http://localhost/video' } });
    await expect(trailer({ view: 'catalog.trailer', id: 42, kind: 'tv' })).rejects.toMatchObject({ status: 404 });
  });
  it('protects playlist order, and can play from a track without embedding a second queue per row', async () => {
    const { read, run, post } = fixture();
    const playlist = await read({ view: 'music.playlist', id: 1 });
    const options = playlist.rows.find((r) => r.label.includes('Song 13'))!.group!;
    expect(await run(options.rows[0].run!)).toMatchObject({ songs: [13, 14] });
    await run(options.rows[1].run!);
    expect(post).toHaveBeenCalledWith('/music/playlists/tracks', {
      id: 1,
      expected: [12, 13, 14],
      trackIds: [13, 12, 14],
    });
    await expect(run({ ...options.rows[1].run!, version: 56 })).rejects.toMatchObject({ status: 409 });
    expect(post).toHaveBeenCalledTimes(1);
  });
  it('provides timed, plain and instrumental lyrics, with offsets in seconds', async () => {
    const read = (words: unknown) => fixture({ '/music/lyrics': words }).run({ view: 'music.lyrics', id: 12 });
    expect(await read({ text: '[offset:100]\n[00:04.15]A\n[00:08.10]B' })).toEqual({
      synced: true,
      lines: [
        { seconds: expect.closeTo(4.05), text: 'A' },
        { seconds: 8, text: 'B' },
      ],
    });
    expect(await read({ text: 'Morning' })).toEqual({ synced: false, lines: [{ text: 'Morning', seconds: 0 }] });
    expect(await read({ instrumental: true })).toMatchObject({ lines: [], message: 'Instrumental' });
  });
  it('keeps the selected PC title on remote actions, removing blank URL values', async () => {
    const { read, run, post } = fixture({
      '/remote/state': { pc: 'Computer', type: 'movie', id: 5, active: true, paused: false, can: { skip: true } },
    });
    const control = await read({ view: 'pc.state' });
    await run(control.rows[0].run!);
    expect(post).toHaveBeenCalledWith('/remote/command', {
      expect: { type: 'movie', id: 5 },
      action: 'pause',
      value: undefined,
    });
    expect(stringParams({ skip: false, season: 0, unused: '', id: undefined })).toEqual({ skip: 'false', season: '0' });
  });
});
