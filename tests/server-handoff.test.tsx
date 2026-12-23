import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { castTo } from '../src/services/cast';
import { closeBuiltin, playerCommand, playerSet } from '../src/services/player';
import { desktopTarget, type ServerVideo } from '../src/services/serverVideo';
import { serverTool } from '../src/services/serverTools';
import { endHandoff, handoffControl, isHandedOff, openServerVlc, returnToPlayer, useServerHandoff } from '../src/services/serverHandoff';
import ServerHandoff from '../src/components/cast/ServerHandoff';
import { CastPicker } from '../src/components/cast/CastUI';
import TvNavigation from '../src/components/common/TvNavigation';
import Dialog from '../src/components/common/Dialog';
import { scopeRoot } from '../src/lib/spatialNav';
import { useTvMode } from '../src/lib/tvMode';
import { startGamepadLoop } from '../src/lib/gamepad';
import { initMediaSession } from '../src/services/mediasession';
import { useDesktopParty } from '../src/services/watchpartyDesktop';
import Toasts from '../src/components/common/Toasts';
import type { TogetherState } from '../src/remote/together';
import { useLibraryStore } from '../src/store/useLibraryStore';
import type { BuiltinPlayerState, CastDevice, PlayerSession } from '../src/types/media';

const events = vi.hoisted(() => new Map<string, (event: { payload: unknown }) => void>());
vi.mock('@tauri-apps/api/core', async original => ({
  ...await original<typeof import('@tauri-apps/api/core')>(), invoke: vi.fn(),
}));
vi.mock('@tauri-apps/api/event', () => ({
  listen: async (name: string, callback: (event: { payload: unknown }) => void) => {
    events.set(name, callback);
    return () => events.delete(name);
  },
}));
vi.mock('../src/services/player', () => ({
  playerCommand: vi.fn(), playerSet: vi.fn(), reserveVlcLaunch: () => 48, closeBuiltin: vi.fn(), noteUserActivity: vi.fn(),
}));
vi.mock('../src/lib/gamepad', () => ({ startGamepadLoop: vi.fn(() => () => {}) }));
vi.mock('../src/services/serverTools', () => ({ serverTool: vi.fn() }));

const movie: ServerVideo = {
  request: 'active', path: 'http://127.0.0.1:59000/_play/private/file', tools: true, title: 'Sample',
  subtitle: 'Episode two', mediaType: 'episode', start: 4, speed: 1.5, sid: 0, sidecars: [], segments: [], skip: true,
};
const tv: CastDevice = {
  id: 'local-tv', kind: 'chromecast', host: '192.168.2.2', port: 8009, name: 'Den',
  model: null, av_transport: null, rendering: null,
};
const dispatch = (name: string, payload: unknown) => events.get(name)?.({ payload });
const calls = (cmd: string) => vi.mocked(invoke).mock.calls.filter(([name]) => name === cmd).map(([, args]) => args as Record<string, unknown>);
const status = () => calls('server_video_event').at(-1);
const cast = () => calls('cast_server_video').at(-1)!;
const direct = { mode: 'direct', mime: 'video/mp4', duration: 120 };

beforeEach(() => {
  useLibraryStore.setState(useLibraryStore.getInitialState(), true);
  useLibraryStore.setState({
    playerSession: { target: desktopTarget(movie), loadId: 'load' } as PlayerSession,
    playerState: { loaded: true, time: 28.75, duration: 120, paused: false } as BuiltinPlayerState,
    toast: vi.fn(),
  });
  vi.mocked(invoke).mockImplementation(async (cmd, args) =>
    cmd === 'control_vlc' ? [(args as { action: string }).action === 'position' ? 71 : 50, true] : undefined);
  vi.mocked(serverTool).mockImplementation(async (_, operation, input) => operation === 'castStop'
    ? { ok: true } : (input as { compatible: boolean }).compatible ? { mode: 'hls' } : direct);
  vi.mocked(closeBuiltin).mockImplementation(async () => {
    useLibraryStore.setState({ playerSession: null });
    await endHandoff(movie);
  });
});
afterEach(async () => {
  cleanup();
  await endHandoff(movie);
  useTvMode.setState(useTvMode.getInitialState());
  useDesktopParty.setState(useDesktopParty.getInitialState(), true);
  events.delete('media-control');
  vi.useRealTimers();
  expect(events.size).toBe(0);
});

it('carries current subtitle timing into a cast and only local track numbers into VLC', async () => {
  const direct = { ...movie, sid: 6, aid: 2, renderedDelay: -2, sidecars: ['sub-6.vtt'] };
  useLibraryStore.setState({
    playerSession: { target: desktopTarget(direct), loadId: 'load' } as PlayerSession,
    playerState: { ...useLibraryStore.getState().playerState!, sub_delay: 1.25 },
    playerTracks: [{ type: 'sub', id: 1 }, { type: 'sub', id: 2, external: true }],
  });
  await openServerVlc(direct);
  expect(calls('launch_server_vlc').at(-1)?.tracks).toEqual({ sid: 6, aid: 2, delay: 1.25, embedded: 1 });
  await endHandoff(direct);
  await castTo(tv, desktopTarget(direct));
  expect(serverTool).toHaveBeenCalledWith(direct, 'cast', { compatible: false, subDelay: 1.25 }, expect.any(AbortSignal));
});

it('requires a current, available desktop player and a local selection before casting or opening VLC', async () => {
  expect(handoffControl(movie, 'resume')).toBe(false);
  await castTo(tv, desktopTarget({ ...movie, tools: false }));
  await castTo(tv, desktopTarget({ ...movie, request: 'old' }));
  await openServerVlc({ ...movie, request: 'old' });
  useLibraryStore.setState({ playerPrompt: 'limit' });
  await openServerVlc(movie);
  await castTo(tv, desktopTarget(movie));
  useLibraryStore.setState({ playerSession: null, playerPrompt: null });
  await openServerVlc(movie);
  expect(serverTool).not.toHaveBeenCalled();
  expect(invoke).not.toHaveBeenCalled();
  expect(isHandedOff()).toBe(false);
});

it('keeps Watch Together in mpv and explains why a TV or VLC cannot take over during the party', async () => {
  useDesktopParty.setState({ state: { code: 'ROOM12' } as TogetherState });
  useLibraryStore.setState({ castPicker: { target: desktopTarget(movie), start: 1 } });
  render(<><CastPicker /><Toasts /></>);
  expect(screen.getByRole('status').textContent).toContain('Leave Watch Together');
  expect(document.querySelector('[data-toast-stack]')?.classList.contains('z-[250]')).toBe(true);
  await castTo(tv, desktopTarget(movie));
  await openServerVlc(movie);
  expect(useLibraryStore.getState().toast).toHaveBeenCalledWith(expect.stringContaining('Leave Watch Together'), 'info');
  expect(isHandedOff()).toBe(false);
  expect(serverTool).not.toHaveBeenCalled();
  expect(invoke).not.toHaveBeenCalled();
  expect(useDesktopParty.getState().state?.code).toBe('ROOM12');
});

it('passes only a device ID and movie facts, follows the receiver and returns to the exact position', async () => {
  await castTo(tv, desktopTarget(movie), 4);
  expect(isHandedOff(movie)).toBe(true);
  expect(calls('player_set')).toEqual([{ name: 'pause', value: 'yes' }]);
  const id = cast().castId;
  expect(cast()).toEqual({
    request: 'active', castId: expect.any(Number), deviceId: 'local-tv',
    media: { title: 'Sample', subtitle: 'Episode two', start: 28.75, duration: 120, mime: 'video/mp4' },
  });
  dispatch('cast-status', { cast_id: 1, state: 'playing', time: 95 });
  expect(status()?.value).toMatchObject({ time: 28.75, buffering: true });
  dispatch('cast-status', { cast_id: id, state: 'playing', time: 32.25 });
  expect(status()).toMatchObject({ request: 'active', event: 'state',
    value: { handoff: true, time: 32.25, duration: 120, speed: 1, paused: false } });
  expect(handoffControl({ ...movie, request: 'old' }, 'pause')).toBe(false);
  expect(handoffControl(movie, 'pause')).toBe(true);
  handoffControl(movie, 'seek', 47);
  expect(calls('cast_control')).toMatchObject([{ action: 'pause', castId: id }, { action: 'seek', castId: id, value: 47 }]);
  dispatch('cast-status', { cast_id: id, state: 'paused', time: 47.15 });
  await returnToPlayer(movie);
  expect(calls('cast_control').at(-1)).toEqual({ action: 'stop', castId: id });
  expect(serverTool).toHaveBeenLastCalledWith(movie, 'castStop');
  expect(status()?.value).toMatchObject({ paused: true, time: 47.15 });
  expect(playerCommand).toHaveBeenCalledWith('seek', '47.15', 'absolute+exact');
  expect(playerSet).toHaveBeenCalledWith('pause', 'no');
  expect(isHandedOff(movie)).toBe(false);
  expect(JSON.stringify(vi.mocked(invoke).mock.calls)).not.toContain('private');
});

it('restores remote focus after a converted DLNA seek unless the viewer moved to a different control', async () => {
  vi.mocked(serverTool).mockResolvedValue({ mode: 'hls' });
  await castTo({ ...tv, kind: 'dlna' }, desktopTarget(movie));
  render(<ServerHandoff movie={movie} />);
  const ready = () => act(() => dispatch('cast-status', { cast_id: cast().castId, state: 'playing', time: 30 }));
  ready();
  const forward = screen.getByRole('button', { name: 'Forward 10 seconds' }) as HTMLButtonElement;
  forward.focus();
  fireEvent.click(forward);
  expect(forward.disabled).toBe(true);
  forward.blur(); // WebKit blurs disabled buttons, unlike jsdom.
  ready();
  expect(document.activeElement).toBe(forward);

  fireEvent.click(forward);
  const local = screen.getByRole('button', { name: 'Play here' });
  local.focus();
  ready();
  expect(document.activeElement).toBe(local);
});

it('retries a refused original once and seeks converted DLNA by replacing only its relay', async () => {
  await castTo({ ...tv, kind: 'dlna' }, desktopTarget(movie));
  const original = cast().castId;
  await act(async () => {
    dispatch('cast-status', { cast_id: original, state: 'error', time: 0 });
    dispatch('cast-status', { cast_id: original, state: 'error', time: 0 });
  });
  expect(vi.mocked(serverTool).mock.calls.map(([, operation]) => operation)).toEqual(['cast', 'castStop', 'cast']);
  expect(serverTool).toHaveBeenLastCalledWith(movie, 'cast', { compatible: true, subDelay: 0 }, expect.any(AbortSignal));
  const converted = cast().castId;
  expect(converted).not.toBe(original);
  expect(cast().media).toMatchObject({ start: 28.75 });
  dispatch('cast-status', { cast_id: converted, state: 'playing', time: 30 });
  handoffControl(movie, 'seek', 65);
  expect(cast().castId).not.toBe(converted);
  expect(cast().media).toMatchObject({ start: 65 });
  expect(serverTool).toHaveBeenCalledTimes(3);
  dispatch('cast-status', { cast_id: converted, state: 'ended', time: 120 });
  expect(closeBuiltin).not.toHaveBeenCalled();
  await act(async () => dispatch('cast-status', { cast_id: cast().castId, state: 'error', time: 0 }));
  expect(isHandedOff(movie)).toBe(false);
  expect(serverTool).toHaveBeenCalledTimes(4);
  expect(playerSet).not.toHaveBeenCalled();
});

it('revokes a pending TV grant on close, rejects a late response and never reopens a retired session', async () => {
  let complete!: (v: unknown) => void;
  vi.mocked(serverTool).mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
  const pending = castTo(tv, desktopTarget(movie));
  await vi.waitFor(() => expect(serverTool).toHaveBeenCalled());
  const signal = vi.mocked(serverTool).mock.calls[0][3];
  useLibraryStore.setState({ playerSession: null });
  await endHandoff(movie);
  expect(signal?.aborted).toBe(true);
  expect(serverTool).toHaveBeenLastCalledWith(movie, 'castStop');
  complete(direct);
  await pending;
  expect(calls('cast_server_video')).toHaveLength(0);
  expect(playerCommand).not.toHaveBeenCalled();
  expect(playerSet).not.toHaveBeenCalled();
});

it('routes real VLC progress to the connected viewer, drains its last position and stops without resuming mpv on close', async () => {
  const legacy = { ...movie, tools: false };
  useLibraryStore.setState({ playerSession: { target: desktopTarget(legacy) } as PlayerSession });
  await openServerVlc(legacy);
  expect(calls('launch_server_vlc')).toEqual([{ request: 'active', launchId: 48, startTime: 28, vlcPath: null,
    tracks: { sid: 0, aid: undefined, delay: 0, embedded: 0 } }]);
  expect(serverTool).not.toHaveBeenCalled();
  const event = { launch_id: 48, media_id: -2, length: 121, time: 42, paused: false };
  dispatch('vlc-progress', { ...event, launch_id: 47 });
  dispatch('vlc-progress', { ...event, media_id: 2 });
  expect(status()?.value).toMatchObject({ time: 28.75 });
  dispatch('vlc-progress', event);
  expect(status()?.value).toMatchObject({ time: 42, paused: false, duration: 120, speed: 1 });
  await act(async () => { handoffControl(movie, 'pause'); });
  expect(status()?.value).toMatchObject({ time: 50, paused: true });
  useLibraryStore.setState({ playerSession: null });
  await Promise.all([endHandoff(movie), endHandoff(movie)]);
  expect(calls('control_vlc')).toMatchObject([{ action: 'pause' }, { action: 'position', launchId: 48 }]);
  expect(calls('stop_vlc')).toEqual([{ through: 48 }]);
  expect(status()?.value).toMatchObject({ time: 71, paused: true, eof: false });
  expect(playerCommand).not.toHaveBeenCalled();
  expect(playerSet).not.toHaveBeenCalled();
});

it('returns paused after VLC closes early, and finishes the viewer on a natural end', async () => {
  const event = { launch_id: 48, media_id: -2, length: 120, time: 55, paused: false };
  await openServerVlc(movie);
  dispatch('vlc-progress', event);
  await act(async () => dispatch('vlc-exited', { ...event, final_time: 57 }));
  expect(playerCommand).toHaveBeenCalledWith('seek', '57.00', 'absolute+exact');
  expect(playerSet).not.toHaveBeenCalled();
  expect(closeBuiltin).not.toHaveBeenCalled();
  await openServerVlc(movie);
  dispatch('vlc-progress', { ...event, time: 118 });
  await act(async () => dispatch('vlc-exited', { ...event, final_time: 118 }));
  expect(status()?.value).toMatchObject({ eof: true, time: 120 });
  expect(closeBuiltin).toHaveBeenCalledTimes(1);
});

it('returns to the original player if VLC starts without a playable file', async () => {
  vi.useFakeTimers();
  await openServerVlc(movie);
  await vi.advanceTimersByTimeAsync(31000);
  expect(isHandedOff(movie)).toBe(false);
  expect(calls('stop_vlc')).toEqual([{ through: 48 }]);
  expect(playerSet).toHaveBeenCalledWith('pause', 'no');
  expect(useLibraryStore.getState().toast).toHaveBeenCalledWith(expect.stringContaining('VLC'), 'error');
});

it('keeps remote controls focusable in the modal, handles keyboard seeking and returns focus on Back', async () => {
  render(<><button type="button">Opener</button><ServerHandoff movie={movie} /></>);
  const opener = screen.getByRole('button', { name: 'Opener' });
  opener.focus();
  await act(async () => { await castTo(tv, desktopTarget(movie)); });
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Play here' }));
  const id = cast().castId;
  act(() => dispatch('cast-status', { cast_id: id, state: 'playing', time: 32 }));
  const pause = screen.getByRole('button', { name: 'Pause' });
  fireEvent.click(pause);
  fireEvent.keyDown(pause, { key: 'l' });
  const range = screen.getByRole('slider', { name: 'Playback position' });
  fireEvent.change(range, { target: { value: '66' } });
  fireEvent.keyUp(range, { key: 'ArrowRight' });
  expect(calls('cast_control')).toMatchObject([{ action: 'pause' }, { action: 'seek', value: 42 }, { action: 'seek', value: 66 }]);
  await act(async () => { fireEvent.keyDown(pause, { key: 'Escape' }); });
  expect(useServerHandoff.getState().current).toBeNull();
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(document.activeElement).toBe(opener);
});

it('lets the controller choose a TV, control it and leave the overlay without activating the paused player', async () => {
  useLibraryStore.setState({
    castPicker: { target: desktopTarget(movie), start: 28 },
    settings: { ...useLibraryStore.getState().settings, tv_mode: 'on' },
  });
  vi.mocked(invoke).mockImplementation(async cmd => cmd === 'cast_discover' ? [tv] : undefined);
  render(<>
    <TvNavigation />
    <div data-tv-player="" data-testid="mpv"><button>Underlying action</button></div>
    <CastPicker />
    <ServerHandoff movie={movie} />
  </>);
  const pad = vi.mocked(startGamepadLoop).mock.calls.at(-1)![0];
  const device = await screen.findByRole('button', { name: /Den/ });
  expect(scopeRoot()).toBe(screen.getByRole('dialog', { name: 'Cast to a TV' }));
  device.focus();
  await act(async () => pad.onAction('accept'));
  expect(useLibraryStore.getState().castPicker).toBeNull();
  expect(scopeRoot()).toBe(screen.getByRole('dialog', { name: 'Den' }));
  act(() => dispatch('cast-status', { cast_id: cast().castId, state: 'playing', time: 40 }));
  act(() => { pad.onAction('start'); pad.onAction('seekBack'); });
  const slider = screen.getByRole('slider', { name: 'Playback position' });
  slider.focus();
  act(() => pad.onAction('right'));
  expect(calls('cast_control')).toMatchObject([{ action: 'pause' }, { action: 'seek', value: 30 }, { action: 'seek', value: 50 }]);
  const nested = render(<Dialog priority={300} title="Confirmation" onClose={() => {}}><p>Confirm</p></Dialog>);
  expect(scopeRoot()).toBe(screen.getByRole('dialog', { name: 'Confirmation' }));
  act(() => pad.onAction('seekForward'));
  expect(calls('cast_control')).toHaveLength(3);
  nested.unmount();
  await act(async () => pad.onAction('back'));
  expect(scopeRoot()).toBe(screen.getByTestId('mpv'));
  expect(closeBuiltin).not.toHaveBeenCalled();
  expect(playerCommand).toHaveBeenCalledTimes(1);
  expect(playerSet).not.toHaveBeenCalled();
  expect(calls('cast_control').at(-1)?.action).toBe('stop');
});

it('reports receiver progress to Now Playing and routes media keys to the active player', async () => {
  await initMediaSession();
  await castTo(tv, desktopTarget(movie));
  const id = cast().castId;
  const key = (action: string, value = 0) => dispatch('media-control', { action, value });
  dispatch('cast-status', { cast_id: id, state: 'playing', time: 40 });
  const now = calls('media_session_update').at(-1)?.update;
  expect(now).toMatchObject({ title: movie.title, artist: movie.subtitle, state: 'playing', rate: 1, position: 40, duration: 120, cover_url: null });
  useLibraryStore.setState({ playerState: { loaded: true, time: 28, paused: true } as BuiltinPlayerState });
  expect(calls('media_session_update').at(-1)?.update).toBe(now);
  key('toggle');
  key('seek_by', 10);
  key('set_position', 999);
  key('previous');
  dispatch('cast-status', { cast_id: id, state: 'paused', time: 44 });
  expect(calls('media_session_update').at(-1)?.update).toMatchObject({ position: 44, state: 'paused' });
  key('toggle');
  expect(calls('cast_control')).toMatchObject([
    { action: 'pause', castId: id }, { action: 'seek', value: 50 }, { action: 'seek', value: 119 },
    { action: 'seek', value: 0 }, { action: 'play' },
  ]);
  expect(playerCommand).not.toHaveBeenCalled();
  expect(playerSet).not.toHaveBeenCalled();
  await act(async () => key('stop'));
  expect(closeBuiltin).toHaveBeenCalledOnce();
  expect(calls('cast_control').at(-1)?.action).toBe('stop');
  expect(calls('media_session_clear')).toHaveLength(1);
});
