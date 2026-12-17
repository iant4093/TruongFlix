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
