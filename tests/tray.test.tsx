import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useLibraryStore } from '../src/store/useLibraryStore';
import { buildMovieItem } from '../src/store/selectors';
import { useMusicPlayer } from '../src/music/player';
import { play } from '../src/services/player';
import { handleMediaControl } from '../src/services/mediasession';
import { pauseAllTorrents, resumeAllTorrents } from '../src/services/torrents';
import { runTrayAction, trayState } from '../src/services/tray';
import { TrayPanel } from '../src/tray/TrayPanel';
import type { TrayRequest } from '../src/tray/types';
import type { Profile } from '../src/types/media';
import { movie, torrentItem } from './fixtures';

vi.mock('../src/services/player', () => ({ play: vi.fn() }));
vi.mock('../src/services/torrents', () => ({ pauseAllTorrents: vi.fn(), resumeAllTorrents: vi.fn() }));
vi.mock('../src/services/mediasession', async importOriginal => ({
  ...await importOriginal<typeof import('../src/services/mediasession')>(), handleMediaControl: vi.fn(),
}));

const request: TrayRequest = {
  action: 'refresh', key: null, remote: false,
  activity: { mediaServer: true, downloading: 1, seeding: 0, paused: 0, soulseek: 'online', musicDownloads: 2 },
};
const admin = { id: 1, name: 'Home', role: 'admin', maturity: 'all' } as Profile;
const film = buildMovieItem([{ ...movie, duration_seconds: 240, last_watched_at: '2026-12-28' }]);
const button = (name: string) => screen.getByRole('button', { name });
const run = (action: TrayRequest['action'], key: string | null = null) => runTrayAction({ ...request, action, key });

beforeEach(() => {
  useLibraryStore.setState({ ...useLibraryStore.getInitialState(), ready: true, activeProfile: admin }, true);
  useMusicPlayer.setState(useMusicPlayer.getInitialState(), true);
});
afterEach(cleanup);

it('continues the current profile’s unfinished title using the original play target and no private file path in the panel', async () => {
  useLibraryStore.setState({ items: [film] });
  const state = trayState(request);
  expect(state.feature).toMatchObject({ kind: 'resume', title: movie.title, progress: 0.25 });
  expect(JSON.stringify(state)).not.toContain(movie.file_path);
  const send = vi.fn();
  render(<TrayPanel state={state} onAction={send} />);
  fireEvent.click(button('Continue watching ' + movie.title));
  const [action, key] = send.mock.calls[0];
  await run(action, key);
  expect(play).toHaveBeenCalledWith(expect.objectContaining({ id: movie.id, startTime: 60, filePath: movie.file_path }));
  useLibraryStore.setState({ activeProfile: { ...admin, id: 2 } });
  await run(action, key);
  expect(play).toHaveBeenCalledOnce();
  useLibraryStore.setState({ blockedDownloads: new Set([movie.file_path]) });
  expect(trayState(request).feature.kind).toBe('library');
});

it('keeps the profile picker, PIN and remote library isolated from local titles and commands', async () => {
  useLibraryStore.setState({ items: [film], profileGate: 'select' });
  expect(trayState(request)).toMatchObject({ feature: { kind: 'locked' }, activity: null, canDownload: false });
  await run('pauseTorrents');
  await run('devices');
  useLibraryStore.setState({ profileGate: null, pinRequest: {} as never });
  expect(trayState(request).feature.kind).toBe('locked');
  await run('downloads');
  useLibraryStore.setState({ pinRequest: null });
  expect(trayState({ ...request, remote: true })).toMatchObject({ feature: { kind: 'remote' }, activity: null });
  await runTrayAction({ ...request, remote: true, action: 'pauseTorrents' });
  expect(pauseAllTorrents).not.toHaveBeenCalled();
  expect(useLibraryStore.getState()).toMatchObject({ settingsOpen: false, downloadsOpen: false });
});

it('offers library shortcuts, server settings and downloads while idle', async () => {
  const send = vi.fn();
  render(<TrayPanel state={trayState(request)} onAction={send} />);
  for (const [name, view] of [['Movies', 'movies'], ['TV shows', 'tv'], ['Music', 'music']]) {
    fireEvent.click(button(name));
    expect(send).toHaveBeenLastCalledWith(view);
    await run(send.mock.calls.at(-1)![0]);
    expect(useLibraryStore.getState().view).toBe(view);
  }
  await run('downloads');
  expect(useLibraryStore.getState().downloadsOpen).toBe(true);
  useLibraryStore.getState().setDownloadsOpen(false);
  await run('devices');
  expect(useLibraryStore.getState()).toMatchObject({ settingsOpen: true, settingsTab: 'devices' });
});

it('does not start playback or change pages underneath a dialog opened after the last refresh', async () => {
  useLibraryStore.setState({ items: [film] });
  const { feature } = trayState(request);
  if (feature.kind !== 'resume') throw new Error('Expected a resume card');
  useLibraryStore.setState({ settingsOpen: true });
  expect(trayState(request)).toMatchObject({ feature: { kind: 'busy' }, canNavigate: false });
  await run('continueWatching', feature.key);
  await run('downloads');
  expect(play).not.toHaveBeenCalled();
  expect(useLibraryStore.getState().downloadsOpen).toBe(false);
  useLibraryStore.setState({ settingsOpen: false, detailKey: film.key });
  expect(trayState(request).feature.kind).toBe('busy');
  useLibraryStore.setState({ detailKey: null, confirmRequest: {} as never });
  await run('continueWatching', feature.key);
  expect(play).not.toHaveBeenCalled();
});

it('uses running transfers for speeds, only lets admins change them, and asks before interrupting them', async () => {
  useLibraryStore.setState({ torrents: [
    torrentItem({ downloadSpeedBps: 2048, uploadSpeedBps: 12 }),
    torrentItem({ downloadSpeedBps: 3000, paused: true }),
    torrentItem({ downloadSpeedBps: 3000, inSession: false }),
  ] });
  const state = trayState(request);
  expect(state.rates).toEqual({ down: 2048, up: 12 });
  const send = vi.fn();
  render(<TrayPanel state={state} onAction={send} />);
  fireEvent.click(button('Pause all torrents'));
  expect(send).toHaveBeenCalledWith('pauseTorrents');
  fireEvent.click(button('Quit'));
  expect(send).not.toHaveBeenCalledWith('quit');
  fireEvent.click(button('Keep running'));
  await run('pauseTorrents');
  await run('resumeTorrents');
  useLibraryStore.setState({ activeProfile: { ...admin, role: 'user' } });
  expect(trayState(request).activity).toBeNull();
  await run('pauseTorrents');
  await run('resumeTorrents');
  expect(pauseAllTorrents).toHaveBeenCalledOnce();
  expect(resumeAllTorrents).toHaveBeenCalledOnce();
});

it('changes controls with the current player and routes commands through media keys', async () => {
  useMusicPlayer.setState({ track: { title: 'Short track', artist: 'Band' } as never, duration: 138, playing: true });
  const send = vi.fn();
  const { rerender } = render(<TrayPanel state={trayState(request)} onAction={send} />);
  fireEvent.click(button('Pause'));
  expect(send).toHaveBeenCalledWith('toggle');
  expect((button('Next track') as HTMLButtonElement).disabled).toBe(true);
  await run('toggle');
  expect(handleMediaControl).toHaveBeenCalledWith('toggle', 0);
  useLibraryStore.setState({ playerSession: { target: { type: 'movie', id: 1 }, title: 'A film' } as never,
    playerState: { loaded: true, time: 40, duration: 100, paused: false } as never });
  rerender(<TrayPanel state={trayState(request)} onAction={send} />);
  fireEvent.click(button('Back 10 seconds'));
  expect(send).toHaveBeenCalledWith('back');
  await run('back');
  expect(handleMediaControl).toHaveBeenCalledWith('seek_by', -10);
  useLibraryStore.setState({ playerSession: { target: { type: 'live' }, title: 'Channel' } as never });
  rerender(<TrayPanel state={trayState(request)} onAction={send} />);
  fireEvent.click(button('Next channel'));
  expect(send).toHaveBeenCalledWith('next');
  await run('next');
  expect(handleMediaControl).toHaveBeenCalledWith('next', 0);
});
