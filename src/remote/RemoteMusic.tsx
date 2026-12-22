import { httpMusicApi } from '../music/api';
import { resetMusicLibrary } from '../music/actions';
import { openTab, useMusicNav } from '../music/nav';
import FullPlayer, { useWide } from '../music/components/FullPlayer';
import MiniBar from '../music/components/MiniBar';
import MusicLibrary from '../music/components/MusicLibrary';
import MusicOverlays, { cancelMusicPrompt } from '../music/components/Overlays';
import { closeTrackPointMenu } from '../music/components/TrackMenu';
import { initMusicPlayer, stopMusic, useMusicPlayer } from '../music/player';
import { api } from './api';

type ArtOverride = (art: string | null | undefined) => string | null;

let profile: { id: number; key?: string } | null = null;

/** Changes the Music owner before mounting the next profile's screens. */
export function selectRemoteMusic(who: { id: number; key?: string } | null) {
  if (profile?.id === who?.id && profile?.key === who?.key) return;
  stopMusic();
  useMusicPlayer.setState({ api: null, panel: null, error: null });
  resetMusicLibrary();
  cancelMusicPrompt();
  closeTrackPointMenu();
  openTab('listen');
  useMusicNav.setState({ toast: null });
  profile = who;
  if (!who) return;
  const client = httpMusicApi(api, who);
  const preview = (window as { __TF_MUSIC_ART__?: ArtOverride }).__TF_MUSIC_ART__;
  if (preview) client.artUrl = preview;
  initMusicPlayer(client, { mediaSession: true });
}

/** Mini bar, full-screen player and music dialogs (kept on every tab so music keeps playing). */
export function RemoteMusicPlayer({ lifted, onBrowse }: { lifted: boolean; onBrowse: () => void }) {
  return (
    <>
      {/* Under the browser app's sheets and full-screen pages (z-50), over its now-playing bar. */}
      <MiniBar compact={!useWide()} className={`!z-[45] ${lifted ? '!bottom-[4.75rem]' : ''}`} />
      <FullPlayer onBrowse={onBrowse} />
      <MusicOverlays />
    </>
  );
}

export function RemoteMusicSection({ standalone }: { standalone?: boolean }) {
  const hint = standalone
    ? 'Put your songs in the server’s media folder, then rescan the library.'
    : 'Add a music folder in TruongFlix on your computer (Settings › Library), then scan.';
  return <MusicLibrary browser variant={useWide() ? 'desktop' : 'phone'} emptyHint={hint} />;
}
