import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import GameBrowse from '../src/games/components/GameBrowse';
import { searchGames } from '../src/games/source';
import type { GameDetail } from '../src/games/types';

vi.mock('../src/games/source', () => ({
  fetchPopular: async () => [], fetchNewest: async () => ({ games: [], totalPages: 1 }), searchGames: vi.fn(),
}));
afterEach(() => { cleanup(); vi.useRealTimers(); });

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
});
