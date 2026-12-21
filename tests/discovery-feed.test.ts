import { afterEach, expect, it, vi } from 'vitest';
import { discover } from '../src/services/discovery/feed';
import { rank, type Pool } from '../src/services/discovery/rank';
import * as db from '../src/services/db';
import * as tmdb from '../src/services/tmdb';

vi.mock('../src/services/db', () => ({ readDiscoveryCache: vi.fn(), writeDiscoveryCache: vi.fn(), enrichDiscoveryHistory: vi.fn() }));
vi.mock('../src/services/tmdb', () => ({ getCatalog: vi.fn(), getRecommendations: vi.fn(), getPersonTitles: vi.fn(), getCatalogDetail: vi.fn() }));
afterEach(() => vi.resetAllMocks());

const film = { kind: 'movie' as const, id: 2, title: 'Test', year: 2024, overview: '', poster: '/poster.jpg', backdrop: null, voteAverage: 8 };

it('uses stale cached titles when discovery is offline without mixing profiles or TMDB keys into storage', async () => {
  vi.mocked(db.readDiscoveryCache).mockImplementation(async key => key === 'browse:1:movie:trending' ? { time: 0, items: [film] } : null);
  vi.mocked(tmdb.getCatalog).mockRejectedValue(new Error('Offline'));
  const show = vi.fn();
  await discover(5, 'movie', [], () => true, show);
  expect(show.mock.calls[0][0][0].items).toEqual([film]);
  expect(show.mock.calls.at(-1)?.[1]).toBe(true);
  expect(db.writeDiscoveryCache).not.toHaveBeenCalled();
});

it('brings back watched shows only when another season has aired', async () => {
  const tv = { ...film, kind: 'tv' as const };
  vi.mocked(tmdb.getCatalog).mockResolvedValue({ items: [tv], pages: 1 });
  vi.mocked(tmdb.getRecommendations).mockResolvedValue({items: [], pages: 1});
  vi.mocked(tmdb.getCatalogDetail).mockResolvedValue({ ...tv, genres: ['Drama'], keywords: ['family'], lastSeason: 3 } as never);
  const seeds = [{ item: tv, reason: 'watched', weight: 1, watched: true, season: 2 }];
  let pools: Pool[] = [];
  await discover(1, 'tv', seeds, () => true, result => { pools = result; });
  const rows = rank({ kind: 'tv', pools, name: 'Sam', today: '2026-12-12', owned: ['tv:2'], seeds });
  expect(rows[0].title).toBe('New Seasons of Shows You Watched');
  expect(rows[0].items[0].id).toBe(tv.id);
  expect(db.enrichDiscoveryHistory).toHaveBeenCalledWith(1, expect.objectContaining({ id: tv.id }));
});

it('drops results when a profile switches before a request completes', async () => {
  let active = true;
  vi.mocked(tmdb.getCatalog).mockImplementation(async () => {
    active = false;
    return { items: [film], pages: 1 };
  });
  const show = vi.fn();
  await discover(1, 'movie', [], () => active, show);
  expect(show).not.toHaveBeenCalled();
  expect(db.writeDiscoveryCache).not.toHaveBeenCalled();
});

it('includes recent shows alongside strong ratings and publishes a warm cache once without saved episode data', async () => {
  const tv = { ...film, kind: 'tv' as const };
  const favorites = [3, 4, 5, 6].map(id => ({ item: { ...tv, id }, weight: 2, reason: 'loved' }));
  const recent = { item: tv, reason: 'watched', weight: 1, watched: true, season: 2, lastWatchedDay: '2026-12-01' };
  const legacy = { ...tv, lastSeason: 3, selection: { season: 1, episode: 2 } };
  vi.mocked(db.readDiscoveryCache).mockImplementation(async key => ({
    time: Date.now(), items: key.endsWith('detail:2') ? [legacy] : [{ ...tv, id: 99 }],
  }));
  const show = vi.fn();
  await discover(1, 'tv', [...favorites, recent], () => true, show);
  expect(show).toHaveBeenCalledTimes(1);
  const rows: Pool[] = show.mock.calls[0][0];
  const item = rows.find(p => p.source === 'returning')?.items[0];
  expect(item?.id).toBe(2);
  expect(item).not.toHaveProperty('selection');
  expect(tmdb.getCatalogDetail).not.toHaveBeenCalled();
});

it('loads deeper catalog pages within three workers and keeps earlier results when a later page fails', async () => {
  let active = 0, peak = 0;
  vi.mocked(tmdb.getCatalog).mockImplementation(async (_, list, page = 1, _query, filters) => {
    peak = Math.max(peak, ++active);
    await Promise.resolve();
    active--;
    if (list === 'trending' && page > 1) throw new Error('Offline');
    return { items: [{ ...film, id: page }], pages: filters?.minVotes ? 500 : list === 'top' ? 1 : 10 };
  });
  let pools: Pool[] = [];
  await discover(1, 'movie', [], () => true, result => { pools = result; });
  expect(peak).toBeLessThanOrEqual(3);
  const ids = (source: Pool['source']) => pools.find(p => p.source === source)?.items.map(i => i.id);
  expect(ids('gems')).toEqual([1, 2, 3]);
  expect(ids('new')).toBeUndefined();
  expect(ids('trending')).toEqual([1]);
  expect(ids('top')).toEqual([1]);
  expect(ids('popular')).toEqual([1, 2]);
  expect(tmdb.getCatalog).toHaveBeenCalledTimes(12);
});

it('shows a recent single-page cache immediately and replaces it with the deeper feed', async () => {
  vi.mocked(db.readDiscoveryCache).mockImplementation(async key => key === 'browse:1:movie:trending' ? { time: Date.now(), items: [film] } : null);
  vi.mocked(tmdb.getCatalog).mockImplementation(async (_, list, page) => ({
    items: list === 'trending' ? [{ ...film, id: page! + 10 }] : [], pages: 2,
  }));
  const show = vi.fn();
  await discover(1, 'movie', [], () => true, show);
  expect(show.mock.calls[0][0][0].items).toEqual([film]);
  expect(show.mock.calls.at(-1)?.[0][0].items).toMatchObject([{ id: 11 }, { id: 12 }]);
  expect(db.writeDiscoveryCache).toHaveBeenCalledWith('browse:2:movie:trending', show.mock.calls.at(-1)?.[0][0].items);
});

it('continues Hidden Gems beyond the preview and excludes owned, hidden and off-category titles', async () => {
  const { categoryShelves, preview } = await import('../src/services/discovery/category');
  vi.mocked(tmdb.getCatalog).mockImplementation(async (_, __, page = 1) => ({
    pages: 5, items: Array.from({ length: 20 }, (_, i) => ({ ...film, id: page * 20 + i, votes: i === 0 ? 2000 : 150 })),
  }));
  const source = 'gems' as const;
  const items = await preview('movie', { source }, () => true);
  const input = { kind: film.kind, name: 'Sam', today: '2026-12-12', seeds: [], owned: ['movie:81'],
    suppressed: [82], pools: [{ source, title: 'Hidden Gems', items }] };
  let active = true;
  const [row] = categoryShelves(input, rank(input), () => active);
  const next = await row.loadPage!(1);
  expect(next.pages).toBe(2);
  const ids = [...row.items, ...next.items].map(i => i.id);
  expect(new Set(ids).size).toBe(74);
  expect(ids).toHaveLength(74);
  expect(ids).toContain(99);
  for (const id of [80, 81, 82]) expect(ids).not.toContain(id);
  active = false;
  await expect(row.loadPage!(2)).rejects.toMatchObject({ name: 'AbortError' });
  expect(tmdb.getCatalog).toHaveBeenCalledTimes(4);
});

it('keeps the same profile and falls back to local ranking if the category worker fails', async () => {
  const { categoryShelves } = await import('../src/services/discovery/category');
  const terminate = vi.fn();
  vi.stubGlobal('Worker', class {
    terminate = terminate;
    onerror?: () => void;
    postMessage() { queueMicrotask(() => this.onerror?.()); }
  });
  try {
    vi.mocked(tmdb.getCatalog).mockResolvedValue({ items: [film, { ...film, id: 13 }], pages: 1 });
    const input = { kind: film.kind, name: 'Viewer', today: '2026-12-12', seeds: [{ item: film, reason: 'liked', weight: 1 }],
      owned: ['movie:2'], pools: [{ title: 'Popular', source: 'popular' as const, items: [] }] };
    const [shelf] = categoryShelves(input, [{ key: 'popular', title: 'Popular', items: [] }], () => true);
    expect((await shelf.loadPage!(1)).items.map(t => t.id)).toEqual([13]);
    expect(terminate).toHaveBeenCalledTimes(1);
  } finally { vi.unstubAllGlobals(); }
});

it('uses a neutral genre spotlight and requires independent support for actor and genre rows', async () => {
  vi.mocked(db.readDiscoveryCache).mockResolvedValue({ time: Date.now(), items: [film] });
  const anchor = { item: { ...film, genres: ['Comedy', 'Drama'], people: ['Actor', 'Actor'] },
    weight: 1.6, reason: 'watched', watched: true };
  const rowsFor = async (seeds: typeof anchor[]) => {
    let rows: Pool[] = [];
    await discover(1, 'movie', seeds, () => true, result => { rows = result; });
    return rows;
  };
  const saved = await rowsFor([{ ...anchor, weight: 0.4, reason: 'saved', watched: false }]);
  expect(saved.some(p => p.source === 'related' || p.source === 'person')).toBe(false);
  const one = await rowsFor([anchor]);
  expect(one.filter(p => p.source === 'related')).toHaveLength(1);
  expect(one.some(p => p.source === 'person')).toBe(false);
  const genres = one.filter(p => p.source === 'genre');
  expect(genres).toHaveLength(1);
  expect(genres[0].title).toMatch(/^Spotlight on /);
  expect(anchor.item.genres).not.toContain(genres[0].param);
  const similar = [3, 4].map(id => ({ ...anchor, item: { ...anchor.item, id } }));
  const different = { ...anchor, item: { ...film, id: 5, genres: ['Crime'], people: ['Other'] } };
  const many = await rowsFor([anchor, ...similar, different]);
  expect(many.filter(p => p.source === 'related').map(p => p.param)).toEqual(['2', '5']);
  expect(many.filter(p => p.source === 'person').map(p => p.param)).toEqual(['Actor']);
  expect(many.filter(p => p.source === 'genre').map(p => p.title)).toContain('Comedy Favorites');
  expect(tmdb.getCatalog).not.toHaveBeenCalled();
});

it('continues Top Picks across broad charts and related titles within the three-source budget', async () => {
  const { categoryShelves } = await import('../src/services/discovery/category');
  vi.mocked(tmdb.getCatalog).mockImplementation(async (_, list) => ({
    items: [{ ...film, id: list === 'trending' ? 3 : 4 }], pages: 1,
  }));
  vi.mocked(tmdb.getRecommendations).mockResolvedValue({ items: [{ ...film, id: 5 }], pages: 1 });
  const pools = (['genre', 'related', 'popular', 'trending', 'top'] as const).map(source => ({
    source, title: source, items: [], param: source === 'related' ? '2' : source === 'genre' ? 'Comedy' : undefined,
  }));
  const input = { kind: film.kind, name: 'Sam', today: '2026-12-12', owned: [], pools,
    seeds: [{ item: film, weight: 1, watched: true, reason: 'watched' }] };
  const [row] = categoryShelves(input, [{ key: 'picks', title: 'Top Picks', items: [] }], () => true);
  const page = await row.loadPage!(1);
  expect(page.items.map(i => i.id).sort()).toEqual([3, 4, 5]);
  expect(tmdb.getRecommendations).toHaveBeenCalledTimes(1);
  expect(vi.mocked(tmdb.getCatalog).mock.calls.map(call => call[1]).sort()).toEqual(['popular', 'trending']);
});

it('rotates distinct interests across days without extra catalog sources or feedback', async () => {
  vi.useFakeTimers();
  try {
    vi.mocked(db.readDiscoveryCache).mockImplementation(async key => ({
      time: Date.now(), items: key.includes(':detail:') ? [] : [film],
    }));
    const seeds = Array.from({ length: 8 }, (_, i) => ({
      reason: 'watched', watched: true, weight: 0.95,
      item: { ...film, id: i + 1, genres: ['Drama', i < 6 ? 'Crime' : 'Romance'] },
    }));
    const load = async (day: number) => {
      vi.setSystemTime(new Date(2026, 11, day, 12));
      let rows: Pool[] = [];
      await discover(1, 'movie', seeds, () => true, data => { rows = data; });
      const related = rows.filter(p => p.source === 'related');
      expect(related.map(p => p.param).sort()).toEqual(['1', '7']);
      expect(rows.filter(p => p.source === 'genre')).toHaveLength(2);
      return rows.find(p => p.title.endsWith(' Favorites'))?.param;
    };
    const first = await load(14);
    expect(await load(14)).toBe(first);
    expect([first, await load(15)].sort()).toEqual(['Crime', 'Romance']);
  } finally { vi.useRealTimers(); }
});

it('keeps the story filter and profile exclusions on subsequent theme pages', async () => {
  const { categoryShelves } = await import('../src/services/discovery/category');
  const hit = { ...film, overview: 'An undercover agent goes missing.' };
  const items = Array.from({ length: 8 }, (_, i) => ({ ...hit, id: 10 + i }));
  const input = { kind: 'movie' as const, seeds: [], owned: ['movie:21'], name: 'A', today: '2026-12-10',
    pools: [{ source: 'popular' as const, title: 'Popular', items }] };
  const [shelf] = categoryShelves(input, rank(input), () => true);
  expect(shelf.title).toBe('Spies & Undercover Missions');
  expect(tmdb.getCatalog).not.toHaveBeenCalled();
  vi.mocked(tmdb.getCatalog).mockResolvedValue({ items: [film, { ...hit, id: 20 }, { ...hit, id: 21 }], pages: 2 });
  expect((await shelf.loadPage!(1)).items.map(i => i.id)).toEqual([20]);
});
