import { act, cleanup, fireEvent, render, renderHook, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import PlayerScreen from '../src/components/player/PlayerScreen';
import { useServerPreview } from '../src/components/player/ServerEpisode';
import { api } from '../src/remote/api';
import { desktopEpisode } from '../src/remote/desktopEpisode';
import type { RemotePlayable, RemoteStream } from '../src/remote/types';
import { autoAdvance, closeBuiltin, detectVlc, playerCommand, playerSet, stopForSleep } from '../src/services/player';
import { desktopTarget, type ServerVideo } from '../src/services/serverVideo';
import { serverTool } from '../src/services/serverTools';
import { useDesktopParty } from '../src/services/watchpartyDesktop';
import { useLibraryStore } from '../src/store/useLibraryStore';
import type { BuiltinPlayerState, PlayerSession } from '../src/types/media';
import { extractFrames } from '../src/services/frames';
import { keepEpisodes, prepareEpisode, rememberEpisode, streamedEpisodes } from '../src/services/nextEpisode';

vi.mock('../src/remote/api', async original => ({
  ...await original<typeof import('../src/remote/api')>(), api: vi.fn(),
}));
vi.mock('../src/services/player', () => ({
  detectVlc: vi.fn(async (): Promise<string | null> => null),
  playerSet: vi.fn(), playerCommand: vi.fn(), autoAdvance: vi.fn(), closeBuiltin: vi.fn(), dismissPrompt: vi.fn(),
  noteUserActivity: vi.fn(), stopForSleep: vi.fn(), setSleepTimer: vi.fn(), listAudioDevices: async () => [],
}));
vi.mock('../src/services/nextEpisode', () => ({
  rememberEpisode: vi.fn(), streamedEpisodes: vi.fn(() => []), prepareEpisode: vi.fn(), keepEpisodes: vi.fn(),
}));
vi.mock('../src/services/frames', () => ({ cancelFrames: vi.fn(), extractFrames: vi.fn(async () => {}), coarseToFine: () => [] }));
vi.mock('../src/services/serverTools', () => ({ serverTool: vi.fn() }));
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => ({ isFullscreen: async () => false }) }));

const auth = { profile: 22, key: 'profile-secret' };
const target: RemotePlayable = { type: 'episode', id: 77, label: 'First', resume: 0, sourceQuality: '4K' };
const video: ServerVideo = {
  request: 'opening', tools: true, title: 'Example', start: 0, skip: false, sidecars: [], sid: 0, speed: 1,
  path: 'http://127.0.0.1/_play/grant/file', mediaId: 77, mediaType: 'episode',
  playback: { prepareNext: true, previews: true, keepEpisodes: true } as never,
  segments: [{ kind: 'credits', start: 75, end: 119 }],
};
const session: PlayerSession = {
  loadId: video.request, title: video.title, subtitle: 'First', itemKey: null, overview: null, logo: null,
  target: desktopTarget(video), next: null, nextLabel: null,
};
const ready = { id: 78, label: 'Second' };
const options = { allowed: true, queued: vi.fn(() => false), updateNext: vi.fn(), open: vi.fn() };
let stream: RemoteStream;
let next: unknown;
const tick = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const showEnd = () => screen.getByRole('dialog', { name: 'Playback finished' });
function playAt(time: number, eof = false) {
  useLibraryStore.setState({
    playerState: { time, duration: 120, loaded: true, paused: eof, speed: 1, eof, load_id: video.request } as BuiltinPlayerState,
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers();
  useLibraryStore.setState(useLibraryStore.getInitialState(), true);
  useDesktopParty.setState({ state: null });
  useLibraryStore.setState({
    playerSession: session, playerMini: false,
    activeProfile: { id: 1, maturity: 'all', role: 'admin' } as never, profileGate: null,
  });
  playAt(120, true);
  stream = { title: video.title, token: 'server-token', previews: true, keepEpisodes: true, duration: 120, next: null } as RemoteStream;
  next = { message: 'Season complete' };
  vi.mocked(api).mockImplementation(async (path: string) => {
    if (path === '/play/next') return next;
    if (path === '/play/keep') return { ok: true };
    if (path === '/play/preview') return { jpeg: '/9j/AAAA' };
    if (path.startsWith('/library?')) return { all: [
      { key: 'tv-11', title: video.title, genres: ['Drama'], kind: 'tv' },
      { key: 'movie-12', title: 'Other title', genres: ['Drama'], kind: 'movie' },
    ] };
    throw Error('Unexpected call ' + path);
  });
  vi.mocked(serverTool).mockImplementation(async (_movie, operation, input, signal) =>
    desktopEpisode(auth, target, stream, operation, input, options, signal));
});

afterEach(() => {
  cleanup();
  useDesktopParty.setState({ state: null });
  vi.useRealTimers();
  for (const local of [streamedEpisodes, keepEpisodes, prepareEpisode, rememberEpisode, extractFrames])
    expect(local).not.toHaveBeenCalled();
});

it('offers installed VLC on a connected desktop before visiting local settings', async () => {
  vi.mocked(detectVlc).mockResolvedValueOnce('/usr/bin/vlc');
  playAt(15);
  render(<PlayerScreen />);
  await tick();
  expect(screen.getByRole('button', { name: 'Open in VLC' })).toBeTruthy();
  expect(detectVlc).toHaveBeenCalledOnce();
  expect(useLibraryStore.getState().settings.vlc_executable_path).toBe('');
});

it('uses the configured VLC location on a connected desktop without detecting again', () => {
  useLibraryStore.setState({
    settings: { ...useLibraryStore.getState().settings, vlc_executable_path: '/opt/custom/vlc' },
  });
  playAt(15);
  render(<PlayerScreen />);
  expect(screen.getByRole('button', { name: 'Open in VLC' })).toBeTruthy();
  expect(detectVlc).not.toHaveBeenCalled();
});

it('leaves VLC out when detection is unavailable', async () => {
  vi.mocked(detectVlc).mockRejectedValueOnce(new Error('Unavailable'));
  playAt(15);
  render(<PlayerScreen />);
  await tick();
  expect(screen.queryByRole('button', { name: 'Open in VLC' })).toBeNull();
});

it('keeps the native end screen open for a delayed next episode and advances only through the viewer', async () => {
  let finish!: (info: unknown) => void;
  next = new Promise(resolve => { finish = resolve; });
  render(<PlayerScreen />);
  await tick(4500);
  expect(showEnd().textContent).toContain('Preparing your next episode');
  expect(closeBuiltin).not.toHaveBeenCalled();
  expect(api).toHaveBeenCalledWith('/play/next', expect.objectContaining({
    body: { ...auth, token: stream.token, quality: '4K' }, timeout: 170000,
  }));
  finish({ ready });
  await tick();
  expect(stream.next).toEqual({ ...ready, type: 'episode', resume: -1 });
  expect(options.updateNext).toHaveBeenCalledOnce();
  expect(autoAdvance).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    id: -2, serverNext: true, label: ready.label, serverVideo: video,
  }));
});

it('uses the full countdown when preparation finishes after credits have started', async () => {
  next = { ready };
  playAt(90);
  render(<PlayerScreen />);
  await tick();
  expect(autoAdvance).not.toHaveBeenCalled();
  act(() => playAt(99));
  expect(autoAdvance).not.toHaveBeenCalled();
  act(() => playAt(100));
  expect(autoAdvance).toHaveBeenCalledOnce();
});

it('keys credits to each server title, retaining the countdown across a quality reload', () => {
  const setTitle = (request: string, loadId: string, time: number) => {
    const playing = desktopTarget({ ...video, request });
    useLibraryStore.setState({ playerSession: { ...session, loadId, target: playing,
      next: { ...playing, serverNext: true, label: 'Up next' } } });
    playAt(time);
  };
  setTitle('first', 'one', 80);
  render(<PlayerScreen />);
  act(() => setTitle('first', 'changed-quality', 87));
  act(() => playAt(90));
  expect(autoAdvance).toHaveBeenCalledOnce();
  act(() => setTitle('second', 'two', 80));
  act(() => playAt(90));
  expect(autoAdvance).toHaveBeenCalledTimes(2);
});

it('leaves automatic intro skipping to the host and skips once on each separate connected title', () => {
  const setTitle = (request: string, loadId: string) => {
    const target = desktopTarget({ ...video, request, skip: true, segments: [{ kind: 'intro', start: 3, end: 20 }] });
    useLibraryStore.setState({ playerSession: { ...session, loadId, target } });
    playAt(8);
  };
  setTitle('first', 'one');
  useDesktopParty.setState({ state: { members: [{ you: true, host: false }] } as never });
  render(<PlayerScreen />);
  expect(playerCommand).not.toHaveBeenCalled();
  act(() => useDesktopParty.setState({ state: null }));
  expect(playerCommand).toHaveBeenCalledExactlyOnceWith('seek', '20.00', 'absolute');
  act(() => setTitle('first', 'changed-quality'));
  expect(playerCommand).toHaveBeenCalledOnce();
  act(() => setTitle('second', 'two'));
  expect(playerCommand).toHaveBeenCalledTimes(2);
});

it('honors the connected credits marker for sleep and suppresses automatic actions for party guests', async () => {
  playAt(90);
  useLibraryStore.setState({ sleepTimer: { mode: 'episode' } });
  useDesktopParty.setState({ state: { members: [{ you: true, host: false }] } as never });
  render(<PlayerScreen />);
  await tick();
  expect(stopForSleep).not.toHaveBeenCalled();
  act(() => playAt(120, true));
  await tick(2500);
  expect(closeBuiltin).not.toHaveBeenCalled();
  expect(serverTool).not.toHaveBeenCalled();
  expect(screen.queryByRole('dialog', { name: 'Playback finished' })).toBeNull();
  act(() => playAt(90));
  act(() => useDesktopParty.setState({ state: null }));
  expect(stopForSleep).toHaveBeenCalledOnce();
  expect(autoAdvance).not.toHaveBeenCalled();
});

it('keeps streamed episodes, replays with mpv and opens only recommendations offered by this server', async () => {
  render(<PlayerScreen />);
  await tick();
  const end = within(showEnd());
  expect(end.getByText('Season complete')).toBeTruthy();
  fireEvent.click(end.getByRole('button', { name: 'Keep streamed episodes' }));
  await tick();
  expect(api).toHaveBeenCalledWith('/play/keep', expect.objectContaining({ body: { ...auth, token: stream.token } }));
  expect(end.getByRole('button', { name: 'Saved' })).toBeTruthy();
  fireEvent.click(end.getByRole('button', { name: 'Replay' }));
  await tick();
  expect(playerCommand).toHaveBeenCalledWith('seek', 0, 'absolute+exact');
  expect(playerSet).toHaveBeenCalledWith('pause', 'no');
  await expect(desktopEpisode(auth, target, stream, 'episodeOpen', { index: 'local' }, options)).rejects.toThrow();
  fireEvent.click(end.getByRole('button', { name: 'Other title' }));
  await tick();
  expect(options.open).toHaveBeenCalledExactlyOnceWith('movie-12');
});

it('drops malformed next targets and offers safe retry and alternate quality', async () => {
  next = { ready: { id: -2, label: 'Bad' } };
  render(<PlayerScreen />);
  await tick();
  expect(autoAdvance).not.toHaveBeenCalled();
  next = { alternative: '1080p', message: 'Try another quality' };
  fireEvent.click(within(showEnd()).getByRole('button', { name: 'Retry' }));
  await tick();
  next = { ready };
  fireEvent.click(within(showEnd()).getByRole('button', { name: 'Try 1080p' }));
  await tick();
  expect(api).toHaveBeenCalledWith('/play/next', expect.objectContaining({
    body: { ...auth, token: stream.token, quality: '1080p' },
  }));
  expect(autoAdvance).toHaveBeenCalledOnce();
});

it('does not replace a queue edited while waiting for a server title', async () => {
  let finish!: (info: unknown) => void;
  next = new Promise(resolve => { finish = resolve; });
  const result = desktopEpisode(auth, target, stream, 'episodeNext', {}, options);
  options.queued.mockReturnValue(true);
  finish({ ready });
  expect(await result).toEqual({});
  expect(options.updateNext).not.toHaveBeenCalled();
  expect(stream.next).toBeNull();
});

it('debounces and caches scrub frames per grant, ignores invalid frame replies, and never extracts a loopback URL', async () => {
  const { result, rerender } = renderHook((position: number) => useServerPreview(position, 120), { initialProps: 12 });
  rerender(18);
  await tick(175);
  expect(api).toHaveBeenCalledExactlyOnceWith('/play/preview', expect.objectContaining({
    body: { ...auth, token: stream.token, time: 15 },
  }));
  expect(result.current).toBe('data:image/jpeg;base64,/9j/AAAA');
  rerender(19);
  await tick(175);
  expect(api).toHaveBeenCalledOnce();
  vi.mocked(api).mockResolvedValueOnce({ jpeg: 'file:///secret' });
  act(() => useLibraryStore.setState({ playerSession: {
    ...session, target: desktopTarget({ ...video, request: 'another' }),
  } }));
  expect(result.current).toBeNull();
  await tick(175);
  expect(result.current).toBeNull();
});

it('retains the previous close behavior for a legacy host with no playback tools', async () => {
  useLibraryStore.setState({ playerSession: { ...session, target: desktopTarget({ ...video, tools: false, playback: undefined }) } });
  render(<PlayerScreen />);
  await tick(1400);
  expect(closeBuiltin).toHaveBeenCalledOnce();
  expect(serverTool).not.toHaveBeenCalled();
});
