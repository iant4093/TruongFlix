import { beforeAll, afterAll, expect, it, vi } from 'vitest';
import Database from '@tauri-apps/plugin-sql';
import { getDb, loadLibrary } from '../src/services/db';
import { tvHome } from '../src/lib/shelfPlan';
import { libraryClient } from '../src/services/library';
import { buildMovieItem, buildSeriesItem } from '../src/store/selectors';
import { useLibraryStore } from '../src/store/useLibraryStore';
import { defaults, identity, members, results, surprisePool, tvBrowse, type Entry, type List } from '../src/lib/library';
import type { EpisodeRow, Profile, SeriesRow } from '../src/types/media';
import { movie } from './fixtures';
import { memoryDb } from './sqlite';

vi.mock('@tauri-apps/plugin-sql', () => ({ default: { load: vi.fn() } }));
vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (cmd: string, args: { paths: string[] }) =>
    cmd === 'check_paths' ? args.paths.map((s) => s !== 'offline') : null
  ),
}));

const sqlite = memoryDb();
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
  vi.mocked(Database.load).mockResolvedValue(sqlite as never);
  const db = await getDb();
  await db.execute("INSERT OR IGNORE INTO profiles(id,name,color) VALUES(1,'Viewer','red'),(2,'Kids','green')");
  await db.execute(
    "INSERT INTO movies (id,tmdb_id,title,file_path,raw_filename,file_mtime) VALUES (1,100,'Film','a.mkv','a.mkv',1)"
  );
  useLibraryStore.setState({ reload: vi.fn(async () => {}) });
});
afterAll(() => sqlite.raw.close());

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
  expect(await kid.queue({ keys })).toEqual([queued[1]]);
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
    "INSERT INTO profile_state(profile_id,media_type,media_id,progress_seconds) VALUES(1,'movie',1,100),(2,'movie',1,220)"
  );
  await host.save({ action: 'reset', key: identity(one) });
  expect((await loadLibrary(1)).movies[0].progress_seconds).toEqual(0);
  expect((await loadLibrary(2)).movies[0].progress_seconds).toEqual(220);
});

it('builds native filters and Surprise me from the same accessible titles and skips unavailable copies', async () => {
  const index = {
    facts: {
      [identity(one)]: {
        audio: ['English'],
        minutes: 75,
        left: 15,
        added: '2026',
        partial: true,
        locations: ['/private/movies'],
      },
    },
    franchises: [],
  };
  const catalog = [one, two, series];
  const sorted = await tvBrowse(
    catalog,
    index,
    { selections: { status: 'In progress', audio: 'English' } },
    host.queue
  );
  expect(sorted.keys).toEqual([one.key]);
  expect(sorted.fields).toContainEqual(expect.objectContaining({ key: 'audio', selected: 'English' }));
  expect(JSON.stringify(sorted)).not.toContain('/private');
  const movie = await tvBrowse(catalog, index, { pick: 'Random movie', seen: [one.key] }, host.queue);
  expect(movie.item?.key).toBe(one.key);
  expect(movie.track?.type).toBe('movie');
  expect(JSON.stringify(movie)).not.toContain('/private');
  const episode = await tvBrowse(catalog, index, { pick: 'Random episode', keys: [series.key] }, host.queue);
  expect(episode.track).toMatchObject({ type: 'episode', resume: 0 });
  expect(await tvBrowse(catalog, index, { pick: 'Anything', keys: [two.key] }, host.queue)).not.toHaveProperty('track');
});

it('respects hidden, pinned and ordered rows without duplicating entries or sending private facts to Roku', () => {
  const index = {
    facts: {
      [identity(one)]: { locations: ['private folder'], added: '2026', left: 30, minutes: 75 },
    },
    franchises: [],
  };
  const home = tvHome(
    [one, series],
    [one],
    index,
    {
      settings: {
        noHero: true,
        hidden: ['recent'],
        pins: [2],
        order: ['list-2', 'continue'],
        dismissed: [identity(one)],
      },
      people: [],
      art: {},
      lists: [{ ...list, id: 2 }],
      revision: 'x',
    },
    one
  );
  expect(home.featured).toBeNull();
  expect(home.rows[0]).toMatchObject({ id: 'list-2', keys: [one.key] });
  expect(home.rows.some((row) => row.id === 'continue' || row.id === 'recent')).toBe(false);
  expect(JSON.stringify(home)).not.toContain('private folder');
});
