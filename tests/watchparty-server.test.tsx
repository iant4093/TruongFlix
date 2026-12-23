import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { api } from '../src/remote/api';
import { desktopParty, partyTarget } from '../src/remote/desktopParty';
import type { TogetherState } from '../src/remote/together';
import TvNavigation from '../src/components/common/TvNavigation';
import { startGamepadLoop } from '../src/lib/gamepad';
import WatchTogetherButton, { WatchTogetherMenu } from '../src/components/player/WatchTogetherButton';
import { desktopTarget, type ServerVideo } from '../src/services/serverVideo';
import {
  createParty, isPartySwitching, joinParty, leaveParty, preparePartySwitch, refreshParties, useDesktopParty,
} from '../src/services/watchpartyDesktop';
import { playBuiltin, playerCommand, playerSet } from '../src/services/player';
import { useLibraryStore } from '../src/store/useLibraryStore';

vi.mock('../src/lib/gamepad', () => ({ startGamepadLoop: vi.fn(() => () => {}) }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }));
vi.mock('../src/remote/api', async original => ({
  ...await original<typeof import('../src/remote/api')>(), api: vi.fn(),
}));
vi.mock('../src/services/player', () => ({
  currentPlaybackIntent: () => 1,
  playBuiltin: vi.fn(async () => {}),
  playerCommand: vi.fn(async () => {}),
  playerSet: vi.fn(async () => {}),
}));

const auth = { profile: 48, key: 'viewer-grant' };
const localProfile = { id: 6, maturity: 'all', role: 'admin' };
const video: ServerVideo = {
  request: 'first', mediaType: 'movie', mediaId: 97, tools: true, path: 'http://127.0.0.1:1/_play/first/file',
  title: 'Opening film', skip: false, start: 12, sid: 0, speed: 1, segments: [], sidecars: [],
};
const second: ServerVideo = {
  ...video, mediaType: 'episode', mediaId: 2, request: 'second', partyFrom: 'first', title: 'Next episode',
};
const room: TogetherState = {
  code: 'R7QX2M', membership: 17, label: video.title, title: { type: 'movie', id: 97 }, playing: true,
  held: false, position: 12, rate: 1, serverTime: 100, waitForAll: true, events: [], seq: 7,
  members: [
    { id: 'b:1', name: 'Alex', device: 'Mac', kind: 'browser', buffering: false, host: true, you: true },
    { id: 'b:2', name: 'Sam', device: 'TV', kind: 'browser', buffering: false, host: false, you: false },
  ],
};
const guestRoom: TogetherState = {
  ...room, label: second.title, title: { type: 'episode', id: 2 }, playing: false, position: 55,
  members: room.members.map(m => ({ ...m, you: !m.you })),
};
const state = () => useDesktopParty.getState();
const tick = () => vi.advanceTimersByTimeAsync(0);
const open = (movie: ServerVideo) => useLibraryStore.setState({
  playerSession: { target: desktopTarget(movie), loadId: movie.request } as never,
  playerState: null,
});
function ready(movie: ServerVideo, time: number) {
  useLibraryStore.setState({
    playerState: { time, duration: 300, paused: false, loaded: true, buffering: false, seeking: false, speed: 1, load_id: movie.request } as never,
  });
}
const close = () => useLibraryStore.setState({ playerSession: null, playerState: null });
const replaced = vi.fn();
const requests: { request: string; operation: string; input: unknown }[] = [];

// Exercise the actual serverTool message and hosted party handler. Only the
// native event bus, mpv commands and final HTTP boundary are test doubles.
beforeEach(() => {
  vi.useFakeTimers();
  vi.resetAllMocks();
  requests.length = 0;
  useLibraryStore.setState({
    activeProfile: localProfile as never, profileGate: null, toast: vi.fn(),
    episodes: [{ id: 2, series_id: 1, title: 'Unrelated local episode', file_path: '/private/episode.mkv' }] as never,
  });
  open(video);
  ready(video, 12);
  const listeners = new Set<(event: unknown) => void>();
  vi.mocked(listen).mockImplementation(async (_name, callback) => {
    const handler = callback as (event: unknown) => void;
    listeners.add(handler);
    return () => { listeners.delete(handler); };
  });
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command !== 'server_video_event') throw Error('Unexpected local command');
    const { request, value } = args as { request: string; value: { id: string; operation: string; input: unknown } };
    const { operation, input, id } = value;
    requests.push({ request, operation, input });
    const reply = (payload: object) => listeners.forEach(fn => fn({ payload: { id, request, ...payload } }));
    const target = request === video.request ? room.title : guestRoom.title;
    try {
      if (operation === 'partySwitch') {
        replaced(partyTarget(input));
        reply({ result: { ok: true } });
      } else if (operation === 'party') {
        reply({ result: await desktopParty(auth, target, input) });
      } else throw Error('Unexpected operation');
    } catch (e) {
      reply({ status: (e as { status?: number }).status, error: (e as Error).message });
    }
  });
  vi.mocked(api).mockImplementation(async (path) => {
    if (path.startsWith('/together/rooms?')) return [{ code: room.code, title: room.title, label: room.label, members: ['Alex'] }];
    if (path === '/together/leave') return { ok: true };
    return room;
  });
});

afterEach(async () => {
  cleanup();
  await leaveParty();
  expect(vi.mocked(invoke).mock.calls.every(([command]) => command === 'server_video_event')).toBe(true);
  expect(playBuiltin).not.toHaveBeenCalled();
  expect(JSON.stringify(requests)).not.toMatch(/viewer-grant|private|profile|filePath|_play|http:/);
  vi.useRealTimers();
});

function renderMenu() {
  render(<>
    <TvNavigation />
    <div data-tv-player="">
      <WatchTogetherButton active onClick={vi.fn()} />
      <div data-player-menu=""><WatchTogetherMenu onClose={vi.fn()} /></div>
    </div>
  </>);
  const pad = vi.mocked(startGamepadLoop).mock.calls.at(-1)![0];
  return (el: HTMLElement) => {
    el.focus();
    pad.onAction('accept');
    pad.onAcceptRelease?.();
  };
}

it.each(['mouse', 'controller'])('lists, starts, controls and leaves a server party with a %s', async input => {
  const select = renderMenu();
  const activate = (el: HTMLElement) => input === 'mouse' ? fireEvent.click(el) : select(el);
  await act(tick);
  expect(api).toHaveBeenCalledWith('/together/rooms?profile=48&key=viewer-grant', undefined);
  expect(screen.getByText(room.label)).toBeTruthy();
  await act(async () => {
    activate(screen.getByRole('button', { name: 'Start a watch party' }));
    await tick();
  });
  expect(api).toHaveBeenCalledWith('/together/create', expect.objectContaining({
    body: { ...auth, ...room.title, position: 12, playing: true, rate: 1 },
  }));
  expect(screen.getByRole('button', { name: 'Watch together: 2 watching' })).toBeTruthy();
  await act(async () => {
    activate(screen.getByRole('checkbox', { name: /Wait for everyone/ }));
    await tick();
  });
  expect(api).toHaveBeenCalledWith('/together/report', expect.objectContaining({
    body: expect.objectContaining({ ...auth, code: room.code, membership: 17, action: 'wait', on: false }),
  }));
  await act(async () => {
    activate(screen.getByRole('button', { name: 'Leave party' }));
    await tick();
  });
  expect(api).toHaveBeenCalledWith('/together/leave', { body: { code: room.code, membership: 17 }, keepalive: true });
  expect(state().state).toBeNull();
});

it('joins an open party with the focused room and the controller select button', async () => {
  const select = renderMenu();
  await act(tick);
  await act(async () => {
    select(screen.getByRole('button', { name: /Alex/ }));
    await tick();
  });
  expect(api).toHaveBeenCalledWith('/together/join', expect.objectContaining({
    body: { ...auth, code: room.code },
  }));
  expect(screen.getByRole('button', { name: 'Leave party' })).toBeTruthy();
});

it('follows a remote pause and seek without reporting an echo, then forwards a local resume', async () => {
  await createParty();
  vi.mocked(api).mockResolvedValueOnce({ ...room, playing: false, position: 27, seq: 8 });
  await vi.advanceTimersByTimeAsync(1000);
  expect(playerSet).toHaveBeenCalledWith('pause', 'yes');
  expect(playerCommand).toHaveBeenCalledWith('seek', '27.00', 'absolute');
  const change = (paused: boolean) => useLibraryStore.setState(s => ({ playerState: { ...s.playerState!, time: 27, paused } }));
  change(true);
  await tick();
  expect(api).toHaveBeenCalledTimes(2);
  change(false);
  await tick();
  expect(api).toHaveBeenLastCalledWith('/together/report', expect.objectContaining({
    body: expect.objectContaining({ ...auth, action: 'play', position: 27, membership: 17 }),
  }));
  close();
  await tick();
  expect(state().state).toBeNull();
  expect(api).toHaveBeenLastCalledWith('/together/leave', expect.anything());
});

it('keeps a guest in the same room while opening the host’s server episode with a colliding local ID', async () => {
  vi.mocked(api).mockResolvedValue(guestRoom);
  await joinParty(room.code);
  await tick();
  expect(replaced).toHaveBeenCalledWith({ ...guestRoom.title, label: second.title, resume: 55 });
  expect(isPartySwitching(video)).toBe(true);
  close();
  await vi.advanceTimersByTimeAsync(2200);
  expect(state().state?.members.find(m => m.you)?.host).toBe(false);
  expect(api).toHaveBeenCalledTimes(1);
  open(second);
  ready(second, 55);
  expect(isPartySwitching(video)).toBe(false);
  expect(playerSet).toHaveBeenCalledWith('pause', 'yes');
  await vi.advanceTimersByTimeAsync(1000);
  expect(api).toHaveBeenCalledTimes(2);
  expect(requests.at(-1)).toMatchObject({
    request: second.request, input: { path: '/together/poll', body: { code: room.code, since: 7, membership: 17 } },
  });
  expect(replaced).toHaveBeenCalledOnce();
  useLibraryStore.setState({ activeProfile: null });
  await tick();
  expect(state().state).toBeNull();
  expect(requests.at(-1)).toMatchObject({ request: second.request, input: { path: '/together/leave' } });
});

it('reports a host’s Next once through the replacement grant and never publishes the desktop placeholder ID', async () => {
  await createParty();
  preparePartySwitch(video);
  close();
  vi.mocked(api).mockResolvedValueOnce({ ...room, title: guestRoom.title, position: 0, seq: 8 });
  open(second);
  await tick();
  expect(requests.at(-1)?.request).toBe(second.request);
  expect(api).toHaveBeenLastCalledWith('/together/report', expect.objectContaining({
    body: expect.objectContaining({ ...auth, ...guestRoom.title, action: 'title', position: 0, membership: 17 }),
  }));
  expect(state().state?.title).toEqual(guestRoom.title);
  expect(replaced).not.toHaveBeenCalled();
});

it('rejects unrelated playback requests, expired handoffs, and stale join replies', async () => {
  await createParty();
  preparePartySwitch(video);
  close();
  open({ ...second, partyFrom: 'different' });
  await tick();
  expect(state().state).toBeNull();
  expect(requests.at(-1)).toMatchObject({ request: video.request, input: { path: '/together/leave' } });
  open(video);
  ready(video, 12);
  await createParty();
  preparePartySwitch(video);
  close();
  await vi.advanceTimersByTimeAsync(26000);
  expect(state().state).toBeNull();
  open(video);
  ready(video, 12);
  const pending = joinParty(room.code);
  useLibraryStore.setState({ activeProfile: null });
  await pending;
  expect(state().state).toBeNull();
  expect(replaced).not.toHaveBeenCalled();
  expect(api).toHaveBeenLastCalledWith('/together/leave', { body: { code: room.code, membership: 17 }, keepalive: true });
});

it('rejects invalid replies, mismatched memberships and unsupported native grants', async () => {
  vi.mocked(api).mockResolvedValueOnce([{ ...room, members: [{}] }]);
  await refreshParties();
  expect(state().rooms).toEqual([]);
  vi.mocked(api).mockResolvedValueOnce({ ...room, title: { type: 'movie', id: -2 } });
  await joinParty(room.code);
  expect(state().state).toBeNull();
  expect(state().error).toContain('invalid watch party');
  await createParty();
  vi.mocked(api).mockResolvedValueOnce({ ...room, membership: 18, position: 60 });
  await vi.advanceTimersByTimeAsync(1000);
  expect(state().state).toBeNull();
  expect(playerCommand).not.toHaveBeenCalled();
  expect(replaced).not.toHaveBeenCalled();
  open({ ...video, tools: false });
  await createParty();
  expect(state().state).toBeNull();
  expect(api).toHaveBeenCalledTimes(4);
});

it('keeps viewer auth, title and playback target authoritative at the hosted boundary', async () => {
  const injected = { profile: 77, key: 'other', type: 'episode', id: 1000, playing: true, position: 4, rate: 1 };
  await desktopParty(auth, room.title, { path: '/together/create', body: injected });
  expect(api).toHaveBeenLastCalledWith('/together/create', { body: { ...auth, ...room.title, playing: true, position: 4, rate: 1 } });
  await expect(desktopParty(auth, room.title, { path: '/admin', body: injected })).rejects.toThrow();
  await expect(desktopParty(auth, room.title, { path: '/together/join', body: { code: 'invalid?key' } })).rejects.toThrow();
  expect(partyTarget({ ...injected, label: 'Show', resume: 4, path: '/local', queue: [{}] }))
    .toEqual({ type: 'episode', id: 1000, label: 'Show', resume: 4 });
  expect(() => partyTarget({ ...injected, resume: NaN })).toThrow();
  expect(api).toHaveBeenCalledOnce();
});
