import { expect, it, vi, afterEach } from 'vitest';
import { rank, taste, type Pool, type RankInput } from '../src/services/discovery/rank';
import { fitTaste } from '../src/services/discovery/model';
import type { HistorySignal } from '../src/types/recommendations';
import { getCatalog, setApiKey, type SearchResult } from '../src/services/tmdb';

const item = (id: number, genre = 'Drama', overview = ''): SearchResult => ({
  id, kind: 'movie', title: 'Film ' + id, overview, genres: [genre], poster: '/poster.jpg', backdrop: null, year: 2020, voteAverage: 7,
});
const today = '2026-12-12';
const now = Date.parse(today);
const watched: HistorySignal = { kind: 'movie', tmdbId: 1, title: 'Lost film', day: today, duration: 6000, seconds: 5500, genres: ['Mystery'] };
const profile: RankInput = { name: 'Lee', kind: 'movie', seeds: [], pools: [], owned: [], today };
const pool: Pool = { source: 'trending', title: 'Trending', items: Array.from({ length: 40 }, (_, i) => item(i + 1, i % 2 ? 'Mystery' : 'Comedy')) };

it('uses history after deletion, caps a binge, ignores previews and gives rewatches more weight', () => {
  const signal = (seconds: number) => taste('movie', [{ ...watched, seconds }], [], [], now);
  expect(signal(30)).toEqual([]);
  expect(signal(10000)[0].weight).toBeGreaterThan(signal(5800)[0].weight);
  const binge = taste('tv', Array.from({ length: 100 }, (_, i) => ({ ...watched, kind: 'tv', episode: i + 1, season: 2 })), [], [], now);
  expect(binge).toHaveLength(1);
  expect(binge[0].weight).toBeLessThanOrEqual(1.6);
  expect(binge[0].season).toBe(2);
  const rows = rank({ ...profile, seeds: signal(5800), pools: [pool] });
  expect(rows[0].title).toContain('Lee');
  expect(rows[0].items[0].genres).toEqual(['Mystery']);
  expect(rows.flatMap(r => r.items).some(i => i.id === 1)).toBe(false);
});

it('keeps IDs scoped to the media kind, deduplicates rows, and respects negative feedback', () => {
  const seeds = taste('movie', [], [
    { item: item(1), value: 'hide' }, { item: item(2), value: 'dislike' },
    { item: { ...item(3), kind: 'tv' }, value: 'hide' },
  ], [], now);
  const rows = rank({ ...profile, seeds, pools: [pool, { ...pool, title: 'New', source: 'new' }], owned: ['movie:5'] });
  const ids = rows.flatMap(r => r.items.map(i => i.id));
  expect(ids).toContain(3);
  for (const id of [1, 2, 5]) expect(ids).not.toContain(id);
  expect(new Set(ids).size).toBe(ids.length);
  expect(rank({ ...profile, seeds, pools: [pool] })[0].title).toBe('Trending');
});

it('ranks held-out plots using context and learns genres from positive and negative examples', () => {
  const training = Array.from({ length: 14 }, (_, i) => ({
    item: i % 2 ? item(i + 1, 'Mystery', 'detective investigates missing evidence underground conspiracy')
      : item(i + 1, 'Comedy', 'romantic wedding festival laughter family'),
    weight: i % 2 ? 1 : -1,
  }));
  const heldOut = [item(55, 'Drama', 'missing detective conspiracy'), item(56, 'Drama', 'wedding romantic laughter'),
    item(57, 'Comedy'), item(58, 'Mystery')];
  const model = fitTaste(training, heldOut);
  expect(model.learned).toBe(true);
  expect(model.score(0)).toBeGreaterThan(model.score(1));
  expect(model.score(3)).toBeGreaterThan(model.score(2));
  expect(fitTaste(training.slice(0, 3), heldOut).learned).toBe(false);
});

afterEach(() => { setApiKey(''); vi.unstubAllGlobals(); });

it('uses the correct TV discovery filters and returns poster metadata without per-title calls', async () => {
  setApiKey('test-key');
  const request = vi.fn(async (_url: string) => new Response(JSON.stringify({ results: [
    { id: 4, name: 'Show', genre_ids: [10765], vote_average: 8, original_language: 'fr' },
    { id: 5, adult: true },
  ] })));
  vi.stubGlobal('fetch', request);
  const page = await getCatalog('tv', 'top', 2, '', { genre: 'Sci-Fi & Fantasy', rating: 7, language: 'fr', year: 2021, limited: true });
  expect(request).toHaveBeenCalledTimes(1);
  const url = new URL(request.mock.calls[0][0]);
  expect(url.pathname).toBe('/3/discover/tv');
  expect(Object.fromEntries(url.searchParams)).toMatchObject({ first_air_date_year: '2021', with_original_language: 'fr', 'vote_average.gte': '7', with_genres: '10765', with_type: '2', page: '2' });
  expect(page.items).toMatchObject([{ id: 4, title: 'Show', genres: ['Sci-Fi & Fantasy'], language: 'fr' }]);
});

it('keeps current-format favorites and recent shows in large mixed histories without dropping exclusions', () => {
  const negatives = Array.from({ length: 300 }, (_, i) => ({ item: item(i + 10), value: 'dislike' as const }));
  const mixed = taste('movie', [watched], negatives, [], now);
  expect(mixed).toHaveLength(301);
  expect(mixed.slice(0, 256).some(s => s.item.id === 1)).toBe(true);
  const movies = Array.from({ length: 300 }, (_, i) => ({ ...watched, tmdbId: i + 10 }));
  const series = { ...item(2), kind: 'tv' as const };
  const seed = taste('tv', movies, [], [series], now);
  expect(seed.slice(0, 256).some(s => s.item.kind === 'tv' && s.item.id === 2)).toBe(true);

  const shows = Array.from({ length: 300 }, (_, i) => ({ item: { ...series, id: i + 10 }, value: 'love' as const }));
  const recent = { ...watched, kind: 'tv' as const, season: 3 };
  const older = { ...recent, day: '2025-06-01', season: 1 };
  const picks = taste('tv', [older, recent], shows, [], now);
  expect(picks.slice(0, 256).find(s => s.item.id === 1)).toMatchObject({ lastWatchedDay: today, season: 3 });
});

it('preserves known genres, cast and themes when a sparse rating replaces a watch signal', () => {
  const original = { ...watched, keywords: ['espionage'], people: ['Actor'], overview: 'A missing detective.' };
  const rated = { ...item(1), genres: [], overview: '' };
  const [seed] = taste('movie', [original], [{ item: rated, value: 'love' }], [], now);
  expect(seed.item).toMatchObject({ genres: ['Mystery'], keywords: ['espionage'], people: ['Actor'], overview: original.overview });
  expect(seed.reason).toBe('loved');
});

it('does not force a disliked genre into Top Picks just to vary the first row', () => {
  const feedback = [{ item: item(88, 'Horror'), value: 'dislike' as const }];
  const seeds = taste('movie', [watched], feedback, [], now);
  const items = Array.from({ length: 20 }, (_, i) => item(i + 10, i < 15 ? 'Mystery' : 'Horror'));
  const [top] = rank({ ...profile, seeds, pools: [{ ...pool, items }] });
  expect(top.items).toHaveLength(12);
  expect(top.items.every(i => i.genres?.includes('Mystery'))).toBe(true);
});

it('keeps owned titles out of a sparse offline fallback', () => {
  expect(rank({ ...profile, owned: ['movie:8'], seeds: [], pools: [{ ...pool, items: [item(8)] }] })).toEqual([]);
});

it('keeps complete cards across credit and catalog matches and omits undated or artless projects', () => {
  const film = { ...item(2), votes: 450, overview: 'A story', releaseDate: '2020-01-01' };
  const credit = { ...film, poster: null, year: null, releaseDate: null, genres: [], voteAverage: 0, overview: '', people: ['Actor'] };
  const rows = rank({ ...profile, pools: [
    { ...pool, items: [film, { ...item(3), poster: null }, { ...item(4), year: null }, { ...item(5), title: 'Untitled' }] },
    { source: 'person', title: 'More from Actor', items: [credit] },
  ] });
  expect(rows.flatMap(row => row.items)).toEqual([{ ...film, people: ['Actor'] }]);
});

it('fills longer unique rows and reserves candidates for Hidden Gems before filling broad recommendations', () => {
  const gems = Array.from({ length: 55 }, (_, i) => ({ ...item(i + 100), votes: 100, voteAverage: 8 }));
  const rows = rank({ ...profile, seeds: taste('movie', [watched], [], [], now), pools: [
    { ...pool, items: [...pool.items, ...gems.slice(0, 8)] },
    { source: 'gems', title: 'Hidden Gems', items: gems },
    { source: 'top', title: 'Top Rated', items: Array.from({ length: 40 }, (_, i) => item(i + 200)) },
  ] });
  const ids = rows.flatMap(r => r.items.map(i => i.id));
  expect(new Set(ids).size).toBe(ids.length);
  expect(rows.find(r => r.title === 'Hidden Gems')?.items.length).toBeGreaterThanOrEqual(21);
  expect(rows.find(r => r.title === 'Trending')?.items.length).toBeGreaterThan(14);
  expect(rows[0].items.length).toBeGreaterThan(14);
});

it('requests a bounded vote count for Hidden Gems on movies and TV', async () => {
  setApiKey('fixture');
  const request = vi.fn(async (_url: string) => new Response(JSON.stringify({ results: [] })));
  vi.stubGlobal('fetch', request);
  for (const kind of ['movie', 'tv'] as const) {
    await getCatalog(kind, 'discover', 3, '', { rating: 7, minVotes: 40, maxVotes: 1499 });
    const url = new URL(request.mock.calls.at(-1)![0]);
    expect(url.pathname).toBe('/3/discover/' + kind);
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      'vote_count.gte': '40', 'vote_count.lte': '1499', 'vote_average.gte': '7', page: '3',
    });
  }
});

it('can still find gems in overlapping cached catalogs without a dedicated response', () => {
  const gems = Array.from({ length: 50 }, (_, i) => ({ ...item(i + 50), votes: 100, voteAverage: 8 }));
  const rows = rank({ ...profile, suppressed: [51], owned: ['movie:52'], pools: [
    { ...pool, items: pool.items },
    { source: 'top', title: 'Top Rated', items: [...gems, ...gems] },
    { source: 'popular', title: 'Popular', items: gems },
  ] });
  const ids = rows.flatMap(row => row.items.map(i => i.id));
  expect(rows.find(row => row.title === 'Hidden Gems')?.items.length).toBeGreaterThan(14);
  expect(new Set(ids).size).toBe(ids.length);
  expect(ids).not.toContain(51);
  expect(ids).not.toContain(52);
  expect(rows.find(row => row.title === 'Trending')?.items).toHaveLength(36);
});
