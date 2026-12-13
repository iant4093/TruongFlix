import { afterEach, expect, it, vi } from 'vitest';
import { discover } from '../src/services/discovery/feed';
import { rank, type Pool } from '../src/services/discovery/rank';
import * as db from '../src/services/db';
import * as tmdb from '../src/services/tmdb';

vi.mock('../src/services/db', () => ({ readDiscoveryCache: vi.fn(), writeDiscoveryCache: vi.fn(), enrichDiscoveryHistory: vi.fn() }));
vi.mock('../src/services/tmdb', () => ({ getCatalog: vi.fn(), getRecommendations: vi.fn(), getPersonTitles: vi.fn(), getCatalogDetail: vi.fn() }));
afterEach(() => vi.resetAllMocks());

const film = { kind: 'movie' as const, id: 2, title: 'Test', year: 2024, overview: '', poster: null, backdrop: null, voteAverage: 8 };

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
  vi.mocked(tmdb.getRecommendations).mockResolvedValue([]);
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
