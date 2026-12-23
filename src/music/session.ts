import { resetMusicLibrary } from './actions';
import { cancelMusicPrompt } from './components/Overlays';
import { closeTrackPointMenu } from './components/TrackMenu';
import { openTab, useMusicNav } from './nav';
import { stopMusic, useMusicPlayer } from './player';

/** Leave no songs, menus or playlist prompt from the previous profile.
 * Stop first so any final listening time still reaches the original host. */
export function resetMusicSession() {
  stopMusic();
  useMusicPlayer.setState({ panel: null, error: null });
  const wasOpen = resetMusicLibrary();
  cancelMusicPrompt();
  closeTrackPointMenu();
  openTab('listen');
  useMusicNav.setState({ toast: null });
  return wasOpen;
}
