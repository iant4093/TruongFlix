import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { useLibraryStore } from '../store/useLibraryStore';
import { closeBuiltin, noteUserActivity, playBuiltin, playerCommand, playerSet, retuneLive, seekLive } from './player';
import { handoffControl, isHandedOff, useServerHandoff } from './serverHandoff';
import { serverVideo } from './serverVideo';
import { resize } from './tmdb';
import { musicCoverForSystem } from './music';
import * as music from '../music/player';

const useMusicPlayer = music.useMusicPlayer;

/** Media keys while music (not a video) is playing. */
function musicControl(action: string, value: number) {
  const { time, duration } = useMusicPlayer.getState();
  switch (action) {
    case 'play':
      return music.resume();
    case 'pause':
      return music.pause();
    case 'toggle':
      return music.toggle();
    case 'next':
      return music.next();
    case 'previous':
      return music.previous();
    case 'seek_by':
      return music.seek(time + value);
    case 'set_position':
      return music.seek(Math.max(0, Math.min(value, duration)));
    case 'stop':
      return music.pause();
  }
}

interface SessionUpdate {
  title: string;
  artist: string | null;
  album: string | null;
  duration: number;
  position: number;
  state: 'playing' | 'paused';
  rate: number;
  cover_url: string | null;
  can_next: boolean;
}

let last: (SessionUpdate & { sentAt: number }) | null = null;
let active = false;

/** What the system media controls should show for the current playback, or null. */
function describeMusic(): SessionUpdate | null {
  const { track, playing, time, duration, queue } = useMusicPlayer.getState();
  if (!track) return null;
  return {
    title: track.title,
    artist: track.artist,
    album: track.album,
    duration: duration || track.duration,
    position: time,
    state: playing ? 'playing' : 'paused',
    rate: 1,
    cover_url: musicCoverForSystem(track.art),
    can_next: queue.index + 1 < queue.items.length || queue.repeat !== 'off',
  };
}

export function describeNowPlaying(): SessionUpdate | null {
  const { playerSession: session, playerState: state, allItems, episodes } = useLibraryStore.getState();
  if (!session) return describeMusic();
  if (!state?.loaded) return null;
  if (session.target.type === 'live') return { title: session.title, artist: session.subtitle || 'Live TV', album: 'TruongFlix Live TV', duration: 0, position: 0, state: state.paused ? 'paused' : 'playing', rate: 1, cover_url: null, can_next: true };
  const movie = session.target.serverVideo;
  if (movie) {
    const handoff = useServerHandoff.getState().current;
    const device = handoff?.request === movie.request ? handoff : null;
    return {
      title: movie.title, artist: movie.subtitle || 'TruongFlix', album: null, cover_url: null,
      duration: device?.duration ?? state.duration,
      position: device?.time ?? state.time,
      state: (device ? device.phase === 'playing' : !state.paused && !state.eof) ? 'playing' : 'paused',
      rate: device ? 1 : state.speed || 1,
      can_next: !!session.next,
    };
  }
  const item = allItems.find((i) => i.key === session.itemKey);
  const ep = session.target.type === 'episode' ? episodes.find((e) => e.id === session.target.id) : undefined;
  const cover = resize(ep?.still_path ?? item?.backdrop ?? item?.poster ?? null, 'w780');
  return {
    title: ep ? ep.title : session.title,
    artist: ep ? session.title : item?.year ? String(item.year) : 'TruongFlix',
    album: ep ? `Season ${ep.season_number} · Episode ${ep.episode_number}` : null,
    duration: state.duration,
    position: state.time,
    state: state.paused || state.eof ? 'paused' : 'playing',
    rate: state.speed || 1,
    cover_url: cover && /^https?:/.test(cover) ? cover : null,
    can_next: !!session.next,
  };
}

/** Only pushes when something the system can't extrapolate changes (track, pause, speed, seek). */
function sync() {
  const next = describeNowPlaying();
  if (!next) {
    if (active) {
      active = false;
      last = null;
      void invoke('media_session_clear').catch(() => {});
    }
    return;
  }
  const now = Date.now();
  if (last) {
    const expected = last.state === 'playing' ? last.position + ((now - last.sentAt) / 1000) * last.rate : last.position;
    const same =
      last.title === next.title &&
      last.artist === next.artist &&
      last.state === next.state &&
      last.rate === next.rate &&
      last.can_next === next.can_next &&
      last.cover_url === next.cover_url &&
      Math.abs(last.duration - next.duration) < 1 &&
      Math.abs(expected - next.position) < 2 &&
      now - last.sentAt < 30_000;
    if (same) return;
  }
  last = { ...next, sentAt: now };
  active = true;
  void invoke('media_session_update', { update: next }).catch((e) => console.warn('[media session]', e));
}

export async function handleMediaControl(action: string, value: number) {
  const store = useLibraryStore.getState();
  const { playerSession: session, playerState: state } = store;
  if (!session) {
    if (useMusicPlayer.getState().track) musicControl(action, value);
    return;
  }
  noteUserActivity();
  const movie = serverVideo(session);
  if (movie && isHandedOff(movie) && action !== 'stop' && action !== 'next') {
    const device = useServerHandoff.getState().current;
    if (!device || device.request !== movie.request || (store.playerPrompt && action !== 'pause')) return;
    switch (action) {
      case 'play': return handoffControl(movie, 'resume');
      case 'pause': return handoffControl(movie, 'pause');
      case 'toggle': return handoffControl(movie, device.phase === 'playing' ? 'pause' : 'resume');
      case 'previous': return handoffControl(movie, 'seek', 0);
      case 'seek_by': return handoffControl(movie, 'seek', device.time + value);
      case 'set_position': return handoffControl(movie, 'seek', value);
      default: return;
    }
  }
  switch (action) {
    case 'play':
      if (store.playerPrompt) return; // the prompt needs an answer first
      await playerSet('pause', 'no');
      break;
    case 'pause':
      await playerSet('pause', 'yes');
      break;
    case 'toggle':
      if (store.playerPrompt) return;
      await playerCommand('cycle', 'pause');
      break;
    case 'next':
      if (session.target.type === 'live') { await retuneLive(1); break; }
      if (session.next) await playBuiltin(session.next);
      break;
    case 'previous':
      if (session.target.type === 'live') { await retuneLive(-1); break; }
      await playerCommand('seek', 0, 'absolute');
      break;
    case 'seek_by':
      if (session.target.type === 'live') { await seekLive(value); break; }
      await playerCommand('seek', value, 'relative+exact');
      break;
    case 'set_position':
      if (session.target.type === 'live') break;
      if (state?.duration) await playerCommand('seek', Math.max(0, Math.min(value, state.duration - 1)).toFixed(2), 'absolute');
      break;
    case 'stop':
      await closeBuiltin();
      break;
  }
}

let started = false;

/** Media keys, headphone buttons, macOS Now Playing and the Windows media overlay. */
export async function initMediaSession() {
  if (started) return;
  started = true;
  await listen<{ action: string; value: number }>('media-control', ({ payload }) => void handleMediaControl(payload.action, payload.value));
  useServerHandoff.subscribe(sync);
  useLibraryStore.subscribe((s, prev) => {
    if (s.playerSession !== prev.playerSession || (s.playerState !== prev.playerState && !isHandedOff())) sync();
  });
  useMusicPlayer.subscribe((s, prev) => {
    if (s.track !== prev.track || s.playing !== prev.playing || s.time !== prev.time || s.queue !== prev.queue) sync();
  });
}
