import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import GameBrowse from '../src/games/components/GameBrowse';
import { fetchGameGenres, fetchGenreGames, fetchNewest, fetchPopular, searchGames } from '../src/games/source';
import type { GameDetail } from '../src/games/types';

vi.mock('../src/games/source', () => ({
  fetchPopular: vi.fn(), fetchNewest: vi.fn(), fetchGame: vi.fn().mockResolvedValue(null),
  fetchGameGenres: vi.fn(), fetchGenreGames: vi.fn(), searchGames: vi.fn(),
}));
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

it('ignores a late second page when the Games search changes', async () => {
  vi.useFakeTimers();
  const result = (slug: string) => ({ games: [{ slug, title: slug, cover: null } as GameDetail], totalPages: 2 });
  let finish!: () => void;
  vi.mocked(searchGames).mockResolvedValueOnce(result('One'))
    .mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(result('Old')); }))
    .mockResolvedValueOnce(result('Two')).mockResolvedValueOnce(result('New'));
  const browse = (query: string) => <GameBrowse origin="https://example.org" query={query} blocked={false}
    onSearching={vi.fn()} onOpen={vi.fn()} onOpenSettings={vi.fn()} onDownload={vi.fn()} onInstall={vi.fn()} />;
  const page = render(browse('First'));
  await act(async () => { await vi.advanceTimersByTimeAsync(410); });
  fireEvent.click(screen.getByText('Load more'));
  page.rerender(browse('Second'));
  await act(async () => { await vi.advanceTimersByTimeAsync(410); finish(); });
  expect(screen.queryByLabelText('View Old')).toBeNull();
  expect(screen.getByLabelText('View Two')).toBeTruthy();
  await act(async () => { fireEvent.click(screen.getByText('Load more')); });
  expect(searchGames).toHaveBeenLastCalledWith('https://example.org', 'Second', 2);
  expect(screen.getByLabelText('View New')).toBeTruthy();
  expect(fetchNewest).not.toHaveBeenCalled();
});

const game = (slug: string) => ({ slug, title: slug, cover: null, genres: [], screenshots: [], magnet: null } as unknown as GameDetail);
const browse = (origin: string, toolbar: HTMLDivElement) => <GameBrowse origin={origin} toolbar={toolbar}
  query="" blocked={false} onSearching={vi.fn()} onOpen={vi.fn()} onOpenSettings={vi.fn()} onDownload={vi.fn()} onInstall={vi.fn()} />;

it('loads a genre on demand, retries without dropping posters, and returns focus to the picker', async () => {
  vi.stubGlobal('scrollTo', vi.fn());
  const origin = 'https://genres.example';
  const toolbar = render(<div data-testid="toolbar" />).getByTestId('toolbar') as HTMLDivElement;
  vi.mocked(fetchPopular).mockResolvedValue([]);
  vi.mocked(fetchNewest).mockResolvedValue({ games: [game('Home'), game('Game')], totalPages: 1 });
  vi.mocked(fetchGameGenres).mockResolvedValue([{ name: 'Strategy', id: 22 }]);
  vi.mocked(fetchGenreGames).mockResolvedValueOnce({ games: [game('A')], totalPages: 2 })
    .mockRejectedValueOnce(new Error('Try again')).mockResolvedValueOnce({ games: [game('A'), game('B')], totalPages: 2 });
  render(browse(origin, toolbar));
  const menu = () => screen.getByLabelText('Browse games by category or genre');
  fireEvent.click(await screen.findByLabelText('Browse games by category or genre'));
  const strategy = await screen.findByRole('option', { name: 'Strategy' });
  expect(fetchGenreGames).not.toHaveBeenCalled();
  fireEvent.click(strategy);
  expect(await screen.findByLabelText('View A')).toBeTruthy();
  expect(fetchGenreGames).toHaveBeenLastCalledWith(origin, 22, 1);
  fireEvent.click(screen.getByText('Load more'));
  expect(await screen.findByRole('alert')).toBeTruthy();
  expect(screen.getByLabelText('View A')).toBeTruthy();
  fireEvent.click(screen.getByText('Retry'));
  expect(await screen.findByLabelText('View B')).toBeTruthy();
  expect(screen.getAllByLabelText('View A')).toHaveLength(1);
  expect(fetchGenreGames).toHaveBeenLastCalledWith(origin, 22, 2);
  fireEvent.click(screen.getByText('Back to games'));
  expect(document.activeElement).toBe(menu());
});

it('bounds background paging and retains recent games if optional discovery requests fail', async () => {
  const origin = 'https://unreliable.example';
  const toolbar = render(<div data-testid="toolbar" />).getByTestId('toolbar') as HTMLDivElement;
  vi.mocked(fetchPopular).mockRejectedValue(new Error('Widgets unavailable'));
  vi.mocked(fetchGameGenres).mockRejectedValue(new Error('No tags'));
  vi.mocked(fetchNewest).mockImplementation(async (_, page = 1) => {
    if (page > 2) throw new Error('Page unavailable');
    return { games: [game('New ' + page), game('Recent ' + page)], totalPages: 300 };
  });
  const page = render(browse(origin, toolbar));
  const shuffle = await screen.findByLabelText('Shuffle game picks');
  await waitFor(() => expect(shuffle.getAttribute('aria-disabled')).toBe('false'));
  expect(fetchNewest).toHaveBeenCalledTimes(3);
  expect(screen.queryByRole('alert')).toBeNull();
  fireEvent.click(shuffle);
  await waitFor(() => expect(shuffle.getAttribute('aria-disabled')).toBe('false'));
  expect(fetchNewest).toHaveBeenCalledTimes(4);
  const calls = vi.mocked(fetchNewest).mock.calls;
  expect(calls[3][1]).not.toEqual(calls[2][1]);
  page.unmount();
  render(browse(origin, toolbar));
  expect(screen.getByText('Newly Added')).toBeTruthy();
  expect(fetchNewest).toHaveBeenCalledTimes(4);
});
