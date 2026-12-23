import { errorMessage } from '../lib/errors';
import { isQualityLevel, isQualityRes } from '../lib/quality';
import { sameAppearance, subtitleAppearance } from '../lib/subtitleAppearance';
import type { PlaybackDetails, StreamChange } from '../remote/desktopPlayback';
import { useLibraryStore } from '../store/useLibraryStore';
import type { BuiltinPlayerState } from '../types/media';
import { playBuiltin, syncSubtitleStyle } from './player';
import { serverTool } from './serverTools';
import { desktopTarget, serverSubtitleDelay, serverVideo, type ServerVideo } from './serverVideo';

type Replacement = PlaybackDetails & { id: string; path: string; aid: number | null; sid: number; sidecars: string[]; subStyle?: ServerVideo['subStyle'] };
const store = useLibraryStore.getState;
const current = () => serverVideo(store().playerSession);
const id = (n: number) => Number.isSafeInteger(n) && n >= 0;
const text = (s: unknown) => typeof s === 'string';

/** Treat even a paired server as an external origin. Only display fields, no
 * renderable HTML, URLs, local file names or command strings, are accepted. */
export function playbackDetails(data: PlaybackDetails): PlaybackDetails {
  const tracks = (list: PlaybackDetails['audioTracks']) => Array.isArray(list) &&
    list.every(t => t && id(t.id) && text(t.label) && (t.detail == null || text(t.detail)) && (t.lang == null || text(t.lang)));
  if (!data || !['direct', 'hls'].includes(data.mode) || !isQualityRes(data.quality?.res) ||
      !isQualityLevel(data.quality?.level) || !Array.isArray(data.qualities) ||
      !data.qualities.every(q => q && isQualityRes(q.res) && text(q.label)) ||
      !isQualityLevel(data.preferredLevel) || !tracks(data.audioTracks) || !tracks(data.subTracks) ||
      !Array.isArray(data.chapters) || data.chapters.some(c => !c || !text(c.title) || !Number.isFinite(c.time) || c.time < 0) ||
      (data.subtitleLanguages != null && (!Array.isArray(data.subtitleLanguages) ||
        data.subtitleLanguages.some(l => !l || !text(l.code) || !text(l.name)))) ||
      (data.askAfter != null && !id(data.askAfter))) throw Error('The server returned invalid playback details.');
  const { mode, quality, qualities, audioTracks, subTracks, chapters, stinger, askAfter, subtitleLanguages, subtitleLanguage,
    keepEpisodes, previews, deviceOnly, preferredLevel, prepareNext } = data;
  return { mode, quality, qualities, audioTracks, subTracks, chapters, stinger, askAfter, subtitleLanguages, subtitleLanguage,
    keepEpisodes, previews, deviceOnly, preferredLevel, prepareNext };
}

export function updateMovie(movie: ServerVideo, patch: Partial<ServerVideo>) {
  const session = store().playerSession;
  if (!session || session.target.type === 'live' || session.target.serverVideo?.request !== movie.request ||
    session.target.serverVideo.path !== movie.path) return;
  const target = { ...session.target, serverVideo: { ...session.target.serverVideo, ...patch } };
  store().setPlayerSession({ ...session, target, next: session.next && { ...session.next, serverVideo: target.serverVideo } });
}

export async function getPlaybackDetails(movie: ServerVideo, operation: 'details' | 'device' = 'details') {
  try {
    const playback = playbackDetails(await serverTool<PlaybackDetails>(movie, operation));
    updateMovie(movie, { playback });
  } catch (e) {
    if (current()?.path === movie.path) store().toast(errorMessage(e), 'error');
  }
}

export async function setServerSpeed(movie: ServerVideo, speed: number) {
  try {
    await serverTool(movie, 'speed', { speed });
  } catch (e) {
    if (current()?.request === movie.request) store().toast(errorMessage(e), 'error');
  }
}

export async function setServerAppearance(movie: ServerVideo, style: NonNullable<ServerVideo['subStyle']>) {
  const active = current();
  const subStyle = subtitleAppearance(style);
  if (!subStyle || !active?.tools || active.changing || active.request !== movie.request || active.path !== movie.path) return;
  // Converted captions are already part of the video. Keep the previous
  // stream and profile choices until the replacement actually renders.
  if (active.hls && active.sid) return changeServerStream(active, { subStyle });
  try {
    const reply = await serverTool(active, 'subStyle', subStyle);
    if (!sameAppearance(reply, subStyle)) throw Error('Could not save the subtitle appearance.');
    if (current()?.path !== active.path) return;
    updateMovie(active, { subStyle });
    syncSubtitleStyle();
  } catch (e) {
    if (current()?.path === active.path) store().toast(errorMessage(e), 'error');
  }
}

export async function setServerSkip(movie: ServerVideo, on: boolean) {
  try {
    const response = await serverTool<{ on: boolean }>(movie, 'skip', { on });
    if (response?.on !== on) throw Error('Could not save the auto-skip setting.');
    updateMovie(movie, { skip: on });
  } catch (e) {
    if (current()?.request === movie.request) store().toast(errorMessage(e), 'error');
  }
}

let opening: { path: string; reject: (e: Error) => void } | undefined;
export function rejectReplacement(movie: ServerVideo, reason: string) {
  if (opening?.path !== movie.path) return false;
  opening.reject(Error(reason));
  return true;
}

function restoreAt(movie: ServerVideo, state: BuiltinPlayerState): ServerVideo {
  return { ...movie, start: state.time, speed: state.speed, paused: state.paused, delay: state.sub_delay };
}

/** The original grant stays valid until the replacement actually displays a
 * frame. If a converter or decoder fails, restore the same paused position. */
export async function changeServerStream(movie: ServerVideo, change: StreamChange) {
  const before = current();
  if (!before?.tools || before.changing || before.path !== movie.path) return;
  updateMovie(before, { changing: true });
  let replacement: Replacement | undefined;
  let previous: ServerVideo | undefined;
  let timer: number | undefined;
  let unsubscribe: (() => void) | undefined;
  let candidate: ServerVideo | undefined;
  try {
    const subDelay = change.sid === 0 ? 0 : serverSubtitleDelay(before, store().playerState, change.subDelay);
    replacement = await serverTool<Replacement>(before, 'stream', { ...change, subDelay });
    const active = current();
    const state = store().playerState;
    if (!state?.loaded || active?.path !== before.path) throw Error('Playback changed.');
    const playback = playbackDetails(replacement);
    if (change.subStyle && (!sameAppearance(replacement.subStyle, change.subStyle) || (!!before.sid && !replacement.sid)))
      throw Error('Could not apply the subtitle appearance.');
    if (!id(replacement.sid) || (replacement.aid != null && !id(replacement.aid)) ||
      !Array.isArray(replacement.sidecars) || replacement.sidecars.length > 16 ||
      replacement.sidecars.some(name => typeof name !== 'string' || !/^sub-\d{1,10}\.(?:srt|vtt|ass|ssa)$/.test(name)) ||
      (playback.mode === 'hls') !== replacement.path.endsWith('/index.m3u8')) throw Error('Invalid stream selection.');
    previous = restoreAt(active, state);
    candidate = {
      ...previous, path: replacement.path, hls: playback.mode === 'hls', playback, aid: replacement.aid ?? undefined,
      sid: replacement.sid, sidecars: replacement.sidecars,
      subStyle: subtitleAppearance(change.subStyle) ?? previous.subStyle,
      renderedDelay: playback.mode === 'hls' ? subDelay : undefined,
      delay: playback.mode === 'direct' ? subDelay : undefined,
    };
    const path = candidate.path;
    const ready = new Promise<void>((resolve, reject) => {
      opening = { path, reject };
      timer = window.setTimeout(() => reject(Error('The new stream did not start.')), 45000);
      unsubscribe = useLibraryStore.subscribe(s => {
        const source = serverVideo(s.playerSession);
        if (!source || source.request !== movie.request) return reject(Error('Playback ended.'));
        if (source.path !== path || !s.playerState?.loaded || !s.playerState.rendered) return;
        if (s.playerState.load_id === s.playerSession?.loadId) resolve();
      });
    });
    await Promise.all([ready, playBuiltin(desktopTarget(candidate))]);
    if (current()?.path !== path) return;
    const updated = await serverTool<PlaybackDetails>(candidate, 'commit', { id: replacement.id });
    // The old grant is gone even if the server's refreshed labels are malformed.
    replacement = undefined;
    previous = undefined;
    updateMovie(candidate, { playback: playbackDetails(updated) });
  } catch (e) {
    if (replacement && current()?.request === movie.request) {
      await serverTool(movie, 'discard', { id: replacement.id }).catch(() => {});
    }
    if (previous && candidate && current()?.path === candidate.path) {
      opening = undefined;
      const active = current()!;
      await playBuiltin(desktopTarget({ ...previous, queue: active.queue, next: active.next, changing: false }));
    }
    if (current()?.request === movie.request) store().toast(errorMessage(e), 'error');
  } finally {
    if (opening?.path === candidate?.path) opening = undefined;
    clearTimeout(timer);
    unsubscribe?.();
    const last = current();
    if (last?.request === movie.request && last.changing) updateMovie(last, { changing: false });
  }
}
