import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { useVideoSleep } from '../src/remote/useVideoSleep';
import { visibleActivity, summary } from '../src/services/activity';
import { historyPage } from '../src/lib/activity';
import HistoryView from '../src/components/common/HistoryView';
import type { Profile, WatchLogRow, MediaItem } from '../src/types/media';

const profile = { id: 2, name: 'Dad', maturity: 'all', role: 'user', color: 'red' } as Profile;
const row = {
  profile_id: 2,
  day: '2026-01-04',
  media_type: 'movie',
  media_id: 1,
  seconds: 200,
  title: 'Moon',
  poster: '/media/movie.jpg',
} as WatchLogRow;

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('scopes history and Wrapped to the viewer and allowed versions and hides paths', () => {
  const log = [row, { ...row, profile_id: 3 }, { ...row, media_id: 2, title: 'Private' }];
  const titles = [{ key: 'movie-9', kind: 'movie', versions: [{ id: 1 }] } as MediaItem];
  const filtered = visibleActivity({ ...profile, video_access: '[]' }, log, titles, new Set());
  expect(filtered).toHaveLength(1);
  expect(filtered[0]).toMatchObject({ poster: null, key: 'movie-9' });
  expect(historyPage(filtered, 'MOON').total).toBe(200);
  expect(historyPage(filtered, 'Private').count).toBe(0);
  expect(summary(2026, filtered, []).stats.seconds).toBe(200);
  expect(visibleActivity(profile, log, [], new Set())).toHaveLength(2);
});

it('opens, pages, searches, hides and closes the shared activity overlay', async () => {
  const opened = vi.fn(),
    close = vi.fn(),
    remove = vi.fn();
  const entries = [
    ...Array.from({ length: 100 }, (_, i) => ({ ...row, media_id: i })),
    { ...row, media_id: 101, title: 'Mars' },
  ];
  render(
    <HistoryView
      profile={profile}
      source={{ read: async (q, offset) => historyPage(entries, q, offset), remove }}
      open={opened}
      close={close}
    />
  );
  fireEvent.click(await screen.findByText('Show more'));
  fireEvent.click(await screen.findByText('Mars'));
  expect(opened).toHaveBeenCalledWith(expect.objectContaining({ media_id: 101 }));
  fireEvent.change(screen.getByLabelText('Search your history'), { target: { value: 'mars' } });
  fireEvent.click(await screen.findByLabelText('Hide Mars from viewing history'));
  expect(remove).toHaveBeenCalledTimes(1);
  await screen.findByText('No matches.');
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(close).toHaveBeenCalledTimes(1);
});

it('fades for the final ten seconds across a title change, pauses and restores the device volume', () => {
  vi.useFakeTimers();
  const el = document.createElement('video');
  el.volume = 0.6;
  const pause = vi.spyOn(el, 'pause').mockImplementation(() => {});
  const video = { current: el };
  const { result, rerender } = renderHook((target: string) => useVideoSleep(video, target, false), {
    initialProps: '1',
  });
  act(() => result.current.pick(15));
  rerender('2');
  act(() => vi.advanceTimersByTime(895000));
  expect(el.volume).toBeCloseTo(0.3);
  act(() => vi.advanceTimersByTime(5000));
  expect(pause).toHaveBeenCalledOnce();
  expect(el.volume).toBe(0.6);
  expect(result.current.expired).toBe(true);
  act(() => result.current.resume());
  expect(result.current.stopAtEnd).toBe(false);
});
