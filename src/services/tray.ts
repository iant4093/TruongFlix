import { emitTo, listen } from '@tauri-apps/api/event';
import { resize } from '../lib/tmdb';
import { useMusicPlayer } from '../music/player';
import { continueWatching, formatRemaining } from '../store/selectors';
import { useLibraryStore } from '../store/useLibraryStore';
import type { TrayFeature, TrayRequest, TrayState } from '../tray/types';
import { describeNowPlaying, handleMediaControl } from './mediasession';
import { serverVideo } from './serverVideo';
import { play } from './player';
import { isAdmin } from './profilelock';
import { pauseAllTorrents, resumeAllTorrents } from './torrents';

type Library = ReturnType<typeof useLibraryStore.getState>;
const unlocked = (s: Library) => s.ready && s.activeProfile && !s.profileGate && !s.pinRequest;
const canNavigate = (s: Library) => !s.playerSession && !s.onboardingOpen && !s.confirmRequest
  && !s.addTorrentModal?.open && !s.overlay && !s.settingsOpen && !s.downloadsOpen
  && !s.detailKey && !s.browseEntry && !useMusicPlayer.getState().full;

// Use the same Next Up choice as Home. Avoid sorting a large library on every tray refresh.
function resumeSelector() {
  // A hidden menu must not keep a previous profile's whole library in memory.
  const cache = new WeakMap<Library['items'], Pick<Library, 'episodesBySeries' | 'blockedDownloads'> & {
    entry: ReturnType<typeof continueWatching>[number] | undefined;
  }>();
  return ({ items, episodesBySeries, blockedDownloads }: Library) => {
    const last = cache.get(items);
    if (last?.episodesBySeries === episodesBySeries && last.blockedDownloads === blockedDownloads) return last.entry;
    const entry = continueWatching(items, episodesBySeries, blockedDownloads).find(e => e.target && !blockedDownloads.has(e.target.filePath));
    cache.set(items, { episodesBySeries, blockedDownloads, entry });
    return entry;
  };
}
type Resume = ReturnType<typeof resumeSelector>;

function feature(s: Library, remote: boolean, resume: Resume): TrayFeature {
  if (!unlocked(s)) return { kind: 'locked' };
  if (remote && !serverVideo(s.playerSession)) return { kind: 'remote' };
  if (s.playerPrompt || s.confirmRequest) return { kind: 'busy' };
  const playing = describeNowPlaying();
  if (playing) {
    const { track, api } = useMusicPlayer.getState();
    const kind = !s.playerSession ? 'music' : s.playerSession.target.type === 'live' ? 'live' : 'video';
    return {
      kind, title: playing.title, subtitle: playing.artist ?? '',
      image: kind === 'music' ? api?.artUrl(track?.art) ?? null : playing.cover_url,
      playing: playing.state === 'playing', next: playing.can_next,
      position: playing.position, duration: playing.duration,
    };
  }
  if (!canNavigate(s) || s.playback.active || s.cast) return { kind: 'busy' };
  const entry = resume(s);
  if (!entry) return { kind: 'library' };
  const { item, episode, progress, remainingSeconds, target } = entry;
  return {
    kind: 'resume', key: `${s.activeProfile!.id}:${target.type}:${target.id}`, title: item.title,
    subtitle: [episode ? `S${episode.season_number} E${episode.episode_number}` : item.year, formatRemaining(remainingSeconds)].filter(Boolean).join(' · '),
    image: resize(episode?.still_path ?? item.backdrop ?? item.poster, 'w500'), progress,
  };
}

export function trayState(request: TrayRequest, resume = resumeSelector()): TrayState {
  const s = useLibraryStore.getState();
  const local = unlocked(s) && !request.remote;
  const admin = local && isAdmin(s.activeProfile);
  const rates = { down: 0, up: 0 };
  if (admin) for (const t of s.torrents) {
    if (!t.inSession || t.paused || t.error) continue;
    rates.down += t.downloadSpeedBps;
    rates.up += t.uploadSpeedBps;
  }
  return {
    feature: feature(s, request.remote, resume), rates, activity: admin ? request.activity : null,
    canNavigate: !!local && canNavigate(s),
    canDownload: !!local && canNavigate(s) && s.activeProfile?.maturity === 'all',
  };
}

/** Always re-evaluate the profile and current player, even if a click races a profile switch. */
export async function runTrayAction(request: TrayRequest, resume = resumeSelector()) {
  const { action, key, remote } = request;
  const s = useLibraryStore.getState();
  if (!unlocked(s) || (remote && !serverVideo(s.playerSession))) return;
  if (action === 'pauseTorrents' || action === 'resumeTorrents') {
    if (remote || !isAdmin(s.activeProfile)) return;
    return action === 'pauseTorrents' ? pauseAllTorrents() : resumeAllTorrents();
  }
  const card = feature(s, remote, resume);
  if (card.kind === 'video' || card.kind === 'live' || card.kind === 'music') {
    if (action === 'toggle' || action === 'previous' || (action === 'next' && card.next)) return handleMediaControl(action, 0);
    if (card.kind === 'video' && (action === 'back' || action === 'forward')) return handleMediaControl('seek_by', action === 'back' ? -10 : 10);
  }
  if (remote || !canNavigate(s)) return;
  if (action === 'downloads' && s.activeProfile?.maturity === 'all') return s.setDownloadsOpen(true);
  if (action === 'devices' && isAdmin(s.activeProfile)) return s.setSettingsOpen(true, 'devices');
  if (card.kind === 'library' && (action === 'movies' || action === 'tv' || action === 'music')) {
    s.setView(action);
  }
  if (action === 'continueWatching' && card.kind === 'resume' && card.key === key) {
    const entry = resume(s);
    if (entry) await play(entry.target);
  }
}

export function listenForTray() {
  const resume = resumeSelector();
  let disposed = false;
  const subscription = listen<TrayRequest>('tray-command', async ({ payload }) => {
    if (disposed) return;
    let error: string | undefined;
    if (payload.action !== 'refresh') {
      try { await runTrayAction(payload, resume); }
      catch { error = 'Couldn’t complete that action. Open TruongFlix to try again.'; }
    }
    if (!disposed) {
      await emitTo('tray-popover', 'tray-state', { ...trayState(payload, resume), error }).catch(() => {});
    }
  });
  return () => { disposed = true; void subscription.then(unlisten => unlisten()).catch(() => {}); };
}
