import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';

const built = vi.hoisted(() => ({ tmdb_api_key: '', opensubtitles_api_key: '' }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => undefined), convertFileSrc: (s: string) => s }));
vi.mock('@tauri-apps/api/event', () => ({ listen: async () => () => {} }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ open: vi.fn() }));
vi.mock('@tauri-apps/plugin-shell', () => ({ open: vi.fn() }));
vi.mock('../src/services/builtInKeys', async (load) => ({ ...(await load<object>()), BUILT_IN: built }));
vi.mock('../src/services/tmdb', async (load) => ({ ...(await load<object>()), validateApiKey: vi.fn(async () => true) }));
vi.mock('../src/services/scanner', () => ({ runScan: vi.fn() }));

import OnboardingModal, { setupSteps } from '../src/components/modals/OnboardingModal';
import { useLibraryStore } from '../src/store/useLibraryStore';

const updateSettings = vi.fn(async () => {});

beforeEach(() => {
  built.tmdb_api_key = '';
  updateSettings.mockClear();
  useLibraryStore.setState(useLibraryStore.getInitialState(), true);
  useLibraryStore.setState((s) => ({
    settings: { ...s.settings, media_directories: ['C:/Movies'], music_directories: [], tmdb_api_key: '' },
    updateSettings,
  }));
});
afterEach(cleanup);

it('asks for a TMDB key only when video folders have no key to run with', () => {
  expect(setupSteps(true, '')).toEqual(['welcome', 'folders', 'tmdb']);
  expect(setupSteps(true, 'built-in')).toEqual(['welcome', 'folders']);
  // Music needs no key.
  expect(setupSteps(false, '')).toEqual(['welcome', 'folders']);
});

it('a build without the built-in key asks for one after the folders and saves it', async () => {
  render(<OnboardingModal />);
  fireEvent.click(screen.getByText('Get Started'));
  expect(screen.queryByText('Build My Library')).toBeNull();
  fireEvent.click(screen.getByText('Next'));
  const next = screen.getByText('Build My Library') as HTMLButtonElement;
  expect(next.disabled).toBe(true);
  // The folders step slides out first.
  fireEvent.change(await screen.findByPlaceholderText(/TMDB API key/), { target: { value: ' my-key ' } });
  await act(async () => fireEvent.click(screen.getByText('Verify')));
  expect(next.disabled).toBe(false);
  await act(async () => fireEvent.click(next));
  expect(updateSettings).toHaveBeenCalledWith(expect.objectContaining({ media_directories: ['C:/Movies'], tmdb_api_key: 'my-key' }));
});

it('a build with the built-in key stays keyless', async () => {
  built.tmdb_api_key = 'built-in';
  render(<OnboardingModal />);
  fireEvent.click(screen.getByText('Get Started'));
  expect(screen.queryByPlaceholderText(/TMDB API key/)).toBeNull();
  await act(async () => fireEvent.click(screen.getByText('Build My Library')));
  expect(updateSettings).toHaveBeenCalledWith({ media_directories: ['C:/Movies'], music_directories: [] });
});


it('pairs from setup using the on-screen address keys, without adding a local folder', async () => {
  const { invoke } = await import('@tauri-apps/api/core');
  const { forgetServer, openSavedServer, savedServer } = await import('../src/services/serverClient');
  forgetServer();
  vi.mocked(invoke).mockClear();
  render(<OnboardingModal/>);
  fireEvent.click(screen.getByText('Connect to a server'));
  const setup = screen.getByRole('dialog', { name: 'Connect to a server' });
  const keys = screen.getByRole('button', { name: 'On-screen keyboard' });
  keys.focus();
  fireEvent.click(keys);
  // The setup panel clips fixed descendants to its scroll area.
  const keyboard = screen.getByRole('dialog', { name: 'Server address' });
  expect(setup.contains(keyboard)).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: '1' }));
  fireEvent.keyDown(keyboard, { key: 'Escape' });
  expect(screen.queryByRole('dialog', { name: 'Server address' })).toBeNull();
  expect(document.activeElement).toBe(keys);
  fireEvent.click(screen.getByRole('button',{name:'On-screen keyboard'}));
  for (const key of 'tv.local') fireEvent.click(screen.getByRole('button',{name:key}));
  fireEvent.click(screen.getByRole('button',{name:'Done'}));
  expect((screen.getByRole('textbox',{name:'Server address'}) as HTMLInputElement).value).toBe('tv.local');
  fireEvent.click(screen.getByRole('switch',{name:'Connect on startup'}));
  vi.mocked(invoke).mockRejectedValueOnce('Server unavailable');
  await act(async () => fireEvent.click(screen.getByText('Connect')));
  expect(screen.getByRole('alert').textContent).toMatch(/unavailable/);
  expect(savedServer()).toEqual({address:'',launch:false});
  vi.mocked(invoke).mockResolvedValueOnce('http://tv.local:8732');
  await act(async () => fireEvent.click(screen.getByText('Connect')));
  expect(invoke).toHaveBeenCalledWith('connect_server',{address:'tv.local'});
  expect(savedServer()).toEqual({address:'http://tv.local:8732',launch:true});
  vi.mocked(invoke).mockClear();
  await openSavedServer(true);
  await openSavedServer(true);
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(invoke).toHaveBeenCalledWith('connect_server',{address:'http://tv.local:8732',startup:true});
  fireEvent.click(screen.getByText('Forget address'));
  expect(savedServer()).toEqual({address:'',launch:false});
  fireEvent.click(screen.getByText('Back to setup'));
  expect(screen.getByText('Get Started')).toBeTruthy();
  expect(updateSettings).not.toHaveBeenCalled();
});
