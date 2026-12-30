import { expect, it } from 'vitest';
import { catalogPage, discoverGames, type GameCatalog } from '../src/games/discovery';
import { gameKey } from '../src/games/stats';
import type { GameDetail, LibraryGame } from '../src/games/types';

const game = (id: number, genres = ['Puzzle', '3D']) =>
  ({ slug: 'game-' + id, title: 'Game ' + id, genres } as GameDetail);
const page = (from: number, count: number) =>
  Array.from({ length: count }, (_, i) => game(from + i, [(i % 2 ? 'Racing' : 'Puzzle'), '3D']));
const source: GameCatalog = {
  popular: [
    { title: 'Weekly', games: [game(0), ...page(60, 15)] },
    { title: 'Monthly', games: [game(0), ...page(65, 11)] },
    { title: 'Yearly', games: [{ ...game(99), title: 'Game 0 Deluxe Edition' }, ...page(70, 15)] },
  ],
  newest: page(0, 48), sample: page(150, 24), page: 2, pages: 200,
  tags: [{ id: 11, name: 'Puzzle' }, { id: 7, name: 'RPG' }, { id: 8, name: '3D' }],
};

it('deduplicates the billboard and every preview but retains all source listing entries in full grids', () => {
  const { featured, rows } = discoverGames(source, [], 15);
  const posters = [...featured, ...rows.flatMap(row => row.preview)];
  expect(new Set(posters.map(game => game.slug)).size).toBe(posters.length);
  expect(new Set(posters.map(game => gameKey(game.title))).size).toBe(posters.length);
  expect(rows.find(r => r.title === 'Newly Added')?.games).toEqual(source.newest);
  const ranked = rows.find(r => r.title === 'Popular Now')!;
  expect(ranked.games.map(g => g.slug)).toEqual(expect.arrayContaining(['game-0', 'game-99', 'game-84']));
  expect(ranked.games.filter(g => g.slug === 'game-0')).toHaveLength(1);
  expect(rows.find(row => row.title === 'Monthly')?.games).toEqual(source.popular[1].games);
  expect(posters.some(g => source.sample.includes(g as GameDetail))).toBe(true);
  expect(rows.filter(row => row.preview.length).length).toBeGreaterThanOrEqual(4);
  expect(rows.find(r => r.title === 'RPG')).toMatchObject({ tag: 7, page: 0 });
  expect(rows.find(r => r.title === 'Racing')?.games.length).toBeGreaterThan(0);
  expect(rows.some(r => r.title === '3D')).toBe(false);
});

it('uses the active player’s tastes, excludes their library, and ignores presentation tags', () => {
  const played = { ...game(0), detail: game(0), playSeconds: 900 } as LibraryGame;
  const library = [played, { ...played, ...game(152), playSeconds: 0 }];
  const picks = discoverGames(source, library, 2).rows.find(row => row.title === 'Picks for You')!;
  expect(picks.preview.length).toBeGreaterThan(0);
  expect(picks.games.every(g => (g as GameDetail).genres.includes('Puzzle'))).toBe(true);
  expect(picks.games.some(g => g.slug === 'game-0' || g.slug === 'game-152')).toBe(false);
  expect(discoverGames(source, [], 2).rows.some(row => row.title === 'Picks for You')).toBe(false);
});

it('keeps each day stable and varies the back catalog without skipping recent pages', () => {
  expect(catalogPage(2, 10)).toBeNull();
  expect([0, 1, 2, 3].map(seed => catalogPage(5, seed))).toEqual([3, 4, 5, 3]);
  expect(discoverGames(source, [], 5)).toEqual(discoverGames(source, [], 5));
  expect(discoverGames(source, [], 5).featured).not.toEqual(discoverGames(source, [], 6).featured);
  const preview = discoverGames({ ...source, newest: source.newest.slice(0, 24), sample: [], tags: [] }, [], 5);
  expect(preview.featured).toEqual(discoverGames(source, [], 5).featured);
});

it('keeps a tiny source useful even if every widget repeats the same titles', () => {
  const small = page(0, 4);
  const { featured, rows } = discoverGames({ ...source, popular: [{ title: 'Top', games: small }],
    newest: small, sample: [], tags: [], page: 1, pages: 1 }, [], 0);
  expect(featured).toHaveLength(1);
  expect(rows.flatMap(row => row.preview)).toHaveLength(3);
  expect(rows.find(row => row.title === 'Puzzle')?.games).toHaveLength(2);
  const pair = { ...source, newest: small.slice(0, 2), popular: [], sample: [], tags: [], page: 1, pages: 1 };
  expect(discoverGames(pair, [], 14).featured).not.toEqual(discoverGames(pair, [], 15).featured);
});
