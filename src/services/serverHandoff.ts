import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { create } from 'zustand';
import type { CastDevice, CastState } from '../types/media';
import { useLibraryStore } from '../store/useLibraryStore';
import { closeBuiltin, playerCommand, playerSet, reserveVlcLaunch } from './player';
import { serverTool } from './serverTools';
import { nativeReply, serverSubtitleDelay, serverVideo, type ServerVideo } from './serverVideo';
import { useDesktopParty } from './watchpartyDesktop';

export const partyHandoffMessage = 'Leave Watch Together before switching players.';

type Phase = 'connecting' | 'playing' | 'paused' | 'buffering' | 'stopping';
interface View {
  request: string;
  name: string;
  kind: CastDevice['kind'] | 'vlc';
  phase: Phase;
  time: number;
  duration: number;
  converting: boolean;
}
interface Grant { mode: 'direct' | 'hls'; mime?: string }
interface Session {
  movie: ServerVideo;
  view: View;
  device?: CastDevice;
  controller: AbortController;
  unlisten: UnlistenFn[];
  paused: boolean;
  subDelay: number;
  id?: number;
  grant?: Grant;
  started: boolean;
  exited?: boolean;
  timer?: number;
  stopping?: Promise<void>;
}
type CastEvent = { cast_id: number; state: CastState['state']; time: number };
type VlcEvent = { launch_id: number; media_id: number; length: number };
type Action = 'seek' | 'pause' | 'resume';
type Destination = 'close' | 'play' | 'pause' | 'restore';

export const useServerHandoff = create<{ current: View | null }>(() => ({ current: null }));
let active: Session | undefined;
// Distinct from the local-library cast IDs, including late events from replaced sessions.
let castId = 0x40000000;

export function isHandedOff(movie?: ServerVideo | null) {
  return !!active && (!movie || movie.request === active.movie.request);
}

function current(s: Session) {
  return active === s && !s.controller.signal.aborted &&
    serverVideo(useLibraryStore.getState().playerSession)?.request === s.movie.request;
}

function position(s: Session, time: number) {
  return Number.isFinite(time) ? Math.min(s.view.duration, Math.max(0, time)) : s.view.time;
}

// The hosted viewer owns profile progress and watch history. Send it only
// playback facts, never the TV address, loopback URL or VLC settings.
function update(s: Session, phase: Phase, time = s.view.time, eof = false) {
  s.view = { ...s.view, phase, time: position(s, time), converting: s.grant?.mode === 'hls' };
  useServerHandoff.setState({ current: s.view });
  return nativeReply(s.movie, 'state', {
    time: s.view.time, duration: s.view.duration, speed: 1, handoff: true, eof,
    paused: phase !== 'playing', buffering: phase === 'connecting' || phase === 'buffering', seeking: false,
  });
}

async function observe<T>(s: Session, event: string, handle: (value: T) => void) {
  const stop = await listen<T>(event, ({ payload }) => {
    if (current(s)) handle(payload);
  });
  if (current(s)) s.unlisten.push(stop);
  else stop();
}

function failed(s: Session) {
  if (!current(s)) return;
  const message = s.device ? 'Couldn’t play on this TV. Check the connection and try again.'
    : 'Couldn’t play in VLC. Check that VLC is installed and try again.';
  useLibraryStore.getState().toast(message, 'error');
  void finish(s, s.started ? 'pause' : 'restore');
}

async function begin(movie: ServerVideo, device?: CastDevice) {
  const { playerSession, playerState: state, playerPrompt, profileGate } = useLibraryStore.getState();
  const video = serverVideo(playerSession);
  if (active || !video || video.request !== movie.request || video.changing || playerPrompt || profileGate ||
      !state?.loaded || state.eof || state.rendered === false || !(state.duration > 0) ||
      !Number.isFinite(state.duration) || !Number.isFinite(state.time) || (device && !video.tools)) return;
  const party = useDesktopParty.getState();
  if (party.state || party.busy) {
    useLibraryStore.getState().toast(partyHandoffMessage, 'info');
    return;
  }
  const s: Session = {
    movie: video, device, started: false, controller: new AbortController(), unlisten: [], paused: state.paused,
    subDelay: serverSubtitleDelay(video, state),
    view: { request: video.request, name: device?.name ?? 'VLC', kind: device?.kind ?? 'vlc', phase: 'connecting',
      time: state.time, duration: state.duration, converting: false },
  };
  active = s;
  try {
    await invoke('player_set', { name: 'pause', value: 'yes' });
    if (!current(s)) return;
    void update(s, 'connecting');
    if (device) {
      await observe<CastEvent>(s, 'cast-status', (event) => castStatus(s, event));
      await prepareCast(s, false);
    } else await launchVlc(s);
  } catch {
    failed(s);
  }
}

export function startServerCast(movie: ServerVideo, device: CastDevice) {
  return begin(movie, device);
}

export function openServerVlc(movie: ServerVideo) {
  return begin(movie);
}

async function launchVlc(s: Session) {
  await Promise.all([
    observe<VlcEvent & { time: number; paused: boolean }>(s, 'vlc-progress', (p) => {
      if (p.media_id !== -2 || p.launch_id !== s.id || !(p.length > 0)) return;
      clearTimeout(s.timer);
      s.started = true;
      void update(s, p.paused ? 'paused' : 'playing', p.time);
    }),
    observe<VlcEvent & { final_time: number }>(s, 'vlc-exited', (p) => {
      if (p.media_id !== -2 || p.launch_id !== s.id) return;
      s.exited = true;
      if (!s.started || !(p.length > 0)) return failed(s);
      const ended = p.final_time >= p.length - Math.min(4, p.length * 0.1);
      void finish(s, ended ? 'close' : 'pause', ended, p.final_time);
      if (ended) void closeBuiltin();
    }),
  ]);
  if (!current(s)) return;
  s.id = reserveVlcLaunch();
  s.timer = window.setTimeout(() => failed(s), 30000);
  await invoke('launch_server_vlc', {
    request: s.movie.request, launchId: s.id, startTime: Math.floor(s.view.time),
    vlcPath: useLibraryStore.getState().settings.vlc_executable_path || null,
    tracks: {
      sid: s.movie.sid, aid: s.movie.aid, delay: s.subDelay,
      embedded: useLibraryStore.getState().playerTracks.filter(t => t.type === 'sub' && !t.external && !t['external-filename']).length,
    },
  });
}

async function prepareCast(s: Session, compatible: boolean) {
  if (!current(s)) return;
  const result = await serverTool<Grant>(s.movie, 'cast', { compatible, subDelay: s.subDelay }, s.controller.signal);
  if (!current(s)) return;
  if ((result.mode !== 'direct' && result.mode !== 'hls') || (compatible && result.mode !== 'hls'))
    throw Error('No compatible TV stream.');
  s.grant = result;
  await launchCast(s, s.view.time);
}

async function launchCast(s: Session, time: number) {
  if (!current(s) || !s.device || !s.grant) return;
  const id = ++castId;
  s.id = id;
  void update(s, 'connecting', time);
  try {
    await invoke('cast_server_video', {
      request: s.movie.request, castId: id, deviceId: s.device.id,
      media: { title: s.movie.title, subtitle: s.movie.subtitle || null,
        duration: s.view.duration, start: time, mime: s.grant.mime ?? null },
    });
  } catch {
    if (s.id === id) failed(s);
  }
}

function castStatus(s: Session, p: CastEvent) {
  if (p.cast_id !== s.id) return;
  switch (p.state) {
    case 'error':
      if (s.grant?.mode === 'direct' && !s.started) {
        // Release the first server stream before requesting a converted one.
        s.id = undefined;
        s.grant = undefined;
        void update(s, 'connecting');
        useLibraryStore.getState().toast('Trying a converted stream for this TV…', 'info');
        void invoke('cast_control', { action: 'stop', castId: p.cast_id }).catch(() => {});
        void serverTool(s.movie, 'castStop', {}, s.controller.signal)
          .then(() => prepareCast(s, true)).catch(() => failed(s));
      } else failed(s);
      return;
    case 'ended':
      void finish(s, 'close', true);
      void closeBuiltin();
      return;
    case 'idle':
      void finish(s, 'pause', false, s.started ? p.time : s.view.time);
      return;
    case 'playing':
    case 'paused':
      s.started = true;
      void update(s, p.state, p.time);
      return;
    case 'connecting':
    case 'buffering':
      void update(s, p.state);
  }
}

/** Only an already running handoff can receive a seek or transport command.
 * Opening a TV or launching VLC always comes from the native player's UI. */
export function handoffControl(movie: ServerVideo, action: Action, value?: number) {
  const s = active;
  if (!s || s.movie.request !== movie.request) return false;
  if (!current(s) || !s.started || s.id == null || s.view.phase === 'connecting' ||
      (action === 'seek' && !Number.isFinite(value))) return true;
  const id = s.id;
  const command = action === 'resume' ? 'play' : action;
  const seconds = action === 'seek' ? Math.min(position(s, value!), Math.max(0, s.view.duration - 1)) : undefined;
  const error = () => {
    if (current(s) && s.id === id) useLibraryStore.getState().toast('Couldn’t control playback. Try again.', 'error');
  };
  if (!s.device) {
    void invoke<[number, boolean]>('control_vlc', {
      action: command, launchId: id, seconds: seconds == null ? null : Math.round(seconds),
    }).then(([time, paused]) => {
      if (current(s)) void update(s, paused ? 'paused' : 'playing', time);
    }).catch(error);
  } else if (seconds != null && s.device.kind === 'dlna' && s.grant?.mode === 'hls') {
    // This TV receives a continuous MPEG-TS stream. Restart its local relay
    // at the requested segment, retaining the same server grant.
    void launchCast(s, seconds);
  } else {
    void invoke('cast_control', { action: command, castId: id, value: seconds ?? null }).catch(error);
  }
  return true;
}

function finish(s: Session, destination: Destination, eof = false, time = s.view.time) {
  if (s.stopping) return s.stopping;
  s.controller.abort();
  clearTimeout(s.timer);
  s.unlisten.forEach(stop => stop());
  s.stopping = (async () => {
    if (s.device) {
      if (s.id != null) await invoke('cast_control', { action: 'stop', castId: s.id }).catch(() => {});
      // A closing viewer also releases its grants. Never stall a close on a
      // slow network or a viewer that already left the player.
      void serverTool(s.movie, 'castStop').catch(() => {});
    } else if (s.id != null) {
      if (s.started && !s.exited) {
        const last = await invoke<[number, boolean]>('control_vlc', { action: 'position', launchId: s.id }).catch(() => null);
        if (last) time = last[0];
      }
      await invoke('stop_vlc', { through: s.id }).catch(() => {});
    }
    await update(s, 'stopping', eof ? s.view.duration : time, eof);
    const sameMovie = () => serverVideo(useLibraryStore.getState().playerSession)?.request === s.movie.request;
    if (destination !== 'close' && sameMovie()) {
      if (s.started) await playerCommand('seek', s.view.time.toFixed(2), 'absolute+exact');
      if (sameMovie() && (destination === 'play' || (destination === 'restore' && !s.paused)))
        await playerSet('pause', 'no');
    }
  })().finally(() => {
    if (active !== s) return;
    active = undefined;
    useServerHandoff.setState({ current: null });
  });
  return s.stopping;
}

export async function returnToPlayer(movie: ServerVideo, play = true) {
  if (active?.movie.request === movie.request) await finish(active, play ? 'play' : 'pause');
}

/** Called even after the player's store entry was cleared by a close. */
export async function endHandoff(movie: ServerVideo) {
  if (active?.movie.request === movie.request) await finish(active, 'close');
}
