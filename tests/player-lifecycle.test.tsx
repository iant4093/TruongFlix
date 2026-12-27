import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import * as database from '../src/services/db';
import { invoke } from '@tauri-apps/api/core';
import { desktopHost } from './desktopHost';
import PlayerScreen from '../src/components/player/PlayerScreen';
import { useLibraryStore } from '../src/store/useLibraryStore';
import { autoAdvance, chooseTrack, closeBuiltin, dismissPrompt, playerCommand, playerSet, retuneLive } from '../src/services/player';
import type { BuiltinPlayerState, PlayerSession } from '../src/types/media';
import { useLiveStore } from '../src/services/live';
import { useTvMode } from '../src/lib/tvMode';
import { movie } from './fixtures';

vi.mock('../src/services/player', () => ({
  chooseTrack: vi.fn(), detectVlc: vi.fn(async (): Promise<string | null> => null),
  playerSet: vi.fn(), playerCommand: vi.fn(), autoAdvance: vi.fn(), closeBuiltin: vi.fn(), dismissPrompt: vi.fn(), noteUserActivity: vi.fn(),
  retuneLive: vi.fn(), stopForSleep: () => false, setSleepTimer: vi.fn(),
  listAudioDevices: async () => [],
}));
vi.mock('../src/services/frames', () => ({ cancelFrames: vi.fn(), extractFrames: vi.fn(async () => {}), coarseToFine: () => [] }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => vi.fn()) }));
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => ({ isFullscreen: async () => false }) }));
vi.mock('@tauri-apps/api/core', async (original) => ({
  ...await original<typeof import('@tauri-apps/api/core')>(), invoke: vi.fn(async () => null),
}));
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
beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  useLibraryStore.setState(useLibraryStore.getInitialState(), true);
  useLiveStore.setState({ playbackError: '' });
  useLibraryStore.setState({
    playerMini: true,
    playerSession: session,
    playerState: { loaded: true, eof: true, time: 100, duration: 100 } as BuiltinPlayerState,
  });
});
afterEach(async () => {
  cleanup();
  // Let the shared animation scheduler finish its last frame before discarding this clock.
  if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(50);
  useTvMode.setState(useTvMode.getInitialState());
  vi.useRealTimers();
});

function playingControls() {
  useLibraryStore.setState({
    playerMini: false,
    playerState: { loaded: true, paused: false, time: 5, duration: 100 } as BuiltinPlayerState,
  });
  render(<PlayerScreen />);
  const bar = screen.getByRole('slider', { name: 'Seek' }).closest<HTMLElement>('[data-controls]')!;
  const player = bar.closest<HTMLElement>('[data-tv-player]')!;
  const shown = () => bar.classList.contains('pointer-events-auto');
  const tick = (ms: number) => act(() => vi.advanceTimersByTime(ms));
  return { bar, player, shown, tick };
}

it.each(['bar leave', 'window blur', 'document exit', 'player exit'])('hides after %s without another mouse move', reason => {
  const { bar, player, shown, tick } = playingControls();
  fireEvent.mouseEnter(bar);
  fireEvent.mouseMove(bar);
  tick(3500);
  expect(shown()).toBe(true);
  if (reason === 'bar leave') fireEvent.mouseLeave(bar);
  if (reason === 'window blur') fireEvent.blur(window);
  if (reason === 'document exit') fireEvent.mouseLeave(document);
  if (reason === 'player exit') fireEvent.pointerLeave(player, { pointerType: 'mouse' });
  tick(2900);
  expect(shown()).toBe(true);
  tick(200);
  expect(shown()).toBe(false);
  fireEvent.blur(window);
  expect(shown()).toBe(false);
  fireEvent.mouseMove(player);
  expect(shown()).toBe(true);
  tick(3100);
  expect(shown()).toBe(false);
});

it('releases stale transport focus when switching from a remote to the mouse', () => {
  const { player, tick } = playingControls();
  useTvMode.setState({ engaged: true, keyboard: true, controller: true });
  const settings = screen.getByRole('button', { name: 'Settings' });
  const move = (screenX: number) => fireEvent.mouseMove(player, { screenX, screenY: 10 });
  move(10);
  settings.focus();
  move(10); // A redraw under the stationary cursor must not steal remote focus.
  fireEvent.blur(window);
  tick(4000);
  expect(document.activeElement).toBe(settings);
  fireEvent.click(settings);
  const selected = document.activeElement;
  move(40);
  expect(document.activeElement).toBe(selected);
  fireEvent.keyDown(window, { key: 'Escape' });
  expect(document.activeElement).toBe(settings);
  // An exiting menu can still be animating when the next remote key arrives.
  expect(player.querySelector('[data-player-menu]')).toBeNull();
  move(110);
  fireEvent.mouseLeave(document);
  tick(4000);
  expect(document.activeElement).toBe(document.body);
  expect(closeBuiltin).not.toHaveBeenCalled();
});

it.each(['cancel', 'release'])('waits for captured drags (%s) and preserves open menus through window changes', reason => {
  const { bar, shown, tick } = playingControls();
  const slider = screen.getByRole('slider', { name: 'Seek' });
  fireEvent.mouseEnter(bar);
  fireEvent.gotPointerCapture(slider);
  fireEvent.mouseLeave(bar);
  tick(4000);
  expect(shown()).toBe(true);
  if (reason === 'cancel') fireEvent.pointerCancel(slider);
  else fireEvent.lostPointerCapture(slider);
  tick(3100);
  expect(shown()).toBe(false);
  fireEvent.mouseMove(bar);
  fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
  fireEvent.blur(window);
  tick(4000);
  expect(shown()).toBe(true);
  fireEvent.keyDown(window, { key: 'Escape', code: 'Escape' });
  tick(3100);
  expect(shown()).toBe(false);
});

it('hides an ignored intro prompt and brings it back with the player controls', async () => {
  useLibraryStore.setState({
    playerMini: false,
    movies: [{ ...movie, segments: JSON.stringify([{ kind: 'intro', start: 10, end: 90 }]) }],
    playerState: { loaded: true, paused: false, time: 11, duration: 100 } as BuiltinPlayerState,
  });
  render(<PlayerScreen />);
  const intro = () => screen.queryByRole('button', { name: 'Skip Intro' });
  expect(intro()).toBeTruthy();
  await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
  expect(intro()).toBeTruthy();
  await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  expect(intro()).toBeNull();
  expect(playerSet).toHaveBeenLastCalledWith('sub-margin-y', 54);
  fireEvent.mouseMove(screen.getByRole('button', { name: 'Pause (Space)' }));
  expect(intro()).toBeTruthy();
});

it('cancels an ended movie’s delayed close when a live channel starts', async () => {
  render(<PlayerScreen />);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(600);
  });
  act(() =>
    useLibraryStore.setState({
      playerSession: {
        loadId: 'live',
        target: { type: 'live', id: 'channel', playlistId: 'source', label: 'Live' },
        title: 'Live',
        subtitle: null,
        itemKey: null,
        overview: null,
        logo: null,
        next: null,
        nextLabel: null,
      },
    }),
  );
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1500);
  });
  expect(closeBuiltin).not.toHaveBeenCalled();
});

it('allows auto advance after replaying the same library item in a new session', () => {
  useLibraryStore.setState({ playerSession: { ...session, next: { ...session.target, id: 2 } } });
  render(<PlayerScreen />);
  expect(autoAdvance).toHaveBeenCalledTimes(1);
  act(() =>
    useLibraryStore.setState({ playerSession: { ...session, loadId: 'replay', next: { ...session.target, id: 2 } } }),
  );
  expect(autoAdvance).toHaveBeenCalledTimes(2);
});

it('keeps live reconnection active while the mini-player is open', async () => {
  useLibraryStore.setState({ playerSession: { loadId: 'live', target: { type: 'live', id: 'channel', playlistId: 'source', label: 'Live' }, title: 'Live', subtitle: null, itemKey: null, overview: null, logo: null, next: null, nextLabel: null } });
  render(<PlayerScreen />);
  await act(async () => { await vi.advanceTimersByTimeAsync(2100); });
  expect(retuneLive).toHaveBeenCalledTimes(1);
  expect(closeBuiltin).not.toHaveBeenCalled();
});

it.each([false, true])('allows Back and Escape while a live stream is buffering (loaded=%s)', async (loaded) => {
  useLibraryStore.setState({
    playerMini: false,
    playerSession: { loadId: 'buffering', target: { type: 'live', id: 'channel', playlistId: 'source', label: 'Live' }, title: 'Live', subtitle: null, itemKey: null, overview: null, logo: null, next: null, nextLabel: null },
    playerState: { loaded, buffering: true, eof: false } as BuiltinPlayerState,
  });
  render(<PlayerScreen />);
  await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
  expect(screen.getByRole('status', { name: 'Buffering live stream' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Back to Live TV' }));
  expect(closeBuiltin).toHaveBeenCalledTimes(1);
  await act(async () => { fireEvent.keyDown(window, { code: 'Escape' }); });
  expect(closeBuiltin).toHaveBeenCalledTimes(2);
  await act(async () => { await vi.advanceTimersByTimeAsync(16_001); });
  expect(screen.getByRole('heading', { name: 'Channel interrupted' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Back to Live TV' }));
  expect(closeBuiltin).toHaveBeenCalledTimes(3);
});

it('hides live transport controls and focuses the safe action during a viewing limit', () => {
  useLibraryStore.setState({
    playerMini: false,
    playerPrompt: 'limit',
    playerSession: { loadId: 'live', target: { type: 'live', id: 'channel', playlistId: 'source', label: 'Live' }, title: 'Live', subtitle: null, itemKey: null, overview: null, logo: null, next: null, nextLabel: null },
  });
  render(<PlayerScreen />);
  expect(screen.queryByRole('button', { name: 'Go live' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Live playback settings' })).toBeNull();
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Back to Live TV' }));
});

it('lets a focused VOD prompt button receive Space without resuming playback', () => {
  useLibraryStore.setState({
    playerMini: false,
    playerPrompt: 'sleep-ended',
    playerState: { loaded: true, paused: true, eof: false, time: 50, duration: 100 } as BuiltinPlayerState,
  });
  render(<PlayerScreen />);
  const back = screen.getByRole('button', { name: 'Back to Browse', exact: true });
  back.focus();
  expect(fireEvent.keyDown(back, { key: ' ', code: 'Space' })).toBe(true);
  expect(dismissPrompt).not.toHaveBeenCalled();
  expect(screen.queryByRole('button', { name: 'Play (Space)' })).toBeNull();
});

it('skips the same ten seconds with arrow keys, controller shortcuts and on-screen controls', () => {
  useLibraryStore.setState({
    playerMini: false,
    playerState: { loaded: true, paused: true, eof: false, time: 16.625, duration: 100 } as BuiltinPlayerState,
  });
  render(<PlayerScreen />);
  for (const [key, delta] of [['ArrowLeft', -10], ['ArrowRight', 10], ['j', -10], ['l', 10]] as const) {
    fireEvent.keyDown(window, { key });
    expect(playerCommand).toHaveBeenLastCalledWith('seek', delta, 'relative+exact');
  }
  fireEvent.click(screen.getByRole('button', { name: /Back 10 seconds/ }));
  expect(playerCommand).toHaveBeenLastCalledWith('seek', -10, 'relative+exact');
  fireEvent.click(screen.getByRole('button', { name: /Forward 10 seconds/ }));
  expect(playerCommand).toHaveBeenLastCalledWith('seek', 10, 'relative+exact');
});

it('keeps the latest seek visible through stale time updates and releases a failed seek', () => {
  const tick = (time: number) => useLibraryStore.setState({
    playerMini: false, playerState: { loaded: true, time, duration: 100 } as BuiltinPlayerState,
  });
  tick(10);
  render(<PlayerScreen />);
  const slider = screen.getByRole('slider', { name: 'Seek' });
  slider.setPointerCapture = vi.fn();
  slider.getBoundingClientRect = () => ({ left: 0, width: 100 }) as DOMRect;
  const click = (clientX: number) => {
    for (const type of ['pointerdown', 'pointerup']) fireEvent(slider, new MouseEvent(type, { bubbles: true, clientX }));
  };
  click(70);
  expect(playerCommand).toHaveBeenCalledWith('seek', '70.00', 'absolute+exact');
  expect(slider.getAttribute('aria-valuenow')).toBe('70');
  click(30);
  act(() => tick(70));
  expect(slider.getAttribute('aria-valuenow')).toBe('30');
  act(() => tick(30));
  act(() => tick(32));
  expect(slider.getAttribute('aria-valuenow')).toBe('32');
  click(90);
  act(() => vi.advanceTimersByTime(3100));
  expect(slider.getAttribute('aria-valuenow')).toBe('32');
});

it('shows active video resolution beside HDR and falls back to the indexed file', () => {
  useLibraryStore.setState({
    playerMini: false,
    movies: [{ ...movie, resolution: 'HD' }],
    playerState: { loaded: true, time: 5, duration: 100, gamma: 'pq' } as BuiltinPlayerState,
  });
  render(<PlayerScreen />);
  expect(screen.getByText('1080p')).toBeTruthy();
  act(() => useLibraryStore.setState({ playerTracks: [
    { id: 1, type: 'video', selected: true, 'demux-w': 3840, 'demux-h': 1600 },
  ] }));
  expect(screen.queryByText('1080p')).toBeNull();
  expect(screen.getByText('4K')).toBeTruthy();
  expect(screen.getByText('HDR')).toBeTruthy();
});

it('keeps credits from covering the open player menu or advancing while choosing a setting', () => {
  useTvMode.setState({ engaged: true, keyboard: true, controller: true });
  const at = (time: number) => ({ loaded: true, paused: false, time, duration: 200, speed: 1 } as BuiltinPlayerState);
  useLibraryStore.setState({
    playerMini: false,
    playerSession: { ...session, next: { ...session.target, id: 2 } },
    movies: [{ ...movie, segments: JSON.stringify([{ kind: 'credits', start: 120, end: 200 }]) }],
    playerState: at(119),
  });
  render(<PlayerScreen />);
  const settings = screen.getByRole('button', { name: 'Settings' });
  settings.focus();
  fireEvent.click(settings);
  fireEvent.click(screen.getByRole('button', { name: 'Speed' }));
  const selected = document.activeElement;
  act(() => useLibraryStore.setState({ playerState: at(121) }));
  act(() => useLibraryStore.setState({ playerState: at(134) }));
  expect(screen.queryByText('Watch Credits')).toBeNull();
  expect(document.activeElement).toBe(selected);
  expect(autoAdvance).not.toHaveBeenCalled();
  fireEvent.keyDown(window, { key: 'Escape' });
  fireEvent.keyDown(window, { key: 'Escape' });
  expect(screen.getByText('Watch Credits')).toBeTruthy();
  expect(autoAdvance).not.toHaveBeenCalled();
  act(() => useLibraryStore.setState({ playerState: at(150) }));
  expect(autoAdvance).toHaveBeenCalledTimes(1);
});

it('uses only the bonus video chapters and never edits the parent movie markers', () => {
  useLibraryStore.setState({
    playerSession: { ...session, target: { ...session.target, extra: true, alternate: 'bonus', filePath: '/clip.mp4' } },
    playerChapters: [{ time: 0, title: 'Behind the scenes' }],
  });
  playingControls();
  fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
  fireEvent.click(screen.getByRole('button', { name: 'Chapters' }));
  expect(screen.getByText('Behind the scenes')).toBeTruthy();
  expect(screen.queryByText('Skip markers')).toBeNull();
});

it('keeps Queue outside Settings and restores the controller selection one level at a time', () => {
  useTvMode.setState({ engaged: true, keyboard: true, controller: true });
  useLibraryStore.setState({
    playerMini: false,
    playerChapters: [{ time: 0, title: 'Opening' }, { time: 30, title: 'Finale' }],
    playerState: { loaded: true, paused: true, time: 31, duration: 100, speed: 1 } as BuiltinPlayerState,
  });
  render(<PlayerScreen />);
  const button = (name: string) => screen.getByRole('button', { name });
  const settings = button('Settings');
  expect(button('Queue and playback info')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Chapters' })).toBeNull();
  settings.focus();
  fireEvent.click(settings);
  expect(document.activeElement).toBe(button('Chapters'));
  expect(button('Chapters').querySelector('.lucide-bookmark')).toBeTruthy();
  expect(button('Sleep timer')).toBeTruthy();
  expect(button('Quality')).toBeTruthy();
  fireEvent.click(button('Chapters'));
  expect(document.activeElement?.textContent).toContain('Finale');
  fireEvent.keyDown(window, { key: 'Escape' });
  expect(document.activeElement).toBe(button('Chapters'));
  fireEvent.click(button('Speed'));
  expect(document.activeElement).toBe(button('1×'));
  fireEvent.keyDown(window, { key: 'Escape' });
  expect(document.activeElement).toBe(button('Speed'));
  fireEvent.keyDown(window, { key: 'Escape' });
  expect(document.activeElement).toBe(settings);
  expect(closeBuiltin).not.toHaveBeenCalled();
  fireEvent.keyDown(window, { key: ',' });
  expect(playerSet).toHaveBeenLastCalledWith('speed', 0.75);
  fireEvent.click(settings);
  fireEvent.click(button('Speed'));
  fireEvent.click(button('1.25×'));
  expect(playerSet).toHaveBeenLastCalledWith('speed', 1.25);
  expect(document.activeElement).toBe(settings);
});

it('replaces Watch together with another menu and dismisses menus on the bottom bar', () => {
  useLibraryStore.setState({
    playerMini: false,
    playerState: { loaded: true, paused: false, time: 11, duration: 100 } as BuiltinPlayerState,
  });
  render(<PlayerScreen />);
  const party = screen.getByRole('button', { name: 'Watch together' });
  fireEvent.click(party);
  expect(screen.getByRole('dialog', { name: 'Watch together' })).toBeTruthy();
  fireEvent.click(party.querySelector('svg')!);
  expect(party.getAttribute('aria-expanded')).toBe('false');
  fireEvent.click(party);
  expect(party.getAttribute('aria-expanded')).toBe('true');
  const settings = screen.getByRole('button', { name: 'Settings' });
  fireEvent.click(settings);
  expect(settings.getAttribute('aria-expanded')).toBe('true');
  expect(screen.queryByRole('dialog', { name: 'Watch together' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Speed' })).toBeTruthy();
  fireEvent.click(party.closest('[data-controls]')!);
  expect(settings.getAttribute('aria-expanded')).toBe('false');
  expect(playerCommand).not.toHaveBeenCalledWith('cycle', 'pause');
});

it('hands off once when a local episode becomes available during playback', async ({ onTestFinished }) => {
  vi.useRealTimers();
  const host = await desktopHost();
  onTestFinished(async () => {
    vi.mocked(invoke).mockReset();
    await host.close();
  });
  vi.mocked(invoke).mockImplementation(host.invoke as never);
  const profile = { id: 1, maturity: 'all' } as const;
  host.setProfiles([profile as never]);
  const episodes = [1,2].map(id => ({...movie,id,series_id:7,season_number:1,episode_number:id,file_path:'/show/'+id}));
  useLibraryStore.setState({
    activeProfile: profile as never, episodes:episodes as never, episodesBySeries:new Map([[7,episodes]]) as never,
    series:[{id:7,tmdb_id:55}] as never,
    playerMini:false, playerSession:{...session,target:{...session.target,type:'episode',filePath:'/show/1'}},
    playerState:{loaded:true,eof:false,time:80,duration:100} as BuiltinPlayerState,
  });
  render(<PlayerScreen />);
  await waitFor(() => expect(useLibraryStore.getState().playerSession?.next?.id).toBe(2));
  expect(autoAdvance).not.toHaveBeenCalled();
  act(()=>useLibraryStore.setState({playerState:{loaded:true,eof:true,time:100,duration:100} as BuiltinPlayerState}));
  expect(autoAdvance).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({id:2,type:'episode'}));
});

it('shows server languages for attached subtitles but selects the native track, even when IDs differ', async () => {
  const root = 'http://127.0.0.1:1234/_play/token/';
  useLibraryStore.setState({
    playerMini: false,
    playerSession: { ...session, target: { ...session.target, serverVideo: {
      request: 'viewer', path: root + 'file', skip: false, segments: [], sidecars: ['sub-9.srt', 'sub-7.srt'],
      playback: { chapters: [], subTracks: [
        { id: 1, label: 'German' }, { id: 7, label: 'French', detail: 'SDH' }, { id: 9, label: 'English' },
      ] },
    } as never } },
    playerState: { loaded: true, paused: true, time: 20, duration: 100, sub_delay: 0, audio_delay: 0 } as BuiltinPlayerState,
    playerTracks: [
      { id: 1, type: 'sub', title: 'Embedded commentary' },
      { id: 2, type: 'sub', title: 'sub-7.srt', external: true, 'external-filename': root + 'sub-7.srt' },
      { id: 3, type: 'sub', title: 'sub-9.srt', external: true, 'external-filename': root + 'sub-9.srt' },
      { id: 4, type: 'sub', title: 'Other track', external: true, 'external-filename': root + 'other/sub-9.srt' },
    ],
  });
  render(<PlayerScreen />);
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Audio & Subtitles (A)' })); });
  expect(screen.getByText('English')).toBeTruthy();
  expect(screen.getByText('Embedded commentary')).toBeTruthy();
  expect(screen.getByText('Other track')).toBeTruthy();
  expect(screen.queryByText('sub-7.srt')).toBeNull();
  fireEvent.click(screen.getByRole('button', {name: /French.*SDH/}));
  expect(chooseTrack).toHaveBeenCalledWith('sid', 2);
});

it('allows timing adjustments but never offers local file editing for a server subtitle', async () => {
  useLibraryStore.setState({
    playerMini: false,
    playerSession: { ...session, target: { ...session.target, serverVideo: {
      request: 'viewer', path: 'http://127.0.0.1:1234/_play/token/file', skip: false, segments: [],
    } as never } },
    playerState: { loaded: true, paused: true, time: 20, duration: 100, sub_delay: 0, audio_delay: 0 } as BuiltinPlayerState,
    playerTracks: [{ id: 1, type: 'sub', selected: true, external: true, 'external-filename': 'http://127.0.0.1:1234/_play/token/sub-1.srt' }],
  });
  render(<PlayerScreen />);
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Audio & Subtitles (A)' })); });
  expect(screen.getByText('Subtitle timing')).toBeTruthy();
  expect(screen.queryByRole('button', {name: 'Sync to dialogue'})).toBeNull();
});

it.each(['same', 'different load', 'different track'])('only reloads a synchronized subtitle for the original selection (%s)', async change => {
  const pending = Promise.withResolvers<{ applied: boolean; message: string }>();
  const shared = vi.spyOn(database, 'subtitleUsedByAnotherTitle').mockResolvedValue(false);
  const native = vi.mocked(invoke);
  const prior = native.getMockImplementation();
  native.mockImplementation(async command => {
    if (command === 'sync_subtitle') return pending.promise;
    if (command === 'player_reload_subtitle') return true;
    return false;
  });
  const selected = { id: 1, type: 'sub' as const, selected: true, external: true, 'external-filename': '/file.srt' };
  try {
    useLibraryStore.setState({
      playerMini: false, playerTracks: [selected],
      playerState: { loaded: true, paused: true, time: 20, duration: 100, sub_delay: 2, audio_delay: 0 } as BuiltinPlayerState,
    });
    render(<PlayerScreen />);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Audio & Subtitles (A)' })); });
    await act(async () => { fireEvent.click(screen.getByText('Sync to dialogue')); });
    expect(invoke).toHaveBeenCalledWith('sync_subtitle', { videoPath: '/sample.mp4', subtitlePath: '/file.srt' });
    act(() => {
      if (change === 'different load') useLibraryStore.setState({ playerSession: { ...session, loadId: 'new' } });
      if (change === 'different track') useLibraryStore.setState({ playerTracks: [{ ...selected, id: 2 }] });
    });
    await act(async () => { pending.resolve({ applied: true, message: 'Done' }); });
    const reloads = native.mock.calls.filter(([cmd]) => cmd === 'player_reload_subtitle');
    expect(reloads).toEqual(change === 'same' ? [['player_reload_subtitle', { loadId: 'one', trackId: 1, resetDelay: true }]] : []);
    expect(playerSet).not.toHaveBeenCalledWith('sub-delay', '0');
    expect(playerCommand).not.toHaveBeenCalledWith('sub-reload');
  } finally {
    shared.mockRestore();
    native.mockReset();
    if (prior) native.mockImplementation(prior);
  }
});
