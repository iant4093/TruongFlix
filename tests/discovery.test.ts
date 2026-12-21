import { expect, it, vi, afterEach } from 'vitest';
import { rank, rankCategory, taste, type Pool, type RankInput } from '../src/services/discovery/rank';
import { fitTaste } from '../src/services/discovery/model';
import { interests, spotlight } from '../src/services/discovery/interests';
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

it('keeps the first five picks broad after one watch and learns from independent completions', () => {
  const genres = ['Mystery', 'Action', 'Romance', 'Drama', 'Comedy', 'Adventure', 'Crime', 'Thriller'];
  const plots = ['A missing detective investigates an unsolved crime', 'secret agent chases enemies',
    'lovers discover romance', 'people tell stories', 'fun at a wedding', 'hunting lost treasure',
    'violent gang warfare', 'winter survival thriller'];
  const source = (source: Pool['source'], start: number): Pool => ({
    source, title: source, items: Array.from({ length: source === 'gems' ? 60 : 40 }, (_, i) => {
      const index = source === 'related' ? 0 : i % genres.length;
      return { ...item(start + i, genres[index], plots[index]), votes: 1000, backdrop: '/wide.jpg',
        voteAverage: source === 'related' ? 6.7 + (i % 6) / 10 : 7 + (i * 17 % 14) / 10 };
    }),
  });
  const pools = [source('trending', 100), source('popular', 200), source('related', 300), source('top', 400), source('gems', 500)];
  const picks = (count: number) => {
    const history = Array.from({ length: count }, (_, i) => ({ ...watched, tmdbId: i + 1, overview: plots[0] }));
    return rank({ ...profile, pools, seeds: taste('movie', history, [], [], now) })[0].items.slice(0, 5).map(i => i.genres![0]);
  };
  const early = picks(1);
  expect(new Set(early).size).toBeGreaterThanOrEqual(4);
  expect(early).toContain('Mystery');
  expect(picks(1)).toEqual(early);
  const established = picks(12);
  expect(established.filter(g => g === 'Mystery').length).toBeGreaterThan(early.filter(g => g === 'Mystery').length);
  expect(new Set(established).size).toBeGreaterThan(1);
});

it('keeps weak history from claiming favorites or activating the classifier', () => {
  const saved = Array.from({ length: 30 }, (_, i) => item(i + 100, 'Comedy'));
  const negatives = [200, 201].map(id => ({ item: item(id), value: 'dislike' as const }));
  const other = { ...item(202, 'Comedy'), kind: 'tv' as const };
  const seeds = taste('movie', [{ ...watched, seconds: 3100 }], [...negatives, { item: other, value: 'love' }], saved, now);
  const rows = rank({ ...profile, pools: [pool], seeds });
  expect(rows[0].key).toBe('trending');
  expect(rows.some(r => r.key === 'picks' || r.key === 'different')).toBe(false);
  expect(Object.values(rows[0].reasons!)).not.toContain('Because you enjoy Comedy');
  expect(fitTaste(seeds, pool.items).learned).toBe(false);
});

it('hides an exact title without treating its genre or an old partial watch as a veto', () => {
  const seeds = taste('movie', [watched, { ...watched, tmdbId: 70, day: '2026-10-01', seconds: 200, genres: ['Comedy'] }],
    [{ item: item(80, 'Drama'), value: 'hide' }], [], now);
  const items = [item(80), item(81), item(82, 'Comedy'), item(83, 'Mystery')];
  const [row] = rank({ ...profile, seeds, pools: [{ ...pool, items }] });
  expect(row.key).toBe('picks');
  expect(row.items.map(i => i.id).sort()).toEqual([81, 82, 83]);
});

it('assembles one themed shelf from eligible genre intersections and never repeats its titles', () => {
  const items = Array.from({ length: 20 }, (_, i) => ({ ...item(i + 1), genres: ['Crime', 'Thriller'] }));
  const catalog: Pool = { source: 'popular', title: 'Popular', items: [
    ...items, item(88, 'Crime'), item(89, 'Thriller'), { ...items[0], id: 90, releaseDate: '2027-01-01' },
  ] };
  const rows = rank({ ...profile, pools: [catalog], owned: ['movie:2'], suppressed: [3] });
  const row = rows.find(r => r.title === 'Crime Thrillers')!;
  expect(row.items.length).toBeGreaterThanOrEqual(8);
  expect(row.items.every(i => i.genres?.includes('Crime') && i.genres.includes('Thriller'))).toBe(true);
  const ids = rows.flatMap(r => r.items.map(i => i.id));
  expect(new Set(ids).size).toBe(ids.length);
  for (const id of [2, 3, 90]) expect(ids).not.toContain(id);
  expect(rank({ ...profile, pools: [{ ...catalog, items: items.slice(0, 7) }] }).some(r => r.key.startsWith('theme:'))).toBe(false);
});

it('sorts chart categories by what they promise even with strong personal preferences', () => {
  const seeds = taste('movie', Array.from({ length: 15 }, (_, i) => ({ ...watched, tmdbId: 100 + i })), [], [], now);
  const items = [item(1, 'Mystery'), { ...item(2, 'Drama'), voteAverage: 9 }, { ...item(3), voteAverage: 8 }];
  const ids = (source: Pool['source'], titles = items) => rankCategory({
    ...profile, seeds, pools: [{ source, title: source, items: titles }],
  }, source).map(i => i.id);
  expect(ids('top')).toEqual([2, 3, 1]);
  expect(ids('popular')).toEqual([1, 2, 3]);
  expect(ids('upcoming', items.map((i, index) => ({ ...i, releaseDate: ['2027-03-01', '2027-02-01', '2027-01-01'][index] })))).toEqual([3, 2, 1]);
});

it('counts a binge once, gives ratings more weight and caps other formats and bulk saves', () => {
  const episode = { ...watched, kind: 'tv' as const, season: 1 };
  const binge = Array.from({ length: 40 }, (_, episodeNumber) => ({ ...episode, episode: episodeNumber + 1 }));
  const series = { ...item(1, 'Mystery'), kind: 'tv' as const };
  const one = interests('tv', taste('tv', [episode], [], [], now));
  const season = interests('tv', taste('tv', binge, [], [], now));
  const loved = interests('tv', taste('tv', binge, [{ item: series, value: 'love' }], [], now));
  const saved = Array.from({ length: 100 }, (_, i) => ({ ...series, id: 10 + i, genres: ['Drama'] }));
  const hints = interests('tv', taste('tv', [watched], [], saved, now));
  expect(season.confidence).toBe(one.confidence);
  expect(season.genres.repeated).toEqual([]);
  expect(loved.confidence).toBeGreaterThan(one.confidence);
  expect(hints.confidence).toBeLessThanOrEqual(one.confidence + 1e-10);
  expect(hints.personal).toBe(false);
  expect(hints.anchors).toEqual([]);
  expect(spotlight('tv', 20, hints.genres.totals)).not.toBe(spotlight('tv', 21, hints.genres.totals));
});

it('does not reuse a single related source for an extra themed row', () => {
  const items = Array.from({ length: 40 }, (_, i) => ({ ...item(i + 2), genres: ['Crime', 'Drama'] }));
  const rows = rank({ ...profile, seeds: taste('movie', [watched], [], [], now),
    pools: [{ source: 'related', title: 'Because you watched', param: '1', items }] });
  expect(rows.map(r => r.key)).toEqual(['picks', 'related:1']);
});

it('keeps a smaller recurring interest visible without ratings, even when every movie shares a tag', () => {
  const crime = 'A detective investigates evidence from a murder conspiracy';
  const romance = 'A wedding planner falls in love at a romantic festival';
  const history = Array.from({ length: 20 }, (_, i) => ({
    ...watched, tmdbId: i + 1, genres: ['Drama', i < 18 ? 'Crime' : 'Romance'], overview: i < 18 ? crime : romance,
  }));
  const seeds = taste('movie', history, [], [], now);
  const { examples, groups } = interests('movie', seeds);
  expect(groups).toEqual(['Crime', 'Romance']);
  const items = Array.from({ length: 30 }, (_, i) => ({
    ...item(i + 100, 'Drama', i < 24 ? crime : romance), genres: ['Drama', i < 24 ? 'Crime' : 'Romance'],
  }));
  const model = fitTaste(examples, items, groups);
  expect(model.learned).toBe(false);
  expect(model.score(24)).toBeGreaterThan(fitTaste(examples, items).score(24));
  const input = { ...profile, seeds, pools: [{ ...pool, items }] };
  const [top] = rank(input);
  expect(top.items.slice(0, 5).some(i => i.genres?.includes('Romance'))).toBe(true);
  expect(top.items.slice(0, 5).some(i => i.genres?.includes('Crime'))).toBe(true);
  expect(rankCategory(input, 'picks').slice(0, 5)).toEqual(top.items.slice(0, 5));
  // Removing a watch must also retire a group that no longer has support.
  const fewer = taste('movie', history.slice(0, -1), [], [], now);
  expect(interests('movie', fewer).groups).toEqual([]);
});

it('does not split one repeated genre combination into multiple tastes or learn them from a watchlist', () => {
  const history = [1, 2, 3, 4].map(tmdbId => ({ ...watched, tmdbId, genres: ['Action', 'Adventure'] }));
  const seeds = taste('movie', history, [], [item(11, 'Crime'), item(12, 'Crime')], now);
  expect(interests('movie', seeds).groups).toEqual([]);
  const mixed = Array.from({ length: 20 }, (_, i) => ({ ...watched, tmdbId: i + 1,
    genres: [['Horror', 'Animation', 'Comedy', 'Romance'][i % 4]] }));
  expect(interests('movie', taste('movie', mixed, [], [], now)).groups).toHaveLength(3);
});

it('keeps the spotlight exploring when every genre has been sampled', () => {
  const totals = new Map(['Comedy', 'Mystery', 'Animation', 'Documentary', 'Action & Adventure',
    'Crime', 'Drama', 'Sci-Fi & Fantasy', 'Family'].map((g, i) => [g, i - 1] as const));
  const choices = new Set(Array.from({ length: 7 }, (_, day) => spotlight('tv', day, totals, 'Mystery')));
  expect(choices.size).toBe(4);
  expect(choices.has('Mystery')).toBe(false);
  expect(choices.has('Comedy')).toBe(false);
  expect(choices.has('Family')).toBe(false);
});

it('mixes specific stories, language and era rows without history, reusing titles or guessing from names', () => {
  const items = Array.from({ length: 100 }, (_, i) => {
    if (i < 10) return item(i + 1, 'Crime', 'A crew plans a bank robbery.');
    if (i < 22) return { ...item(i + 1), language: 'ko' };
    if (i < 34) return { ...item(i + 1, 'Comedy'), year: 1998 };
    return { ...item(i + 1), title: 'Heist', overview: 'Someone opens a bank account.' };
  });
  const input: RankInput = { ...profile, pools: [{ source: 'popular', title: 'Popular', items }], owned: ['movie:1'], suppressed: [2] };
  const rows = rank(input);
  const themes = rows.filter(r => r.key.startsWith('theme:'));
  expect(themes.map(r => r.title).sort()).toEqual(['Comedies from the 1990s', 'Heists & Con Artists', 'Korean-Language Dramas']);
  expect(themes.find(r => r.title.startsWith('Heists'))!.items.every(i => i.id >= 3 && i.id <= 10)).toBe(true);
  const ids = rows.flatMap(r => r.items.map(i => i.id));
  expect(new Set(ids).size).toBe(ids.length);
  for (const row of themes) expect(rankCategory(input, row.key)).toEqual(expect.arrayContaining(row.items));
  expect(rank(input)).toEqual(rows);
  const tomorrow = rank({ ...input, today: '2026-12-13' }).filter(r => r.key.startsWith('theme:'));
  expect(tomorrow[0].key).not.toBe(themes[0].key);
});

it('keeps sparse TV themes off Home and uses plot keywords even when the summary is missing', () => {
  const items = Array.from({ length: 9 }, (_, i) =>
    ({ ...item(i + 1), kind: 'tv' as const, keywords: [i < 5 ? 'time loop' : 'school'] }));
  const input: RankInput = { ...profile, kind: 'tv', pools: [{ source: 'popular', title: 'Shows', items }] };
  expect(rank(input)[0].title).toBe('Time Travel & Parallel Worlds');
  expect(rank({ ...input, suppressed: [1] }).some(r => r.key.startsWith('theme:'))).toBe(false);
});

it.each(['movie', 'tv'] as const)('adds distinct %s carousels beyond three themes without displacing the charts', kind => {
  const stories = ['A missing child', 'A prison escape', 'A vampire', 'A secret identity',
    'A pop star', 'A detective', 'A heist', 'A ghost', 'A time loop'];
  const batch = (offset: number, length: number) => Array.from({ length }, (_, i) => ({
    ...item(offset + i, 'Drama', stories[Math.floor(i / 14)]), kind,
  }));
  const input: RankInput = { ...profile, kind, owned: [kind + ':1'], suppressed: [2], pools: [
    { source: 'top', title: 'Top Rated', items: batch(1, 80) },
    { source: 'popular', title: 'Popular', items: batch(100, 126) },
  ] };
  const rows = rank(input);
  const themes = rows.filter(r => r.key.startsWith('theme:'));
  expect(themes).toHaveLength(7);
  expect(rows.map(r => r.key)).toEqual(expect.arrayContaining(['top', 'popular']));
  expect(new Set(rows.map(r => r.title)).size).toBe(rows.length);
  const ids = rows.flatMap(r => r.items.map(i => i.id));
  expect(new Set(ids).size).toBe(ids.length);
  expect(ids).not.toContain(1);
  expect(ids).not.toContain(2);
  for (const theme of themes) {
    expect(theme.items.length).toBeGreaterThanOrEqual(5);
    expect(rankCategory(input, theme.key)).toEqual(expect.arrayContaining(theme.items));
  }
});
