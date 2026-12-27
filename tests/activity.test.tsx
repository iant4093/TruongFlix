import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';
import { useVideoSleep } from '../src/remote/useVideoSleep';
import { localMedia } from '../src/services/libraryHost';
import { useLibraryStore } from '../src/store/useLibraryStore';
import HistoryView from '../src/components/common/HistoryView';
import HistoryModal from '../src/components/modals/HistoryModal';
import { invalidateDiscovery } from '../src/hooks/useDiscovery';
import { desktopHost, type TestDesktop } from './desktopHost';
import type { Profile, WatchLogRow, MediaItem } from '../src/types/media';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(), convertFileSrc: (s: string) => s }));
vi.mock('../src/hooks/useDiscovery', () => ({ invalidateDiscovery: vi.fn() }));
let host: TestDesktop;
const profile = { id: 2, name: 'Dad', maturity: 'all', role: 'user', color: 'red' } as Profile;
const viewer = localMedia(() => profile.id);
const movie = (id: number, title: string, folder = '/family') => ({
  id, title, tmdb_id: title === 'Moon' ? 7 : id, file_path: folder + '/' + id + '.mp4',
  file_mtime: 1, raw_filename: title + '.mp4', resolution: id === 9 ? '4K' : 'HD',
});
const row = {
  profile_id: 2,
  day: '2026-01-04',
  media_type: 'movie',
  media_id: 1,
  seconds: 200,
  title: 'Moon',
  poster: '/media/movie.jpg',
} as WatchLogRow;

beforeAll(async () => {
  host = await desktopHost();
  vi.mocked(invoke).mockImplementation(host.invoke as never);
});
beforeEach(() => {
  host.setProfiles([profile]);
  host.db.raw.exec('DELETE FROM watch_log');
  useLibraryStore.setState(useLibraryStore.getInitialState(), true);
});
afterAll(() => host.close());
function log(entries: WatchLogRow[]) {
  const insert=host.db.raw.prepare('INSERT INTO watch_log(profile_id,media_type,media_id,day,seconds,title,poster) VALUES(?,?,?,?,?,?,?)');
  for (const entry of entries)
    insert.run(entry.profile_id, entry.media_type, entry.media_id, entry.day, entry.seconds, entry.title, entry.poster);
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('scopes history and Wrapped to the viewer and allowed versions and hides paths', async () => {
  host.setProfiles([{ ...profile, video_access: '["/family"]' }]);
  host.videos([movie(1,'Moon'),movie(9,'Moon'),movie(2,'Private','/private')],[],[],profile.id);
  log([row, { ...row, profile_id: 3 }, { ...row, media_id: 2, title: 'Private' }]);
  const read=(q: string) => viewer.history.read(q,0,100,new AbortController().signal);
  const filtered=await read('MOON');
  expect(filtered.rows).toHaveLength(1);
  expect(filtered.rows[0]).toMatchObject({ key: 'movie-9', available: true });
  expect(filtered.rows[0]).not.toHaveProperty('poster');
  expect(filtered.total).toBe(200);
  expect((await read('Private')).count).toBe(0);
  const result=await viewer.wrapped(2026);
  expect(result.stats.seconds).toBe(200);
  expect(result.musicStats).toBeNull();
  expect(result.gameStats).toBeNull();
  host.setProfiles([profile]);
  host.videos([],[],[],profile.id);
  const removed=await read('');
  expect(removed.count).toBe(2);
  expect(removed.rows.every((item) => !item.available)).toBe(true);
  expect((await viewer.wrapped(2026)).stats.seconds).toBe(400);
});

it('opens, pages, searches, hides and closes the shared activity overlay', async () => {
  const opened = vi.fn(), close = vi.fn();
  host.videos([movie(101,'Mars')],[],[],profile.id);
  log([
    ...Array.from({ length: 100 }, (_, i) => ({ ...row, media_id: i+1 })),
    { ...row, media_id: 101, title: 'Mars' },
  ]);
  useLibraryStore.setState({ activeProfile: profile, items: [{ key:'movie-101' } as MediaItem], openDetail: opened, setOverlay: close });
  render(<HistoryModal />);
  fireEvent.click(await screen.findByText('Show more'));
  fireEvent.click(await screen.findByText('Mars'));
  expect(opened).toHaveBeenCalledWith('movie-101');
  close.mockClear();
  fireEvent.change(screen.getByLabelText('Search your history'), { target: { value: 'mars' } });
  fireEvent.click(await screen.findByLabelText('Hide Mars from viewing history'));
  await screen.findByText('No matches.');
  expect(invalidateDiscovery).toHaveBeenCalledWith(profile);
  expect(host.db.raw.prepare('SELECT * FROM watch_log WHERE media_id=101 AND hidden=0').get()).toBeUndefined();
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(close).toHaveBeenCalledTimes(1);
});

it('keeps a new search count and time when a previous hide finishes late', async () => {
  let finish!: () => void;
  const mars = { ...row, title: 'Mars', media_id: 2, seconds: 600 };
  const source = {
    read: vi.fn(async (q: string) => q
      ? { count: 1, total: 600, rows: [mars] }
      : { count: 2, total: 800, rows: [row, mars] }),
    remove: () => new Promise<void>(resolve => { finish = resolve; }),
  };
  render(<HistoryView profile={profile} source={source} open={vi.fn()} close={vi.fn()} />);
  fireEvent.click(await screen.findByLabelText('Hide Moon from viewing history'));
  fireEvent.change(screen.getByLabelText('Search your history'), { target: { value: 'mars' } });
  await screen.findByText('Dad · 1 entry · 10m watched');
  await act(async () => finish());
  await screen.findByText('Mars');
  expect(screen.getByText('Dad · 1 entry · 10m watched')).toBeTruthy();
  expect(source.read.mock.calls.at(-1)?.[0]).toBe('mars');
});

it('hides today without changing daily limits, past progress or another profile', async () => {
  const now = new Date();
  const day = [now.getFullYear(), String(now.getMonth()+1).padStart(2,'0'), String(now.getDate()).padStart(2,'0')].join('-');
  const entry = { ...row, day };
  host.videos([{ ...movie(1,'Moon'), progress_seconds: 80 }],[],[],profile.id);
  log([entry, { ...entry, profile_id: 3 }]);
  await viewer.history.remove(entry);
  const rows = host.db.raw.prepare('SELECT seconds,hidden,excluded_seconds FROM watch_log ORDER BY profile_id').all();
  expect(rows).toEqual([{ seconds: 200, hidden: 1, excluded_seconds: 200 }, { seconds: 200, hidden: 0, excluded_seconds: 0 }]);
  expect(host.db.raw.prepare('SELECT progress_seconds FROM profile_state WHERE profile_id=2 AND media_id=1').get()?.progress_seconds).toBe(80);
  await viewer.post('/progress', { type: 'movie', id: 1, seconds: 10, meta: { title: 'Moon' } });
  expect((await viewer.history.read('', 0, 100, new AbortController().signal)).total).toBe(10);
  expect((await viewer.wrapped(now.getFullYear())).stats.seconds).toBe(10);
  expect(host.db.raw.prepare('SELECT seconds FROM watch_log WHERE profile_id=2').get()?.seconds).toBe(210);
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
