import { beforeAll, afterAll, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { getDb, loadLibrary } from '../src/services/db';
import { libraryClient } from '../src/services/library';
import { buildMovieItem, buildSeriesItem } from '../src/store/selectors';
import { useLibraryStore } from '../src/store/useLibraryStore';
import { defaults, identity, members, results, surprisePool, type Entry, type List } from '../src/lib/library';
import type { EpisodeRow, Profile, SeriesRow } from '../src/types/media';
import { movie } from './fixtures';
import { desktopHost, type TestDesktop, type TestApp } from './desktopHost';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

let fixture: TestDesktop;
let web: TestApp;
const viewer = { session: 'test-browser', device: 'Browser' };
const one = buildMovieItem([{ ...movie, tmdb_id: 100, imdb_rating: 8.4, runtime: 75 }]);
const two = buildMovieItem([{ ...movie, id: 2, tmdb_id: 200, title: 'Another movie', file_path: 'offline' }]);
const episodes = [1, 2, 3].map(
  (n) =>
    ({
      id: n,
      episode_number: n,
      season_number: n === 3 ? 2 : 1,
      series_id: 3,
      title: 'Episode ' + n,
      watched: +(n === 1),
      file_path: 'file' + n,
      progress_seconds: 0,
      duration_seconds: 1800,
    }) as EpisodeRow
);
const series = buildSeriesItem(
  { id: 3, title: 'TV', tmdb_id: 100, genres: '[]', cast_crew: '[]' } as SeriesRow,
  episodes
);
const bySeries = new Map([[3, episodes]]);
const admin = { id: 1, role: 'admin', maturity: 'all' } as Profile;
const host = libraryClient(
  () => admin,
  async () => ({ items: [one, two, series], bySeries })
);
const kid = libraryClient(
  () => ({ ...admin, id: 2, role: 'user', maturity: 'kids' }),
  async () => ({ items: [one], bySeries: new Map() })
);
const list: List = {
  id: 0,
  owner: 1,
  name: 'Movies',
  members: [identity(two), identity(one)],
  version: 0,
  description: 'Favorites',
  shared: true,
  cover: identity(two),
};

beforeAll(async () => {
  fixture = await desktopHost();
  const profiles: Profile[] = [admin, { ...admin, id: 2, role: 'user', maturity: 'kids' }];
  useLibraryStore.setState({ profiles, activeProfile: admin, profileGate: null, reload: vi.fn(async () => {}) });
  web = await fixture.connect();
  fixture.videos([
    { ...movie, title: 'Film', tmdb_id: 100, runtime: 75, certification: 'G', imdb_rating: 8.4, vote_average: 7.6,
      media_info: JSON.stringify({ audio: [{ lang: 'English' }] }) },
    { ...movie, id: 2, tmdb_id: 200, title: 'Another movie', certification: 'R', file_path: 'offline', progress_seconds: 0 },
  ], [
    { id: 3, title: 'TV', tmdb_id: 100, genres: '[]', cast_crew: '[]', certification: 'TV-MA' },
  ], episodes.map(e => ({ ...e, raw_filename: e.file_path, file_mtime: 1 })));
  vi.mocked(invoke).mockImplementation((async (cmd: string, args: Record<string, unknown>) =>
    cmd === 'check_paths' ? (args.paths as string[]).map(s => s !== 'offline') : fixture.invoke(cmd, args)
  ) as never);
});
afterAll(() => fixture.close());

it('keeps ordered membership across different file versions and recalculates smart collections', () => {
  const replacement = buildMovieItem([{ ...movie, id: 77, tmdb_id: 100 }]);
  expect(members(list, [replacement, two, series])).toEqual([two, replacement]);
  const facts = {
    added: '2026-01-01',
    left: 45,
    minutes: 75,
    video: 'HEVC',
    hdr: 'Dolby Vision',
    audio: ['spa'],
    people: ['Star'],
    studios: ['Studio'],
    bytes: 2 ** 31,
  };
  const feature: Entry = { ...one, title: 'Árbol', facts };
  const rule = {
    filter: {
      query: 'arbol',
      max: 90,
      audio: 'spa',
      quality: 'HDR',
      person: 'Star',
      studio: 'Studio',
      video: 'HEVC',
      size: 1,
    },
    sort: 'IMDb',
    desc: true,
  } as const;
  expect(members({ ...list, rule }, [feature, two, series])).toEqual([feature]);
  expect(results([two, feature], { ...rule, filter: {} })).toEqual([feature, two]);
  expect(surprisePool([feature, two, series], 'Under 90 minutes')).toEqual([feature]);
  expect(surprisePool([{ ...feature, facts: { ...facts, bad: true } }], 'Anything')).toEqual([]);
});

it('isolates personal settings and favorites, and avoids polling unchanged collections', async () => {
  const a = await host.save({
    action: 'settings',
    settings: { ...defaults, noHero: true, hidden: ['recent', 'recent'] },
  });
  expect(a.settings.hidden).toEqual(['recent']);
  expect(await host.read(a.revision)).toBeNull();
  await host.save({ action: 'favorite', add: true, person: { id: 22, name: 'Star' } });
  expect((await host.read(a.revision))?.people[0].name).toBe('Star');
  expect(await kid.read('')).toMatchObject({ settings: defaults, people: [] });
  await expect(kid.save({ action: 'favorite', add: true, person: { id: 22, name: 'Star' } })).rejects.toThrow();
});
it('filters shared members and covers, enforces ownership and prevents overwrites from another device', async () => {
  const [created] = (await host.save({ action: 'save', list })).lists;
  expect(created.members).toEqual(list.members);
  const shared = (await kid.read(''))!.lists[0];
  expect(shared.members).toEqual([identity(one)]);
  expect(shared.cover).toBeUndefined();
  await expect(kid.save({ action: 'save', list: { ...shared, shared: false } })).rejects.toThrow();
  await expect(kid.save({ action: 'delete', id: created.id, version: created.version })).rejects.toThrow();
  const [privateList] = (await host.save({ action: 'save', list: { ...created, shared: false } })).lists;
  expect((await kid.read(''))!.lists).toHaveLength(0);
  await expect(host.save({ action: 'save', list: created })).rejects.toThrow(/another device/);
  await expect(
    host.save({
      action: 'save',
      list: { ...list, rule: { filter: { location: 'private' }, sort: 'Title', desc: false } },
    })
  ).rejects.toThrow();
  await host.save({ action: 'delete', id: created.id, version: privateList.version });
});
it('keeps paths private, skips offline files, and filters shuffles by season, access and watch history', async () => {
  const keys = [identity(two), identity(series), identity(one), identity(one)];
  const queued = await host.queue({ keys });
  expect(queued.map((i) => i.type)).toEqual(['episode', 'movie']);
  expect(queued[0]).not.toHaveProperty('filePath');
  expect(queued[1].resume).toBe(60);
  expect(await kid.queue({ keys })).toEqual([{ ...queued[1], resume: 0 }]);
  expect(await host.queue({ keys: [identity(two), identity(one)], first: true })).toEqual([queued[1]]);
  expect(await host.queue({ keys: [identity(series)], season: 1, episodes: 'unwatched' })).toEqual([
    expect.objectContaining({ id: 2, resume: 0 }),
  ]);
  expect(await host.queue({ keys: [identity(series)], episodes: 'watched' })).toEqual([
    expect.objectContaining({ id: 1 }),
  ]);
  const { facts } = await kid.index();
  expect(Object.keys(facts)).toEqual([identity(one)]);
  expect(facts[identity(one)].locations).toBeUndefined();
  expect(JSON.stringify(facts)).not.toContain(movie.file_path);
});
it('keeps ranking preferences in sync and only returns folder labels to the owner', async () => {
  const { settings } = useLibraryStore.getState();
  const read = (profile: number) => web.route(viewer, 'GET', '/shelves/index', { profile }, {}) as ReturnType<typeof host.index>;
  try {
    useLibraryStore.setState({ settings: { ...settings, media_directories: ['/Movies'], imdb_enabled: true } });
    const owner = await read(1);
    expect(owner.facts['movie:100']).toMatchObject({ score: 8.4, locations: ['Folder 1 · Movies'] });
    expect((await host.index()).facts['movie:100']).toEqual(owner.facts['movie:100']);
    expect((await read(2)).facts['movie:100'].locations).toBeUndefined();
    useLibraryStore.setState({ settings: { ...settings, imdb_enabled: false } });
    expect((await read(1)).facts['movie:100'].score).toBe(7.6);
  } finally {
    useLibraryStore.setState({ settings });
  }
});

it('does not block other devices or reveal a stale queue while checking a sleeping drive', async () => {
  const driver = vi.mocked(invoke);
  const original = driver.getMockImplementation()!;
  const profiles = useLibraryStore.getState().profiles;
  let ready!: () => void, finish!: () => void;
  const probing = new Promise<void>(resolve => { ready = resolve; });
  const resume = new Promise<void>(resolve => { finish = resolve; });
  driver.mockImplementation(async (cmd, args) => {
    if (cmd !== 'check_paths') return original(cmd, args);
    ready();
    await resume;
    return [true];
  });
  try {
    const pending = web.route(viewer, 'POST', '/shelves/queue', {}, { profile: 1, query: { keys: [identity(two)] } });
    await probing;
    expect(await kid.read('')).toMatchObject({ people: [] });
    fixture.setProfiles([{ ...admin, role: 'user', maturity: 'kids' }, profiles[1]]);
    finish();
    await expect(pending).rejects.toMatchObject({ status: 403 });
  } finally {
    finish();
    fixture.setProfiles(profiles);
    driver.mockImplementation(original);
  }
});

it('retains an imported backdrop when replacing a poster without accepting a new inline image', async () => {
  const key = identity(one);
  const poster = 'https://image.tmdb.org/t/p/w500/new.jpg';
  const backdrop = 'data:image/jpeg;base64,dGVzdA==';
  await (await getDb()).execute('INSERT OR REPLACE INTO artwork_overrides(item,data) VALUES($1,$2)',
    [key, JSON.stringify({ poster: 'data:image/jpeg;base64,b2xk', backdrop })]);
  const result = await host.save({ action: 'art', key, art: { poster, backdrop } });
  expect(result.art[key]).toEqual({ poster, backdrop });
  for (const [item, art] of [[key, { poster: backdrop }], [key, { backdrop: backdrop + 'x' }], [identity(two), { backdrop }]] as const) {
    await expect(host.save({ action: 'art', key: item, art })).rejects.toThrow();
  }
  const cleared = await host.save({ action: 'art', key, art: { poster } });
  expect(cleared.art[key]).toEqual({ poster });
  await host.save({ action: 'art', key, art: {} });
});

it('persists admin artwork over a provider refresh and restores automatic choices', async () => {
  const key = identity(one),
    poster = 'https://image.tmdb.org/t/p/w500/new.jpg';
  await expect(kid.save({ action: 'art', key, art: { poster } })).rejects.toThrow();
  await expect(host.save({ action: 'art', key, art: { poster: 'https://example.com/file.png' } })).rejects.toThrow();
  await host.save({ action: 'art', key, art: { poster } });
  await (await getDb()).execute("UPDATE movies SET poster_path='refreshed.jpg' WHERE id=1");
  expect((await loadLibrary(1)).movies[0].poster_path).toBe(poster);
  expect((await kid.read(''))!.art).toEqual({});
  await host.save({ action: 'art', key, art: {} });
  expect((await loadLibrary(1)).movies[0].poster_path).toBe('refreshed.jpg');
});

it('saves specific episodes across reloads and filters clips by viewer permissions', async () => {
  const keys = ['episode-3', identity(one), 'episode-2'];
  const prefs = await host.save({ action: 'save', list: { ...list, members: keys, cover: 'episode-3' } });
  expect(prefs.lists[0].members).toEqual(keys);
  expect(prefs.clips?.map((i) => i.episodeRef)).toEqual([2, 3]);
  expect((await host.queue({ keys })).map((t) => t.id)).toEqual([3, 1, 2]);
  expect((await kid.read(''))!.clips).toEqual([]);
  expect((await kid.queue({ keys })).map((t) => t.id)).toEqual([1]);
  await expect(
    kid.save({ action: 'save', list: { ...list, shared: false, owner: 2, members: keys } })
  ).rejects.toThrow();
});
it('retains manual metadata through provider updates, unlocks individual fields and checks admin access', async () => {
  const key = identity(one);
  const change = {
    action: 'edit' as const,
    keys: [key],
    patch: { title: 'Edited', year: 1999, genres: ['Drama'], tags: ['Night'], sortTitle: 'AAA' },
  };
  await expect(kid.save(change)).rejects.toThrow();
  await host.save(change);
  await (await getDb()).execute("UPDATE movies SET title='New provider name' WHERE id=1");
  expect((await loadLibrary(1)).movies[0]).toMatchObject({ title: 'Edited', year: 1999, genres: '["Drama"]' });
  await host.save({ ...change, patch: { title: '', tags: ['Night', 'Rain'] }, appendTags: true });
  expect((await loadLibrary(1)).movies[0]).toMatchObject({
    title: 'New provider name',
    metadata: { tags: ['Night', 'Rain'], sortTitle: 'AAA' },
  });
  await expect(host.save({ ...change, patch: { year: 12 } })).rejects.toThrow();
});
it('resets unfinished positions just for the active profile', async () => {
  const db = await getDb();
  await db.execute(
    "INSERT OR REPLACE INTO profile_state(profile_id,media_type,media_id,progress_seconds) VALUES(1,'movie',1,100),(2,'movie',1,220)"
  );
  await host.save({ action: 'reset', key: identity(one) });
  expect((await loadLibrary(1)).movies[0].progress_seconds).toEqual(0);
  expect((await loadLibrary(2)).movies[0].progress_seconds).toEqual(220);
});

it('builds native filters and Surprise me from the same accessible titles and skips unavailable copies', async () => {
  fixture.db.raw.exec("UPDATE profile_state SET progress_seconds=42,last_watched_at=datetime('now') WHERE profile_id=1 AND media_type='movie' AND media_id=1");
  const browse = (options: Record<string, unknown>) =>
    web.route(viewer, 'POST', '/shelves/browse', {}, { profile: 1, ...options }) as Promise<{
      keys: string[]; fields: unknown[]; item?: Entry; track?: { type: string };
    }>;
  const sorted = await browse({ selections: { status: 'In progress', audio: 'English' } });
  expect(sorted.keys).toEqual([one.key]);
  expect(sorted.fields).toContainEqual(expect.objectContaining({ key: 'audio', selected: 'English' }));
  expect(JSON.stringify(sorted)).not.toContain(movie.file_path);
  const pick = await browse({ pick: 'Random movie', seen: [one.key] });
  expect(pick.item?.key).toBe(one.key);
  expect(pick.track?.type).toBe('movie');
  expect(JSON.stringify(pick)).not.toContain(movie.file_path);
  const episode = await browse({ pick: 'Random episode', keys: [series.key] });
  expect(episode.track).toMatchObject({ type: 'episode', resume: 0 });
  expect(await browse({ pick: 'Anything', keys: [two.key] })).not.toHaveProperty('track');
});

it('respects hidden, pinned and ordered rows without duplicating entries or sending private facts to Roku', async () => {
  const saved = (await host.save({ action: 'save', list: { ...list, members: [identity(one)] } })).lists[0];
  await host.save({ action: 'settings', settings: {
    noHero: true, hidden: ['recent'], pins: [saved.id], order: ['list-' + saved.id, 'continue'], dismissed: [identity(one)],
  } });
  const home = await web.route(viewer, 'GET', '/library', { profile: '1', tv: '1' }, {}) as {
    featured: unknown; rows: { id: string; keys: string[] }[];
  };
  expect(home.featured).toBeNull();
  expect(home.rows[0]).toMatchObject({ id: 'list-' + saved.id, keys: [one.key] });
  expect(home.rows.some((row) => row.id === 'continue' || row.id === 'recent')).toBe(false);
  expect(JSON.stringify(home)).not.toContain(movie.file_path);
});

it('keeps concurrent collection changes and multi-title edits atomic across transports', async () => {
  const saved = (await host.save({ action: 'save', list })).lists[0];
  const remote = (data: List) => web.route(viewer, 'POST', '/shelves/change', {}, {
    profile: 1, change: { action: 'save', list: data },
  });
  const edits = await Promise.allSettled([
    remote({ ...saved, name: 'From TV' }),
    host.save({ action: 'save', list: { ...saved, name: 'From desktop' } }),
  ]);
  expect(edits.filter(r => r.status === 'fulfilled')).toHaveLength(1);
  expect(edits.find(r => r.status === 'rejected')).toMatchObject({ reason: { status: 409 } });
  const previous = (await host.read(''))!;
  expect(previous.lists[0].version).toBe(saved.version + 1);
  expect(await web.route(viewer, 'GET', '/shelves', { profile: '1', since: previous.revision }, {})).toBeNull();
  await expect(host.save({ action: 'edit', keys: [identity(one), 'movie:999'], patch: { title: 'Roll back' } })).rejects.toThrow();
  expect((await host.read(''))?.edits).toEqual(previous.edits);
});
