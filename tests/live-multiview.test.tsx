import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';
import { retireWebChannels } from '../src/services/db';
import { useLiveStore } from '../src/services/live';
import { openLiveMultiviewPane, playLive, playLiveMultiview } from '../src/services/player';
import { useLibraryStore } from '../src/store/useLibraryStore';
import LivePlayer from '../src/components/live/LivePlayer';
import type { LivePlayerSession } from '../src/types/live';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(), convertFileSrc: (s: string) => s }));
vi.mock('@tauri-apps/api/event', () => ({ listen: async () => () => {} }));
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => ({ isFullscreen: async () => false, setFullscreen: async () => {} }) }));
vi.mock('../src/services/db', async (load) => ({ ...(await load<object>()), logLiveViewing: vi.fn() }));

const playlist = {
  id: 'iptv',
  name: 'My M3U',
  input: '',
  channels: ['ESPN', 'FOX', 'CBS'].map((name) => ({
    id: name.toLowerCase(), tvgId: '', name, logo: '', group: 'Sports',
    transport: { url: `https://cdn.example/${name}.m3u8`, referrer: '', userAgent: '' },
  })),
  updatedAt: 0,
  health: {},
};
const match = (index: number) => ({ playlist, channel: playlist.channels[index], key: `${playlist.id}/${playlist.channels[index].id}` });

beforeEach(() => {
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockImplementation(async (cmd) => cmd === 'player_status' ? { available: true } : undefined);
  useLibraryStore.setState(useLibraryStore.getInitialState(), true);
  useLibraryStore.setState({
    activeProfile: { id: 1, name: 'Test', maturity: 'all', color: '', pin: '', daily_limit: 0, bedtime: '', wake_time: '' },
  });
  useLiveStore.setState({ playlists: [playlist], profileId: 1 });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('retires only saved web sources and their profile preferences', async () => {
  const old = { id: 'retired', kind: 'web' };
  const prefs = {
    playlist: 'retired',
    favourites: ['retired/old', 'iptv/fox'],
    matches: { old: 'retired/old', sports: 'iptv/espn' },
    teams: ['one'],
    showUnavailable: true,
  };
  const execute = vi.fn();
  await retireWebChannels({
    select: vi.fn(async (sql) => sql.includes("key =") ? [{ value: JSON.stringify([old, playlist]) }] : [
      { key: 'profile:1', value: JSON.stringify(prefs) },
      { key: 'profile:2', value: JSON.stringify({ playlist: 'iptv', favourites: ['iptv/fox'] }) },
    ]),
    execute,
  } as never);
  expect(execute).toHaveBeenCalledTimes(2);
  expect(JSON.parse(execute.mock.calls[0][1][1])).toEqual({
    ...prefs, playlist: '', favourites: ['iptv/fox'], matches: { sports: 'iptv/espn' },
  });
  expect(JSON.parse(execute.mock.calls[1][1][0])).toEqual([playlist]);
});

it('keeps two IPTV channels in native multiview', async () => {
  await playLiveMultiview([0, 1, 2].map((index) => ({ match: match(index) })));
  expect(useLibraryStore.getState().playerSession).toBeNull();
  await playLiveMultiview([0, 1].map((index) => ({ match: match(index) })));
  const session = useLibraryStore.getState().playerSession as LivePlayerSession;
  expect([session.title, session.multiview?.title]).toEqual(['ESPN', 'FOX']);
  expect(invoke).toHaveBeenCalledWith('player_open', expect.objectContaining({ liveSource: playlist.channels[0].transport }));
  const pane = { x: 0, y: 0, w: 300, h: 200, viewportWidth: 600, viewportHeight: 200 };
  await openLiveMultiviewPane(session, 'right', { left: pane, right: { ...pane, x: 300 } });
  expect(invoke).toHaveBeenCalledWith('player_multiview_open', expect.objectContaining({ source: playlist.channels[1].transport }));
});

it('starts multiview from the currently playing IPTV channel', async () => {
  await playLive(match(0));
  render(<LivePlayer session={useLibraryStore.getState().playerSession as LivePlayerSession} />);
  act(() => screen.getByLabelText('Start multiview').click());
  expect(screen.getByText('Playing')).toBeTruthy();
  const watch = screen.getByRole<HTMLButtonElement>('button', { name: 'Watch multiview' });
  expect(watch.disabled).toBe(true);
  act(() => screen.getByLabelText('Add FOX to multiview').click());
  await act(async () => watch.click());
  const session = useLibraryStore.getState().playerSession as LivePlayerSession;
  expect([session.title, session.multiview?.title]).toEqual(['ESPN', 'FOX']);
});
