import { useLibraryStore } from '../store/useLibraryStore';
import { useMusicPlayer } from '../music/player';
import { useMusicScan } from './music';
import { useMusicDownloads, isActive } from './musicDownloads';
import { busyImport, usePlaylistImports } from './playlistImport';
import { maintenanceRunning } from './maintenance';
import { automationRunning } from './automation';
import { currentOptimization } from './companions';
import { useLiveStore } from './live';
import { isActiveDownload } from './torrents';

export async function updateBlocker(automatic: boolean): Promise<string> {
  const games = __GAMES__ ? (await import('../games/jobs')).useGamesStore.getState() : null;
  const lib = useLibraryStore.getState();
  if (!lib.ready) return 'Waiting for the library';
  if (lib.scan.running || useMusicScan.getState().running || useLiveStore.getState().checking
    || maintenanceRunning() || automationRunning() || currentOptimization()) return 'A library task is running';
  if (lib.savingStreams.size || lib.torrents.some(t => isActiveDownload(t) || t.deletingFiles)
      || Object.values(useMusicDownloads.getState().jobs).some(isActive)
      || Object.values(usePlaylistImports.getState().imports).some(busyImport)) return 'A download or import is running';
  if (games && (Object.keys(games.jobs).length || Object.values(games.running).some(Boolean))) return 'A game or installer is active';
  if (lib.cast) return 'Casting is active';
  if (automatic) {
    const music = useMusicPlayer.getState();
    if (lib.playerSession || lib.playback.active || music.playing || music.loading) return 'Playback is active';
    if (lib.analysis.running || lib.overlay === 'rename') return 'The library is being updated';
    if (lib.onboardingOpen || lib.pinRequest || lib.confirmRequest || lib.addTorrentModal || lib.settingsOpen
      || document.querySelector('dialog[open], [aria-busy="true"]')) return 'Waiting for an open dialog';
  }
  return '';
}
