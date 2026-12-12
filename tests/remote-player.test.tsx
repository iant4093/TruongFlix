import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import RemotePlayer from '../src/remote/RemotePlayer';
import { api } from '../src/remote/api';

vi.mock('../src/remote/api', () => ({ api: vi.fn() }));
vi.mock('../src/remote/WatchTogether', () => ({ default: () => null }));
vi.mock('../src/remote/offline', () => ({}));
vi.mock('../src/music/player', () => ({ setVideoOwnsMediaSession: vi.fn() }));

beforeEach(() => {
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  vi.restoreAllMocks();
});

it.each([[120, 120], [1030, 1200]])('reports Next at %i seconds without charging skipped credits as viewing time', async (position, saved) => {
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
  const next = { id: 2, type: 'episode', label: 'Episode two', resume: 0 };
  vi.mocked(api).mockImplementation(async (path) => path === '/play' ? {
    token: 'one', url: '/one.mp4', offset: 0, duration: 1200, title: 'Episode one', start: 0,
    next, chapters: [], audioTracks: [], subTracks: [], qualities: [], segments: [{ kind: 'credits', start: 1020, end: 1200 }],
  } : {});
  const onPlay = vi.fn();
  const { container } = render(<RemotePlayer
    who={{ id: 1, profile: { id: 1, name: 'Home', color: 'red', maturity: 'all', locked: false } }}
    target={{ type: 'episode', id: 1, label: 'Episode one', resume: 0 }}
    onExit={vi.fn()} onPlay={onPlay}
  />);
  const button = await screen.findByTitle('Next: Episode two');
  const video = container.querySelector('video')!;
  video.currentTime = position;
  fireEvent.timeUpdate(video);
  fireEvent.click(button);
  expect(onPlay).toHaveBeenCalledWith(next);
  expect(video.pause).toHaveBeenCalled();
  expect(video.hasAttribute('src')).toBe(false);
  expect(api).toHaveBeenCalledWith('/progress', expect.objectContaining({
    body: expect.objectContaining({ time: saved, totalWatched: 0, token: 'one' }),
  }));
});

it('keeps autoplay denial recoverable but closes a broken native stream exactly once', async () => {
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockRejectedValue(new DOMException('Tap to play', 'NotAllowedError'));
  vi.mocked(api).mockImplementation(async (path) => path === '/play' ? {
    token: 'movie', url: '/movie.mp4', offset: 0, duration: 1200, title: 'Movie', start: 0,
    chapters: [], audioTracks: [], subTracks: [], qualities: [], segments: [],
  } : {});
  const onExit = vi.fn();
  vi.useFakeTimers();
  const { container } = render(<RemotePlayer
    who={{ id: 1, profile: { id: 1, name: 'Home', color: 'red', maturity: 'all', locked: false } }}
    target={{ type: 'movie', id: 1, label: 'Movie', resume: 0 }}
    onExit={onExit} onPlay={vi.fn()}
  />);
  await act(() => vi.advanceTimersByTimeAsync(1));
  const video = container.querySelector('video')!;
  expect(video.getAttribute('src')).toBe('/movie.mp4');
  fireEvent.playing(video);
  video.currentTime = 75;
  fireEvent.timeUpdate(video);
  Object.defineProperty(video, 'error', { value: { code: 3 } });
  fireEvent.error(video);
  fireEvent.error(video);
  await act(() => vi.advanceTimersByTimeAsync(31_000));
  expect(screen.getByText('Playback failed. Try again.')).toBeTruthy();
  expect(video.hasAttribute('src')).toBe(false);
  expect(api).toHaveBeenCalledWith('/progress', expect.objectContaining({ body: expect.objectContaining({ time: 75 }) }));
  fireEvent.click(screen.getByText('Back'));
  expect(onExit).toHaveBeenCalledOnce();
  expect(vi.mocked(api).mock.calls.map(([path]) => path)).toEqual(['/play', '/progress', '/stop']);
});

it('reloads a failed HLS playlist before giving up and releasing the stream', async () => {
  const { default: Hls } = await import('hls.js');
  vi.spyOn(Hls, 'isSupported').mockReturnValue(true);
  const load = vi.spyOn(Hls.prototype, 'loadSource').mockImplementation(() => {});
  vi.spyOn(Hls.prototype, 'attachMedia').mockImplementation(() => {});
  vi.mocked(api).mockImplementation(async (path) => path === '/play' ? {
    token: 'hls', url: '/movie.m3u8', offset: 0, duration: 1200, title: 'Movie', start: 0,
    chapters: [], audioTracks: [], subTracks: [], qualities: [], segments: [],
  } : {});
  render(<RemotePlayer
    who={{ id: 1, profile: { id: 1, name: 'Home', color: 'red', maturity: 'all', locked: false } }}
    target={{ type: 'movie', id: 1, label: 'Movie', resume: 0 }}
    onExit={vi.fn()} onPlay={vi.fn()}
  />);
  await vi.waitFor(() => expect(load).toHaveBeenCalledOnce());
  const hls = load.mock.contexts[0];
  const fail = () => hls.trigger(Hls.Events.ERROR, {
    type: Hls.ErrorTypes.NETWORK_ERROR, details: Hls.ErrorDetails.MANIFEST_LOAD_ERROR,
    fatal: true, error: new Error('Failed to load manifest'),
  });
  act(() => { fail(); });
  expect(load).toHaveBeenCalledTimes(2);
  expect(screen.queryByText('Playback failed. Try again.')).toBeNull();
  act(() => { fail(); });
  expect(screen.getByText('Playback failed. Try again.')).toBeTruthy();
  await vi.waitFor(() => expect(api).toHaveBeenCalledWith('/stop', expect.objectContaining({ body: { token: 'hls' } })));
});
