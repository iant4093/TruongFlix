import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { useLibraryStore } from '../store/useLibraryStore';
import type { CastDevice, CastState, EpisodeRow, MovieRow, PlayTarget } from '../types/media';
import { epLabel, episodeTarget, followingEpisode } from '../store/selectors';
import { logWatchTime, recordProgress } from './db';
import { closeBuiltin, currentPlaybackIntent, startLimitWatch, stopPlayback } from './player';
import { durationOf, videoPlan, registerStream, releaseStream, streamUrl, type StreamClient } from './streaming';
import { resize } from './tmdb';
import { ensureReachable } from './nas';
import { blockedMessage, limitStatus } from './limits';
import { stillDownloadingMessage } from './torrents';
import { errorMessage } from '../lib/errors';
import { watchMeta } from './watchMeta';
import { holdMediaSource } from './mediaUse';
import { startServerCast } from './serverHandoff';

export type { CastDevice, CastState } from '../types/media';

let token: string | null = null;
let releaseSource: (() => void) | null = null;
let intent = 0;
let activeCastId: number | null = null;
// The TV can still own the previous session while the next stream is prepared.
let receiverId: number | null = null;
let commands = Promise.resolve();

function releaseCastStream() {
  if (token) releaseStream(token);
  token = null;
  releaseSource?.();
  releaseSource = null;
}
function clearCast() {
  activeCastId = null;
  lastTick = null;
  releaseCastStream();
  useLibraryStore.getState().setCast(null);
}

function stopReceiver() {
  // Resolve the ID after any in-flight cast_start has succeeded or failed.
  commands = commands.catch(() => {}).then(async () => {
    const castId = receiverId;
    receiverId = null;
    if (castId != null) await invoke<void>('cast_control', { action: 'stop', value: null, castId }).catch(() => {});
  });
  return commands;
}

// A TV paused for a while asks the PC for nothing; this keeps its stream from expiring meanwhile.
const KEEPALIVE_MS = 5 * 60_000;
window.setInterval(() => {
  if (token) void invoke('stream_touch', { token }).catch(() => {});
}, KEEPALIVE_MS);
let triedCompat = false;
let lastSaved = 0;
let castPosition: { time: number; at: number } | null = null;
let lastTick: { time: number; at: number } | null = null;

export async function discoverDevices(): Promise<CastDevice[]> {
  return invoke<CastDevice[]>('cast_discover');
}

function rowFor(target: PlayTarget): MovieRow | EpisodeRow | undefined {
  const { movies, episodes } = useLibraryStore.getState();
  return target.type === 'movie' ? movies.find((m) => m.id === target.id) : episodes.find((e) => e.id === target.id);
}

function describe(target: PlayTarget) {
  const { allItems, episodesBySeries, incompleteFiles } = useLibraryStore.getState();
  if (target.type === 'movie') {
    const item = allItems.find((i) => i.kind === 'movie' && i.versions.some((v) => v.id === target.id));
    return { title: item?.title ?? target.label, subtitle: item?.year ? String(item.year) : null, image: resize(item?.backdrop ?? item?.poster ?? null, 'w780'), next: null };
  }
  const row = rowFor(target) as EpisodeRow | undefined;
  const show = row ? allItems.find((i) => i.kind === 'tv' && i.id === row.series_id) : undefined;
  const list = row ? (episodesBySeries.get(row.series_id) ?? []) : [];
  const n = row ? followingEpisode(row, list, incompleteFiles) : undefined;
  return {
    title: show?.title ?? target.label,
    subtitle: row ? `${epLabel(row)} · ${row.title}` : null,
    image: resize(row?.still_path ?? show?.backdrop ?? null, 'w780'),
    next: n && show ? episodeTarget(n, show) : null,
  };
}

/** The profile that started the cast: switching profiles on the PC doesn't move its progress. */
let castFor: number | undefined;

/** Only a deliberate handoff to the TV should close a local player. A retry, seek or
 * automatic next episode belongs to the existing cast, even if another movie is open. */
export async function castTo(device: CastDevice, target: PlayTarget, start = target.startTime) {
  if (target.serverVideo) {
    const { playerSession, cast } = useLibraryStore.getState();
    if (!target.serverVideo.tools || !playerSession || playerSession.target.type === 'live' ||
        playerSession.target.serverVideo?.request !== target.serverVideo.request) return;
    if (cast) await stopCasting();
    else ++intent;
    return startServerCast(target.serverVideo, device);
  }
  return startCast(device, target, start, true);
}

async function startCast(device: CastDevice, target: PlayTarget, start: number, handoff: boolean, client?: StreamClient, knownDuration = 0) {
  const castId = ++intent;
  const store = useLibraryStore.getState();
  let localIntent = currentPlaybackIntent();
  const superseded = () => castId !== intent || store.activeProfile?.id !== useLibraryStore.getState().activeProfile?.id
    || (handoff && localIntent !== currentPlaybackIntent());
  const limit = await limitStatus(store.activeProfile);
  if (superseded()) return;
  if (limit.blocked) return store.toast(blockedMessage(store.activeProfile!, limit.blocked), 'error');
  if (store.incompleteFiles.has(target.filePath)) return store.toast(stillDownloadingMessage(target.label), 'info');
  if (!(await ensureReachable(target.filePath)) || superseded()) return;
  const row = rowFor(target);
  if (!row) return store.toast('That file isn’t in the library anymore', 'error');
  if (handoff) {
    // Both stops advance the local intent synchronously. A later Play while they finish wins.
    if (store.playerSession) {
      const closing = closeBuiltin();
      localIntent = currentPlaybackIntent();
      await closing;
      if (superseded()) return;
    }
    const stopping = stopPlayback();
    localIntent = currentPlaybackIntent();
    await stopping.catch(() => {});
    if (superseded()) return;
  }
  if (rowFor(target)?.file_path !== row.file_path || row.file_path !== target.filePath)
    return store.toast('The file moved. Open the title again to cast it.', 'error');
  const release = holdMediaSource(row.file_path);
  if (!release) return store.toast('This file is being moved. Try casting again in a moment.', 'info');
  activeCastId = castId;
  castFor = store.activeProfile?.id;
  castPosition = null;
  lastSaved = 0;
  // The daily limit and bedtime are checked while it plays on the TV too, not only when it starts.
  startLimitWatch();
  releaseCastStream();
  releaseSource = release;
  lastTick = null;
  if (!client) triedCompat = false;

  const kind: StreamClient = client ?? (device.kind === 'chromecast' ? 'chromecast' : 'dlna');
  const info = describe(target);
  // A compatibility retry or seek can reopen the same file at a new
  // offset. Carry the receiver's full length across those opens only.
  const duration = durationOf(row) || knownDuration;
  store.setCast({ device, target, ...info, state: 'connecting', time: start, duration, offset: 0, message: null, converting: kind === 'dlna-compat' });
  try {
    const { options: plan } = await videoPlan(row, kind);
    if (castId !== activeCastId) return;
    useLibraryStore.getState().patchCast({ converting: plan.format !== 'direct' });
    const prepared = await registerStream(row.file_path, plan);
    if (castId !== activeCastId) {
      releaseStream(prepared);
      return;
    }
    token = prepared;
    const url = await streamUrl(prepared, plan.format === 'direct' ? 0 : start, device.host);
    if (castId !== activeCastId) return;
    const contentType = plan.format === 'hls' ? 'application/x-mpegurl' : plan.format === 'ts' ? 'video/mp2t' : mimeFor(row.file_path);
    const seekable = plan.format !== 'ts';
    useLibraryStore.getState().patchCast({ offset: url.offset, time: Math.max(0, start - url.offset) });
    commands = commands.catch(() => {}).then(async () => {
      if (castId !== activeCastId) return;
      const previous = receiverId;
      receiverId = castId;
      await invoke('cast_start', {
        castId,
        device,
        media: { url: url.url, content_type: contentType, title: info.title, subtitle: info.subtitle, image: info.image, start: seekable ? start : 0, duration: Math.max(0, duration - url.offset) },
      }).catch(error => {
        if (receiverId === castId) receiverId = previous;
        throw error;
      });
    });
    await commands;
  } catch (e) {
    if (castId !== activeCastId) return;
    clearCast();
    store.toast(errorMessage(e), 'error');
    await stopReceiver();
  }
}

function mimeFor(path: string) {
  const ext = path.split('.').pop()?.toLowerCase();
  return ext === 'mp4' || ext === 'm4v' ? 'video/mp4' : ext === 'webm' ? 'video/webm' : ext === 'avi' ? 'video/x-msvideo' : ext === 'ts' ? 'video/mp2t' : 'video/x-matroska';
}

export function castControl(action: 'play' | 'pause' | 'stop' | 'volume', value?: number) {
  if (activeCastId == null) return;
  void invoke('cast_control', { action, value: value ?? null, castId: activeCastId }).catch(() => {});
}

/** Seeks to an absolute time; direct and VOD HLS streams seek natively on the TV. */
export async function castSeek(time: number) {
  const cast = useLibraryStore.getState().cast;
  if (!cast || activeCastId == null) return;
  const t = Math.max(0, cast.duration > 0 ? Math.min(time, cast.duration - 5) : time);
  if (!triedCompat) {
    void invoke('cast_control', { action: 'seek', value: t, castId: activeCastId }).catch(() => {});
    return;
  }
  await startCast(cast.device, cast.target, t, false, 'dlna-compat', cast.duration);
}

export async function stopCasting() {
  ++intent;
  if (activeCastId == null) return;
  const saved = saveProgress(true);
  clearCast();
  await Promise.all([saved, stopReceiver()]);
  void useLibraryStore.getState().reload();
}

async function saveProgress(force = false) {
  const cast = useLibraryStore.getState().cast;
  if (!cast || !cast.duration || (cast.state !== 'playing' && cast.state !== 'paused')) return;
  const absolute = cast.offset + cast.time;
  const now = Date.now();
  if (castPosition?.time !== absolute) castPosition = { time: absolute, at: now };
  if (!force && now - lastSaved < 10_000) return;
  lastSaved = now;
  const profile = castFor;
  const at = castPosition.at;
  const outcome = await recordProgress(cast.target.type, cast.target.id, absolute, cast.duration, profile, at).catch(() => 'ignored');
  const store = useLibraryStore.getState();
  if (outcome !== 'ignored' && store.activeProfile?.id === profile) store.patchProgress(cast.target.type, cast.target.id, absolute, cast.duration, undefined, at);
}

let started = false;

export async function initCastEvents() {
  if (started) return;
  started = true;
  await listen<{ token: string; message: string }>('cast-stream-error', ({ payload }) => {
    if (payload.token !== token || activeCastId == null) return;
    ++intent;
    clearCast();
    useLibraryStore.getState().toast(payload.message, 'error');
    void stopReceiver();
  });
  await listen<{ cast_id: number; state: CastState['state']; time: number; duration: number; message: string | null }>('cast-status', ({ payload }) => {
    const store = useLibraryStore.getState();
    const cast = store.cast;
    const terminal = payload.state === 'ended' || payload.state === 'idle' || payload.state === 'error';
    if (terminal && payload.cast_id === receiverId) receiverId = null;
    if (!cast || payload.cast_id !== activeCastId) return;
    // The receiver reports a stream-relative length and can omit it on
    // later status updates. Keep the scanned or previously learned length.
    const duration = cast.duration || (Number.isFinite(payload.duration) && payload.duration > 0
      ? cast.offset + payload.duration : 0);
    if (terminal) {
      // Drop the controls and source lease together, even if loading the next
      // episode fails. A late event for this receiver cannot affect a new cast.
      const current = payload.cast_id === intent;
      const owner = castFor;
      if (payload.state === 'idle') void saveProgress(true);
      clearCast();
      if (payload.state === 'ended') {
        if (duration > 0) void recordProgress(cast.target.type, cast.target.id, duration, duration, owner)
          .then(() => useLibraryStore.getState().reload()).catch(() => {});
        if (current && cast.next && owner === store.activeProfile?.id)
          void startCast(cast.device, cast.next, cast.next.startTime, false);
      } else if (current && payload.state === 'error' && cast.device.kind === 'dlna' && !cast.converting && !triedCompat) {
        triedCompat = true;
        store.toast(`${cast.device.name} couldn’t play the original file. Converting it for the TV…`, 'info');
        void startCast(cast.device, cast.target, cast.time || cast.target.startTime, false, 'dlna-compat', duration);
      } else if (current && (payload.message || payload.state === 'error')) {
        store.toast(payload.message || 'Couldn’t play on the TV.', payload.state === 'error' ? 'error' : 'info');
      }
      return;
    }
    store.patchCast({ state: payload.state, time: payload.time, duration, message: payload.message ?? null });
    // Viewing time for Wrapped and kids' limits, counted while it actually plays.
    if (payload.state === 'playing') {
      const now = Date.now();
      if (lastTick && payload.time > lastTick.time && payload.time - lastTick.time < (now - lastTick.at) / 1000 + 3) {
        const seconds = payload.time - lastTick.time;
        const info = describe(cast.target);
        const meta = watchMeta(cast.target.type, cast.target.id) ?? { title: info.subtitle?.split(' · ')[1] ?? info.title, series_id: null, series_title: cast.target.type === 'episode' ? info.title : null, genres: [], season: null, episode: null, poster: null };
        void logWatchTime(cast.target.type, cast.target.id, seconds, meta, castFor);
      }
      lastTick = { time: payload.time, at: now };
      void saveProgress();
    } else {
      lastTick = null;
    }
    if (payload.state === 'paused') void saveProgress(true);
  });
}
