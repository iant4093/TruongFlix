import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import * as platform from '../src/lib/platform';
import { useLibraryStore } from '../src/store/useLibraryStore';
import { checkLibraryPaths } from '../src/services/libraryRoots';
import { ensureReachable, reconnectOfflineShares, refreshShares } from '../src/services/nas';
import type { ShareInfo } from '../src/types/media';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(), convertFileSrc: (p: string) => p }));
vi.mock('../src/services/watch', () => ({ startFolderWatch: vi.fn() }));
const mount = '/mnt/Cinema';
const nas: ShareInfo = { mount_point: mount, host: 'nas', kind: 'smb', url: 'smb://nas/Cinema', mac: '01:02:03:04:05:06' };
const updateSettings = vi.fn(async () => {});

beforeEach(() => {
  vi.spyOn(platform, 'IS_LINUX', 'get').mockReturnValue(true);
  useLibraryStore.setState(useLibraryStore.getInitialState(), true);
  useLibraryStore.setState(s => ({
    settings: { ...s.settings, media_directories: [mount], network_shares: { [mount]: nas } },
    updateSettings,
  }));
});
afterEach(() => { vi.restoreAllMocks(); });

it('keeps the Linux connection and wake address when only the empty mount directory remains', async () => {
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command === 'check_paths') return (args as { paths: string[] }).paths.map(() => true);
    if (command === 'share_info') return [null];
    if (command === 'connect_share') return 'ready';
  });
  await refreshShares();
  expect(updateSettings).not.toHaveBeenCalled();
  expect(await checkLibraryPaths([mount, '/local'], { [mount]: nas })).toEqual([false, true]);
  expect(await reconnectOfflineShares({ rewatch: false })).toEqual([mount]);
  expect(invoke).toHaveBeenCalledWith('connect_share', { share: nas, wake: false });
  await ensureReachable(mount + '/Film.mkv', true);
  expect(invoke).toHaveBeenCalledWith('connect_share', { share: nas, wake: true });
});

it('does not wake an already mounted share or inherit the wake address on a different server', async () => {
  vi.mocked(invoke).mockResolvedValueOnce([true]).mockResolvedValueOnce([{ ...nas, mac: null }]);
  expect(await reconnectOfflineShares()).toEqual([]);
  expect(invoke).not.toHaveBeenCalledWith('connect_share', expect.anything());
  const other = { ...nas, host: 'box', url: 'smb://box/Cinema', mac: null };
  vi.mocked(invoke).mockResolvedValueOnce([true]).mockResolvedValueOnce([other]);
  await refreshShares();
  expect(updateSettings).toHaveBeenCalledWith({ network_shares: { [mount]: other } });
});

it.each([
  ['Z:\\', 'z:/Video/Film.mp4'],
  ['Z:/', 'Z:\\Video\\Film.mp4'],
  ['\\\\nas\\Shows\\', '//NAS/shows/Season 1/Episode.mkv'],
])('retains the original share key and absolute path for %s', async (root, path) => {
  vi.spyOn(platform, 'IS_LINUX', 'get').mockReturnValue(false);
  const share = { ...nas, kind: 'windows' as const, mount_point: root, url: '\\\\nas\\Shows' };
  useLibraryStore.setState(s => ({
    settings: { ...s.settings, media_directories: [root], network_shares: { [root]: share } },
  }));
  vi.mocked(invoke).mockResolvedValueOnce([false]).mockResolvedValueOnce('ready');
  expect(await ensureReachable(path, true)).toBe(true);
  expect(invoke).toHaveBeenCalledWith('check_paths', { paths: [root] });
  expect(invoke).toHaveBeenCalledWith('connect_share', { share, wake: true });
  vi.mocked(invoke).mockResolvedValueOnce([false]).mockRejectedValueOnce(new Error('Offline'));
  expect(await ensureReachable(path, true)).toBe(false);
});

it('only wakes the closest configured share for playback', async () => {
  vi.spyOn(platform, 'IS_LINUX', 'get').mockReturnValue(false);
  const nested = 'Z:\\Library\\';
  useLibraryStore.setState(s => ({
    settings: { ...s.settings, media_directories: ['Z:\\', nested], network_shares: { 'Z:\\': nas, [nested]: nas } },
  }));
  vi.mocked(invoke).mockResolvedValueOnce([true]);
  expect(await ensureReachable('Z:\\Library\\Film.mp4', true)).toBe(true);
  expect(invoke).toHaveBeenCalledWith('check_paths', { paths: [nested] });
  expect(invoke).not.toHaveBeenCalledWith('connect_share', expect.anything());
});
