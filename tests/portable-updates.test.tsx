import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { open } from '@tauri-apps/plugin-shell';
import * as platform from '../src/lib/platform';
import { availableUpdate, checkForUpdate, installUpdate } from '../src/services/updates';
import AboutPage from '../src/components/settings/AboutPage';

vi.mock('@tauri-apps/api/app', () => ({ getVersion: async () => '4.0.6' }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/event', () => ({ listen: async () => () => {} }));
vi.mock('@tauri-apps/plugin-shell', () => ({ open: vi.fn(async () => {}) }));
vi.mock('../src/services/player', () => ({ engineStatus: async () => null }));
vi.mock('../src/components/settings/BackupSettings', () => ({ default: () => null }));
vi.mock('../src/store/useLibraryStore', () => {
  const state = { settings: { updates_auto_check: true }, updateSettings: async () => {} };
  return { useLibraryStore: Object.assign((selector: (s: typeof state) => unknown) => selector(state), { getState: () => state }) };
});

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it.each([
  'TruongFlix-Windows-Portable-x64.zip',
  'TruongFlix-Linux-x64.AppImage',
  'TruongFlix-Linux-arm64.AppImage',
  null,
])('keeps the update button and automatic installer in sync with the package (%s)', async portableAsset => {
  vi.spyOn(platform, 'IS_PORTABLE', 'get').mockReturnValue(!!portableAsset);
  vi.mocked(invoke).mockImplementation(async command => {
    if (command === 'check_update_feed') return { version: '4.0.7', portableAsset };
    if (command === 'get_auto_update') return { enabled: false, state: 'off' };
  });
  await checkForUpdate();
  await act(async () => { render(<AboutPage />); });
  const toggle = screen.getByRole('switch', { name: 'Install updates automatically' });
  expect(toggle.hasAttribute('disabled')).toBe(!!portableAsset);
  expect(screen.getByRole('switch', { name: 'Check automatically' }).hasAttribute('disabled')).toBe(false);
  const button = screen.getByRole('button', { name: portableAsset ? 'Download portable update' : 'Download & Restart' });
  await act(async () => { fireEvent.click(button); });
  if (portableAsset) {
    expect(open).toHaveBeenCalledWith('https://github.com/iant4093/TruongFlix/releases/download/v4.0.7/' + portableAsset);
    expect(vi.mocked(invoke).mock.calls.map(([command]) => command)).not.toContain('install_native_update');
    expect(button.hasAttribute('disabled')).toBe(false);
  } else {
    expect(open).not.toHaveBeenCalled();
    expect(invoke).toHaveBeenCalledWith('install_native_update', { version: '4.0.7' });
  }
});

it('offers Check now again when an update is replaced and installs only the newly confirmed version', async () => {
  let version = '4.0.7';
  vi.mocked(invoke).mockImplementation(async command => {
    if (command === 'check_update_feed') return { version };
    if (command === 'install_native_update' && version === '4.0.7') throw 'release_changed';
  });
  await checkForUpdate();
  await act(async () => { render(<AboutPage />); });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Download & Restart' })); });
  expect(availableUpdate()).toBeNull();
  expect(screen.queryByText(/4.0.7 is available/)).toBeNull();
  version = '4.0.8';
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Check now' })); });
  expect(screen.getByText(/4.0.8 is available/)).toBeTruthy();
  expect(invoke).not.toHaveBeenCalledWith('install_native_update', { version });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Download & Restart' })); });
  expect(invoke).toHaveBeenCalledWith('install_native_update', { version });
});

it('keeps the offer when busy, and preserves a newer offer during an older failed install', async () => {
  let version = '4.0.7';
  vi.mocked(invoke).mockImplementation(async command => {
    if (command === 'check_update_feed') return { version };
    if (command === 'install_native_update') {
      if (version === '4.0.7') throw 'busy: Playing music';
      await checkForUpdate();
      throw new Error('release_changed');
    }
  });
  await checkForUpdate();
  await expect(installUpdate(vi.fn())).rejects.toMatch(/Playing music/);
  expect(availableUpdate()?.version).toEqual(version);
  version = '4.0.8';
  await expect(installUpdate(vi.fn())).rejects.toThrow(/release changed/);
  expect(availableUpdate()?.version).toEqual(version);
});
