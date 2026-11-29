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
