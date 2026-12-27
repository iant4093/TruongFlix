import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import RemotePlayer from '../src/remote/RemotePlayer';
import DesktopViewer from '../src/remote/DesktopViewer';
import { miniOptions, miniTarget } from '../src/remote/desktopMini';
import { setDeviceQuality } from '../src/remote/qualityPref';
import { replaceQueue, useVideoQueue } from '../src/lib/videoQueue';
import * as tv from '../src/remote/nativeTv';
import { api } from '../src/remote/api';
import { newItem } from '../src/remote/offlineLogic';
import { queueProgress, savePosition } from '../src/remote/offline';
import { requestedActions, type ContextAction } from '../src/lib/contextActions';

vi.mock('../src/remote/api', async (original) => ({ ...await original<typeof import('../src/remote/api')>(), api: vi.fn() }));
vi.mock('../src/remote/WatchTogether', () => ({ default: () => null }));
vi.mock('../src/remote/offline', () => ({
  queueProgress: vi.fn(), offlineUrl: vi.fn(async () => 'blob:movie'), savePosition: vi.fn(async () => {}),
}));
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

function playerActions(video: HTMLVideoElement) {
  const event = new MouseEvent('contextmenu', { bubbles: true });
  fireEvent(video, event);
  return requestedActions(event)!.items.filter((item): item is ContextAction => item !== 'divider');
}

it('drains just the latest queued watch position before changing the native playback grant', async () => {
  const who = { id: 7, profile: { id: 7, name: 'Home', color: 'red', maturity: 'all', locked: false } } as const;
  const target = { type: 'movie', id: 2, label: 'Movie', resume: 0 } as const;
  const old = 'a'.repeat(40), next = 'b'.repeat(40);
  const stream = {
    token: old, offset: 0, duration: 1200, title: 'Movie', start: 0, quality: { res: 'original', level: 'high' },
    chapters: [], audioTracks: [], subTracks: [], qualities: [], segments: [], mode: 'direct', native: true, sid: 0,
  };
  const progress: Array<{ time: number; token: string }> = [];
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  vi.mocked(api).mockImplementation(async (path, init) => {
    const body = init?.body as { time: number; token: string; pairedToken?: string };
    if (path === '/play') return { ...stream, token: body.pairedToken ? next : old };
    if (path === '/progress') {
      progress.push(body);
      if (progress.length === 1) await waiting;
    }
    return {};
  });
  const assign = vi.fn();
  vi.stubGlobal('location', { ...location, assign });
  vi.stubGlobal('__TRUONGFLIX_TOOLS__', true);
  try {
    const view = render(<DesktopViewer who={who} target={target} onExit={vi.fn()} onPlay={vi.fn()} dock={vi.fn()} compatibility={vi.fn()} />);
    await vi.waitFor(() => expect(assign).toHaveBeenCalled());
    const messages = () => assign.mock.calls.map(([path]) => JSON.parse(new URL(path, 'http://localhost').searchParams.get('data')!));
    const request = messages()[0].request;
    const send = (event: string, value?: unknown) => window.dispatchEvent(
      new CustomEvent('tf-native-video', { detail: { request, event, value } }));
    const position = (time: number, paused: boolean) => send('state', { time, paused, duration: 1200, speed: 1 });
    send('open');
    position(1, false);
    await vi.waitFor(() => expect(progress.length).toBe(1));
    position(2, true);
    position(3, false);
    position(4, true);
    send('tool', { id: 'pending', operation: 'stream', input: { sid: 0 } });
    await vi.waitFor(() => expect(messages()).toContainEqual(expect.objectContaining({ id: 'pending', source: expect.anything() })));
    send('tool', { id: 'commit', operation: 'commit', input: { id: 'pending' } });
    release();
    await vi.waitFor(() => expect(messages()).toContainEqual(expect.objectContaining({ id: 'commit', result: expect.anything() })));
    position(5, false);
    await vi.waitFor(() => expect(progress.map(p => [p.time, p.token])).toEqual([[1, old], [4, old], [5, next]]));
    view.unmount();
  } finally {
    release();
    vi.unstubAllGlobals();
    useVideoQueue.setState(useVideoQueue.getInitialState(), true);
  }
});

it('opens Settings from the player menu, keeps Queue visible and supports the direct chapter shortcut', async () => {
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
  vi.mocked(api).mockImplementation(async path => path === '/play' ? {
    token: 'chapters', url: '/movie.mp4', offset: 0, duration: 1200, title: 'Movie', start: 0,
    chapters: [{ time: 0, title: 'Opening' }, { time: 120, title: 'Arrival' }],
    audioTracks: [], subTracks: [], qualities: [], segments: [],
  } : {});
  const onExit = vi.fn();
  const { container } = render(<RemotePlayer
    who={{ id: 1, profile: { id: 1, name: 'Home', color: 'red', maturity: 'all', locked: false } }}
    target={{ type: 'movie', id: 1, label: 'Movie', resume: 0 }}
    onExit={onExit} onPlay={vi.fn()}
  />);
  const video = container.querySelector('video')!;
  await vi.waitFor(() => expect(video.src).toContain('/movie.mp4'));
  const settings = await screen.findByRole('button', { name: 'Settings' });
  expect(screen.getByRole('button', { name: 'Queue and playback info' })).toBeTruthy();
  const actions = playerActions(video);
  expect(actions.map(a => a.label)).toContain('Queue and playback info');
  act(() => { actions.find(a => a.label === 'Settings')!.onSelect(); });
  expect(settings.getAttribute('aria-expanded')).toBe('true');
  fireEvent.click(screen.getByRole('button', { name: 'Chapters' }));
  fireEvent.click(screen.getByText('Arrival'));
  expect(video.currentTime).toBe(120);
  fireEvent.keyDown(window, { key: 'c' });
  expect(screen.getByText('Arrival').closest('button')?.getAttribute('aria-current')).toBe('true');
  fireEvent.keyDown(window, { key: 'Escape' });
  expect(settings.getAttribute('aria-expanded')).toBe('false');
  expect(onExit).not.toHaveBeenCalled();
  fireEvent.keyDown(window, { key: '>' });
  expect(video.playbackRate).toBe(1.25);
});

it('keeps the mini player controls scoped to its own video and expands at the current position', async () => {
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
  vi.mocked(api).mockImplementation(async path => path === '/play' ? {
    token: 'mini', url: '/movie.mp4', offset: 0, duration: 1200, title: 'Movie', start: 0,
    chapters: [], audioTracks: [], subTracks: [], qualities: [], segments: [],
  } : {});
  const expand = vi.fn();
  const { container } = render(<RemotePlayer
    who={{ id: 1, profile: { id: 1, name: 'Home', color: 'red', maturity: 'all', locked: false } }}
    target={{ type: 'movie', id: 1, label: 'Movie', resume: 0 }}
    expand={expand} onExit={vi.fn()} onPlay={vi.fn()}
  />);
  const video = container.querySelector('video')!;
  await vi.waitFor(() => expect(video.src).toContain('/movie.mp4'));
  video.currentTime = 41;
  fireEvent.timeUpdate(video);
  fireEvent.click(screen.getByRole('button', { name: 'Back 10 seconds' }));
  expect(video.currentTime).toBe(31);
  const actions = playerActions(video);
  expect(actions.map(a => a.label)).not.toContain('Settings');
  act(() => { actions.find(a => a.label === 'Expand')!.onSelect(); });
  expect(expand).toHaveBeenCalledWith(expect.objectContaining({ id: 1, resume: 31 }));
});

it.each([['minutes', 'web'], ['episode', 'failed']] as const)('restores a paused desktop title with its current queue, tracks and %s timer, including on %s handoff', async (mode, event) => {
  const sleep = mode === 'episode' ? { mode } : { mode, minutes: 15, endsAt: Date.now() + 120000 };
  const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
  const who = { id: 7, key: 'profile-secret', profile: { id: 7, name: 'Home', color: 'red', maturity: 'all', locked: false } } as const;
  const source = {
    quality: { res: 'original', level: 'high' }, aid: 2, sid: 4, subStyle: { size: 'large', background: 'solid' },
    token: 'do-not-transfer', url: '/private/file',
  } as const;
  const next = { type: 'movie', id: 6, resume: 0, label: 'Next movie' } as const;
  const target = miniTarget({ type: 'movie', id: 2, label: 'Movie', resume: 12, queue: [next] },
    { paused: true, subDelay: -0.7, speed: 1.5, sleep }, source, 89);
  const stream = {
    ...source, token:'a'.repeat(40), url: '/movie.mp4', offset: 0, duration: 1200, title: 'Movie', start: 12,
    chapters: [], audioTracks: [], subTracks: [], qualities: [], segments: [], speed: 1, mode: 'direct', native: true, sid: 9,
  };
  vi.mocked(api).mockImplementation(async path => path === '/play' ? { ...stream } : {});
  const expand = vi.fn();
  const assign = vi.fn();
  vi.stubGlobal('location', { ...location, assign });
  vi.stubGlobal('__TRUONGFLIX_TOOLS__', true);
  try {
    const mini = render(<RemotePlayer who={who} target={target} expand={expand} onExit={vi.fn()} onPlay={vi.fn()} />);
    const video = mini.container.querySelector('video')!;
    await vi.waitFor(() => expect(video.src).toContain('/movie.mp4'));
    expect(play).not.toHaveBeenCalled();
    expect(video.playbackRate).toBe(1.5);
    expect(api).toHaveBeenCalledWith('/play', expect.objectContaining({ body: expect.objectContaining({
      aid: 2, subtitleId: 89, sid: undefined, subDelay: -0.7, subStyle: source.subStyle, quality: source.quality,
    }) }));
    const queue = [{ ...next, id: 9, label: 'Changed queue' }];
    act(() => replaceQueue(7, queue));
    fireEvent.click(screen.getByRole('button', { name: 'Expand' }));
    const resumed = expand.mock.calls[0][0];
    expect(resumed.queue).toEqual(queue);
    expect(miniOptions(resumed)).toMatchObject({ paused: true, sleep, speed: 1.5, subtitleId: 89 });
    expect(JSON.stringify(miniOptions(resumed))).not.toMatch(/private|transfer|secret|token/);
    expect(miniOptions({ ...resumed })).toBeUndefined();
    mini.unmount();
    vi.mocked(api).mockClear();
    const compatibility = vi.fn();
    const full = render(<DesktopViewer who={who} target={resumed} onExit={vi.fn()} onPlay={vi.fn()} dock={vi.fn()} compatibility={compatibility} />);
    await vi.waitFor(() => expect(assign).toHaveBeenCalled());
    expect(api).toHaveBeenCalledWith('/play', expect.objectContaining({ body: expect.objectContaining({
      native: true, aid: 2, subtitleId: 89, sid: undefined, subDelay: -0.7, subStyle: source.subStyle,
    }) }));
    const watch = JSON.parse(new URL(assign.mock.calls[0][0], 'http://localhost').searchParams.get('data')!);
    expect(watch).toMatchObject({ paused:true, speed:1.5, sleep, delay:-0.7, aid:2, sid:9, next:'Changed queue' });
    const send = (event: string, value?: unknown) => window.dispatchEvent(
      new CustomEvent('tf-native-video', { detail: { request: watch.request, event, value } }));
    send('open');
    send(event, event === 'web' ? { paused: true, speed: 1.25, subDelay: -1, sleep } : undefined);
    await vi.waitFor(() => expect(compatibility).toHaveBeenCalledWith(expect.objectContaining({ queue }), event));
    expect(miniOptions(compatibility.mock.calls[0][0])).toMatchObject({
      paused: true, sleep, speed: event === 'web' ? 1.25 : 1.5, subDelay: event === 'web' ? -1 : -0.7, subtitleId: 89,
    });
    full.unmount();
  } finally {
    vi.unstubAllGlobals();
    useVideoQueue.setState(useVideoQueue.getInitialState(), true);
  }
});

it('keeps skip and next episode prompts out of the open web and TV player menus', async () => {
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
  vi.mocked(api).mockImplementation(async path => path === '/play' ? {
    token: 'one', url: '/one.mp4', offset: 0, duration: 1200, title: 'Episode one', start: 0,
    next: { id: 2, type: 'episode', label: 'Two', resume: 0 },
    chapters: [], audioTracks: [], subTracks: [], qualities: [],
    segments: [{ kind: 'recap', start: 1, end: 90 }, { kind: 'credits', start: 1020, end: 1200 }],
  } : {});
  const onPlay = vi.fn();
  const { container } = render(<RemotePlayer
    who={{ id: 1, profile: { id: 1, name: 'Home', color: 'red', maturity: 'all', locked: false } }}
    target={{ type: 'episode', id: 1, label: 'Episode one', resume: 0 }}
    onExit={vi.fn()} onPlay={onPlay}
  />);
  const settings = await screen.findByRole('button', { name: 'Settings' });
  const video = container.querySelector('video')!;
  const move = (n: number) => { video.currentTime = n; fireEvent.timeUpdate(video); };
  fireEvent.playing(video);
  move(10);
  expect(screen.getByText('Skip Recap')).toBeTruthy();
  fireEvent.click(settings);
  expect(screen.queryByText('Skip Recap')).toBeNull();
  move(1021);
  move(1034);
  expect(screen.queryByText('Watch Credits')).toBeNull();
  expect(onPlay).not.toHaveBeenCalled();
  fireEvent.click(settings);
  expect(screen.getByText('Watch Credits')).toBeTruthy();
  expect(onPlay).not.toHaveBeenCalled();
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

it('retries a buffered Vega decoder stall once, preserving position and ignoring pauses and network waits', async () => {
  vi.spyOn(tv, 'vegaTv', 'get').mockReturnValue(true);
  vi.useFakeTimers();
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
  vi.mocked(api).mockImplementation(async path => path === '/play' ? {
    mode: 'direct', token: 'original', url: '/original.mp4', offset: 0, duration: 1200, title: 'Movie', start: 0,
    chapters: [], audioTracks: [], subTracks: [], qualities: [], segments: [],
  } : {});
  const { container } = render(<RemotePlayer
    who={{ id: 1, profile: { id: 1, name: 'Home', color: 'red', maturity: 'all', locked: false } }}
    target={{ type: 'movie', id: 1, label: 'Movie', resume: 0 }}
    onExit={vi.fn()} onPlay={vi.fn()}
  />);
  const tick = (seconds: number) => act(() => vi.advanceTimersByTimeAsync(seconds * 1000));
  const plays = () => vi.mocked(api).mock.calls.filter(([path]) => path === '/play');
  await tick(0.01);
  const video = container.querySelector('video')!;
  video.currentTime = 43;
  fireEvent.playing(video);
  fireEvent.timeUpdate(video);
  let paused = true;
  let end = 80;
  Object.defineProperties(video, {
    paused: { get: () => paused },
    readyState: { value: HTMLMediaElement.HAVE_CURRENT_DATA },
    buffered: { value: { length: 1, start: () => 0, end: () => end } },
  });
  await tick(5);
  paused = false;
  end = 43;
  await tick(5);
  end = 80;
  await tick(3);
  expect(plays()).toHaveLength(1);
  expect(plays()[0][1]?.body).toMatchObject({ noBFrames: true, forceConversion: false });
  await tick(2);
  expect(plays()[1][1]?.body).toMatchObject({ noBFrames: true, forceConversion: true, start: 43 });
  await tick(8);
  expect(plays()).toHaveLength(2);
});

it.each([false, true])('recovers each stalled Vega HLS stream once, including after changing subtitles (paused: %s)', async paused => {
  vi.spyOn(tv, 'vegaTv', 'get').mockReturnValue(true);
  vi.useFakeTimers();
  const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
  let streams = 0;
  vi.mocked(api).mockImplementation(async path => path === '/play' ? {
    mode: 'hls', token: 'stream' + ++streams, url: '/stream.m3u8', offset: 69, start: 69,
    duration: 140, title: 'Movie', aid: 2, sid: streams < 3 ? 3 : 0, subStyle: { size: 'medium', background: 'shadow' },
    chapters: [], audioTracks: [], subTracks: [], qualities: [], segments: [],
  } : {});
  const { container } = render(<RemotePlayer
    who={{ id: 1, profile: { id: 1, name: 'Home', color: 'red', maturity: 'all', locked: false } }}
    target={{ type: 'movie', id: 1, label: 'Movie', resume: 69 }}
    onExit={vi.fn()} onPlay={vi.fn()}
  />);
  const tick = (seconds: number) => act(() => vi.advanceTimersByTimeAsync(seconds * 1000));
  await tick(0.01);
  const video = container.querySelector('video')!;
  let end = 0;
  const point = paused ? 0.125 : 3.25;
  Object.defineProperties(video, {
    paused: { value: paused },
    seeking: { value: paused },
    readyState: { value: paused ? HTMLMediaElement.HAVE_METADATA : HTMLMediaElement.HAVE_CURRENT_DATA },
    buffered: { value: { length: 1, start: () => 0.023, end: () => end } },
  });
  video.currentTime = point;
  if (paused) fireEvent.seeking(video);
  else fireEvent.waiting(video);
  await tick(5);
  expect(streams).toBe(1);
  end = 61;
  await tick(5);
  expect(api).toHaveBeenCalledWith('/play', expect.objectContaining({
    body: expect.objectContaining({ start: 69 + point, prevToken: 'stream1', aid: 2, sid: 3, forceConversion: false }),
  }));
  expect(play).toHaveBeenCalledTimes(paused ? 1 : 2);
  await tick(9);
  expect(streams).toBe(2);

  // A new track choice in this movie opens a different stream. A stall
  // there needs its own recovery without giving a failed retry another one.
  fireEvent.click(screen.getByRole('button', { name: 'Audio & Subtitles' }));
  fireEvent.click(screen.getByRole('button', { name: 'Off' }));
  await tick(0.1);
  expect(streams).toBe(3);
  await tick(5);
  expect(api).toHaveBeenCalledWith('/play', expect.objectContaining({
    body: expect.objectContaining({ start: 69 + point, prevToken: 'stream3', aid: 2, sid: 0 }),
  }));
  await tick(9);
  expect(streams).toBe(4);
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

it.each([[true, false], [false, false], [false, true]])('queues only unsaved movie positions after connection loss (saved: %s, bonus: %s)', async (saved, extra) => {
  vi.useFakeTimers();
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
  let online = saved;
  vi.mocked(api).mockImplementation(async (path) => {
    if (path === '/play') return {
      token: 'movie', url: '/movie.mp4', offset: 0, duration: 1200, title: 'Movie', start: 0,
      mediaVersion: 'version', chapters: [], audioTracks: [], subTracks: [], qualities: [], segments: [],
    };
    if (!online) throw new Error('Connection lost');
    return {};
  });
  const { container, unmount } = render(<RemotePlayer
    who={{ id: 1, profile: { id: 1, name: 'Home', color: 'red', maturity: 'all', locked: false, generation: 'library' } }}
    target={{ type: 'movie', id: 1, label: 'Movie', resume: 0, extra }}
    onExit={vi.fn()} onPlay={vi.fn()}
  />);
  await act(() => vi.advanceTimersByTimeAsync(1));
  const video = container.querySelector('video')!;
  fireEvent.timeUpdate(video);
  video.currentTime = 75;
  const positionAt = Date.now();
  fireEvent.timeUpdate(video);
  fireEvent.pause(video);
  await act(() => vi.advanceTimersByTimeAsync(1));
  online = false;
  // Another device can finish the film in the meantime.
  await act(() => vi.advanceTimersByTimeAsync(60_000));
  unmount();
  await vi.advanceTimersByTimeAsync(1);
  if (saved || extra) expect(queueProgress).not.toHaveBeenCalled();
  else expect(queueProgress).toHaveBeenCalledWith(expect.objectContaining({ time: 75 }), positionAt);
});

it('previews a drag without seeking the underlying stream until the value is committed', async () => {
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
  vi.mocked(api).mockImplementation(async (path) => path === '/play' ? {
    token: 'movie', url: '/movie.mp4', offset: 0, duration: 1200, title: 'Movie', start: 0,
    chapters: [], audioTracks: [], subTracks: [], qualities: [], segments: [],
  } : {});
  const { container } = render(<RemotePlayer
    who={{ id: 1, profile: { id: 1, name: 'Home', color: 'red', maturity: 'all', locked: false } }}
    target={{ type: 'movie', id: 1, label: 'Movie', resume: 0 }}
    onExit={vi.fn()} onPlay={vi.fn()}
  />);
  await screen.findByText('Movie');
  const video = container.querySelector('video')!;
  const seek = vi.spyOn(video, 'currentTime', 'set');
  const slider = screen.getByRole('slider', { name: 'Seek' }) as HTMLInputElement;
  for (const t of [150, 300, 500, 800]) fireEvent.input(slider, { target: { value: t } });
  fireEvent.timeUpdate(video);
  expect(slider.valueAsNumber).toBe(800);
  expect(seek).not.toHaveBeenCalled();
  fireEvent.change(slider);
  expect(seek).toHaveBeenCalledOnce();
  expect(video.currentTime).toBe(800);
  fireEvent.input(slider, { target: { value: 420 } });
  fireEvent.pointerCancel(slider);
  expect(slider.valueAsNumber).toBe(800);
  expect(seek).toHaveBeenCalledOnce();
});

it.each([true, false])('recovers a missing HLS audio buffer once at the current position, paused=%s', async (paused) => {
  const { default: Hls } = await import('hls.js');
  vi.spyOn(Hls, 'isSupported').mockReturnValue(true);
  const load = vi.spyOn(Hls.prototype, 'loadSource').mockImplementation(() => {});
  vi.spyOn(Hls.prototype, 'attachMedia').mockImplementation(() => {});
  vi.spyOn(Hls.prototype, 'recoverMediaError').mockImplementation(() => {});
  const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
  const quality = { res: '720', level: 'high' } as const;
  const requests: unknown[] = [];
  vi.mocked(api).mockImplementation(async (path, init) => {
    if (path !== '/play') return {};
    requests.push(init?.body);
    const { start } = init?.body as { start: number };
    return {
      token: 'hls' + requests.length, url: '/movie.m3u8', mode: 'hls', offset: start, start,
      title: 'Movie', duration: 1200, aid: 2, sid: 3, quality, qualities: [{ res: 'original' }, { res: '720' }],
      chapters: [], audioTracks: [], subTracks: [], segments: [],
    };
  });
  setDeviceQuality(8, quality);
  const { container } = render(<RemotePlayer
    who={{ id: 8, profile: { id: 8, name: 'Home', color: 'red', maturity: 'all', locked: false } }}
    target={{ type: 'movie', id: 1, label: 'Movie', resume: 12 }}
    onExit={vi.fn()} onPlay={vi.fn()}
  />);
  setDeviceQuality(8);
  await vi.waitFor(() => expect(load).toHaveBeenCalledOnce());
  const video = container.querySelector('video')!;
  Object.defineProperty(video, 'paused', { configurable: true, value: paused });
  video.currentTime = 4.25;
  const missing = (index: number) => load.mock.contexts[index].trigger(Hls.Events.ERROR, {
    type: Hls.ErrorTypes.MEDIA_ERROR, details: Hls.ErrorDetails.BUFFER_APPEND_ERROR,
    sourceBufferName: 'audio', fatal: true, error: Object.assign(new Error(), { name: 'HlsJsTrackRemovedError' }),
  });
  act(() => { missing(0); });
  await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(2));
  expect(requests[0]).toMatchObject({ start: 12, forceConversion: false, quality });
  expect(requests[1]).toMatchObject({
    start: 16.25, prevToken: 'hls1', aid: 2, sid: 3, quality, forceConversion: true, audioPreroll: true,
  });
  act(() => { load.mock.contexts[1].trigger(Hls.Events.MANIFEST_PARSED, {
    levels: [{}], audioTracks: [], subtitleTracks: [], firstLevel: 0, audio: true, video: true, altAudio: false,
  }); });
  expect(play).toHaveBeenCalledTimes(paused ? 0 : 1);
  await act(async () => { missing(1); missing(1); });
  expect(requests).toHaveLength(2);
  expect(screen.getByText('Playback failed. Try again.')).toBeTruthy();
});

it('bounds the 4K buffer and reloads a failed HLS playlist before releasing the stream', async () => {
  const { default: Hls } = await import('hls.js');
  vi.spyOn(Hls, 'isSupported').mockReturnValue(true);
  const load = vi.spyOn(Hls.prototype, 'loadSource').mockImplementation(() => {});
  vi.spyOn(Hls.prototype, 'attachMedia').mockImplementation(() => {});
  vi.mocked(api).mockImplementation(async (path) => path === '/play' ? {
    token: 'hls', url: '/movie.m3u8', offset: 0, duration: 1200, title: 'Movie', start: 0,
    chapters: [], audioTracks: [], subTracks: [], quality: { res: 'original', level: 'high' },
    qualities: [{ res: 'original' }, { res: '2160' }], segments: [],
  } : {});
  render(<RemotePlayer
    who={{ id: 1, profile: { id: 1, name: 'Home', color: 'red', maturity: 'all', locked: false } }}
    target={{ type: 'movie', id: 1, label: 'Movie', resume: 0 }}
    onExit={vi.fn()} onPlay={vi.fn()}
  />);
  await vi.waitFor(() => expect(load).toHaveBeenCalledOnce());
  const hls = load.mock.contexts[0];
  expect(hls.config.maxBufferLength).toBe(13);
  expect(hls.config.maxMaxBufferLength).toBe(13);
  expect(hls.config.backBufferLength).toBe(13);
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

it('keeps the requested resume point when changing quality before the first frame loads', async () => {
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
  vi.mocked(api).mockImplementation(async path => path === '/play' ? {
    token: 'playing', url: '/movie.mp4', offset: 0, duration: 1200, title: 'Movie', start: 540,
    chapters: [], audioTracks: [], subTracks: [], quality: { res: 'original', level: 'high' },
    qualities: [{ res: 'original', label: 'Original' }, { res: '720', label: '720p' }], segments: [],
  } : {});
  render(<RemotePlayer
    who={{ id: 1, profile: { id: 1, name: 'Home', color: 'red', maturity: 'all', locked: false } }}
    target={{ type: 'movie', id: 1, label: 'Movie', resume: 540 }}
    onExit={vi.fn()} onPlay={vi.fn()}
  />);
  const settings = await screen.findByRole('button', { name: 'Settings' });
  expect(settings.textContent).toBe('');
  fireEvent.click(settings);
  const quality = await screen.findByRole('button', { name: 'Quality' });
  expect(quality.textContent).toContain('Original');
  fireEvent.click(quality);
  expect(settings.getAttribute('aria-expanded')).toBe('true');
  expect(screen.getByText('Original')).toBeTruthy();
  fireEvent.click(await screen.findByText('720p'));
  await vi.waitFor(() => expect(vi.mocked(api).mock.calls.filter(([path]) => path === '/play')).toHaveLength(2));
  expect(vi.mocked(api).mock.calls.filter(([path]) => path === '/play')[1][1]?.body).toMatchObject({ start: 540 });
});

it('retries direct decoder failures once with conversion, retaining the resume point and tracks', async () => {
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
  const starts: unknown[] = [];
  vi.mocked(api).mockImplementation(async (path, init) => {
    if (path !== '/play') return {};
    starts.push(init?.body);
    return { token: 'movie' + starts.length, mode: 'direct', url: '/file' + starts.length, offset: 0,
      duration: 1200, title: 'Movie', start: 240, aid: 3, sid: 0,
      chapters: [], audioTracks: [], subTracks: [], qualities: [], segments: [] };
  });
  const { container } = render(<RemotePlayer
    who={{ id: 1, profile: { id: 1, name: 'Home', color: 'red', maturity: 'all', locked: false } }}
    target={{ type: 'movie', id: 1, label: 'Movie', resume: 240 }}
    onExit={vi.fn()} onPlay={vi.fn()}
  />);
  const video = container.querySelector('video')!;
  await vi.waitFor(() => expect(video.getAttribute('src')).toBe('/file1'));
  Object.defineProperty(video, 'error', { value: { code: 4 } });
  await act(async () => fireEvent.error(video));
  expect(starts[1]).toMatchObject({ start: 240, aid: 3, sid: 0, forceConversion: true, quality: { res: '720' } });
  await act(async () => fireEvent.error(video));
  expect(starts).toHaveLength(2);
  expect(screen.getByText('Retry')).toBeTruthy();
});

it('clears the remote immediately after a successful stop, ignoring a stale poll', async () => {
  const { useNowPlaying } = await import('../src/remote/RemoteControl');
  const { renderHook } = await import('@testing-library/react');
  const who = { id: 1, profile: { id: 1, name: 'Home', color: 'red', maturity: 'all' as const, locked: false } };
  const auth = vi.fn();
  const np = { active: true, type: 'movie', id: 1 };
  let finish!: (value: unknown) => void;
  vi.mocked(api).mockResolvedValueOnce(np).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; })).mockResolvedValueOnce({ ok: true });
  const { result } = renderHook(() => useNowPlaying(who, true, auth));
  await vi.waitFor(() => expect(result.current.np?.active).toBe(true));
  result.current.refresh();
  await act(async () => result.current.send('stop'));
  expect(result.current.np).toBeNull();
  await act(async () => finish(np));
  expect(result.current.np).toBeNull();
});

it.each([0,1])('prepares the next episode and respects the unattended limit of %i', async askAfter => {
  vi.spyOn(HTMLMediaElement.prototype,'play').mockResolvedValue();
  const next = {id:3,label:'Episode three'};
  vi.mocked(api).mockImplementation(async path => path === '/play' ? {
    token:'episode',url:'/episode.mp4',offset:0,duration:1200,title:'Episode two',start:0,
    chapters:[],audioTracks:[],subTracks:[],qualities:[],segments:[],askAfter,
  } : path === '/play/next' ? {ready:next} : {});
  const onPlay = vi.fn();
  const {container} = render(<RemotePlayer
    who={{id:1,profile:{id:1,name:'Home',color:'red',maturity:'all',locked:false}}}
    target={{type:'episode',id:2,label:'Episode two',resume:0,sourceQuality:'4K'}}
    onExit={vi.fn()} onPlay={onPlay} />);
  const video = container.querySelector('video')!;
  await screen.findByText('Episode two');
  video.currentTime = 880;
  fireEvent.timeUpdate(video);
  await screen.findByTitle('Next: Episode three');
  expect(api).toHaveBeenCalledWith('/play/next',expect.objectContaining({body:expect.objectContaining({token:'episode',quality:'4K'})}));
  expect(onPlay).not.toHaveBeenCalled();
  fireEvent.ended(video);
  if (askAfter) {
    expect(await screen.findByText('Are you still watching?')).toBeTruthy();
    expect(onPlay).not.toHaveBeenCalled();
  } else {
    expect(onPlay).toHaveBeenCalledExactlyOnceWith({...next,type:'episode',resume:-1,streak:1,sourceQuality:'4K'});
  }
});

it('skips decoder preroll and saves the exact resumed frame on a TV background event', async () => {
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
  vi.mocked(api).mockImplementation(async (path) => path === '/play' ? {
    token: 'resumed', url: '/episode.mp4', offset: 0, duration: 140, title: 'Orbit', start: 65.5,
    chapters: [], audioTracks: [], subTracks: [], qualities: [], segments: [],
  } : {});
  const { container } = render(<RemotePlayer
    who={{ id: 1, profile: { id: 1, name: 'Home', color: 'red', maturity: 'all', locked: false } }}
    target={{ type: 'episode', id: 9, label: 'Orbit', resume: 65.5 }}
    onExit={vi.fn()} onPlay={vi.fn()}
  />);
  const video = container.querySelector('video')!;
  await vi.waitFor(() => expect(video.getAttribute('src')).toBe('/episode.mp4'));
  video.currentTime = 0.004;
  fireEvent.timeUpdate(video);
  window.dispatchEvent(new Event('tf-tv-background'));
  expect(api).not.toHaveBeenCalledWith('/progress', expect.objectContaining({ body: expect.objectContaining({token:'resumed'}) }));
  fireEvent.loadedMetadata(video);
  expect(video.currentTime).toBe(65.5);
  fireEvent.seeked(video);
  window.dispatchEvent(new Event('tf-tv-background'));
  expect(api).toHaveBeenCalledWith('/progress', expect.objectContaining({
    keepalive: true, body: expect.objectContaining({ time: 65.5, token:'resumed' }),
  }));
});

it.each(['recovers', 'stays at zero', 'user rewinds'])('handles a pause during the initial seek when the player %s', async (outcome) => {
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
  vi.mocked(api).mockImplementation(async (path) => path === '/play' ? {
    token: 'early-pause', url: '/first.mp4', offset: 0, duration: 140, title: 'First', start: 23.25,
    chapters: [], audioTracks: [], subTracks: [], qualities: [], segments: [],
  } : {});
  const { container } = render(<RemotePlayer
    who={{ id: 1, profile: { id: 1, name: 'Home', color: 'red', maturity: 'all', locked: false } }}
    target={{ type: 'movie', id: 3, label: 'First', resume: 23.25 }}
    onExit={vi.fn()} onPlay={vi.fn()}
  />);
  const video = container.querySelector('video')!;
  await vi.waitFor(() => expect(video.getAttribute('src')).toBe('/first.mp4'));
  fireEvent.loadedMetadata(video);
  expect(video.currentTime).toBe(23.25);
  // Chromium can report the requested time on pause, then settle at zero.
  const seeking = vi.spyOn(video, 'seeking', 'get').mockReturnValue(true);
  fireEvent.seeking(video);
  fireEvent.timeUpdate(video);
  fireEvent.pause(video);
  if (outcome === 'user rewinds') {
    for (let i = 0; i < 3; i++) fireEvent.keyDown(document.body, { key: 'j' });
    expect(video.currentTime).toBe(0);
  }
  seeking.mockReturnValue(false);
  video.currentTime = 0;
  fireEvent.timeUpdate(video);
  fireEvent.seeked(video);
  if (outcome === 'user rewinds') {
    expect(video.currentTime).toBe(0);
    return;
  }
  expect(video.currentTime).toBe(23.25);
  if (outcome === 'stays at zero') {
    video.currentTime = 0;
    fireEvent.seeked(video);
    fireEvent.pause(video);
    expect(video.currentTime).toBe(0); // Never retry in a loop.
  }
  expect(api).not.toHaveBeenCalledWith('/progress', expect.objectContaining({
    body: expect.objectContaining({ token: 'early-pause', time: 0 }),
  }));
  if (outcome === 'recovers') {
    fireEvent.seeked(video);
    fireEvent.keyDown(document.body, { key: 'l' });
    expect(video.currentTime).toBe(33.25);
  }
  expect(HTMLMediaElement.prototype.play).toHaveBeenCalledOnce();
});

it.each([
  { name: 'start', start: 0, offset: 0, growing: true, seek: false, expected: 0 },
  { name: 'resume', start: 65.5, offset: 64, growing: true, seek: false, expected: 1.5 },
  { name: 'explicit seek', start: 0, offset: 0, growing: true, seek: true, expected: 10 },
  { name: 'complete playlist', start: 0, offset: 0, growing: false, seek: false, expected: 16 },
])('keeps the chosen position when native HLS starts at the live edge ($name)', async ({ start, offset, growing, seek, expected }) => {
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
  vi.spyOn(HTMLMediaElement.prototype, 'canPlayType').mockReturnValue('probably');
  vi.mocked(api).mockImplementation(async path => path === '/play' ? {
    token: 'native-hls', url: '/movie.m3u8', mode: 'hls', growing, offset, duration: 140, title: 'Orbit', start,
    chapters: [], audioTracks: [], subTracks: [], qualities: [], segments: [],
  } : {});
  const { container } = render(<RemotePlayer
    who={{ id: 1, profile: { id: 1, name: 'Home', color: 'red', maturity: 'all', locked: false } }}
    target={{ type: 'movie', id: 9, label: 'Orbit', resume: start }}
    onExit={vi.fn()} onPlay={vi.fn()}
  />);
  const video = container.querySelector('video')!;
  await vi.waitFor(() => expect(video.src).toContain('/movie.m3u8'));
  Object.defineProperty(video, 'duration', { value: 100 });
  fireEvent.loadedMetadata(video);
  if (seek) fireEvent.keyDown(document.body, { key: 'l' });
  else video.currentTime = 16;
  if (growing && !seek) {
    fireEvent.timeUpdate(video);
    window.dispatchEvent(new Event('tf-tv-background'));
    expect(api).not.toHaveBeenCalledWith('/progress', expect.objectContaining({
      body: expect.objectContaining({ token: 'native-hls', time: offset + 16 }),
    }));
  }
  fireEvent.loadedData(video);
  expect(video.currentTime).toBe(expected);
  video.currentTime = 28;
  fireEvent.loadedData(video);
  expect(video.currentTime).toBe(28);
  fireEvent.timeUpdate(video);
  window.dispatchEvent(new Event('tf-tv-background'));
  expect(api).toHaveBeenCalledWith('/progress', expect.objectContaining({
    body: expect.objectContaining({ token: 'native-hls', time: offset + 28 }),
  }));
});

it('shows the actual play state when WebKit skips or delays playing during an HLS seek', async () => {
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
  vi.spyOn(HTMLMediaElement.prototype, 'canPlayType').mockReturnValue('probably');
  vi.mocked(api).mockImplementation(async path => path === '/play' ? {
    token: 'native-resume', url: '/episode.m3u8', mode: 'hls', growing: true, offset: 48, start: 51.25,
    duration: 100, title: 'Orbit', chapters: [], audioTracks: [], subTracks: [], qualities: [], segments: [],
  } : {});
  const { container } = render(<RemotePlayer
    who={{ id: 1, profile: { id: 1, name: 'Home', color: 'red', maturity: 'all', locked: false } }}
    target={{ type: 'episode', id: 4, label: 'Orbit', resume: 51.25 }}
    onExit={vi.fn()} onPlay={vi.fn()}
  />);
  const video = container.querySelector('video')!;
  await vi.waitFor(() => expect(video.src).toContain('/episode.m3u8'));
  const paused = vi.spyOn(video, 'paused', 'get').mockReturnValue(false);
  fireEvent.loadedMetadata(video);
  fireEvent.loadedData(video);
  fireEvent.canPlay(video);
  fireEvent.seeked(video);
  expect(screen.getByRole('button', { name: 'Pause' })).toBeTruthy();
  paused.mockReturnValue(true);
  fireEvent.pause(video);
  fireEvent.seeking(video);
  fireEvent.canPlay(video);
  fireEvent.seeked(video);
  fireEvent.playing(video);
  expect(screen.getByRole('button', { name: 'Play' })).toBeTruthy();
});

it('reopens an event playlist when rewinding past the first encoded segment', async () => {
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
  vi.mocked(api).mockImplementation(async (path) => path === '/play' ? {
    token: 'event', url: '/episode.m3u8', growing: true, offset: 65.5, duration: 140, title: 'Orbit', start: 65.5,
    chapters: [], audioTracks: [], subTracks: [], qualities: [], segments: [],
  } : {});
  const { container } = render(<RemotePlayer
    who={{ id: 1, profile: { id: 1, name: 'Home', color: 'red', maturity: 'all', locked: false } }}
    target={{ type:'episode', id:9, label:'Orbit', resume:65.5 }}
    onExit={vi.fn()} onPlay={vi.fn()}
  />);
  const video = container.querySelector('video')!;
  await vi.waitFor(() => expect(video.getAttribute('src')).toContain('/episode.m3u8'));
  fireEvent.keyDown(document.body, {key:'j'});
  await vi.waitFor(() => expect(api).toHaveBeenCalledWith('/play',expect.objectContaining({
    body: expect.objectContaining({ start: 55.5, prevToken: 'event' }),
  })));
  expect(HTMLMediaElement.prototype.play).toHaveBeenCalledOnce();
});

it.each([
  { paused: false, waiting: 'server' }, { paused: true, waiting: 'server' },
  { paused: false, waiting: 'manifest' }, { paused: true, waiting: 'manifest' },
])('keeps the original pause state on a second rewind while waiting for the $waiting (paused=$paused)', async ({ paused, waiting }) => {
  const { default: Hls } = await import('hls.js');
  vi.spyOn(Hls, 'isSupported').mockReturnValue(true);
  const load = vi.spyOn(Hls.prototype, 'loadSource').mockImplementation(() => {});
  vi.spyOn(Hls.prototype, 'attachMedia').mockImplementation(() => {});
  const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
  const starts: number[] = [];
  let release!: () => void;
  const firstRewind = new Promise<void>(resolve => { release = resolve; });
  vi.mocked(api).mockImplementation(async (path, init) => {
    if (path !== '/play') return {};
    const { start } = init?.body as { start: number };
    starts.push(start);
    if (starts.length === 2 && waiting === 'server') await firstRewind;
    return {
      token: 'event' + starts.length, url: '/episode.m3u8', mode: 'hls', growing: true,
      offset: start, start, duration: 140, title: 'Orbit', quality: { res: '720', level: 'high' },
      chapters: [], audioTracks: [], subTracks: [], qualities: [], segments: [],
    };
  });
  const { container } = render(<RemotePlayer
    who={{ id: 1, profile: { id: 1, name: 'Home', color: 'red', maturity: 'all', locked: false } }}
    target={{ type: 'episode', id: 9, label: 'Orbit', resume: 65.5 }}
    onExit={vi.fn()} onPlay={vi.fn()}
  />);
  const ready = () => act(() => { load.mock.contexts.at(-1)!.trigger(Hls.Events.MANIFEST_PARSED, {
    levels: [{}], audioTracks: [], subtitleTracks: [], firstLevel: 0, audio: true, video: true, altAudio: false,
  }); });
  await vi.waitFor(() => expect(load).toHaveBeenCalledOnce());
  ready();
  play.mockClear();
  const video = container.querySelector('video')!;
  const state = vi.spyOn(video, 'paused', 'get').mockReturnValue(paused);
  if (paused) fireEvent.pause(video);
  else fireEvent.playing(video);
  fireEvent.keyDown(document.body, { key: 'j' });
  await vi.waitFor(() => expect(starts).toHaveLength(2));
  if (waiting === 'manifest') await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(2));
  state.mockReturnValue(true); // Removing the source temporarily pauses the element.
  fireEvent.click(screen.getByRole('button', { name: 'Back 10 seconds' }));
  release();
  await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(waiting === 'server' ? 2 : 3));
  expect(starts).toEqual([65.5, 55.5, 45.5]);
  ready();
  expect(play).toHaveBeenCalledTimes(paused ? 0 : 1);
});

it('skips the intro once, leaves recaps alone and respects the end-of-episode sleep timer over autoplay', async () => {
  vi.spyOn(HTMLMediaElement.prototype,'play').mockResolvedValue();
  vi.mocked(api).mockImplementation(async path=> path==='/play'? {
    mode:'direct', token:'intro', url:'/ep.mp4', duration:1200, start:0,offset:0,title:'Test',
    next:{id:2,type:'episode',label:'Two',resume:0}, chapters:[],audioTracks:[],subTracks:[],qualities:[],
    skipIntro:true, segments:[{kind:'recap',start:2,end:30},{kind:'intro',start:35,end:80}]
  }:{});
  const next=vi.fn();
  const {container}=render(<RemotePlayer who={{id:1,profile:{id:1, name:'Anna',color:'red',maturity:'all',locked:false}}}
    target={{type:'episode',id:1,label:'Test',resume:0}} onExit={vi.fn()} onPlay={next}/>);
  const video=container.querySelector('video')!;
  await screen.findByTitle('Next: Two');
  vi.spyOn(video, 'paused', 'get').mockReturnValue(false);
  fireEvent.playing(video);
  const move=(n:number)=>{video.currentTime=n;fireEvent.timeUpdate(video);};
  move(6); expect(video.currentTime).toBe(6);
  move(41); expect(video.currentTime).toBe(80);
  move(41); expect(video.currentTime).toBe(41);
  fireEvent.click(screen.getByRole('button',{name:'Settings'}));
  fireEvent.click(screen.getByRole('button',{name:'Sleep timer'}));
  fireEvent.click(screen.getByRole('button',{name:'End of episode'}));
  expect(screen.getByText('Stop at end')).toBeTruthy();
  move(1199);fireEvent.ended(video);
  expect(next).not.toHaveBeenCalled();
});


it('debounces remote scrubbing and reopens the same position with a downloaded subtitle', async () => {
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
  vi.useFakeTimers();
  const tick = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
  let starts = 0;
  vi.mocked(api).mockClear().mockImplementation(async path => {
    if (path === '/play') return {
      token:'preview'+ ++starts, url:'/preview.mp4', offset:0, duration:180, title:'Preview test', start:0,
      previews:true, subtitleLanguage:'en', subtitleLanguages:[{code:'en',name:'English'}],
      chapters:[], audioTracks:[{id: 1, label: 'Alternative audio'}], subTracks:[], qualities:[], segments:[],
      sid:starts === 1 ? 0 : starts, aid:2, subStyle:{size:'medium',background:'shadow'},
    };
    if (path === '/play/preview') return { jpeg:'AAAA' };
    if (path === '/play/subtitles') return { results:[{fileId:55,language:'en',release:'Matching track',downloads:2}] };
    if (path === '/play/subtitles/select') return { subtitleId:6 };
    return {};
  });
  const {container} = render(<RemotePlayer
    who={{ id: 1, profile: { id: 1, name: 'Home', color: 'red', maturity: 'all', locked: false } }}
    target={{ type:'movie', id:2, label:'Preview test', resume:0 }}
    onExit={vi.fn()} onPlay={vi.fn()}/>);
  await tick(1);
  const slider = screen.getByRole('slider',{name:'Seek'});
  for (const t of [13, 65, 88]) fireEvent.input(slider,{target:{value:t}});
  await tick(200);
  expect(vi.mocked(api).mock.calls.filter(([path]) => path === '/play/preview')).toHaveLength(1);
  expect(api).toHaveBeenCalledWith('/play/preview', expect.objectContaining({body:expect.objectContaining({time:85,token:'preview1'})}));
  expect(container.querySelector('img[src^="data:image/jpeg"]')).toBeTruthy();
  fireEvent.change(slider,{target:{value:88}});
  const video = container.querySelector('video')!;
  video.currentTime = 88;
  fireEvent.timeUpdate(video);
  fireEvent.click(screen.getByRole('button',{name:'Audio & Subtitles'}));
  fireEvent.click(screen.getByText('Find subtitles'));
  await tick(10);
  fireEvent.click(screen.getByText('Matching track'));
  await tick(10);
  expect(api).toHaveBeenCalledWith('/play', expect.objectContaining({body:expect.objectContaining({
    prevToken:'preview1', subtitleId:6, sid:undefined, start:88, aid:2,
  })}));
  fireEvent.click(screen.getByRole('button',{name:'Audio & Subtitles'}));
  fireEvent.click(screen.getByText('Alternative audio'));
  await tick(10);
  expect(api).toHaveBeenCalledWith('/play', expect.objectContaining({body:expect.objectContaining({
    prevToken:'preview2', subtitleId:6, sid:undefined, aid:1,
  })}));
  fireEvent.click(screen.getByRole('button',{name:'Audio & Subtitles'}));
  fireEvent.click(screen.getByText('Off'));
  await tick(10);
  expect(api).toHaveBeenCalledWith('/play', expect.objectContaining({body:expect.objectContaining({
    prevToken:'preview3', subtitleId:undefined, sid:0,
  })}));
});

it('acknowledges control only for the target title after the requested state takes effect', async () => {
  const { tookEffect } = await import('../src/lib/receiver');
  const cmd = { id:'transfer', mediaId:7, type:'movie' as const, position:25 };
  const state = { type:'movie' as const, id:7, title:'Movie', time:25, duration:120, paused:false };
  const paused = { ...state, paused:true };
  for (const action of ['play','resume','seek'] as const) {
    expect(tookEffect({ ...cmd, action },state,false)).toBe(false);
    expect(tookEffect({ ...cmd, action },{ ...state, type:'episode' })).toBe(false);
    expect(tookEffect({ ...cmd, action },state)).toBe(true);
  }
  expect(tookEffect({ ...cmd, action:'play' },paused)).toBe(false);
  expect(tookEffect({ ...cmd, action:'resume' },paused)).toBe(false);
  expect(tookEffect({ ...cmd, action:'pause' },state)).toBe(false);
  expect(tookEffect({ ...cmd, action:'pause' },paused,false)).toBe(true);
  expect(tookEffect({ ...cmd, action:'seek' },{ ...state,time:28 })).toBe(false);
  expect(tookEffect({ ...cmd, action:'seek' },{ ...state,time:25.8 })).toBe(true);
  expect(tookEffect({ ...cmd, action:'stop' },state)).toBe(false);
  expect(tookEffect({ ...cmd, action:'stop' },undefined,false)).toBe(true);
});

it.each([true, false])('retains TV focus and only saves an accepted subtitle style (accepted %s)', async accepted => {
  const { useProfileChoices } = await import('../src/lib/profileStore');
  const { runTvAction } = await import('../src/remote/tvActions');
  const before = { size: 'medium', background: 'shadow' };
  const after = { ...before, size: 'large' };
  const edit = vi.fn();
  useProfileChoices.setState({ owner: 7, choices: {}, edit });
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
  const requests: unknown[] = [];
  vi.mocked(api).mockImplementation(async (path, options) => {
    if (path !== '/play') return {};
    const n = requests.push(options?.body);
    return {
      token: 'style' + n, url: '/movie' + n + '.mp4', offset: 0, duration: 1200, start: n === 1 ? 0 : 42,
      title: 'Movie', aid: 1, sid: 2, chapters: [], audioTracks: [], segments: [], qualities: [],
      subTracks: [{ id: 2, label: 'English', lang: 'en', selected: true }],
      subStyle: n === 2 ? (accepted ? after : { ...after, size: 'invalid' }) : before,
    };
  });
  try {
    const { container } = render(<RemotePlayer
      who={{ id: 7, profile: { id: 7, name: 'Home', color: 'red', maturity: 'all', locked: false } }}
      target={{ type: 'movie', id: 1, label: 'Movie', resume: 0 }}
      onPlay={vi.fn()} onExit={vi.fn()} />);
    const video = container.querySelector('video')!;
    await vi.waitFor(() => expect(video.src).toContain('/movie1.mp4'));
    fireEvent.playing(video);
    video.currentTime = 42;
    fireEvent.timeUpdate(video);
    fireEvent.click(screen.getByRole('button', { name: 'Audio & Subtitles' }));
    const large = screen.getByRole('button', { name: 'Large subtitles' });
    large.focus();
    await act(async () => { runTvAction('accept'); });
    expect(requests[1]).toMatchObject({ start: 42, aid: 1, sid: 2, subStyle: after });
    expect(document.activeElement).toBe(large);
    expect(large.getAttribute('aria-disabled')).toBeNull();
    expect(large.getAttribute('aria-pressed')).toBe(String(accepted));
    if (accepted) {
      expect(edit).toHaveBeenCalledWith({ subStyle: after });
      expect(video.src).toContain('/movie2.mp4');
    } else {
      expect(edit).not.toHaveBeenCalled();
      expect(api).toHaveBeenCalledWith('/stop', { body: { token: 'style2' } });
      expect(requests[2]).toMatchObject({ start: 42, sid: 2, subStyle: before });
      expect(video.src).toContain('/movie3.mp4');
      expect(screen.getByRole('status').textContent).toContain('Restoring your previous choice');
    }
    act(() => { runTvAction('back'); });
    expect(screen.queryByRole('button', { name: 'Large subtitles' })).toBeNull();
  } finally {
    useProfileChoices.setState(useProfileChoices.getInitialState(), true);
  }
});

it('never gives a paused downloaded movie a fresh timestamp when closing the tab', async () => {
  vi.useFakeTimers();
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  vi.mocked(api).mockImplementation(async () => { throw Error('Offline'); });
  const offline = {
    ...newItem({ generation: 'library', profile: 1, type: 'movie', mediaId: 2, title: 'Movie', subtitle: null, requested: {} }),
    state: 'done' as const, mediaVersion: 'version', duration: 2000,
  };
  const { container, unmount } = render(<RemotePlayer
    who={{ id: 1, profile: { id: 1, name: 'Home', color: 'red', maturity: 'all', locked: false, generation: 'library' } }}
    target={{ type: 'movie', id: 2, label: 'Movie', resume: 0 }}
    offline={offline} onExit={vi.fn()} onPlay={vi.fn()}
  />);
  await act(() => vi.advanceTimersByTimeAsync(1));
  const video = container.querySelector('video')!;
  video.currentTime = 200;
  const moved = Date.now();
  fireEvent.seeked(video);
  fireEvent.pause(video);
  await act(() => vi.advanceTimersByTimeAsync(60_000));
  unmount();
  await vi.advanceTimersByTimeAsync(1);
  expect(savePosition).toHaveBeenCalledWith(offline, 200, moved);
  for (const [, , stamp] of vi.mocked(savePosition).mock.calls) expect(stamp).toBe(moved);
  expect(queueProgress).toHaveBeenLastCalledWith(expect.objectContaining({ time: 200 }), moved);
});

it.each([
  [2000, 2000, -1, 0],
  [2000, 1800, 1800, 0],
  [2000, 900, -1, 900],
  [0, 1950, -1, 0],
  [0, 900, -1, 900],
])('opens a saved video with duration %s at the right position (%s, requested %s)', async (duration, position, resume, expected) => {
  vi.useFakeTimers();
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  vi.mocked(api).mockImplementation(async () => { throw Error('Offline'); });
  const offline = {
    ...newItem({ generation: 'library', profile: 1, type: 'movie', mediaId: 2, title: 'Movie', subtitle: null, requested: {} }),
    state: 'done' as const, mediaVersion: 'version', duration, position,
  };
  const { container } = render(<RemotePlayer
    who={{ id: 1, profile: { id: 1, name: 'Home', color: 'red', maturity: 'all', locked: false, generation: 'library' } }}
    target={{ type: 'movie', id: 2, label: 'Movie', resume }}
    offline={offline} onExit={vi.fn()} onPlay={vi.fn()}
  />);
  await act(() => vi.advanceTimersByTimeAsync(1));
  const video = container.querySelector('video')!;
  expect(video.getAttribute('src')).toBe('blob:movie');
  Object.defineProperty(video, 'duration', { value: 2000 });
  fireEvent.loadedMetadata(video);
  expect(video.currentTime).toBe(expected);
});
