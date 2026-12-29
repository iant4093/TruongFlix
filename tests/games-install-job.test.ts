import { beforeEach, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { installGame, useGamesStore } from '../src/games/jobs';
import * as library from '../src/games/library';
import type { InstallerInfo, LibraryGame } from '../src/games/types';
import * as db from '../src/services/db';
import { useLibraryStore } from '../src/store/useLibraryStore';
import { torrentItem } from './fixtures';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('../src/services/db');
vi.mock('../src/games/library');

const info: InstallerInfo = {
  setupExe: 'D:\\Downloads\\Game\\setup.exe', appName: 'Game', defaultDirName: 'Game', extraDiskSpace: 0,
  languages: [], types: [], components: [], tasks: [], runEntries: [], icons: [], messages: [],
};
const transfer = torrentItem({ purpose: 'game', state: 'seeding', finished: true });
const game = { id: 1, title: 'Game', installerDir: 'D:\\Downloads\\Game', infoHash: transfer.infoHash, status: 'downloaded' } as LibraryGame;

beforeEach(() => {
  useLibraryStore.setState({ torrents: [transfer] });
  useGamesStore.setState({ games: [game], settings: { ...useGamesStore.getState().settings, installDir: 'D:\\Games' } });
  vi.mocked(library.listGames).mockResolvedValue([game]);
  vi.mocked(library.listStatSessions).mockResolvedValue([]);
  vi.mocked(db.listTorrentRecords).mockResolvedValue([]);
  vi.mocked(invoke).mockImplementation(async (cmd) => {
    if (cmd === 'games_inspect_installer') return info as never;
    if (cmd === 'torrent_list') return [] as never;
    if (cmd === 'games_install') return { ok: false, cancelled: true, notStarted: true } as never;
    return undefined as never;
  });
});

it.each(['downloaded', 'install_failed'] as const)('releases the installer before launch from %s', async (status) => {
  useGamesStore.setState({ games: [{ ...game, status }] });
  await installGame(game.id);
  expect(invoke).toHaveBeenCalledWith('torrent_action', { infoHash: game.infoHash, action: 'delete_keep_files' });
  expect(db.updateTorrentRecord).toHaveBeenCalledWith(game.infoHash, { seeding_stopped: true });
  const commands = vi.mocked(invoke).mock.calls.map(([cmd]) => cmd);
  expect(commands.filter((cmd) => ['games_pin_installer', 'torrent_action', 'games_install'].includes(cmd)))
    .toEqual(['games_pin_installer', 'torrent_action', 'games_install']);
});

it('keeps the installer and skips launch when the torrent cannot release it', async () => {
  vi.mocked(invoke).mockImplementation(async (cmd) => {
    if (cmd === 'torrent_action') throw new Error('Could not stop torrent');
    return undefined as never;
  });
  await expect(installGame(game.id, undefined, info)).rejects.toThrow('Could not stop torrent');
  expect(invoke).not.toHaveBeenCalledWith('games_install', expect.anything());
  expect(db.updateTorrentRecord).not.toHaveBeenCalled();
});

it('leaves an incomplete transfer running', async () => {
  useLibraryStore.setState({ torrents: [{ ...transfer, finished: false, state: 'downloading' }] });
  await expect(installGame(game.id)).rejects.toThrow('Wait for the game download');
  expect(invoke).not.toHaveBeenCalledWith('torrent_action', expect.anything());
  expect(invoke).not.toHaveBeenCalledWith('games_install', expect.anything());
});

it('can retry a retained installer with no live transfer', async () => {
  useLibraryStore.setState({ torrents: [] });
  await installGame(game.id);
  expect(invoke).not.toHaveBeenCalledWith('torrent_action', expect.anything());
  expect(invoke).toHaveBeenCalledWith('games_install', expect.anything());
});
