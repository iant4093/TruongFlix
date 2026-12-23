import { act, cleanup, render, screen } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { NativeSubtitleAppearance } from '../src/components/player/ServerOptions';
import TvNavigation, { sendKey } from '../src/components/common/TvNavigation';
import { useProfileChoices } from '../src/lib/profileStore';
import { resetSpatialNav } from '../src/lib/spatialNav';
import { useTvMode } from '../src/lib/tvMode';
import { serverTool } from '../src/services/serverTools';
import { desktopTarget, serverVideo } from '../src/services/serverVideo';
import { useLibraryStore } from '../src/store/useLibraryStore';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => undefined), convertFileSrc: (s: string) => s }));
vi.mock('../src/services/serverTools', () => ({ serverTool: vi.fn() }));
const edit = vi.fn();
const movie = {
  request: 'one', path: 'http://127.0.0.1/private-grant/file', tools: true, title: 'Remote', start: 0,
  skip: false, sid: 2, speed: 1, sidecars: [], segments: [], subStyle: { size: 'medium', background: 'shadow' } as const,
};
const session = {
  loadId: 'sample', title: 'Local', subtitle: null, overview: null, logo: null, itemKey: null, next: null, nextLabel: null,
  target: { type: 'movie', id: 1, label: 'Local', filePath: '/private/video.mp4', startTime: 0 } as const,
};
const button = (name: string) => screen.getByRole('button', { name });
function Controls() {
  const current = useLibraryStore(state => serverVideo(state.playerSession));
  return <><TvNavigation /><div data-tv-player=""><div data-player-menu=""><NativeSubtitleAppearance movie={current} /></div></div></>;
}

beforeEach(() => {
  useLibraryStore.setState(useLibraryStore.getInitialState(), true);
  const settings = useLibraryStore.getState().settings;
  useLibraryStore.setState({
    settings: { ...settings, subtitle_style: { ...settings.subtitle_style, customFont: 'Local Sans', size: 'small' } },
    activeProfile: { id: 7, role: 'admin' } as never, playerSession: session, toast: vi.fn(),
  });
  const choices = { subStyle: { size: 'xlarge', background: 'solid' } as const };
  edit.mockImplementation(patch => useProfileChoices.setState({ choices: { ...choices, ...patch } }));
  useProfileChoices.setState({ owner: 7, choices, edit });
  useTvMode.setState({ keyboard: true, controller: true });
});
afterEach(() => {
  cleanup();
  useProfileChoices.setState(useProfileChoices.getInitialState(), true);
  useLibraryStore.setState(useLibraryStore.getInitialState(), true);
  useTvMode.setState(useTvMode.getInitialState(), true);
  resetSpatialNav();
  vi.resetAllMocks();
  vi.mocked(invoke).mockResolvedValue(undefined);
});

it('selects local profile overrides with the D-pad and preserves the device font and focus', async () => {
  render(<Controls />);
  expect(button('Extra large subtitles').getAttribute('aria-pressed')).toBe('true');
  const large = button('Large subtitles');
  screen.getAllByRole('button').forEach((control, i) => {
    control.getBoundingClientRect = () => new DOMRect(12 + i * 50, 48, 46, 26);
  });
  button('Medium subtitles').focus();
  act(() => { sendKey('ArrowRight'); });
  expect(document.activeElement).toBe(large);
  await act(async () => { sendKey('Enter'); });
  expect(edit).toHaveBeenCalledExactlyOnceWith({ subStyle: { size: 'large', background: 'solid' } });
  expect(large.getAttribute('aria-pressed')).toBe('true');
  expect(document.activeElement).toBe(large);
  expect(serverTool).not.toHaveBeenCalled();
  expect(invoke).toHaveBeenCalledWith('player_set', { name: 'sub-font-size', value: '58' });
  expect(invoke).toHaveBeenCalledWith('player_set', { name: 'sub-font', value: 'Local Sans' });
  expect(useLibraryStore.getState().settings.subtitle_style.size).toBe('small');
});

it('requires a matching server reply, keeps the original choice on failure and never edits a local profile', async () => {
  useLibraryStore.setState({ playerSession: { ...session, target: desktopTarget(movie) } });
  const value = { size: 'medium', background: 'translucent' };
  vi.mocked(serverTool).mockResolvedValueOnce({ ...value, size: 'not-allowed' })
    .mockResolvedValueOnce({ ...value, customFont: 'Never use this', source: '/private' });
  render(<Controls />);
  expect(button('Medium subtitles').getAttribute('aria-pressed')).toBe('true');
  const dim = button('Dim subtitle window');
  dim.focus();
  await act(async () => { sendKey('Enter'); });
  expect(button('Shadow subtitle window').getAttribute('aria-pressed')).toBe('true');
  expect(invoke).not.toHaveBeenCalledWith('player_set', expect.anything());
  await act(async () => { sendKey('Enter'); });
  expect(serverTool).toHaveBeenCalledWith(movie, 'subStyle', value);
  expect(edit).not.toHaveBeenCalled();
  expect(dim.getAttribute('aria-pressed')).toBe('true');
  expect(document.activeElement).toBe(dim);
  expect(serverVideo(useLibraryStore.getState().playerSession)?.subStyle).toEqual(value);
  expect(invoke).toHaveBeenCalledWith('player_set', { name: 'sub-font', value: 'Local Sans' });
});
