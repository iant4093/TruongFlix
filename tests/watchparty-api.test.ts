import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { useLibraryStore } from '../src/store/useLibraryStore';
import { createParty, joinParty, leaveParty, useDesktopParty } from '../src/services/watchpartyDesktop';
import { playBuiltin, playerSet } from '../src/services/player';
import type { TogetherState } from '../src/remote/together';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock('../src/services/player', () => ({
  currentPlaybackIntent: () => 1,
  playBuiltin: vi.fn(async () => {}),
  playerCommand: vi.fn(async () => {}),
  playerSet: vi.fn(async () => {}),
}));

const adult = { id: 1, name: 'Ian', maturity: 'all' };
const room: TogetherState = {
  code: 'PARTY2', membership: 17, label: 'Grown-up film', title: { type: 'movie', id: 1 },
  playing: true, held: false, position: 12, rate: 1, serverTime: 0, waitForAll: true,
  members: [{ id: 'desktop', name: 'Ian', device: 'PC app', kind: 'desktop', host: true, you: true, buffering: false }],
  events: [], seq: 1,
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  vi.mocked(invoke).mockReset().mockResolvedValue(null);
  useLibraryStore.setState({
    profiles: [adult] as never, activeProfile: adult as never, profileGate: null,
    movies: [{ id: 2, title: 'Family film', file_path: '/Movies/Family.mp4' }] as never,
    playerSession: { target: { type: 'movie', id: 1, filePath: '/Movies/Grown.mkv', startTime: 0, label: 'Grown-up film' }, loadId: 'x' } as never,
    playerState: { time: 12, duration: 100, paused: false, loaded: true, buffering: false, seeking: false, speed: 1, load_id: 'x' } as never,
    toast: vi.fn(),
  });
});

afterEach(async () => {
  await leaveParty();
  vi.useRealTimers();
});

describe('desktop Watch Together client', () => {
  it('creates a room through the native library, follows a browser pause and leaves only its own membership', async () => {
    vi.mocked(invoke).mockResolvedValueOnce(room).mockResolvedValueOnce({
      ...room, playing: false, position: 30, seq: 2,
      events: [{ member: 'browser', text: 'Ian paused', kind: 'pause', at: 1000, seq: 2 }],
    });
    await createParty();
    expect(invoke).toHaveBeenCalledWith('library_request', {
      method: 'POST', path: '/together/create',
      input: { profile: 1, type: 'movie', id: 1, position: 12, playing: true, rate: 1 },
    });
    expect(useDesktopParty.getState().state).toEqual(room);
    await vi.advanceTimersByTimeAsync(1000);
    expect(invoke).toHaveBeenCalledWith('library_request', {
      method: 'POST', path: '/together/poll', input: { code: room.code, membership: 17, since: 1, buffering: false },
    });
    expect(playerSet).toHaveBeenCalledWith('pause', 'yes');
    expect(useLibraryStore.getState().toast).toHaveBeenCalledWith('Ian paused', 'info');
    await leaveParty();
    expect(useDesktopParty.getState().state).toBeNull();
    expect(invoke).toHaveBeenLastCalledWith('library_request', {
      method: 'POST', path: '/together/leave', input: { code: room.code, membership: 17 },
    });
  });

  it('switches the desktop player to the room’s title and position when joining', async () => {
    vi.mocked(invoke).mockResolvedValueOnce({
      ...room, held: true, position: 40, label: 'Family film', title: { type: 'movie', id: 2 },
    });
    await joinParty(room.code);
    expect(invoke).toHaveBeenCalledWith('library_request', {
      method: 'POST', path: '/together/join', input: expect.objectContaining({ profile: 1, code: room.code }),
    });
    expect(playBuiltin).toHaveBeenCalledWith(expect.objectContaining({
      type: 'movie', id: 2, filePath: '/Movies/Family.mp4', startTime: 40,
    }));
  });

  it('leaves a late join without opening its movie after a profile switch', async () => {
    vi.mocked(invoke).mockResolvedValueOnce({ ...room, position: 40, title: { type: 'movie', id: 2 } });
    const joined = joinParty(room.code);
    useLibraryStore.setState({ activeProfile: null });
    await joined;
    expect(playBuiltin).not.toHaveBeenCalled();
    expect(useDesktopParty.getState().state).toBeNull();
    expect(invoke).toHaveBeenLastCalledWith('library_request', {
      method: 'POST', path: '/together/leave', input: { code: room.code, membership: 17 },
    });
  });
});
