import { homeScope, rememberShown } from '../src/services/discovery/rotation';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useDiscovery } from '../src/hooks/useDiscovery';
import { useLibraryStore } from '../src/store/useLibraryStore';
import { recommendationFeedback, recommendationHistory } from '../src/services/db';
import { discover } from '../src/services/discovery/feed';
import type { MediaItem, Profile } from '../src/types/media';
import type { SearchResult } from '../src/services/tmdb';

vi.mock('../src/services/db', () => ({ recommendationFeedback: vi.fn(), recommendationHistory: vi.fn() }));
vi.mock('../src/services/discovery/feed', () => ({ discover: vi.fn() }));
const saved: SearchResult[] = [];
const film = { kind: 'movie' as const, id: 31, title: 'Film', voteAverage: 8, overview: '', year: 2010, poster: '/poster.jpg', backdrop: null };
beforeEach(() => {
  vi.resetAllMocks();
  useLibraryStore.setState(useLibraryStore.getInitialState(), true);
  useLibraryStore.setState(s => ({ activeProfile: { id: 1, name: 'Viewer', maturity: 'all' } as Profile,
    settings: { ...s.settings, tmdb_api_key: 'test' } }));
  vi.mocked(recommendationHistory).mockResolvedValue([]);
  vi.mocked(recommendationFeedback).mockResolvedValue([]);
  vi.mocked(discover).mockImplementation(async (_, _kind, _seeds, _valid, publish) =>
    publish([{ title: 'Trending', source: 'trending', items: [film] }], false));
});
afterEach(cleanup);

it('does not reread the entire history and rerank Browse on every playback tick', async () => {
  const { result } = renderHook(() => useDiscovery('movie', true, saved));
  await waitFor(() => expect(result.current.loading).toBe(false));
  for (let tick = 1; tick <= 5; tick++) {
    await act(async () => useLibraryStore.setState({ items: [{ progressSeconds: tick }] as MediaItem[] }));
  }
  expect(recommendationHistory).toHaveBeenCalledTimes(1);
  await act(async () => useLibraryStore.setState({ libraryVersion: 1 }));
  expect(recommendationHistory).toHaveBeenCalledTimes(2);
});

it('recovers when the ranking worker never starts', async () => {
  vi.useFakeTimers();
  const terminate = vi.fn();
  vi.stubGlobal('Worker', class { postMessage = vi.fn(); terminate = terminate; });
  try {
    const { result } = renderHook(() => useDiscovery('movie', true, saved));
    await act(async () => { await vi.advanceTimersByTimeAsync(2600); });
    expect(result.current.rows[0].items).toEqual([film]);
    expect(terminate).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it('keeps category page cursors across a tab switch and refreshes the feed on Back', async () => {
  const first = renderHook(() => useDiscovery('movie', true, saved));
  await waitFor(() => expect(first.result.current.loading).toBe(false));
  const shelf = first.result.current.rows[0];
  first.unmount();
  const restored = renderHook(open => useDiscovery('movie', true, saved, open), { initialProps: true });
  await act(async () => {});
  expect(restored.result.current.rows[0]).toBe(shelf);
  expect(discover).toHaveBeenCalledTimes(1);
  restored.rerender(false);
  await waitFor(() => expect(discover).toHaveBeenCalledTimes(2));
});

it('rotates the desktop shelf before creating category cursors and keeps every card available', async () => {
  const items = Array.from({ length: 20 }, (_, i) => ({ ...film, id: i + 1 }));
  vi.mocked(discover).mockImplementation(async (_, _kind, _seeds, _valid, publish) =>
    publish([{ title: 'Trending', source: 'trending', items }], false));
  const scope = homeScope(1, 'movie');
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(new Date(2026, 11, 10));
    rememberShown(scope, [1, 2]);
    vi.setSystemTime(new Date(2026, 11, 11));
    const { result } = renderHook(() => useDiscovery('movie', true, saved));
    await waitFor(() => expect(result.current.loading).toBe(false));
    const row = result.current.rows[0];
    expect(row.items[0].id).toBe(3);
    expect(row.items).toHaveLength(20);
    expect(row.loadPage).toBeTypeOf('function');
  } finally {
    localStorage.removeItem(scope);
    vi.useRealTimers();
  }
});

it('retains appended carousels and See all on Back, but never across profile changes', async () => {
  const tmdb = await import('../src/services/tmdb');
  const getCatalog = vi.spyOn(tmdb, 'getCatalog').mockImplementation(async (_kind, _list, _page, _query, filters) => ({
    items: Array.from({ length: 20 }, (_, i) => ({ ...film, id: i + 100, genres: [filters?.genre ?? 'Drama'] })),
    pages: 5,
  }));
  const view = renderHook(open => useDiscovery('movie', true, saved, open), { initialProps: false });
  try {
    await waitFor(() => expect(view.result.current.loadMore).toBeTypeOf('function'));
    const first = view.result.current.rows[0];
    expect(getCatalog).not.toHaveBeenCalled();
    await act(async () => { await view.result.current.loadMore!(); });
    const added = view.result.current.rows[1];
    expect(added.loadPage).toBeTypeOf('function');
    expect(getCatalog).toHaveBeenCalledTimes(2);
    await added.loadPage!(1);
    expect(getCatalog).toHaveBeenLastCalledWith('movie', 'discover', 1, '', { genre: added.items[0].genres![0] });
    expect(view.result.current.rows[0]).toBe(first);
    view.rerender(true);
    expect(view.result.current.loadMore).toBeUndefined();
    view.rerender(false);
    expect(view.result.current.rows[1]).toBe(added);
    await act(async () => useLibraryStore.setState({ libraryVersion: 1 }));
    expect(view.result.current.rows[1]).toBe(added);
    expect(view.result.current.loadMore).toBeTypeOf('function');
    expect(discover).toHaveBeenCalledTimes(1);
    await act(async () => useLibraryStore.setState({ libraryVersion: 2, items: [{ kind: 'movie', tmdbId: 100 }] as MediaItem[] }));
    expect(discover).toHaveBeenCalledTimes(2);
    expect(view.result.current.rows).toHaveLength(1);
    await act(async () => {
      useLibraryStore.setState({ activeProfile: { id: 2, name: 'Other', maturity: 'all' } as Profile });
    });
    expect(view.result.current.rows).toHaveLength(1);
    expect(view.result.current.rows[0]).not.toBe(first);
    expect(recommendationHistory).toHaveBeenLastCalledWith(2);
  } finally { getCatalog.mockRestore(); }
});
