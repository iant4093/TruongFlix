import { endHandoff, handoffControl, isHandedOff, partyHandoffMessage, returnToPlayer, useServerHandoff } from './serverHandoff';
import { getPlaybackDetails, rejectReplacement, updateMovie } from './serverStreams';
import { isPartySwitching, leaveParty, preparePartySwitch, useDesktopParty } from './watchpartyDesktop';
import { desktopTarget, nativePosition, nativeReply, serverSidecarId, serverSubtitleDelay, serverVideo, updateServerQueue, type ServerVideo } from './serverVideo';
import { chooseLanguage, playbackSpeeds } from '../lib/profileSync';
import { subtitleAppearance } from '../lib/subtitleAppearance';
import { currentChoices, editChoices, useProfileChoices } from '../lib/profileStore';
import {queuedStart,useVideoQueue,replaceQueue} from '../lib/videoQueue';
import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { useLibraryStore } from '../store/useLibraryStore';
import { resizeSettle } from './resizeSettle';
import { episodeTarget, followingEpisode, playTargetFor } from '../store/selectors';
import { IS_LINUX, IS_MAC, SUPPORTS_CLASSIC_SUBTITLES } from '../lib/platform';
import type {
  AudioDevice,
  BuiltinPlayerState,
  EngineStatus,
  EpisodeRow,
  MediaItem,
  PlayableType,
  PlayerSession,
  PlayerTrack,
  PlayTarget,
  Settings,
  SleepTimer,
  SubtitleStyle,
} from '../types/media';
import { getSelectedSubtitlePath, logLiveViewing, logWatchTime, queuedPosition, recordProgress } from './db';
import { cancelChecks, findLiveChannel, sameLiveFeed, useLiveStore, verifiedChannel, type ChannelMatch, type LiveFeed } from './live';
import { MULTIVIEW_MAX } from '../types/live';
import type { LiveMultiviewState, LivePlayerSession, MultiviewPane, SportsEvent } from '../types/live';
import { parseMediaInfo } from './mediainfo';
import { ensureReachable } from './nas';
import { blockedMessage, formatLeft, limitStatus } from './limits';
import { subtitlesEnabled } from './subtitles';
import { canStreamTorrent, downloadBlockingPlayback, stillDownloadingMessage, torrentForFile } from './torrents';
import { errorMessage } from '../lib/errors';
import { clampToViewport, MINI, miniFramePosition, miniVideoRect, refreshMiniViewport, useMiniLayout, type MiniVideoRect, type Point } from './miniLayout';

interface ProgressPayload {
  launch_id: number;
  media_type: PlayableType;
  media_id: number;
  time: number;
  length: number;
  paused: boolean;
}

interface ExitedPayload {
  launch_id: number;
  media_type: PlayableType;
  media_id: number;
  final_time: number;
  length: number;
}

export async function detectVlc(): Promise<string | null> {
  return invoke<string | null>('detect_vlc');
}

export async function installVlc(): Promise<string | null> {
  return invoke<string | null>('install_vlc');
}

let statusPromise: Promise<EngineStatus> | null = null;

/** Whether the built-in (mpv) engine can run on this machine. Cached for the session. */
export function engineStatus(): Promise<EngineStatus> {
  statusPromise ??= invoke<EngineStatus>('player_status').catch((e) => ({
    available: false,
    reason: String(e),
    mpv_version: null,
    ffmpeg_version: null,
    library: null,
  }));
  return statusPromise;
}

async function subtitleFor(target: PlayTarget) {
  const { settings } = useLibraryStore.getState();
  if (!subtitlesEnabled(settings)) return null;
  return getSelectedSubtitlePath(target.type, target.id).catch(() => null);
}


function mediaInfoFor(target: PlayTarget) {
  const { movies, episodes } = useLibraryStore.getState();
  const row = target.type === 'movie' ? movies.find((m) => m.id === target.id) : episodes.find((e) => e.id === target.id);
  return parseMediaInfo(row?.media_info);
}

function refuseUnfinishedDownload(target: PlayTarget): boolean {
  const store = useLibraryStore.getState();
  if (!downloadBlockingPlayback(target.filePath, store.torrents)) return false;
  store.toast(stillDownloadingMessage(target.label), 'info');
  return true;
}

/** Receiver checks also return a signal valid until the first frame is acknowledged. */
export type StartCheck = () => void | AbortSignal;

/** Plays a movie/episode in the built-in player when available, otherwise in VLC. */
export async function play(target: PlayTarget, check?: StartCheck) {
  check?.();
  if (refuseUnfinishedDownload(target)) return;
  const intent = ++playbackIntent;
  const profile = useLibraryStore.getState().activeProfile;
  if(profile?.video_access&&!describe(target).itemKey)return;
  noteUserActivity(); // a title picked by hand starts a fresh "still watching" count
  const limit = await limitStatus(profile, pendingSeconds);
  if (intent !== playbackIntent) return;
  if (limit.blocked) {
    const store = useLibraryStore.getState();
    store.toast(blockedMessage(store.activeProfile!, limit.blocked), 'error');
    return;
  }
  if (!(await ensureReachable(target.filePath)) || intent !== playbackIntent) return;
  check?.();
  const { settings, toast } = useLibraryStore.getState();
  if (settings.player_engine !== 'vlc' || target.queue?.length || target.alternate) {
    const status = await engineStatus();
    if (intent !== playbackIntent) return;
    if (status.available) {
      if (IS_MAC && !status.embedded_gpu_next && mediaInfoFor(target)?.dv_profile === 5) {
        toast('This file is Dolby Vision profile 5 — colours may look off in the built-in player on macOS.', 'info');
      }
      return playBuiltin(target, intent, check);
    }
  }
  if(target.alternate){toast('Extras and optimized copies require the built-in player.', 'error');return}
  if (target.queue?.length) toast('Continuous playback requires the built-in player. Opening the first title in VLC.', 'info');
  return playInVlc(target, intent, check);
}

// ---------------------------------------------------------------------------
// Subtitle appearance & audio filters
// ---------------------------------------------------------------------------

const SUB_SIZES: Record<SubtitleStyle['size'], number> = { small: 36, medium: 46, large: 58, xlarge: 72 };
const SUB_COLORS: Record<SubtitleStyle['color'], string> = {
  white: '#FFFFFF',
  yellow: '#FFE600',
  cyan: '#3DE1FF',
  green: '#4CFF6B',
  magenta: '#FF5CF2',
};
const SUB_FONTS: Record<SubtitleStyle['font'], string> = {
  sans: IS_MAC ? 'Helvetica Neue' : IS_LINUX ? 'sans-serif' : 'Segoe UI Semibold',
  serif: IS_LINUX ? 'serif' : 'Georgia',
  mono: IS_MAC ? 'Menlo' : IS_LINUX ? 'monospace' : 'Consolas',
};

/** mpv options for the Netflix-style subtitle settings (applies to plain-text subtitles). */
export function subtitleOptions(style: SubtitleStyle, desktop = false): [string, string][] {
  const base: [string, string][] = [
    ['sub-font-size', String(SUB_SIZES[style.size])],
    ['sub-color', SUB_COLORS[style.color]],
    ['sub-font', desktop && style.customFont ? style.customFont : SUB_FONTS[style.font]],
    ['sub-bold', style.bold ? 'yes' : 'no'],
    ['sub-italic', style.italic ? 'yes' : 'no'],
  ];
  if (desktop && SUPPORTS_CLASSIC_SUBTITLES) base.push(['blend-subtitles', style.classicOverlay ? 'no' : 'yes']);
  switch (style.background) {
    case 'none':
      return [...base, ['sub-border-style', 'outline-and-shadow'], ['sub-outline-size', '1.2'], ['sub-outline-color', '#000000'], ['sub-shadow-offset', '0']];
    case 'shadow':
      return [...base, ['sub-border-style', 'outline-and-shadow'], ['sub-outline-size', '2.5'], ['sub-outline-color', '#000000'], ['sub-back-color', '#80000000'], ['sub-shadow-offset', '1']];
    case 'translucent':
      return [...base, ['sub-border-style', 'opaque-box'], ['sub-outline-size', '6'], ['sub-outline-color', '#A0000000'], ['sub-shadow-offset', '0']];
    case 'solid':
      return [...base, ['sub-border-style', 'opaque-box'], ['sub-outline-size', '6'], ['sub-outline-color', '#FF000000'], ['sub-shadow-offset', '0']];
  }
}

/**
 * Night mode levels loudness (quiet dialogue up, explosions down). Dialogue boost lifts the centre
 * channel on surround tracks, or the speech frequencies on stereo ones.
 */
export function audioFilterChain(settings: Pick<Settings, 'audio_night' | 'audio_dialogue'>, channels: number): string {
  const chain: string[] = [];
  if (settings.audio_dialogue) {
    chain.push(
      channels >= 6
        ? '@dialogue:lavfi=[pan=stereo|FL=FC+0.30*FL+0.30*SL+0.30*BL|FR=FC+0.30*FR+0.30*SR+0.30*BR]'
        : '@dialogue:lavfi=[highpass=f=90,equalizer=f=2500:t=q:w=1.1:g=5,equalizer=f=200:t=q:w=1:g=-2]',
    );
  }
  if (settings.audio_night) chain.push('@night:lavfi=[dynaudnorm=f=200:g=15:p=0.9:m=8]');
  return chain.join(',');
}

const selectedChannels = (tracks: PlayerTrack[]) => {
  const t = tracks.find((x) => x.type === 'audio' && x.selected);
  return t?.['demux-channel-count'] ?? t?.['audio-channels'] ?? 2;
};

let appliedAf = '';

/** Re-applies audio filters when the setting or the selected audio track changes. */
export function syncAudioFilters() {
  const { settings, playerSession, playerTracks } = useLibraryStore.getState();
  if (!playerSession) return;
  const af = audioFilterChain(settings, selectedChannels(playerTracks));
  if (af === appliedAf) return;
  appliedAf = af;
  void playerSet('af', af);
}

/** The viewing profile controls size and background. Fonts and layout
 * remain device settings, including while connected to a remote library. */
function playbackSubtitleStyle(style: SubtitleStyle, movie?: ServerVideo): SubtitleStyle {
  const selected = subtitleAppearance(movie ? movie.subStyle : currentChoices().subStyle);
  return selected ? { ...style, size: selected.size, background: selected.background } : style;
}

/** Live-updates subtitle appearance while playing. */
export function syncSubtitleStyle() {
  const { settings, playerSession } = useLibraryStore.getState();
  if (!playerSession) return;
  const style = playerSession.target.type === 'live'
    ? settings.subtitle_style
    : playbackSubtitleStyle(settings.subtitle_style, playerSession.target.serverVideo);
  for (const [k, v] of subtitleOptions(style, true)) void playerSet(k, v);
}

// ---------------------------------------------------------------------------
// Audio output: device, receiver passthrough, per-device delay
// ---------------------------------------------------------------------------

/** Codecs sent untouched to an AV receiver (Dolby Digital/Plus, DTS/DTS-HD, TrueHD incl. Atmos). */
const PASSTHROUGH_CODECS = 'ac3,eac3,dts,dts-hd,truehd';
let deviceCache: AudioDevice[] | null = null;

export async function listAudioDevices(refresh = false): Promise<AudioDevice[]> {
  if (!deviceCache || refresh) deviceCache = await invoke<AudioDevice[]>('audio_devices').catch(() => deviceCache ?? []);
  return deviceCache;
}

/** The output actually in use: the chosen device, or the system default when set to "auto". */
async function resolveOutput(): Promise<{ key: string; label: string }> {
  const { settings } = useLibraryStore.getState();
  const devices = await listAudioDevices();
  if (settings.audio_device && settings.audio_device !== 'auto') {
    return { key: settings.audio_device, label: devices.find((d) => d.name === settings.audio_device)?.description ?? settings.audio_device };
  }
  const def = await invoke<AudioDevice | null>('default_audio_device').catch(() => null);
  if (!def) return { key: 'auto', label: 'System default' };
  return { key: def.name, label: def.description || devices.find((d) => d.name === def.name)?.description || 'System default' };
}

export function passthroughOptions(on: boolean): [string, string][] {
  // CoreAudio only bitstreams in exclusive mode (other apps' sounds are muted meanwhile).
  return [['audio-spdif', on ? PASSTHROUGH_CODECS : ''], ...(IS_MAC ? ([['audio-exclusive', on ? 'yes' : 'no']] as [string, string][]) : [])];
}

let outputPoll: number | null = null;

/** Applies the remembered delay for whatever device is playing; re-checks when headphones connect. */
async function syncOutput(force = false) {
  const store = useLibraryStore.getState();
  if (!store.playerSession) return;
  const out = await resolveOutput();
  if (!force && store.audioOutput?.key === out.key) return;
  store.setAudioOutput(out);
  await playerSet('audio-delay', (store.settings.audio_delays[out.key] ?? 0).toFixed(2)).catch(() => {});
}

function startOutputWatch() {
  if (outputPoll != null) window.clearInterval(outputPoll);
  outputPoll = window.setInterval(() => void syncOutput(), 4000);
}

function stopOutputWatch() {
  if (outputPoll != null) window.clearInterval(outputPoll);
  outputPoll = null;
  useLibraryStore.getState().setAudioOutput(null);
}

/** Switches speakers ("auto" = follow the system), live if something is playing. */
export async function setAudioDevice(name: string) {
  const store = useLibraryStore.getState();
  await store.updateSettings({ audio_device: name });
  if (store.playerSession) {
    await playerSet('audio-device', name).catch(() => {});
    await syncOutput(true);
  }
}

export async function setPassthrough(on: boolean) {
  const store = useLibraryStore.getState();
  await store.updateSettings({ audio_passthrough: on });
  if (store.playerSession) for (const [k, v] of passthroughOptions(on)) await playerSet(k, v).catch(() => {});
}

/** Sets the audio delay and remembers it for the current output (e.g. AirPods lag). */
export async function setAudioDelay(seconds: number) {
  const store = useLibraryStore.getState();
  const value = Math.round(seconds * 10) / 10;
  await playerSet('audio-delay', value.toFixed(1)).catch(() => {});
  const key = store.audioOutput?.key ?? (await resolveOutput()).key;
  await store.updateSettings({ audio_delays: { ...store.settings.audio_delays, [key]: value } });
}

// ---------------------------------------------------------------------------
// Watch time (Viewing Activity / Wrapped)
// ---------------------------------------------------------------------------

let tick: { type: string; id: number; time: number; wall: number } | null = null;
let pendingSeconds = 0;

/** Counts only naturally watched time: no seeks, pauses or idle stretches. */
function countWatchTime(type: PlayableType, id: number, time: number, speed = 1) {
  const now = Date.now();
  if (tick && tick.type === type && tick.id === id) {
    // Resume points use video time. Daily limits and viewing history use time spent watching.
    const elapsed = (time - tick.time) / (speed > 0 ? speed : 1);
    const wall = (now - tick.wall) / 1000;
    if (elapsed > 0 && elapsed <= wall + 2 && elapsed < 60) pendingSeconds += elapsed;
  } else {
    void flushWatchTime();
  }
  tick = { type, id, time, wall: now };
}

/**
 * The profile that started what's playing. VLC and the mini-player leave the app usable, so the
 * profile can be switched mid-film: progress, history and screen time stay with the one watching
 * (they used to go to whichever profile was switched to: an adult film in the kids' history).
 */
let playingFor: number | undefined;
let vlcSession: { intent: number; profileId?: number } | null = null;
let pendingVlc: number | null = null;

const positions = new WeakMap<object, { time: number; at: number }>();

function positionChangedAt(session: object, time: number) {
  const previous = positions.get(session);
  if (previous?.time === time) return previous.at;
  const at = Date.now();
  positions.set(session, { time, at });
  return at;
}

async function flushWatchTime() {
  const seconds = pendingSeconds;
  const current = tick;
  pendingSeconds = 0;
  if (!current || seconds < 1) return;
  const { movies, episodes, series, items } = useLibraryStore.getState();
  if (current.type === 'movie') {
    const m = movies.find((x) => x.id === current.id);
    if (!m) return;
    const item = items.find((i) => i.kind === 'movie' && i.versions.some((v) => v.id === m.id));
    await logWatchTime('movie', m.id, seconds, {
      title: m.title, series_id: null, series_title: null, genres: item?.genres ?? [], season: null, episode: null, poster: m.poster_path,
    }, playingFor).catch(() => {});
  } else {
    const e = episodes.find((x) => x.id === current.id);
    const s = e ? series.find((x) => x.id === e.series_id) : undefined;
    if (!e || !s) return;
    const item = items.find((i) => i.kind === 'tv' && i.id === s.id);
    await logWatchTime('episode', e.id, seconds, {
      title: e.title, series_id: s.id, series_title: s.title, genres: item?.genres ?? [], season: e.season_number, episode: e.episode_number, poster: s.poster_path,
    }, playingFor).catch(() => {});
  }
}

/** Resolves a local sequential HTTP byte-range stream URL when playing an active torrent download. */
async function resolvePlaybackSource(filePath: string): Promise<string> {
  if (filePath.startsWith('http://127.0.0.1:')) return filePath;
  const { torrents } = useLibraryStore.getState();
  const match = torrentForFile(filePath, torrents);
  if (!match) return filePath;
  if (match.finished && !match.inSession) return filePath;
  if (!match.finished && !canStreamTorrent(match)) {
    if (downloadBlockingPlayback(filePath, [match])) throw new Error(stillDownloadingMessage(match.name));
    return filePath;
  }
  if (match.finished) {
    const ok = await invoke<boolean[]>('check_paths', { paths: [filePath] }).catch(() => [false]);
    if (ok[0]) return filePath;
  }
  const fileObj = match.files.find((f) => f.full_path === filePath);
  return invoke<string>('torrent_stream_url', {
    infoHash: match.infoHash,
    fileIndex: fileObj ? fileObj.index : null,
  });
}

/** Launches external VLC, resuming from `startTime` seconds. */
export async function playInVlc(target: PlayTarget, intent = ++playbackIntent, check?: StartCheck) {
  const store = useLibraryStore.getState();
  if (refuseUnfinishedDownload(target)) return;
  const profileId = store.activeProfile?.id;
  try {
    if (target.queue && target.startTime < 0) target = await resumeQueued(target, profileId);
    const subtitlesOff = !target.extra && trackPreference(describe(target))?.sub === 'off';
    const [subtitlePath, sourcePath] = await Promise.all([target.extra || subtitlesOff ? null : subtitleFor(target), resolvePlaybackSource(target.filePath)]);
    const profile = useLibraryStore.getState().activeProfile;
    if (intent !== playbackIntent || profile?.id !== profileId || (profile && (profile.maturity !== 'all'||profile.video_access) && !describe(target).itemKey)) return;
    const limit = await limitStatus(profile, pendingSeconds);
    if (intent !== playbackIntent || useLibraryStore.getState().activeProfile?.id !== profileId) return;
    if (limit.blocked && profile) {
      store.toast(blockedMessage(profile, limit.blocked), 'error');
      return;
    }
    const signal = check?.();
    pendingVlc = intent;
    signal?.addEventListener('abort', () => {
      if (pendingVlc === intent || vlcSession?.intent === intent) void closeVlcThrough(intent).catch(() => {});
    }, { once: true });
    await invoke('launch_vlc', {
      launchId: intent,
      filePath: sourcePath,
      startTime: Math.max(0, Math.floor(target.startTime)),
      mediaType: target.type,
      mediaId: target.id,
      vlcPath: store.settings.vlc_executable_path || null,
      subtitlePath,
      subtitlesOff,
    });
    if (intent !== playbackIntent || pendingVlc !== intent) {
      await closeVlcThrough(intent);
      return;
    }
    try {
      check?.();
    } catch (error) {
      await closeVlcThrough(intent);
      throw error;
    }
    void flushWatchTime();
    tick = null;
    playingFor = profileId;
    vlcSession = { intent, profileId };
    store.setPlayback({ active: true, type: target.type, id: target.id, time: target.startTime, length: 0, paused: false });
    store.setHover(null);
    store.toast(
      `${target.startTime > 0 ? 'Resuming' : 'Playing'} ${target.label} in VLC${subtitlePath ? ' with subtitles' : ''}`,
      'info',
    );
    return true;
  } catch (e) {
    check?.();
    if (intent === playbackIntent) store.toast(errorMessage(e), 'error');
  } finally {
    if (pendingVlc === intent) pendingVlc = null;
  }
}

export function playItem(item: MediaItem) {
  const { episodesBySeries, toast, blockedDownloads } = useLibraryStore.getState();
  const target = playTargetFor(item, episodesBySeries, blockedDownloads);
  if (!target) return toast(`No playable file found for “${item.title}”`, 'error');
  return play(target);
}

export function playEpisode(ep: EpisodeRow, series: { title: string }) {
  return play(episodeTarget(ep, series));
}

export async function stopPlayback() {
  await closeVlcThrough(++playbackIntent);
}

export async function controlVlcPlayback(action: 'play' | 'pause' | 'seek', seconds?: number) {
  const session = vlcSession;
  if (!session) throw new Error('VLC is not running.');
  if (action === 'play') {
    const { activeProfile } = useLibraryStore.getState();
    const limit = await limitStatus(activeProfile, pendingSeconds);
    if (activeProfile && limit.blocked) throw new Error(blockedMessage(activeProfile, limit.blocked));
    if (session !== vlcSession || session.profileId !== useLibraryStore.getState().activeProfile?.id) throw new Error('VLC has switched to another title.');
  }
  const [time, paused] = await invoke<[number, boolean]>('control_vlc', { launchId: session.intent, action, seconds });
  if (session === vlcSession) useLibraryStore.getState().setPlayback({ time, paused });
}

async function closeVlcThrough(through: number) {
  if (pendingVlc !== null && pendingVlc <= through) pendingVlc = null;
  try {
    await invoke('stop_vlc', { through });
  } finally {
    if (vlcSession && vlcSession.intent <= through) {
      vlcSession = null;
      useLibraryStore.getState().setPlayback({ active: false, type: null, id: null, time: 0, length: 0 });
      void flushWatchTime();
      tick = null;
      playingFor = undefined;
    }
  }
}

// ---------------------------------------------------------------------------
// Built-in player
// ---------------------------------------------------------------------------

async function resumeQueued(target: PlayTarget, profile?: number) {
  const row = (target.type === 'movie' ? useLibraryStore.getState().movies : useLibraryStore.getState().episodes)
    .find(item => item.id === target.id);
  const fallback = !row || row.watched ? 0 : row.progress_seconds ?? 0;
  const position = profile && !target.extra ? await queuedPosition(profile, target.type, target.id).catch(() => fallback) : 0;
  return { ...target, startTime: position };
}

/** Resolve each queued ID again against the active profile before advancing. */
function queuedTarget(items: import('../lib/library').QueueItem[]): PlayTarget | null {
  const state = useLibraryStore.getState();
  for (const [index, t] of items.entries()) {
    const row =
      t.type === 'movie' ? state.movies.find((m) => m.id === t.id) : state.episodes.find((e) => e.id === t.id);
    if (!row || state.incompleteFiles.has(row.file_path)) continue;
    const visible = state.items.some((i) =>
      'series_id' in row
        ? i.kind === 'tv' && i.id === row.series_id
        : i.kind === 'movie' && (i.id === row.id || i.versions.some((v) => v.id === row.id))
    );
    if (visible)
      return {
        alternate:t.alternate,
        type: t.type,
        id: t.id,
        filePath: row.file_path,
        startTime: queuedStart(t),
        label: t.label,
        queue: items.slice(index + 1),
      };
  }
  return null;
}

useVideoQueue.subscribe(({owner,tracks})=>{
  const store=useLibraryStore.getState();
  const session=store.playerSession;
  if(!session||session.target.type==='live'||session.target.serverVideo||store.activeProfile?.id!==owner||playingFor!==owner||session.target.queue===tracks)return;
  const next=queuedTarget(tracks);
  store.setPlayerSession({...session,target:{...session.target,queue:tracks},next,nextLabel:next?.label??null});
});

export async function playQueue(items: import('../lib/library').QueueItem[]) {
  const target = queuedTarget(items);
  if (target?.alternate){
    const profile=useLibraryStore.getState().activeProfile;
    const file=await (await import('./companions')).companion(target.filePath,target.alternate);
    if(!profile||profile!==useLibraryStore.getState().activeProfile||(!file.optimized&&profile.maturity!=='all'))return;
    await play({...target,filePath:file.path,extra:!file.optimized});
  }else if (target) await play(target);
}

function describe(target: PlayTarget): PlayerSession {
  const movie=target.serverVideo;
  if (movie) return {target, itemKey:null, title:movie.title, subtitle:movie.subtitle || null, overview:null, logo:null,
    next:movie.next ? {...target,serverNext:true,label:movie.next} : null, nextLabel:movie.next || null};
  const session = describeTitle(target);
  if(target.extra)return {...session,title:target.label,subtitle:null,next:null,nextLabel:null};
  if (target.queue) {
    const next = queuedTarget(target.queue);
    return { ...session, next, nextLabel: next?.label ?? null };
  }
  return session;
}

function describeTitle(target: PlayTarget): PlayerSession {
  const { items, episodes, episodesBySeries, blockedDownloads } = useLibraryStore.getState();
  if (target.type === 'movie') {
    const item = items.find((i) => i.kind === 'movie' && (i.id === target.id || i.versions.some((v) => v.id === target.id))) ?? null;
    return {
      target,
      itemKey: item?.key ?? null,
      title: item?.title ?? target.label,
      subtitle: null,
      overview: item?.overview ?? null,
      logo: item?.logo ?? null,
      next: null,
      nextLabel: null,
    };
  }
  const ep = episodes.find((e) => e.id === target.id);
  const series = ep ? items.find((i) => i.kind === 'tv' && i.id === ep.series_id) : undefined;
  const list = ep ? (episodesBySeries.get(ep.series_id) ?? []) : [];
  const candidate = ep ? followingEpisode(ep, list, blockedDownloads) : undefined;
  const nextEp = candidate && (candidate.season_number === ep?.season_number || !series?.tmdbId) ? candidate : undefined;
  const title = series?.title ?? target.label;
  return {
    target,
    itemKey: series?.key ?? null,
    title,
    subtitle: ep ? `S${ep.season_number}:E${ep.episode_number} · ${ep.title}` : null,
    overview: ep?.overview || series?.overview || null,
    logo: series?.logo ?? null,
    // A half-watched next episode carries on where it was left (it used to restart, and the save
    // 30 seconds later threw the old place away).
    next: nextEp ? episodeTarget(nextEp, { title }) : null,
    nextLabel: nextEp ? `S${nextEp.season_number}:E${nextEp.episode_number} · ${nextEp.title}` : null,
  };
}

/** Saves the current position of the built-in player's item (resume point / watched). */
async function saveBuiltinProgress(finished = false) {
  const { playerSession, playerState, patchProgress } = useLibraryStore.getState();
  const remote=serverVideo(playerSession);
  if (remote) return isHandedOff(remote) ? undefined : nativePosition(remote,playerState,true);
  if (!playerSession || playerSession.target.type === 'live' || playerSession.target.extra || !playerState?.loaded || !playerState.duration) return;
  const { type, id } = playerSession.target;
  const time = playerState.eof || finished ? playerState.duration : playerState.time;
  const profile = playingFor;
  const at = positionChangedAt(playerSession, time);
  const outcome = await recordProgress(type, id, time, playerState.duration, profile, at).catch(() => 'ignored');
  if (outcome !== 'ignored' && profile === useLibraryStore.getState().activeProfile?.id) patchProgress(type, id, time, playerState.duration, undefined, at);
}

/** Opens (or switches the running player to) a movie/episode inside the TruongFlix window. */
export async function playBuiltin(target: PlayTarget, intent = ++playbackIntent, check?: StartCheck) {
  check?.();
  const remote=target.serverVideo;
  if (target.serverNext && remote) {
    if (serverVideo(useLibraryStore.getState().playerSession)?.request === remote.request) await closeServerPlayback('next');
    return;
  }
  const store = useLibraryStore.getState();
  // "That's all for today" / bedtime stays up: the Next key (keyboard media key, phone remote)
  // used to clear it by starting the next episode.
  // (Only for the profile that hit it: after switching to another profile, its Play works.)
  if ((store.playerPrompt === 'limit' || store.playerPrompt === 'bedtime') && playingFor === store.activeProfile?.id) return;
  if (refuseUnfinishedDownload(target)) return;
  if (store.playerSession) {
    // Moving on to the next episode (at the credits, or with Next) finishes this one: credits
    // that start before the 90% mark used to leave it "in progress" and back in Continue Watching.
    // Only near the end (in the credits or the last minutes): picking the next episode early from
    // the list doesn't count this one as watched.
    const next = store.playerSession.next;
    const st = store.playerState;
    const nearEnd = !!st?.duration && (st.time / st.duration >= 0.8 || st.duration - st.time <= 300);
    await saveBuiltinProgress(nearEnd && !!next && next.type === target.type && next.id === target.id);
    await flushWatchTime();
    await flushLiveTime(); liveTick = null;
  }
  if (intent !== playbackIntent) return;
  if (!remote && store.activeProfile && (store.activeProfile.maturity !== 'all'||store.activeProfile.video_access) && !describe(target).itemKey) return;
  if (vlcSession || pendingVlc !== null) {
    await closeVlcThrough(intent - 1).catch(() => {});
    if (intent !== playbackIntent) return;
  }
  if (!remote && target.queue && target.startTime < 0) {
    target = await resumeQueued(target, store.activeProfile?.id);
    if (intent !== playbackIntent || store.activeProfile?.id !== useLibraryStore.getState().activeProfile?.id) return;
  }
  const signal = check?.();
  playingFor = store.activeProfile?.id;
  const generation = ++openGeneration;
  const loadId = crypto.randomUUID();
  // A receiver may time out after opening, before the first frame. A later
  // launch of even the same title is a different session and must stay open.
  signal?.addEventListener('abort', () => {
    if (generation === openGeneration && useLibraryStore.getState().playerSession?.loadId === loadId) void closeBuiltinSession();
  }, { once: true });
  const pending=useVideoQueue.getState();
  if(!remote&&!target.queue&&playingFor===pending.owner&&pending.tracks.length)target={...target,queue:pending.tracks.filter(t=>t.type!==target.type||t.id!==target.id)};
  store.setPlayerSession({ ...describe(target), loadId });
  if(playingFor&&target.queue)replaceQueue(playingFor,target.queue);
  store.setPlayerState(null);
  store.setPlayerTracks([]);
  store.setPlayerChapters([]);
  store.setPlayerPrompt(null);
  try {
    const { settings } = useLibraryStore.getState();
    appliedAf = audioFilterChain(settings, mediaInfoFor(target)?.audio.find((a) => a.default)?.channels ?? 2);
    const selected = remote?.sidecars.find(n=>n.startsWith('sub-' + remote.sid + '.'));
    const [subtitlePath, sourcePath] = remote
      ? [selected ? new URL(selected, remote.path).href : null, remote.path]
      : await Promise.all([subtitleFor(target), resolvePlaybackSource(target.filePath)]);
    if (intent !== playbackIntent) return;
    const langs = remote ? {audioLang:null,subLang:null,extra:[] as [string,string][]} : rememberedTracks(describe(target));
    if (remote?.paused) langs.extra.push(['pause', 'yes']);
    if (remote && !remote.hls) {
      if (remote.delay) langs.extra.push(['sub-delay', String(remote.delay)]);
      if (remote.aid) langs.extra.push(['aid', String(remote.aid)]);
      if (!selected) langs.extra.push(['sid',remote.sid ? String(remote.sid) : 'no']);
    }
    await queueOpen(generation, {
      loadId,
      filePath: sourcePath,
      startTime: Math.max(0, target.startTime),
      subtitlePath,
      audioLang: langs.audioLang,
      subLang: langs.subLang,
      options: [
        ...langs.extra,
        ['speed',String(remote?.speed ?? currentChoices().speed ?? 1)],
        ...subtitleOptions(playbackSubtitleStyle(settings.subtitle_style, remote), true),
        ['af', appliedAf],
        ['audio-device', settings.audio_device || 'auto'],
        ...passthroughOptions(settings.audio_passthrough),
      ],
    }, undefined, check);
    if (generation !== openGeneration) return;
    check?.();
    void syncOutput(true);
    startOutputWatch();
    // Keep the video surface in sync with the UI (e.g. the next episode starting inside the mini-player).
    const mini = useLibraryStore.getState().playerMini;
    await invoke('player_layout', { rect: mini ? miniRect() : null }).catch(() => {});
    return generation === openGeneration && intent === playbackIntent;
  } catch (e) {
    if (generation !== openGeneration || intent !== playbackIntent) return;
    // The title before it (Next was pressed) may still be playing: stop it and clear the mini
    // player, sleep timer and full screen, instead of leaving it playing with no controls.
    if (remote && rejectReplacement(remote, errorMessage(e))) return false;
    if (remote) serverAction='failed';
    await finishAndClose(generation).catch(() => {});
    if (remote) return false;
    check?.();
    store.toast(`Built-in player couldn’t start: ${errorMessage(e)} Opening in VLC instead.`, 'error');
    if (intent === playbackIntent) return playInVlc(target, intent, check);
  }
}

/**
 * The page turns transparent over the native video only once the video is showing in it: before
 * that, the window showed the desktop (Windows), or a just-created video window showed whatever
 * was on screen before (the library's cards) until mpv drew its first frame.
 */
function setVideoSurface(ready: boolean) {
  surfaceWaiting = null;
  document.documentElement.classList.toggle('player-surface', ready);
}

/** The load whose first frame the page waits for before turning transparent. */
let surfaceWaiting: string | null = null;
/** Turns the page transparent anyway if a frame never gets reported (the black page would stay). */
const SURFACE_FALLBACK_MS = 8000;

/** Whether `state` shows that its file's video is on screen. */
export function videoShowing(state: Pick<BuiltinPlayerState, 'loaded' | 'rendered' | 'time'>): boolean {
  return state.loaded && (state.rendered ?? state.time > 1);
}

let openGeneration = 0;
let playbackIntent = Date.now();

export const currentPlaybackIntent = () => playbackIntent;
export const reserveVlcLaunch = () => ++playbackIntent;

/** Binds deferred playback to the request and profile that started the work. */
export function deferPlayback() {
  const intent = ++playbackIntent;
  const profile = useLibraryStore.getState().activeProfile;
  return () => {
    const current = useLibraryStore.getState();
    return playbackIntent === intent && current.activeProfile === profile && !current.profileGate;
  };
}
let openQueue: Promise<unknown> = Promise.resolve();
function queueOpen(generation: number, args: Record<string, unknown>, prepare?: () => Promise<void>, check?: () => void) {
  const next = openQueue
    .catch(() => {})
    .then(async () => {
      if (generation !== openGeneration) return;
      if (prepare) await prepare();
      if (generation !== openGeneration) return;
      const waiting = !document.documentElement.classList.contains('player-surface');
      if (waiting && !useLibraryStore.getState().playerMini && document.getElementById('app-shell')) {
        // Paint the opaque player before mpv attaches its native surface. This also flushes
        // the compositor layers of library cards that were animating when Play was pressed.
        await afterPaint(2);
        if (generation !== openGeneration) return;
      }
      check?.();
      await invoke('player_open', args);
      if (generation !== openGeneration || !waiting) return;
      // A first frame that came in before `player_open` returned already turned the page.
      const state = useLibraryStore.getState().playerState;
      if (state && state.load_id === args.loadId && videoShowing(state)) return setVideoSurface(true);
      const loadId = String(args.loadId);
      surfaceWaiting = loadId;
      window.setTimeout(() => {
        if (surfaceWaiting === loadId && generation === openGeneration) setVideoSurface(true);
      }, SURFACE_FALLBACK_MS);
    });
  openQueue = next;
  return next;
}

let liveTick: { profile: number; wall: number } | null = null;
let liveSeconds = 0;
async function flushLiveTime() {
  const seconds = liveSeconds;
  const profile = liveTick?.profile;
  liveSeconds = 0;
  if (profile != null && seconds > 0) await logLiveViewing(profile, seconds).catch(() => {});
}

function countLiveTime(playing: boolean) {
  const profile = useLibraryStore.getState().activeProfile?.id;
  const now = Date.now();
  if (playing && profile != null) {
    if (liveTick?.profile === profile) liveSeconds += Math.min(1, (now - liveTick.wall) / 1000);
    liveTick = { profile, wall: now };
  } else if (liveTick) liveTick.wall = now;
  if (now - lastSave > 5000) {
    lastSave = now;
    void flushLiveTime();
  }
}

/** Every channel on screen: the main one first, then the multiview panes. */
export function livePanes(session: LivePlayerSession): MultiviewPane[] {
  const first: MultiviewPane = {
    playlistId: session.target.playlistId,
    id: session.target.id,
    title: session.title,
    subtitle: session.subtitle ?? '',
    event: session.event,
  };
  return [first, ...(session.multiview ? [session.multiview] : [])];
}

function playingLive(state: BuiltinPlayerState | LiveMultiviewState | null) {
  return !!state?.loaded && !state.paused && !state.buffering && !('eof' in state ? state.eof : state.failed);
}

/** A successful player_open only queues the URL. Wait for this channel before handing the
 * phone the controls. Slow channels can still finish loading on the desktop after the timeout. */
function confirmLiveStart(loadId: string) {
  return new Promise<boolean>((resolve) => {
    const finish = (started: boolean) => {
      clearTimeout(timer);
      unsubscribe();
      unsubscribeLive();
      resolve(started);
    };
    const inspect = () => {
      const { playerSession, playerState, playerPrompt } = useLibraryStore.getState();
      if (playerSession?.loadId !== loadId || playerPrompt || useLiveStore.getState().playbackError) finish(false);
      else if (playerState?.load_id === loadId && playingLive(playerState)) finish(true);
    };
    const unsubscribe = useLibraryStore.subscribe(inspect);
    const unsubscribeLive = useLiveStore.subscribe(inspect);
    const timer = setTimeout(() => finish(false), 15_000);
    inspect();
  });
}

/** Live sessions share the native renderer without library resume points or episode policy. */
export async function playLive(match: ChannelMatch, event?: SportsEvent, channels?: ChannelMatch[], second?: LiveFeed, check?: () => void) {
  check?.();
  const store = useLibraryStore.getState();
  if (store.playerPrompt || store.profileGate) return;
  const intent = ++playbackIntent;
  const limit = await limitStatus(store.activeProfile, liveSeconds + pendingSeconds);
  if (intent !== playbackIntent) return;
  if (limit.blocked) return store.toast(blockedMessage(store.activeProfile!, limit.blocked), 'error');
  if (store.activeProfile?.maturity !== 'all')
    return store.toast('Live channels have no verified age ratings. Switch to an unrestricted profile to watch.', 'info');
  const multiview = !!second;
  if (!(await engineStatus()).available)
    return store.toast(
      'Live TV needs the built-in player. Reinstall TruongFlix to restore its player engine.',
      'error',
    );
  await saveBuiltinProgress();
  await flushWatchTime();
  await flushLiveTime();
  const current = useLibraryStore.getState();
  if (intent !== playbackIntent || current.playerPrompt || current.profileGate || current.activeProfile?.id !== store.activeProfile?.id || current.activeProfile?.maturity !== 'all') return;
  if (vlcSession || pendingVlc !== null) {
    await closeVlcThrough(intent - 1).catch(() => {});
    if (intent !== playbackIntent) return;
  }
  check?.();
  tick = null;
  liveTick = null;
  noteUserActivity();
  if (store.sleepTimer?.mode === 'episode') setSleepTimer(null);
  const generation = ++openGeneration;
  const previousLive = useLiveStore.getState();
  useLiveStore.setState({ playbackError: '', multiviewState: null });
  const loadId = crypto.randomUUID();
  const session: LivePlayerSession = {
    event,
    multiview: second && paneFor(second),
    channels: channels?.map((m) => ({ playlistId: m.playlist.id, id: m.channel.id })),
    loadId,
    target: { type: 'live', id: match.channel.id, playlistId: match.playlist.id, label: match.channel.name },
    title: match.channel.name,
    subtitle: event?.name ?? match.playlist.name,
    overview: event?.detail ?? null,
    logo: null,
    itemKey: null,
    next: null,
    nextLabel: null,
  };
  store.setPlayerSession(session);
  if (multiview) store.setPlayerMini(false);
  store.setPlayerState(null);
  store.setPlayerTracks([]);
  store.setPlayerChapters([]);
  store.setPlayerPrompt(null);
  let denied = false;
  try {
    const { settings } = store;
    await queueOpen(generation, {
      loadId,
      filePath: match.channel.transport.url,
      liveSource: match.channel.transport,
      startTime: 0,
      subtitlePath: null,
      audioLang: null,
      subLang: null,
      options: [
        // Multiview mutes this player while another pane is listened to; a channel opened on its
        // own starts with sound.
        ['mute', 'no'],
        ...subtitleOptions(settings.subtitle_style, true),
        ['audio-device', settings.audio_device || 'auto'],
        ['af', audioFilterChain(settings, 2)],
        ...passthroughOptions(settings.audio_passthrough),
      ],
    }, () => cancelChecks().catch(() => {}), () => {
      try {
        if (intent !== playbackIntent) throw new Error('This playback request ended.');
        check?.();
      } catch (error) {
        denied = true;
        throw error;
      }
    });
    if (generation !== openGeneration) return;
    startOutputWatch();
    void syncOutput(true);
    if (!multiview) await invoke('player_layout', { rect: useLibraryStore.getState().playerMini ? miniRect() : null });
    if (check) return await confirmLiveStart(loadId) && generation === openGeneration && intent === playbackIntent;
  } catch (error) {
    if (generation === openGeneration) {
      if (denied) {
        store.setPlayerSession(current.playerSession);
        store.setPlayerState(current.playerState);
        store.setPlayerTracks(current.playerTracks);
        store.setPlayerChapters(current.playerChapters);
        store.setPlayerMini(current.playerMini);
        useLiveStore.setState({ playbackError: previousLive.playbackError, multiviewState: previousLive.multiviewState });
        if (check) throw error;
        return;
      }
      useLiveStore.setState({ playbackError: 'This channel could not start.' });
      store.toast('This channel could not start. Retry or choose another feed.', 'error');
    }
  }
}

function paneFor({ match, event }: LiveFeed): MultiviewPane {
  return {
    playlistId: match.playlist.id,
    id: match.channel.id,
    title: match.channel.name,
    subtitle: event?.name ?? match.playlist.name,
    event,
  };
}

export async function playLiveMultiview(feeds: LiveFeed[]) {
  const store = useLibraryStore.getState();
  const [first, second] = feeds.map((f) => findLiveChannel(f.match.playlist.id, f.match.channel.id));
  if (feeds.length !== MULTIVIEW_MAX || !first || !second || sameLiveFeed(first, second))
    return store.toast('Choose two different available channels for multiview.', 'info');
  await playLive(first, feeds[0].event, undefined, { match: second, event: feeds[1].event });
}

export async function watchLivePane(session: LivePlayerSession, index: number) {
  const pane = livePanes(session)[index];
  const match = pane && findLiveChannel(pane.playlistId, pane.id);
  if (!match) return useLibraryStore.getState().toast('This channel is no longer in your playlists.', 'info');
  await playLive(match, pane.event);
}

export async function retryLiveMultiview(session: LivePlayerSession) {
  const first = findLiveChannel(session.target.playlistId, session.target.id);
  const pane = session.multiview;
  const second = pane && findLiveChannel(pane.playlistId, pane.id);
  if (!first || !second) return useLibraryStore.getState().toast('A channel is no longer in your playlists.', 'info');
  await playLive(first, session.event, undefined, { match: second, event: pane.event });
}
type PaneRect = ReturnType<typeof miniRect>;
export type MultiviewLayout = { left: PaneRect; right: PaneRect };

export async function openLiveMultiviewPane(session: LivePlayerSession, paneId: string, layout: MultiviewLayout) {
  const target = session.multiview;
  const match = target && findLiveChannel(target.playlistId, target.id);
  if (!match) throw new Error('This channel is no longer in your playlists.');
  await openQueue;
  if (useLibraryStore.getState().playerSession?.loadId !== session.loadId) return;
  useLiveStore.setState({ multiviewState: null });
  await invoke('player_multiview_open', { loadId: session.loadId, paneId, source: match.channel.transport, ...layout });
}

export async function retuneLive(direction = 0) {
  const { playerSession: session, playerPrompt } = useLibraryStore.getState();
  if (session?.target.type !== 'live' || playerPrompt) return;
  if ('multiview' in session && session.multiview) return;
  const target = session.target;
  const sources = new Map(useLiveStore.getState().playlists.map((p) => [p.id, p]));
  const playlist = sources.get(target.playlistId);
  if (!playlist) return;
  const order = 'channels' in session ? session.channels : undefined;
  const indexBySource = new Map<string, Map<string, ChannelMatch['channel']>>();
  const channels = (order ?? playlist.channels.map((c) => ({ playlistId: playlist.id, id: c.id }))).flatMap((entry) => {
    const source = sources.get(entry.playlistId);
    if (!source) return [];
    let index = indexBySource.get(source.id);
    if (!index) {
      index = new Map(source.channels.map((c) => [c.id, c]));
      indexBySource.set(source.id, index);
    }
    const channel = index.get(entry.id);
    return source && channel && (channel.id === target.id || source.health[channel.id]?.state !== 'unavailable')
      ? [{ playlist: source, channel, key: `${source.id}/${channel.id}` }]
      : [];
  });
  const index = channels.findIndex((m) => m.channel.id === target.id && m.playlist.id === target.playlistId);
  const next = channels[(index + direction + channels.length) % channels.length];
  if (next) await playLive(next, 'event' in session ? session.event : undefined, channels);
}

export function seekLive(delta: number) {
  const { playerState: state, playerPrompt } = useLibraryStore.getState();
  if (playerPrompt) return;
  const range = state?.seekable_ranges?.find((r) => state.time >= r.start - 1 && state.time <= r.end + 1);
  if (state && range)
    return playerCommand('seek', Math.max(range.start, Math.min(range.end, state.time + delta)), 'absolute+exact');
}

/** Seek to the newest buffered media; reconnect when no usable buffer remains. */
export async function goLive() {
  const { playerSession: session, playerState: state, playerPrompt } = useLibraryStore.getState();
  if (session?.target.type !== 'live' || ('multiview' in session && session.multiview) || playerPrompt) return;
  const range = state?.seekable_ranges?.at(-1);
  const fresh = !state?.cache_updated_at || Date.now() - state.cache_updated_at < 15_000;
  if (state?.loaded && !state.eof && fresh && range && range.end > range.start + 1) {
    await playerCommand('seek', Math.max(range.start, range.end - 1), 'absolute+exact');
    if (useLibraryStore.getState().playerSession?.loadId === session.loadId) await playerSet('pause', 'no');
  } else await retuneLive();
}

let enteredFullscreen = false;

export async function toggleFullscreen() {
  const win = getCurrentWindow();
  const fs = await win.isFullscreen();
  // Hide the controls until the window has its final size, instead of them jumping with each step.
  resizeSettle.begin();
  await afterPaint(2, 100);
  await win.setFullscreen(!fs);
  enteredFullscreen = !fs;
  return !fs;
}

/** Stops the built-in player and returns to the library. */
export async function closeBuiltin() {
  ++playbackIntent;
  await closeBuiltinSession();
}

let serverAction: 'closed'|'next'|'failed'|'web'|'mini'|'party'='closed';
export async function closeServerPlayback(action:'next'|'failed'|'web'|'mini'|'party') {
  const store = useLibraryStore.getState();
  const remote = serverVideo(store.playerSession);
  if (!remote) return;
  if (action === 'mini' || action === 'web') {
    const party = useDesktopParty.getState();
    if (party.state || party.busy) {
      store.toast(action === 'mini' ? 'Leave Watch Together before using the mini player.' : partyHandoffMessage, 'info');
      return;
    }
    if (remote.changing) {
      store.toast('Wait for the stream to finish switching.', 'info');
      return;
    }
  }
  serverAction=action;
  return closeBuiltin();
}

async function closeBuiltinSession() {
  const store = useLibraryStore.getState();
  if (!store.playerSession) return true;
  const generation = ++openGeneration;
  // Capture progress before clearing the session, but never hold the UI behind disk or engine I/O.
  const saved = Promise.all([saveBuiltinProgress(), flushWatchTime(), flushLiveTime()]);
  liveTick = null;
  const close = finishAndClose(generation);
  const [closed, persisted] = await Promise.allSettled([
    close,
    saved.then(() => { if (generation === openGeneration && !serverVideo(store.playerSession)) return store.reload(); }),
  ]);
  if (closed.status === 'rejected') console.warn('[player] close failed', closed.reason);
  if (persisted.status === 'rejected') console.warn('[player] close progress save failed', persisted.reason);
  return closed.status === 'fulfilled';
}

function finishConnected(movie: ServerVideo, next: boolean) {
  if (next) preparePartySwitch(movie);
  const leave = useDesktopParty.getState().state && !isPartySwitching(movie)
    ? Promise.race([leaveParty().catch(() => {}), new Promise(resolve => window.setTimeout(resolve, 2500))]) : undefined;
  return Promise.all([leave, endHandoff(movie).catch(() => {})]);
}

function finishAndClose(generation: number) {
  const { playerSession, playerState, sleepTimer } = useLibraryStore.getState();
  const remote=serverVideo(playerSession);
  const action=serverAction;
  serverAction='closed';
  const resume = remote && (action === 'mini' || action === 'web') ? {
    paused: playerState?.paused ?? remote.paused ?? false,
    speed: playerState && playbackSpeeds.includes(playerState.speed) ? playerState.speed : remote.speed,
    subDelay: serverSubtitleDelay(remote, playerState),
    sleep: sleepTimer,
  } : undefined;
  const release = remote && finishConnected(remote, action === 'next');
  const transparent = document.documentElement.matches('.player-mode.player-surface');
  finishSession(false, transparent, action === 'next');
  // Windows hides the backing popup immediately on close. Keep it behind the
  // webview until the opaque library has actually reached the compositor.
  const close = openQueue.catch(() => {}).then(async () => {
    if (transparent) await afterPaint();
    if (generation !== openGeneration) return;
    leavePlayerFullscreen();
    try { await invoke('player_close'); }
    finally { if (remote) { await release; await nativeReply(remote, action, resume); } }
  });
  openQueue = close;
  return close;
}

function finishSession(reload = true, deferFullscreen = false, keepStreak = false) {
  const store = useLibraryStore.getState();
  if (!store.playerSession) return;
  tick = null;
  if (!keepStreak) autoStreak = 0;
  pendingNext = null;
  setSleepTimer(null);
  stopOutputWatch();
  store.setPlayerPrompt(null);
  store.setPlayerMini(false);
  // macOS returns to the original Space asynchronously. Cover the library
  // before React restores it and keep the cover until the window settles.
  if (IS_MAC && enteredFullscreen) {
    document.documentElement.classList.add('player-restoring');
    resizeSettle.begin();
    const unsubscribe = resizeSettle.subscribe(() => {
      if (resizeSettle.settling()) return;
      unsubscribe();
      document.documentElement.classList.remove('player-restoring');
    });
    leavePlayerFullscreen();
  }
  setVideoSurface(false);
  store.setPlayerSession(null);
  store.setPlayerState(null);
  store.setPlayerTracks([]);
  useLiveStore.setState({ multiviewState: null });
  if (!deferFullscreen) leavePlayerFullscreen();
  if (reload) void store.reload();
}

function leavePlayerFullscreen() {
  if (enteredFullscreen) {
    enteredFullscreen = false;
    void getCurrentWindow().setFullscreen(false);
  }
}

// ---------------------------------------------------------------------------
// "Are you still watching?" and the sleep timer
// ---------------------------------------------------------------------------

/** Episodes that started on their own since the last key press, click or media button. */
let autoStreak = 0;
let pendingNext: PlayTarget | null = null;

export function noteUserActivity() {
  autoStreak = 0;
}

/**
 * Called when an episode ends (or its credits countdown finishes) and the next one would start.
 * Honors "stop after this episode" and asks "Are you still watching?" after a run of episodes.
 */
export function autoAdvance(next: PlayTarget) {
  const store = useLibraryStore.getState();
  if (stopForSleep()) return;
  autoStreak += 1;
  const limit = serverVideo(store.playerSession)?.playback?.askAfter ?? store.settings.still_watching_after;
  if (limit > 0 && autoStreak >= limit) {
    pendingNext = next;
    void pauseForPrompt('still-watching');
    return;
  }
  void playBuiltin(next);
}

/** "Stop at the end of this episode/movie": called when its credits start (or it ends). */
export function stopForSleep() {
  const store = useLibraryStore.getState();
  if (store.sleepTimer?.mode !== 'episode') return false;
  store.setSleepTimer(null);
  void pauseForPrompt('sleep-ended');
  return true;
}

async function pauseForPrompt(prompt: 'still-watching' | 'sleep-ended' | 'limit' | 'bedtime') {
  const store = useLibraryStore.getState();
  store.setPlayerPrompt(prompt);
  if ((store.playerState && !store.playerState.paused && !store.playerState.eof) ||
      (store.playerSession && 'multiview' in store.playerSession && store.playerSession.multiview)) {
    await playerSet('pause', 'yes').catch(() => {});
  }
}

/** "Continue Watching" / "Resume" on the prompt. */
export function dismissPrompt() {
  const store = useLibraryStore.getState();
  const prompt = store.playerPrompt;
  if (prompt === 'limit' || prompt === 'bedtime') return void closeBuiltin(); // no way past these
  store.setPlayerPrompt(null);
  noteUserActivity();
  if (prompt === 'still-watching' && pendingNext) {
    const next = pendingNext;
    pendingNext = null;
    void playBuiltin(next);
  } else if (store.playerState?.eof && !(store.playerSession && 'multiview' in store.playerSession && store.playerSession.multiview)) {
    void closeBuiltin();
  } else {
    void playerSet('pause', 'no');
  }
}

let sleepTick: number | null = null;
let fading = false;
const SLEEP_FADE_S = 10;

/** Starts (or cancels, with null) the sleep timer. */
export function setSleepTimer(choice: number | 'episode' | null, deadline?: number) {
  const store = useLibraryStore.getState();
  if (sleepTick != null) window.clearInterval(sleepTick);
  sleepTick = null;
  if (choice == null) return store.setSleepTimer(null);
  if (choice === 'episode') return store.setSleepTimer({ mode: 'episode' });
  store.setSleepTimer({ mode: 'minutes', minutes: choice, endsAt: deadline ?? Date.now() + choice * 60_000 });
  sleepTick = window.setInterval(() => {
    const { sleepTimer, playerSession } = useLibraryStore.getState();
    if (!playerSession || sleepTimer?.mode !== 'minutes') {
      if (sleepTick != null) window.clearInterval(sleepTick);
      sleepTick = null;
      return;
    }
    if (!fading && Date.now() >= sleepTimer.endsAt - SLEEP_FADE_S * 1000) void fadeOutAndPause();
  }, 1000);
}

/** Lowers the volume over a few seconds, pauses, then restores the volume for next time. */
async function fadeOutAndPause() {
  const handoff = serverVideo(useLibraryStore.getState().playerSession);
  if (handoff && isHandedOff(handoff)) {
    // A receiver manages its own volume. Leave it alone and return paused
    // when the timer actually expires.
    const state = useLibraryStore.getState();
    if (state.sleepTimer?.mode !== 'minutes' || state.sleepTimer.endsAt > Date.now()) return;
    setSleepTimer(null);
    await returnToPlayer(handoff, false);
    if (serverVideo(useLibraryStore.getState().playerSession)?.request === handoff.request)
      useLibraryStore.getState().setPlayerPrompt('sleep-ended');
    return;
  }
  const timer = useLibraryStore.getState().sleepTimer;
  if (timer?.mode !== 'minutes') return;
  fading = true;
  const start = useLibraryStore.getState().playerState?.volume ?? 100;
  // Resuming from the mini player can leave only part of the fade window.
  const steps = Math.min(SLEEP_FADE_S * 2, Math.ceil((timer.endsAt - Date.now()) / 500));
  for (let i = 1; i <= steps; i++) {
    if (useLibraryStore.getState().sleepTimer !== timer) {
      await playerSet('volume', start).catch(() => {}); // cancelled mid-fade
      fading = false;
      return;
    }
    await playerSet('volume', Math.round(start * (1 - i / steps))).catch(() => {});
    await new Promise((r) => setTimeout(r, Math.min(500, timer.endsAt - Date.now())));
  }
  if (useLibraryStore.getState().sleepTimer === timer) await playerSet('pause', 'yes').catch(() => {});
  await playerSet('volume', start).catch(() => {});
  fading = false;
  if (useLibraryStore.getState().sleepTimer !== timer) return;
  if (sleepTick != null) window.clearInterval(sleepTick);
  sleepTick = null;
  const store = useLibraryStore.getState();
  store.setSleepTimer(null);
  store.setPlayerPrompt('sleep-ended');
}

// ---------------------------------------------------------------------------
// Kids' limits (daily viewing time, bedtime)
// ---------------------------------------------------------------------------

let limitTick: number | null = null;
let warnedFor = '';
let checkingLimit = false;
const LIMIT_CHECK_MS = 20_000;

/** While something plays on a profile with limits: warn at 5 minutes left, stop when time's up. */
export function startLimitWatch() {
  if (limitTick != null) return;
  limitTick = window.setInterval(async () => {
    const store = useLibraryStore.getState();
    const profile = store.activeProfile;
    const casting = store.cast?.state === 'playing';
    const localPrompt = store.playerPrompt === 'limit' || store.playerPrompt === 'bedtime';
    const playing = (!!store.playerSession && !localPrompt) || store.playback.active || casting;
    if (checkingLimit || !playing || !profile || (!profile.daily_limit && !profile.bedtime)) return;
    const intent = playbackIntent;
    checkingLimit = true;
    const st = await limitStatus(profile, pendingSeconds + liveSeconds).catch(() => null).finally(() => { checkingLimit = false; });
    const current = useLibraryStore.getState();
    if (!st || current.activeProfile !== profile || intent !== playbackIntent) return;
    if (st.blocked) {
      store.toast(blockedMessage(profile, st.blocked), 'info');
      if (current.cast?.target === store.cast?.target && casting) {
        void import('./cast').then((m) => {
          const now = useLibraryStore.getState();
          if (now.cast?.target === store.cast?.target && now.activeProfile === profile) return m.stopCasting();
        });
      }
      if (current.playerSession && current.playerSession.loadId === store.playerSession?.loadId && !localPrompt) void pauseForPrompt(st.blocked);
      if (current.playback.active) void stopPlayback();
      return;
    }
    const today = new Date().toDateString();
    if (st.remaining != null && st.remaining <= 300 && warnedFor !== `${profile.id}-${today}`) {
      warnedFor = `${profile.id}-${today}`;
      store.toast(`${formatLeft(st.remaining)} of TV left today`, 'info');
    }
  }, LIMIT_CHECK_MS);
}

// ---------------------------------------------------------------------------
// Mini-player
// ---------------------------------------------------------------------------

export { MINI };

/** Where the mini video sits (CSS px): in its corner (or wherever it's being dragged), above its control bar. */
export function miniRect(): MiniVideoRect {
  const state = useMiniLayout.getState();
  return miniVideoRect(miniFramePosition(state), state.viewport);
}

/**
 * Resolves once the page has painted what was just committed (or after `fallbackMs` when the
 * window doesn't paint, e.g. minimized). The second animation frame runs after the first frame
 * reached the screen; the third leaves the compositor one more to show it.
 */
export function afterPaint(frames = 3, fallbackMs = 150): Promise<void> {
  return new Promise((resolve) => {
    if (typeof requestAnimationFrame !== 'function') return void setTimeout(resolve, 0);
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve();
    };
    const step = (left: number) => (left <= 0 ? finish() : requestAnimationFrame(() => step(left - 1)));
    step(frames);
    setTimeout(finish, fallbackMs);
  });
}

/**
 * Moves the native mini video (one call in flight; newer spots replace older ones), so it can
 * follow the frame every animation frame while it's dragged or snaps into its corner.
 */
let nativeMove: Promise<void> | null = null;
let nativeNext: MiniVideoRect | null = null;
/** Switches into or out of the mini player in progress (they place the video themselves). */
let miniSwitches = 0;
/** Bumped by each switch into or out of the mini player: a switch that waited and finds it
 *  changed has been overtaken (say, expanded right after shrinking) and leaves the video alone. */
let miniGeneration = 0;
const miniSwitching = () => miniSwitches > 0;
function moveNativeMini(rect: MiniVideoRect) {
  if (miniSwitching()) return;
  nativeNext = rect;
  if (nativeMove) return;
  nativeMove = (async () => {
    while (nativeNext) {
      const next = nativeNext;
      nativeNext = null;
      const { playerMini, playerSession } = useLibraryStore.getState();
      if (miniSwitching() || !playerMini || !playerSession) break;
      await invoke('player_layout', { rect: next }).catch(() => {});
    }
    nativeNext = null;
    nativeMove = null;
  })();
}

/** Lets a drag or snap move the frame (top-left, CSS px), with the native video following. */
export function placeMini(at: Point | null) {
  const viewport = useMiniLayout.getState().viewport;
  useMiniLayout.setState({ free: at && clampToViewport(at, viewport) });
  moveNativeMini(miniRect());
}

/** Shrinks playback into a corner so you can keep browsing. */
export async function enterMini() {
  const store = useLibraryStore.getState();
  if (!store.playerSession || store.playerMini) return;
  // The connected library is in its own isolated webview. Keep browsing there.
  if (serverVideo(store.playerSession)) return closeServerPlayback('mini');
  // Multiview needs the whole window.
  if ('multiview' in store.playerSession && store.playerSession.multiview) return;
  if (enteredFullscreen || (await getCurrentWindow().isFullscreen())) {
    enteredFullscreen = false;
    await getCurrentWindow().setFullscreen(false);
    await new Promise((r) => setTimeout(r, 450)); // let the window settle before measuring
  }
  refreshMiniViewport();
  useMiniLayout.setState({ free: null });
  const session = store.playerSession;
  store.setPlayerMini(true);
  // On Windows the page is see-through over the full-window video. Moving the video into the
  // corner before the opaque library has reached the screen showed the desktop through the whole
  // window for a moment, so the video stays full-size (hidden behind the page) until it has.
  const generation = ++miniGeneration;
  miniSwitches++;
  try {
    await afterPaint();
    const now = useLibraryStore.getState();
    // Expanding while this waited: exitMini keeps playerMini until the video is full-size again,
    // so only the generation tells that this move into the corner would land after it.
    if (generation !== miniGeneration || !now.playerMini || now.playerSession !== session) return;
    await invoke('player_layout', { rect: miniRect() }).catch((e) => console.warn('[player]', e));
  } finally {
    miniSwitches--;
  }
}

export async function exitMini() {
  const store = useLibraryStore.getState();
  if (!store.playerMini) return;
  ++miniGeneration;
  // A drag or snap still moving the video must not land after it went back to full-window.
  miniSwitches++;
  try {
    nativeNext = null;
    await nativeMove;
    // The video goes full-size behind the (still opaque) page first; only then does the page turn
    // see-through, so there is no moment where neither covers the window.
    if (store.playerSession)
      await invoke('player_layout', { rect: null }).catch((e) => console.warn('[player]', e));
    useMiniLayout.setState({ free: null });
    store.setPlayerMini(false);
  } finally {
    miniSwitches--;
  }
}

/** Keeps the mini video aligned with its frame when the window resizes. */
export function syncMiniLayout() {
  refreshMiniViewport();
  const { playerMini, playerSession } = useLibraryStore.getState();
  if (playerMini && playerSession) moveNativeMini(miniRect());
}

/** Hands the current item to external VLC at the same position. */
export async function openCurrentInVlc() {
  const { playerSession, playerState, activeProfile } = useLibraryStore.getState();
  if (!playerSession || playerSession.target.type === 'live') return;
  const intent = ++playbackIntent;
  const target = { ...playerSession.target, startTime: playerState?.time ?? playerSession.target.startTime };
  if (!(await closeBuiltinSession())) return;
  if (intent === playbackIntent && useLibraryStore.getState().activeProfile?.id === activeProfile?.id) await playInVlc(target, intent);
}

export async function playerCommand(...args: (string | number)[]) {
  if (useLibraryStore.getState().playerPrompt && (args[0] === 'seek' || (args[0] === 'cycle' && args[1] === 'pause'))) return;
  return invoke('player_command', { args: args.map(String) }).catch((e) => console.warn('[player]', e));
}
// ---------------------------------------------------------------------------
// Remembered audio and subtitle languages
// ---------------------------------------------------------------------------

/**
 * The audio and subtitle language picked for a show (or for movies), so the next episode starts
 * the same way: turning on English subtitles used to last only until the next episode.
 */
type TrackPref = { audio?: string; sub?: string };
const TRACK_PREFS = 'tf-track-langs';
const readTrackPrefs = (): Record<string, TrackPref> => {
  try {
    return JSON.parse(localStorage.getItem(TRACK_PREFS) ?? '{}') as Record<string, TrackPref>;
  } catch {
    return {};
  }
};
const trackScope = (session: PlayerSession) => (session.target.type === 'episode' ? session.itemKey ?? 'tv' : 'movies');

/** Picks an audio or subtitle track (`'no'` turns subtitles off) and remembers its language. */
export function chooseTrack(kind: 'aid' | 'sid', value: number | 'no') {
  void playerSet(kind, value);
  const { playerSession: live, playerTracks } = useLibraryStore.getState();
  // Live TV has nothing to remember a language for.
  if (!live || live.target.type === 'live') return;
  const playerSession = live as PlayerSession;
  const track = value === 'no' ? null : playerTracks.find((t) => t.id === value && t.type === (kind === 'aid' ? 'audio' : 'sub'));
  const remote = playerSession.target.serverVideo;
  if (remote) {
    const sidecar = serverSidecarId(remote, track ?? undefined);
    const id = sidecar ?? (value === 'no' ? 0 : value);
    if (remote.tools) updateMovie(remote, { [kind]: id });
    void nativeReply(remote, 'tracks', {
      ...(remote.tools && { track: id }),
      kind, lang: value === 'no' ? 'off' : track?.lang,
      sidecar,
    });
    return;
  }
  const scope = trackScope(playerSession);
  const choice = chooseLanguage(scope, currentChoices().languages?.[scope] ?? readTrackPrefs()[scope],
    kind === 'aid' ? 'audio' : 'sub', value === 'no' ? 'off' : track?.lang);
  if (useProfileChoices.getState().owner != null) editChoices(choice);
  else try {
    localStorage.setItem(TRACK_PREFS, JSON.stringify({...readTrackPrefs(), ...choice.languages}));
  } catch { /* private storage */ }
}

function trackPreference(session: PlayerSession) {
  const scope = trackScope(session);
  return currentChoices().languages?.[scope] ?? readTrackPrefs()[scope];
}

/** mpv language options for a title from what was picked before (subtitles off stays off). */
function rememberedTracks(session: PlayerSession): { audioLang: string | null; subLang: string | null; extra: [string, string][] } {
  const pref = trackPreference(session);
  return {
    audioLang: pref?.audio ?? null,
    subLang: pref?.sub && pref.sub !== 'off' ? pref.sub : null,
    extra: pref?.sub === 'off' ? [['sid', 'no']] : [],
  };
}

export async function playerSet(name: string, value: string | number) {
  if (name === 'pause' && value === 'no' && useLibraryStore.getState().playerPrompt) return;
  return invoke('player_set', { name, value: String(value) }).catch((e) => console.warn('[player]', e));
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

let unlisteners: UnlistenFn[] = [];
let lastSave = 0;

/** Subscribes to VLC and built-in player events and persists watch state in real time. */
export async function initPlayerEvents() {
  if (unlisteners.length) return;
  startLimitWatch();
  unlisteners = await Promise.all([
    Promise.resolve(useLibraryStore.subscribe((state, previous) => {
      const profile = state.activeProfile;
      if (profile?.id === previous.activeProfile?.id && profile?.maturity === previous.activeProfile?.maturity) return;
      void closeBuiltin();
      if (vlcSession || pendingVlc !== null || previous.playback?.active) void stopPlayback().catch(() => {});
      if (previous.cast) void import('./cast').then(({ stopCasting }) => stopCasting()).catch(() => {});
    })),
    // Keep the screen from dimming and locking on its own while something plays.
    Promise.resolve(useLibraryStore.subscribe(syncKeepAwake)),
    Promise.resolve(useLiveStore.subscribe(syncKeepAwake)),
    listen<ServerVideo & { sleep?: SleepTimer }>('server-video', async ({payload}) => {
      const current=useLibraryStore.getState();
      if (current.playerSession || current.profileGate || current.activeProfile?.role!=='admin' || !(await engineStatus()).available) {
        await nativeReply(payload,'failed');
        return;
      }
      if (!payload.partyFrom) noteUserActivity();
      const timer = payload.sleep;
      if (timer?.mode === 'minutes' && timer.endsAt <= Date.now()) payload.paused = true;
      if (payload.hls) payload.renderedDelay = payload.delay;
      await nativeReply(payload,'open');
      if (!await playBuiltin(desktopTarget(payload)).catch(()=>false)) await nativeReply(payload,'failed');
      else if (serverVideo(useLibraryStore.getState().playerSession)?.request === payload.request) {
        if (timer?.mode === 'episode') setSleepTimer('episode');
        else if (timer) {
          if (timer.endsAt <= Date.now()) void pauseForPrompt('sleep-ended');
          else setSleepTimer(timer.minutes, timer.endsAt);
        }
        if (payload.tools) void getPlaybackDetails(payload);
      }
    }),
    listen<{request:string;action:'seek'|'pause'|'resume';position?:number}>('server-video-control', ({payload}) => {
      const active = serverVideo(useLibraryStore.getState().playerSession);
      if (active?.request !== payload.request || handoffControl(active, payload.action, payload.position)) return;
      if (payload.action === 'seek' && Number.isFinite(payload.position)) void playerCommand('seek',payload.position!,'absolute+exact');
      else if (payload.action === 'pause' || payload.action === 'resume') void playerSet('pause',payload.action==='pause'?'yes':'no');
    }),
    listen<Parameters<typeof updateServerQueue>[0]>('server-video-queue',({payload})=>updateServerQueue(payload)),
    listen<string>('server-video-stop', ({payload})=>{
      if (serverVideo(useLibraryStore.getState().playerSession)?.request===payload) void closeBuiltin();
    }),
    listen<ProgressPayload>('vlc-progress', async ({ payload }) => {
      const store = useLibraryStore.getState();
      const session = vlcSession;
      if (session?.intent !== payload.launch_id || session.profileId !== store.activeProfile?.id) return;
      store.setPlayback({ active: true, type: payload.media_type, id: payload.media_id, time: payload.time, length: payload.length, paused: payload.paused });
      countWatchTime(payload.media_type, payload.media_id, payload.time);
      if (Date.now() - lastSave > 15000) {
        lastSave = Date.now();
        void flushWatchTime();
      }
      try {
        const at = positionChangedAt(session, payload.time);
        const outcome = await recordProgress(payload.media_type, payload.media_id, payload.time, payload.length, session.profileId, at);
        if (outcome !== 'ignored' && vlcSession === session && session.profileId === useLibraryStore.getState().activeProfile?.id) {
          store.patchProgress(payload.media_type, payload.media_id, payload.time, payload.length, undefined, at);
        }
      } catch (e) {
        console.warn('[player] progress save failed', e);
      }
    }),
    listen<ExitedPayload>('vlc-exited', async ({ payload }) => {
      const store = useLibraryStore.getState();
      const session = vlcSession;
      if (session?.intent !== payload.launch_id) return;
      vlcSession = null;
      store.setPlayback({ active: false, type: null, id: null, time: 0, length: 0 });
      const saved = flushWatchTime();
      tick = null;
      playingFor = undefined;
      try {
        const at = positionChangedAt(session, payload.final_time);
        await recordProgress(payload.media_type, payload.media_id, payload.final_time, payload.length, session.profileId, at);
      } catch (e) {
        console.warn('[player] final save failed', e);
      }
      await saved;
      await store.reload();
    }),

    listen<BuiltinPlayerState>('player-state', ({ payload }) => {
      const store = useLibraryStore.getState();
      if (!store.playerSession) return;
      if (payload.load_id && payload.load_id !== store.playerSession.loadId) return;
      store.setPlayerState(payload);
      if (surfaceWaiting && surfaceWaiting === payload.load_id && videoShowing(payload)) setVideoSurface(true);
      if (store.playerSession.target.type === 'live') {
        if (playingLive(payload)) {
          if (payload.time > 1 && useLiveStore.getState().playbackError) useLiveStore.setState({ playbackError: '' });
          const target = store.playerSession.target;
          const health = useLiveStore.getState().playlists.find((p) => p.id === target.playlistId)?.health[target.id];
          if (payload.time > 1 && health?.state !== 'verified') verifiedChannel(target.playlistId, target.id);
        }
        countLiveTime(playingLive(payload) || playingLive(useLiveStore.getState().multiviewState));
        return;
      }
      const remote=serverVideo(store.playerSession);
      if (remote) { if (!isHandedOff(remote)) void nativePosition(remote,payload); return; }
      if (payload.loaded) positionChangedAt(store.playerSession, payload.eof ? payload.duration : payload.time);
      if (payload.loaded && !payload.paused) countWatchTime(store.playerSession.target.type, store.playerSession.target.id, payload.time, payload.speed);
      // Persist the resume point every few seconds (and right away at the end).
      if (payload.loaded && payload.duration > 0 && (payload.eof || Date.now() - lastSave > 5000)) {
        lastSave = Date.now();
        void saveBuiltinProgress();
        void flushWatchTime();
      }
    }),
    listen<LiveMultiviewState>('player-multiview-state', ({ payload }) => {
      const { playerSession: session, playerState } = useLibraryStore.getState();
      if (session?.loadId === payload.loadId && 'multiview' in session && session.multiview) {
        useLiveStore.setState({ multiviewState: payload });
        countLiveTime(playingLive(playerState) || playingLive(payload));
      }
    }),
    listen<string>('player-tracks', ({ payload }) => {
      try {
        useLibraryStore.getState().setPlayerTracks(JSON.parse(payload) as PlayerTrack[]);
        syncAudioFilters();
      } catch {
        /* ignore malformed track lists */
      }
    }),
    listen<string>('player-chapters', ({ payload }) => {
      try {
        const list = JSON.parse(payload) as { title?: string; time: number }[];
        useLibraryStore.getState().setPlayerChapters(list.map((c) => ({ title: c.title ?? '', time: c.time })));
      } catch {
        /* ignore */
      }
    }),
    listen<{ message: string; load_id?: string }>('player-error', ({ payload }) => {
      const store = useLibraryStore.getState();
      if (payload.load_id && payload.load_id !== store.playerSession?.loadId) return;
      const remote=serverVideo(store.playerSession);
      if (remote) {
        if (!rejectReplacement(remote, payload.message)) void closeServerPlayback('failed');
        return;
      }
      store.toast(`Playback error: ${payload.message}`, 'error');
      if (store.playerSession?.target.type === 'live') { useLiveStore.setState({ playbackError: 'The stream could not be played.' }); return; }
      if (!store.playerState?.loaded) void closeBuiltin();
    }),
    listen<BuiltinPlayerState>('player-closed', ({ payload }) => {
      if (!payload?.load_id || payload.load_id !== useLibraryStore.getState().playerSession?.loadId) return;
      const remote=serverVideo(useLibraryStore.getState().playerSession);
      if (remote) {
        if (rejectReplacement(remote, 'The new stream closed.')) return;
        if (!isHandedOff(remote)) void nativePosition(remote,payload,true);
        void finishConnected(remote,false).then(() => nativeReply(remote,'closed'));
      }
      finishSession();
    }),
    // Screen locked, display asleep or the computer going to sleep (lid closed).
    listen<{ reason: 'lock' | 'display' | 'sleep' }>('system-pause', ({ payload }) => {
      if (!useLibraryStore.getState().settings.pause_on_lock) return;
      pauseUnseenVideo(payload.reason === 'lock' ? 'the screen locked' : payload.reason === 'sleep' ? 'the computer went to sleep' : 'the display went to sleep', true);
    }),
    // The window was closed while TruongFlix keeps running in the background: a video in it
    // would carry on unseen. VLC has its own window, so it plays on.
    listen('window-hidden', () => pauseUnseenVideo('the window was closed', false)),
  ]);
}

/** Pauses the video being watched in TruongFlix (and VLC's, when `vlc`). */
function pauseUnseenVideo(why: string, vlc: boolean) {
  const store = useLibraryStore.getState();
  const movie = serverVideo(store.playerSession);
  if (movie && isHandedOff(movie)) {
    if (vlc && useServerHandoff.getState().current?.kind === 'vlc') handoffControl(movie, 'pause');
    return;
  }
  if (store.playerSession && ((store.playerState && !store.playerState.paused) ||
      ('multiview' in store.playerSession && store.playerSession.multiview))) {
    void playerSet('pause', 'yes');
    store.toast(`Paused because ${why}`, 'info');
  } else if (vlc && store.playback.active) {
    void invoke('pause_vlc');
  }
}

export function disposePlayerEvents() {
  unlisteners.forEach((u) => u());
  unlisteners = [];
  syncKeepAwake(false);
}

/** True while video plays in the built-in player, a multiview pane or VLC. */
export function isPlayingVideo(): boolean {
  const { playerSession: session, playerState: state, playback } = useLibraryStore.getState();
  if (playback.active) return true;
  const handoff = useServerHandoff.getState().current;
  if (handoff?.kind === 'vlc') return handoff.phase === 'playing' || handoff.phase === 'buffering';
  if (!session) return false;
  const playing = (s: BuiltinPlayerState | LiveMultiviewState | null) =>
    !!s?.loaded && !s.paused && !('eof' in s ? s.eof : s.failed);
  if (playing(state)) return true;
  return 'multiview' in session && !!session.multiview && playing(useLiveStore.getState().multiviewState);
}

let keepingAwake = false;
function syncKeepAwake(allow?: unknown) {
  const awake = allow !== false && isPlayingVideo();
  if (awake === keepingAwake) return;
  keepingAwake = awake;
  void invoke('keep_awake', { on: awake }).catch((e) => console.warn('[player] keep awake', e));
}
