import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => undefined), convertFileSrc: (s: string) => s }));
vi.mock('@tauri-apps/api/event', () => ({ listen: async () => () => {} }));
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => ({ isFullscreen: async () => false, setFullscreen: async () => {} }) }));

import TvNavigation, { sendKey } from '../src/components/common/TvNavigation';
import { scopeRoot } from '../src/lib/spatialNav';
import * as connected from '../src/services/serverVideo';
import { useTvMode } from '../src/lib/tvMode';
import PlayerScreen from '../src/components/player/PlayerScreen';
import MiniPlayer from '../src/components/player/MiniPlayer';
import { closeServerPlayback, enterMini, exitMini, miniRect } from '../src/services/player';
import { useDesktopParty } from '../src/services/watchpartyDesktop';
import {
  clampToViewport,
  cornerPosition,
  DRAG_THRESHOLD,
  isDrag,
  MINI,
  MINI_CORNER_KEY,
  miniVideoSize,
  nearestCorner,
  readCorner,
  useMiniLayout,
} from '../src/services/miniLayout';
import { useLibraryStore } from '../src/store/useLibraryStore';
import type { BuiltinPlayerState, PlayerSession } from '../src/types/media';
import { requestedActions } from '../src/lib/contextActions';

const session: PlayerSession = {
  loadId: 'one',
  target: { type: 'movie', id: 1, filePath: '/sample.mp4', label: 'Sample', startTime: 0 },
  title: 'Sample',
  subtitle: null,
  itemKey: null,
  overview: null,
  logo: null,
  next: null,
  nextLabel: null,
};

const big = { width: 1440, height: 900 };

describe('snapping to corners', () => {
  // 1440 wide: a 400×225 video plus its 64px bar.
  const frame = { w: 400, h: 225 + MINI.bar };

  it('rests each corner inside the window, clear of the nav bar at the top', () => {
    expect(cornerPosition('top-left', big)).toEqual({ x: MINI.margin, y: MINI.top });
    expect(cornerPosition('top-right', big)).toEqual({ x: big.width - MINI.margin - frame.w, y: MINI.top });
    expect(cornerPosition('bottom-left', big)).toEqual({ x: MINI.margin, y: big.height - MINI.margin - frame.h });
    expect(cornerPosition('bottom-right', big)).toEqual({ x: big.width - MINI.margin - frame.w, y: big.height - MINI.margin - frame.h });
    expect(MINI.top).toBeGreaterThanOrEqual(68);
  });

  it('picks the nearest corner from where it was dropped, even part of the way there', () => {
    // Resting spots: x 24 or 1016, y 84 or 587. Dropped well short of any of them:
    expect(nearestCorner({ x: 450, y: 300 }, big)).toBe('top-left');
    expect(nearestCorner({ x: 600, y: 300 }, big)).toBe('top-right');
    expect(nearestCorner({ x: 450, y: 400 }, big)).toBe('bottom-left');
    expect(nearestCorner({ x: 900, y: 500 }, big)).toBe('bottom-right');
    // Right on a corner, and dragged past the window's edge.
    expect(nearestCorner(cornerPosition('top-right', big), big)).toBe('top-right');
    expect(nearestCorner({ x: -300, y: 2000 }, big)).toBe('bottom-left');
  });

  it('measures against the window it is in', () => {
    const drop = { x: 500, y: 300 };
    expect(nearestCorner(drop, big)).toBe('top-left');
    // The same spot is in the right half of a narrow window.
    expect(nearestCorner(drop, { width: 960, height: 900 })).toBe('top-right');
    // And low in a short one.
    expect(nearestCorner({ x: 100, y: 300 }, { width: 1440, height: 640 })).toBe('bottom-left');
  });

  it('keeps the frame inside the window as it shrinks', () => {
    const small = { width: 960, height: 600 };
    const { w, h } = miniVideoSize(small.width);
    for (const corner of ['top-left', 'top-right', 'bottom-left', 'bottom-right'] as const) {
      const at = cornerPosition(corner, small);
      expect(at.x).toBeGreaterThanOrEqual(0);
      expect(at.y).toBeGreaterThanOrEqual(0);
      expect(at.x + w).toBeLessThanOrEqual(small.width);
      expect(at.y + h + MINI.bar).toBeLessThanOrEqual(small.height);
    }
    expect(clampToViewport({ x: 5000, y: -40 }, small)).toEqual({ x: small.width - w, y: 0 });
  });

  it('remembers only real corners', () => {
    expect(readCorner('top-left')).toBe('top-left');
    expect(readCorner(null)).toBe('bottom-right');
    expect(readCorner('middle')).toBe('bottom-right');
  });
});

describe('telling a drag from a click', () => {
  it('needs the pointer to move past the threshold', () => {
    expect(isDrag(0, 0)).toBe(false);
    expect(isDrag(DRAG_THRESHOLD - 1, 0)).toBe(false);
    expect(isDrag(4, 4)).toBe(false); // ~5.7px diagonally
    expect(isDrag(0, -DRAG_THRESHOLD)).toBe(true);
    expect(isDrag(5, 5)).toBe(true);
  });
});

describe('the mini player', () => {
  const view = { width: 1024, height: 768 };
  const original = window.matchMedia;

  beforeEach(() => {
    vi.mocked(invoke).mockReset();
    vi.mocked(invoke).mockResolvedValue(undefined);
    localStorage.removeItem(MINI_CORNER_KEY);
    useLibraryStore.setState(useLibraryStore.getInitialState(), true);
    useLibraryStore.setState({ playerSession: session, playerMini: true });
    useMiniLayout.setState({ corner: 'bottom-right', free: null, viewport: view });
  });
  afterEach(() => {
    cleanup();
    window.matchMedia = original;
    vi.unstubAllGlobals();
  });

  const reduceMotion = () => {
    window.matchMedia = ((query: string) => ({ matches: query.includes('reduce'), media: query })) as unknown as typeof window.matchMedia;
  };
  const frame = () => document.querySelector('[data-mini-player]') as HTMLElement;
  const press = (el: Element, x: number, y: number) => fireEvent.pointerDown(el, { pointerId: 1, button: 0, clientX: x, clientY: y });
  const move = (x: number, y: number, buttons = 1) => fireEvent.pointerMove(frame(), { pointerId: 1, buttons, clientX: x, clientY: y });
  const release = (el: Element, x: number, y: number) => fireEvent.pointerUp(el, { pointerId: 1, clientX: x, clientY: y });

  it('still expands on a click that wobbles less than the threshold', async () => {
    render(<MiniPlayer />);
    const video = screen.getByLabelText('Expand player');
    press(video, 700, 500);
    move(703, 502);
    release(video, 703, 502);
    await act(async () => fireEvent.click(video));
    expect(useLibraryStore.getState().playerMini).toBe(false);
    expect(invoke).toHaveBeenCalledWith('player_layout', { rect: null });
    expect(useMiniLayout.getState().corner).toBe('bottom-right');
  });

  it('lets the controls work under a short press', async () => {
    render(<MiniPlayer />);
    const pause = screen.getByLabelText('Pause');
    press(pause, 650, 700);
    release(pause, 651, 700);
    await act(async () => fireEvent.click(pause));
    expect(invoke).toHaveBeenCalledWith('player_command', expect.objectContaining({ args: ['cycle', 'pause'] }));
  });

  it('offers the same seek and expand commands on the mini player context menu', async () => {
    useLibraryStore.setState({ playerState: { loaded: true, paused: true, duration: 120, time: 35 } as BuiltinPlayerState });
    render(<MiniPlayer />);
    const menu = new MouseEvent('contextmenu', { bubbles: true });
    fireEvent(frame(), menu);
    const items = requestedActions(menu)!.items;
    const action = items.find(item => item !== 'divider' && item.label === 'Back 10 seconds');
    if (!action || action === 'divider') throw new Error('No mini player seek command');
    await act(async () => { await action.onSelect(); });
    expect(invoke).toHaveBeenCalledWith('player_command', expect.objectContaining({ args: ['seek', '-10', 'relative+exact'] }));
    expect(items.some(item => item !== 'divider' && item.label === 'Expand')).toBe(true);
  });

  it('snaps a drag to the nearest corner, remembers it and moves the video there', async () => {
    reduceMotion();
    render(<MiniPlayer />);
    const video = screen.getByLabelText('Expand player');
    expect(frame().style.left).toBe(`${cornerPosition('bottom-right', view).x}px`);
    press(video, 700, 500);
    // Part of the way toward the top-left.
    move(500, 400);
    move(300, 250);
    expect(useMiniLayout.getState().free).toEqual({ x: 231, y: 222 });
    // The native video follows (newest spot once the call before it is done).
    await act(async () => {});
    expect(invoke).toHaveBeenCalledWith('player_layout', { rect: expect.objectContaining({ x: 231, y: 222 }) });
    release(video, 300, 250);
    // The click the browser sends after a drag doesn't expand the player.
    await act(async () => fireEvent.click(video));
    expect(useLibraryStore.getState().playerMini).toBe(true);

    const home = cornerPosition('top-left', view);
    expect(useMiniLayout.getState()).toMatchObject({ corner: 'top-left', free: null });
    expect(localStorage.getItem(MINI_CORNER_KEY)).toBe('top-left');
    expect(frame().style.left).toBe(`${home.x}px`);
    expect(frame().style.top).toBe(`${home.y}px`);
    await act(async () => {});
    expect(vi.mocked(invoke).mock.calls.at(-1)).toEqual(['player_layout', { rect: expect.objectContaining({ x: home.x, y: home.y }) }]);
  });

  it('glides into the corner when motion is allowed', async () => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => frames.push(cb));
    vi.stubGlobal('cancelAnimationFrame', () => {});
    const now = vi.spyOn(performance, 'now').mockReturnValue(1000);
    render(<MiniPlayer />);
    const video = screen.getByLabelText('Expand player');
    press(video, 700, 500);
    move(300, 250);
    release(video, 300, 250);
    const run = (at: number) => act(() => {
      now.mockReturnValue(at);
      frames.splice(0).forEach((cb) => cb(at));
    });
    run(1100);
    const mid = useMiniLayout.getState().free!;
    expect(mid.x).toBeLessThan(231);
    expect(mid.x).toBeGreaterThan(cornerPosition('top-left', view).x);
    run(1400);
    expect(useMiniLayout.getState().free).toBeNull();
    expect(frames).toHaveLength(0);
    now.mockRestore();
  });

  it('never moves the video back into a corner after expanding mid-glide', async () => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => frames.push(cb));
    vi.stubGlobal('cancelAnimationFrame', () => {});
    render(<MiniPlayer />);
    const video = screen.getByLabelText('Expand player');
    press(video, 700, 500);
    move(300, 250);
    release(video, 300, 250);
    await act(async () => {});
    let finishFull = () => {};
    vi.mocked(invoke).mockImplementation(async (_cmd, args) => {
      if ((args as { rect?: unknown } | undefined)?.rect === null) await new Promise<void>((r) => (finishFull = r));
    });
    const expanding = exitMini();
    await act(async () => {});
    // The glide keeps ticking while the video is going back to full-window.
    act(() => frames.splice(0).forEach((cb) => cb(performance.now() + 50)));
    await act(async () => {});
    finishFull();
    await act(async () => expanding);
    expect(vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === 'player_layout').at(-1)).toEqual(['player_layout', { rect: null }]);
    expect(useLibraryStore.getState().playerMini).toBe(false);
  });

  it('forgets a press let go off the frame, so hovering later does not drag it', async () => {
    reduceMotion();
    render(<MiniPlayer />);
    const video = screen.getByLabelText('Expand player');
    press(video, 700, 500);
    // Released over the page, before it became a drag: the frame never sees the pointerup.
    fireEvent.pointerUp(window, { pointerId: 1, clientX: 900, clientY: 100 });
    move(300, 250, 0);
    expect(useMiniLayout.getState().free).toBeNull();
    // And a new press is not refused.
    press(video, 700, 500);
    move(500, 400);
    expect(useMiniLayout.getState().free).not.toBeNull();
  });

  it('treats a buttonless move over the frame as the end of a missed press', () => {
    render(<MiniPlayer />);
    const video = screen.getByLabelText('Expand player');
    press(video, 700, 500);
    // No window pointerup either (say, it was let go outside the app window).
    move(300, 250, 0);
    expect(useMiniLayout.getState().free).toBeNull();
    move(200, 200, 0);
    expect(useMiniLayout.getState().free).toBeNull();
    // A fresh press drags as usual.
    press(video, 700, 500);
    move(500, 400);
    expect(useMiniLayout.getState().free).not.toBeNull();
  });

  it('follows the window as it resizes', () => {
    render(<MiniPlayer />);
    act(() => useMiniLayout.setState({ viewport: { width: 1600, height: 1000 } }));
    const at = cornerPosition('bottom-right', { width: 1600, height: 1000 });
    expect(frame().style.left).toBe(`${at.x}px`);
    expect(frame().style.top).toBe(`${at.y}px`);
  });
});

it('keeps controller navigation and Back in the portalled Move playback dialog', async () => {
  vi.mocked(invoke).mockReset().mockResolvedValue(undefined);
  useLibraryStore.setState(useLibraryStore.getInitialState(), true);
  const client = vi.spyOn(connected, 'serverPlayers').mockReturnValue(vi.fn().mockResolvedValue({ players: [] }));
  useLibraryStore.setState({
    playerMini: false,
    playerSession: { ...session, target: connected.desktopTarget({
      request: 'a', title: 'Movie', players: true, path: '', speed: 1, sid: 0, start: 0, skip: false, segments: [], sidecars: [],
    }) },
    playerState: { loaded: true, paused: true, time: 10, duration: 100 } as BuiltinPlayerState,
  });
  try {
    render(<><TvNavigation /><PlayerScreen /></>);
    const move = screen.getByRole('button', { name: 'Move playback' });
    move.focus();
    await act(async () => { fireEvent.click(move); });
    expect(scopeRoot()).toBe(screen.getByRole('dialog', { name: 'Move playback' }));
    act(() => { sendKey('ArrowLeft'); sendKey('Escape'); });
    expect(screen.queryByRole('dialog', { name: 'Move playback' })).toBeNull();
    expect(useLibraryStore.getState().playerSession).toBeTruthy();
    expect(invoke).not.toHaveBeenCalledWith('player_command', expect.anything());
    expect(document.activeElement).toBe(move);
  } finally {
    cleanup();
    client.mockRestore();
    useTvMode.setState(useTvMode.getInitialState(), true);
  }
});

describe('switching to and from the mini player', () => {
  beforeEach(() => {
    vi.mocked(invoke).mockReset();
    vi.mocked(invoke).mockResolvedValue(undefined);
    useLibraryStore.setState(useLibraryStore.getInitialState(), true);
    useLibraryStore.setState({ playerSession: session, playerMini: false });
    useMiniLayout.setState({ corner: 'top-right', free: null, viewport: { width: 1024, height: 768 } });
  });
  afterEach(() => vi.unstubAllGlobals());

  it.each(['mini', 'web'] as const)('protects connected rooms and transfers only playback choices to %s', async event => {
    const transfer = () => event === 'mini' ? enterMini() : closeServerPlayback('web');
    const server = {
      request:'sample', path:'http://127.0.0.1/private-grant/file', tools:true,
      title:'Movie', start:0, skip:true, sid:1, speed:1, segments:[], sidecars:[],
    };
    const sleep = { mode: 'minutes', minutes: 15, endsAt: Date.now() + 80_000 } as const;
    const toast = vi.fn();
    useLibraryStore.setState({
      playerSession: { ...session, target: connected.desktopTarget(server) }, toast, sleepTimer: sleep,
      playerState: { loaded:true, time:12, duration:300, paused:true, speed:1.5, sub_delay:0.7 } as BuiltinPlayerState,
    });
    useDesktopParty.setState({ state: { members: [] } as never });
    try {
      await transfer();
      expect(toast).toHaveBeenCalledWith(expect.stringContaining('Leave Watch Together'), 'info');
      expect(useLibraryStore.getState().playerSession).toBeTruthy();
      expect(invoke).not.toHaveBeenCalled();
    } finally {
      useDesktopParty.setState({ state: null });
    }
    await transfer();
    expect(invoke).toHaveBeenCalledWith('server_video_event', {
      request: 'sample', event, value: { paused: true, speed: 1.5, subDelay: 0.7, sleep },
    });
    expect(useLibraryStore.getState().sleepTimer).toBeNull();
  });

  it('moves the video into the corner only after the opaque page has painted', async () => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => frames.push(cb));
    const entering = enterMini();
    await act(async () => {});
    expect(useLibraryStore.getState().playerMini).toBe(true);
    // The page has switched, but the video is still full-size behind it.
    expect(invoke).not.toHaveBeenCalledWith('player_layout', expect.anything());
    for (let i = 0; i < 3; i++) frames.splice(0).forEach((cb) => cb(0));
    await entering;
    expect(invoke).toHaveBeenCalledWith('player_layout', { rect: miniRect() });
    expect(miniRect()).toMatchObject(cornerPosition('top-right', { width: 1024, height: 768 }));
  });

  it('never moves the video into the corner after expanding right after shrinking', async () => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => frames.push(cb));
    let finishFull = () => {};
    vi.mocked(invoke).mockImplementation(async (cmd, args) => {
      if (cmd === 'player_layout' && (args as { rect?: unknown }).rect === null) await new Promise<void>((r) => (finishFull = r));
    });
    const entering = enterMini();
    await act(async () => {});
    expect(useLibraryStore.getState().playerMini).toBe(true);
    // Expanded before the page painted: the video is going back to full-window...
    const expanding = exitMini();
    await act(async () => {});
    // ...when the shrink's wait for the paint ends (playerMini is still true until it's done).
    for (let i = 0; i < 3; i++) frames.splice(0).forEach((cb) => cb(0));
    await act(async () => entering);
    finishFull();
    await act(async () => expanding);
    const layouts = vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === 'player_layout');
    expect(layouts).toEqual([['player_layout', { rect: null }]]);
    expect(useLibraryStore.getState().playerMini).toBe(false);
  });

  it('puts the video back full-size before the page turns see-through', async () => {
    useLibraryStore.setState({ playerMini: true });
    const miniWhenCalled: boolean[] = [];
    vi.mocked(invoke).mockImplementation(async () => void miniWhenCalled.push(useLibraryStore.getState().playerMini));
    await exitMini();
    expect(invoke).toHaveBeenCalledWith('player_layout', { rect: null });
    expect(miniWhenCalled).toEqual([true]);
    expect(useLibraryStore.getState().playerMini).toBe(false);
  });
});
