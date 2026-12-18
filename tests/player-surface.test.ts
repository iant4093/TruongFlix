import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { useLibraryStore } from '../src/store/useLibraryStore';
import type { BuiltinPlayerState, PlayTarget } from '../src/types/media';
import { movie } from './fixtures';
import { logWatchTime, recordProgress } from '../src/services/db';

const handlers = new Map<string, (e: { payload: unknown }) => void>();
const fullscreenCalls: boolean[] = [];
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(), convertFileSrc: (s: string) => s }));
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (name: string, fn: (e: { payload: unknown }) => void) => {
    handlers.set(name, fn);
    return () => handlers.delete(name);
  }),
}));
vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({ isFullscreen: async () => false, setFullscreen: async (on: boolean) => void fullscreenCalls.push(on) }),
}));
vi.mock('../src/services/db');
vi.mock('../src/services/limits', () => ({
  limitStatus: vi.fn(async () => ({ blocked: null, remaining: null })),
  blockedMessage: () => '',
  startLimitWatch: vi.fn(),
}));

const { closeBuiltin, disposePlayerEvents, initPlayerEvents, openCurrentInVlc, playBuiltin, playInVlc, toggleFullscreen, videoShowing } = await import('../src/services/player');
const { createResizeSettle, resizeSettle, SETTLE_FIRST_RESIZE_MS, SETTLE_MAX_MS, SETTLE_QUIET_MS } = await import('../src/services/resizeSettle');

const target: PlayTarget = { type: 'movie', id: movie.id, filePath: movie.file_path, startTime: 0, label: 'Sintel' };
const surface = () => document.documentElement.classList.contains('player-surface');
const state = (patch: Partial<BuiltinPlayerState>): BuiltinPlayerState => ({
  time: 0, duration: 0, paused: false, eof: false, buffering: false, seeking: false, idle: false, volume: 100, muted: false,
  speed: 1, sub_delay: 0, audio_delay: 0, gamma: null, loaded: false, ...patch,
});
const flush = () => new Promise((r) => setTimeout(r, 0));

describe('the page over the video at playback start', () => {
  beforeEach(async () => {
    vi.mocked(invoke).mockReset();
    vi.mocked(invoke).mockResolvedValue(undefined);
    document.documentElement.classList.remove('player-mode', 'player-surface');
    useLibraryStore.setState(useLibraryStore.getInitialState(), true);
    useLibraryStore.setState({ movies: [movie] });
    await initPlayerEvents();
  });
  afterEach(() => {
    disposePlayerEvents();
    vi.useRealTimers();
  });

  it('keeps the library covered until the macOS fullscreen exit settles', async () => {
    const platform = await import('../src/lib/platform');
    const mac = vi.spyOn(platform, 'IS_MAC', 'get').mockReturnValue(true);
    try {
      await playBuiltin(target);
      await toggleFullscreen();
      resizeSettle.end();
      await closeBuiltin();
      expect(document.documentElement.classList.contains('player-restoring')).toBe(true);
      expect(fullscreenCalls.slice(-2)).toEqual([true, false]);
      resizeSettle.end();
      expect(document.documentElement.classList.contains('player-restoring')).toBe(false);
    } finally {
      resizeSettle.end();
      mac.mockRestore();
    }
  });

  it('stays opaque until the video’s first frame is on screen', async () => {
    await playBuiltin(target);
    expect(invoke).toHaveBeenCalledWith('player_open', expect.anything());
    // The video window exists, but nothing has been drawn in it yet (it would show the library).
    expect(surface()).toBe(false);
    const loadId = useLibraryStore.getState().playerSession!.loadId;
    handlers.get('player-state')!({ payload: state({ load_id: loadId, loaded: true }) });
    expect(surface()).toBe(false);
    handlers.get('player-state')!({ payload: state({ load_id: loadId, loaded: true, rendered: false, time: 1270 }) });
    expect(surface()).toBe(false);
    handlers.get('player-state')!({ payload: state({ load_id: 'an older file', loaded: true, rendered: true }) });
    expect(surface()).toBe(false);
    handlers.get('player-state')!({ payload: state({ load_id: loadId, loaded: true, rendered: true }) });
    expect(surface()).toBe(true);
  });

  it('paints the opaque page before detaching the native video on exit', async () => {
    await playBuiltin(target);
    const load_id = useLibraryStore.getState().playerSession!.loadId;
    handlers.get('player-state')!({ payload: state({ load_id, loaded: true, rendered: true }) });
    expect(surface()).toBe(true);
    document.documentElement.classList.add('player-mode');
    vi.useFakeTimers();
    const closing = closeBuiltin();
    await vi.advanceTimersByTimeAsync(0);
    expect(surface()).toBe(false);
    expect(useLibraryStore.getState().playerSession).toBeNull();
    expect(invoke).not.toHaveBeenCalledWith('player_close');
    await vi.advanceTimersByTimeAsync(160);
    await closing;
    expect(invoke).toHaveBeenCalledWith('player_close');
  });

  it('turns transparent anyway if no frame is ever reported', async () => {
    vi.useFakeTimers();
    await playBuiltin(target);
    expect(surface()).toBe(false);
    await vi.advanceTimersByTimeAsync(8000);
    expect(surface()).toBe(true);
  });

  it('counts a file that is playing as showing', () => {
    expect(videoShowing({ loaded: false, rendered: true, time: 5 })).toBe(false);
    expect(videoShowing({ loaded: true, rendered: false, time: 0 })).toBe(false);
    expect(videoShowing({ loaded: true, rendered: true, time: 0 })).toBe(true);
    expect(videoShowing({ loaded: true, time: 3 })).toBe(true);
  });

  it.each([0.5, 2])('counts real viewing seconds at %s× speed without changing the resume point', async (speed) => {
    vi.useFakeTimers();
    vi.mocked(recordProgress).mockResolvedValue('ignored');
    vi.mocked(logWatchTime).mockResolvedValue(undefined);
    useLibraryStore.setState({ reload: vi.fn(async () => {}) });
    await playBuiltin(target);
    const playAt = (time: number) => handlers.get('player-state')!({ payload: state({ loaded: true, time, speed, duration: 300 }) });
    playAt(60);
    vi.setSystemTime(Date.now() + 6000);
    playAt(60 + 6 * speed);
    await closeBuiltin();
    expect(logWatchTime).toHaveBeenCalledWith('movie', movie.id, 6, expect.anything(), undefined);
    expect(recordProgress).toHaveBeenLastCalledWith('movie', movie.id, 60 + 6 * speed, 300, undefined, expect.any(Number));
  });

  it('dates a paused position by its last seek even if another device finishes before close', async () => {
    vi.useFakeTimers();
    vi.mocked(recordProgress).mockResolvedValue('ignored');
    useLibraryStore.setState({ reload: vi.fn(async () => {}) });
    await playBuiltin(target);
    const paused = (time: number) => handlers.get('player-state')!({ payload: state({ loaded: true, paused: true, time, duration: 300 }) });
    paused(60);
    vi.setSystemTime(Date.now() + 500);
    const seekTime = Date.now();
    paused(90);
    vi.setSystemTime(seekTime + 60000);
    paused(90);
    await closeBuiltin();
    expect(recordProgress).toHaveBeenLastCalledWith('movie', movie.id, 90, 300, undefined, seekTime);
  });

  it('keeps the original position timestamp across repeated VLC polls and exit', async () => {
    vi.useFakeTimers();
    vi.mocked(recordProgress).mockResolvedValue('ignored');
    useLibraryStore.setState({ reload: vi.fn(async () => {}) });
    await playInVlc(target);
    const launch = vi.mocked(invoke).mock.calls.find(([command]) => command === 'launch_vlc')?.[1] as { launchId: number };
    const payload = { launch_id: launch.launchId, media_type: 'movie', media_id: movie.id, time: 60, length: 300, paused: true };
    const at = Date.now();
    await handlers.get('vlc-progress')!({ payload });
    vi.setSystemTime(at + 60000);
    await handlers.get('vlc-progress')!({ payload });
    expect(recordProgress).toHaveBeenLastCalledWith('movie', movie.id, 60, 300, undefined, at);
    await handlers.get('vlc-exited')!({ payload: { ...payload, final_time: 60 } });
    expect(recordProgress).toHaveBeenLastCalledWith('movie', movie.id, 60, 300, undefined, at);
  });

  it('does not date a paused TV position by the time the cast was stopped', async () => {
    const { castTo, initCastEvents, stopCasting } = await import('../src/services/cast');
    await initCastEvents();
    vi.useFakeTimers();
    vi.mocked(recordProgress).mockResolvedValue('ignored');
    useLibraryStore.setState({ movies: [{ ...movie, duration_seconds: 300 }], reload: vi.fn(async () => {}) });
    vi.mocked(invoke).mockImplementation(async (command) => {
      if (command === 'stream_register') return 'cast-token';
      if (command === 'stream_url') return { offset: 0, url: '/video.mp4' };
    });
    await castTo({ id: 'tv', name: 'TV', kind: 'dlna', host: 'tv.local', port: 80, model: null, av_transport: null, rendering: null }, target);
    const launch = vi.mocked(invoke).mock.calls.find(([command]) => command === 'cast_start')?.[1] as { castId: number };
    const paused = (time: number) => handlers.get('cast-status')!({ payload: { cast_id: launch.castId, state: 'paused', time } });
    paused(60);
    vi.setSystemTime(Date.now() + 500);
    const at = Date.now();
    paused(90);
    vi.setSystemTime(at + 60000);
    paused(90);
    expect(recordProgress).toHaveBeenLastCalledWith('movie', movie.id, 90, 300, undefined, at);
    await stopCasting();
    expect(recordProgress).toHaveBeenLastCalledWith('movie', movie.id, 90, 300, undefined, at);
  });

  it('keeps desktop playback open and preserves the resume point when a TV retries with conversion', async () => {
    const { castTo, initCastEvents, stopCasting } = await import('../src/services/cast');
    const { isMediaSourceInUse } = await import('../src/services/mediaUse');
    await initCastEvents();
    useLibraryStore.setState({ movies: [{ ...movie, duration_seconds: 300 }], reload: vi.fn(async () => {}) });
    vi.mocked(invoke).mockImplementation(async (command, args) => {
      if (command === 'stream_register') return 'retry-token';
      if (command === 'stream_url') return { offset: (args as { start: number }).start, url: '/video' };
    });
    await castTo({ id: 'tv', name: 'TV', kind: 'dlna', host: 'tv.local', port: 80, model: null, av_transport: null, rendering: null }, target, 170);
    expect(isMediaSourceInUse([target.filePath])).toBe(true);
    const launch = vi.mocked(invoke).mock.calls.find(([command]) => command === 'cast_start')?.[1] as { castId: number };
    await playBuiltin({ ...target, id: 2, filePath: '/another.mkv' });
    const local = useLibraryStore.getState().playerSession;
    expect(local?.target.id).toBe(2);
    vi.mocked(recordProgress).mockClear();
    handlers.get('cast-status')!({ payload: { cast_id: launch.castId, state: 'error', time: 0 } });
    await vi.waitFor(() => expect(useLibraryStore.getState().cast?.offset).toBe(170));
    expect(useLibraryStore.getState().cast?.time).toBe(0);
    expect(useLibraryStore.getState().playerSession).toBe(local);
    await stopCasting();
    expect(isMediaSourceInUse([target.filePath])).toBe(false);
    expect(recordProgress).not.toHaveBeenCalled();
    await closeBuiltin();
  });

  it('does not interrupt a newer desktop movie while the cast checks availability', async () => {
    const { castTo } = await import('../src/services/cast');
    const { limitStatus } = await import('../src/services/limits');
    await playBuiltin(target);
    let resume!: () => void;
    vi.mocked(limitStatus).mockImplementationOnce(() => new Promise((resolve) => {
      resume = () => resolve({ blocked: null, remaining: null });
    }));
    const casting = castTo({ id: 'tv', name: 'TV', kind: 'dlna', host: 'tv.local', port: 80, model: null, av_transport: null, rendering: null }, target);
    await playBuiltin({ ...target, id: 2, filePath: '/another.mkv' });
    resume();
    await casting;
    expect(useLibraryStore.getState().playerSession?.target.id).toBe(2);
    expect(invoke).not.toHaveBeenCalledWith('cast_start', expect.anything());
    await closeBuiltin();
  });

  it('cancels a VLC handoff when the profile changes while the built-in player closes', async () => {
    useLibraryStore.setState({ reload: vi.fn(async () => {}) });
    await playBuiltin(target);
    let finishClosing!: () => void;
    const closing = new Promise<void>((resolve) => { finishClosing = resolve; });
    vi.mocked(invoke).mockImplementation(async (command) => command === 'player_close' ? closing : undefined);
    const opening = openCurrentInVlc();
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith('player_close'));
    useLibraryStore.setState({ activeProfile: { id: 9, maturity: 'kids' } as never });
    finishClosing();
    await opening;
    expect(invoke).not.toHaveBeenCalledWith('launch_vlc', expect.anything());
  });

  it('cancels an in-flight VLC launch and ignores its late progress after a profile switch', async () => {
    let finishLaunch!: () => void;
    const launch = new Promise<void>((resolve) => { finishLaunch = resolve; });
    vi.mocked(invoke).mockImplementation(async (command) => command === 'launch_vlc' ? launch : undefined);
    const opening = playInVlc(target);
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith('launch_vlc', expect.anything()));
    const launchId = (vi.mocked(invoke).mock.calls.find(([name]) => name === 'launch_vlc')?.[1] as { launchId: number }).launchId;
    useLibraryStore.setState({ activeProfile: { id: 9, maturity: 'kids' } as never });
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith('stop_vlc', { through: expect.any(Number) }));
    handlers.get('vlc-progress')?.({ payload: { launch_id: launchId, media_type: 'movie', media_id: movie.id, time: 30, length: 300 } });
    finishLaunch();
    await opening;
    expect(useLibraryStore.getState().playback.active).toBe(false);
  });

  it('keeps the previous VLC session active and tracks its exit when a replacement fails', async () => {
    useLibraryStore.setState({ reload: vi.fn(async () => {}) });
    await playInVlc(target);
    const launch = vi.mocked(invoke).mock.calls.find(([command]) => command === 'launch_vlc')?.[1] as { launchId: number };
    vi.mocked(invoke).mockImplementation(async (command) => {
      if (command === 'launch_vlc') throw new Error('The new file was removed');
    });
    await playInVlc({ ...target, id: target.id + 1 });
    handlers.get('vlc-progress')!({ payload: { launch_id: launch.launchId, media_type: 'movie', media_id: movie.id, time: 35, length: 300 } });
    expect(useLibraryStore.getState().playback).toMatchObject({ active: true, id: movie.id, time: 35 });
    handlers.get('vlc-exited')!({ payload: { launch_id: launch.launchId, media_type: 'movie', media_id: movie.id, final_time: 35, length: 300 } });
    expect(useLibraryStore.getState().playback.active).toBe(false);
  });
});

describe('controls while going full screen', () => {
  function fakeClock() {
    let now = 0;
    const timers = new Map<number, { at: number; fn: () => void }>();
    let id = 0;
    return {
      clock: {
        now: () => now,
        set: (fn: () => void, ms: number) => (timers.set(++id, { at: now + ms, fn }), id),
        clear: (t: unknown) => void timers.delete(t as number),
      },
      advance(ms: number) {
        now += ms;
        for (const [k, t] of [...timers]) if (t.at <= now) (timers.delete(k), t.fn());
      },
    };
  }

  it('hides them from the request until the window has stopped resizing', () => {
    const { clock, advance } = fakeClock();
    const settle = createResizeSettle(clock);
    const seen: boolean[] = [];
    settle.subscribe(() => seen.push(settle.settling()));
    settle.begin();
    expect(settle.settling()).toBe(true);
    // Windows: the title bar goes, then the window grows to the screen.
    advance(80);
    settle.resized();
    advance(40);
    settle.resized();
    advance(SETTLE_QUIET_MS - 1);
    expect(settle.settling()).toBe(true);
    advance(1);
    expect(settle.settling()).toBe(false);
    // Shown once, at the final size: no flicker in between.
    expect(seen).toEqual([true, false]);
  });

  it('shows them again if the window never resizes, and never hides them for long', () => {
    const { clock, advance } = fakeClock();
    const settle = createResizeSettle(clock);
    settle.begin();
    advance(SETTLE_FIRST_RESIZE_MS);
    expect(settle.settling()).toBe(false);

    settle.begin();
    for (let t = 0; t < SETTLE_MAX_MS; t += 100) {
      settle.resized();
      advance(100);
    }
    expect(settle.settling()).toBe(false);
  });

  it('hides them for a resize the OS started too (leaving full screen from the title bar)', () => {
    const { clock, advance } = fakeClock();
    const settle = createResizeSettle(clock);
    settle.resized();
    expect(settle.settling()).toBe(true);
    advance(SETTLE_QUIET_MS);
    expect(settle.settling()).toBe(false);
  });

  it('hides them before the window is asked to go full screen', async () => {
    fullscreenCalls.length = 0;
    let settlingWhenAsked: boolean | null = null;
    const unsubscribe = resizeSettle.subscribe(() => {
      if (fullscreenCalls.length === 0 && settlingWhenAsked === null) settlingWhenAsked = resizeSettle.settling();
    });
    await toggleFullscreen();
    unsubscribe();
    expect(settlingWhenAsked).toBe(true);
    expect(fullscreenCalls).toEqual([true]);
    resizeSettle.end();
    await flush();
  });
});
