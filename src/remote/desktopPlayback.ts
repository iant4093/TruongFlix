import { isQualityLevel, isQualityRes, type Quality } from '../lib/quality';
import { chooseLanguage, playbackSpeeds } from '../lib/profileSync';
import { currentChoices, editChoices } from '../lib/profileStore';
import { sameAppearance, subtitleAppearance } from '../lib/subtitleAppearance';
import { api } from './api';
import { desktopEpisode } from './desktopEpisode';
import { desktopParty, partyTarget } from './desktopParty';
import { deviceQuality, savedQuality, saveQuality, setDeviceQuality } from './qualityPref';
import type { RemotePlayable, RemoteStream } from './types';
import { browserVideoFormats } from './videoFormats';

type Auth = { profile: number; key?: string };
export type CompatibilityMode = 'web' | 'party' | 'failed' | 'fallback';

/** Explicit web playback sticks. An automatic fallback belongs to the failed
 * title, unless navigating away would tear down an active web watch party. */
export function nextPlaybackMode(mode: CompatibilityMode | undefined, current: RemotePlayable, next: RemotePlayable, inRoom?: boolean): CompatibilityMode | undefined {
  if (mode === 'web') return 'web';
  if (inRoom || (mode && current.type === next.type && current.id === next.id && current.alternate === next.alternate)) return 'fallback';
  return undefined;
}
export type PlaybackDetails = Pick<RemoteStream,
  'mode' | 'quality' | 'qualities' | 'audioTracks' | 'subTracks' | 'chapters' | 'stinger' | 'askAfter' |
  'subtitleLanguages' | 'subtitleLanguage' | 'keepEpisodes' | 'previews'
> & { prepareNext?: boolean; deviceOnly: boolean; preferredLevel: Quality['level'] };

type Source = { token: string; sidecars: string[]; hls: boolean };
type Reply = { result: unknown; source?: Source };
type Pending = { id: string; stream: RemoteStream; change: StreamChange; subtitleId?: number; committing?: boolean };
export type StreamChange = {
  quality?: Quality;
  aid?: number;
  sid?: number;
  subtitleId?: number;
  language?: string;
  deviceOnly?: boolean;
  subDelay?: number;
  subStyle?: RemoteStream['subStyle'];
};

export const operationId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');

export function trackFiles(s: RemoteStream) {
  const files: string[] = [];
  if (s.mode === 'hls') return files;
  // Reserve a place for an explicit choice even if it is the 17th track.
  for (const track of s.subTracks) {
    const name = track.url?.split('/').at(-1);
    if (!name || !/^sub-\d{1,10}\.(srt|ass|ssa|vtt)$/.test(name) || !name.startsWith('sub-' + track.id + '.')) continue;
    if (track.id === s.sid) files.unshift(name);
    else if (files.length < 16) files.push(name);
  }
  return files.slice(0, 16);
}

function details(stream: RemoteStream, profile: number): PlaybackDetails {
  const { mode, quality, qualities, audioTracks, subTracks, chapters, stinger, askAfter,
    subtitleLanguages, subtitleLanguage, keepEpisodes, previews } = stream;
  const device = deviceQuality(profile);
  return {
    mode, quality, qualities: qualities.map(q => q.res === 'original' ? { ...q, asIs: true } : q),
    audioTracks, subTracks: subTracks.map(({ url: _, ...track }) => track),
    chapters, stinger, askAfter, subtitleLanguages, subtitleLanguage, keepEpisodes, previews,
    deviceOnly: !!device, preferredLevel: (device ?? savedQuality())?.level ?? 'high',
  };
}

export function nativePlan(quality?: Quality, convert = false) {
  // A complete timeline lets mpv seek on the original clock, including on a
  // standalone host whose browser streams otherwise grow from the last seek.
  const hls = convert || (!!quality && quality.res !== 'original');
  return {
    formats: [...new Set(['mp4:h264:aac', ...browserVideoFormats()])],
    native: !hls,
    ...(hls && { forceConversion: true, desktopVod: true, noBFrames: true }),
    quality,
  };
}

export function supportedStream(stream: RemoteStream, tools: boolean) {
  return (stream.native && stream.mode === 'direct') ||
    (tools && stream.mode === 'hls' && !stream.growing && !stream.offset && !stream.remux &&
      stream.url === '/stream/' + stream.token + '/index.m3u8');
}

export function rememberTrack(stream: RemoteStream, kind: 'aid' | 'sid', id: number | undefined, lang?: string) {
  if (id != null) stream[kind] = id;
  const scope = stream.trackScope;
  if (!scope) return;
  const track = (kind === 'sid' ? stream.subTracks : stream.audioTracks).find(t => t.id === id);
  editChoices(chooseLanguage(scope, currentChoices().languages?.[scope], kind === 'aid' ? 'audio' : 'sub', id === 0 ? 'off' : lang ?? track?.lang));
}

/** This runs in the server's own window. Its session is never sent to the desktop. */
export function desktopTools(
  auth: Auth,
  target: RemotePlayable,
  stream: RemoteStream,
  signal: AbortSignal,
  position: () => number,
  release: (token: string) => Promise<unknown>,
  replace: (next: RemotePlayable) => void,
  commit: (apply: () => void) => Promise<void>,
  episodes: { allowed: boolean; queued: () => boolean; updateNext: () => void; open: (key: string) => void },
  initialSubtitleId?: number,
) {
  const playback = (source: RemoteStream): PlaybackDetails => ({
    ...details(source, auth.profile),
    prepareNext: episodes.allowed && !episodes.queued() && target.type === 'episode',
  });
  let pending: Pending | undefined;
  let casting: string | undefined;
  let preparing: { id: string; operation: string; cast: boolean; cancelled: boolean } | undefined;
  function cancel() {
    if (!preparing || preparing.cancelled) return;
    preparing.cancelled = true;
    void api('/play/cancel', { body: { operation: preparing.operation }, keepalive: true }).catch(() => {});
  }
  let closed = false;
  let download = initialSubtitleId && stream.sid ? { id: initialSubtitleId, sid: stream.sid } : undefined;

  const prepare = async (id: string, change: StreamChange, cast: boolean, compatible: boolean) => {
    if (preparing || pending || casting) throw Error('Another player change is in progress.');
    const { aid = stream.aid, sid = stream.sid } = change;
    const appearance = subtitleAppearance(change.subStyle);
    if (change.subStyle !== undefined && !appearance) throw Error('Choose a valid subtitle appearance.');
    if (appearance) change = { ...change, subStyle: appearance };
    const quality = cast ? (compatible ? { res: '1080', level: 'medium' } as const : stream.quality)
      : change.deviceOnly === false ? savedQuality() ?? { res: 'original', level: 'high' } as const
      : change.quality ?? stream.quality;
    if (!isQualityRes(quality?.res) || !isQualityLevel(quality?.level)) throw Error('Choose a playback quality.');
    // A saved subtitle may have a different track number on the next probe.
    // Prefer its stable ID unless the viewer picked a different track in mpv.
    const selected = change.sid == null
      ? change.subtitleId ?? (download?.sid === sid ? download?.id : undefined)
      : undefined;
    // A TV chooses its own default from a direct file, which need not be track 1.
    const convert = cast && (compatible || !!sid || stream.audioTracks.length > 1 || (aid != null && aid > 1));
    const request = { id, operation: operationId(), cast, cancelled: false };
    preparing = request;
    const body = {
      ...auth, ...nativePlan(quality, convert), type: target.type, id: target.id, alternate: target.alternate, operation: request.operation,
      pairedToken: stream.token, casting: cast, start: position(),
      aid, sid: selected == null ? sid : undefined, subtitleId: selected,
      subDelay: change.subDelay, subStyle: appearance ?? subtitleAppearance(stream.subStyle),
    };
    let result: RemoteStream;
    try {
      result = await api<RemoteStream>('/play', { body, signal, timeout: 180000 });
    } catch (error) {
      cancel();
      throw error;
    } finally {
      preparing = undefined;
    }
    if (closed || request.cancelled || !supportedStream(result, true) || (result.mediaVersion && stream.mediaVersion && result.mediaVersion !== stream.mediaVersion)) {
      await release(result.token);
      throw Error('This quality is unavailable. Try the original file.');
    }
    const source = { token: result.token, sidecars: cast ? [] : trackFiles(result), hls: result.mode === 'hls' };
    if (cast) {
      casting = result.token;
      const mime = result.container === 'mkv' ? 'video/x-matroska' : result.container === 'webm' ? 'video/webm' : 'video/mp4';
      return { source, result: { mode: result.mode, duration: result.duration, mime } };
    }
    if (appearance && (!sameAppearance(result.subStyle, appearance) || (!!sid && !result.sid))) {
      await release(result.token);
      throw Error('The server could not apply the subtitle appearance.');
    }
    pending = { id, stream: result, change, subtitleId: selected };
    return { source, result: { ...playback(result), aid: result.aid, sid: result.sid, sidecars: source.sidecars, subStyle: appearance } };
  };

  async function run(id: string, operation: string, input: unknown): Promise<Reply> {
    if (closed || signal.aborted) throw Error('Playback ended.');
    const args = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
    if ((target.extra || target.alternate) && ['party', 'partySwitch', 'episodePicks', 'episodeNext', 'episodeKeep'].includes(operation))
      throw Error('This action is unavailable for this version.');
    if (operation.startsWith('episode')) {
      return { result: await desktopEpisode(auth, target, stream, operation, input, episodes, signal) };
    }
    switch (operation) {
      case 'details':
        return { result: playback(stream) };
      case 'speed':
        if (typeof args.speed !== 'number' || !playbackSpeeds.includes(args.speed)) throw Error('Choose a playback speed.');
        editChoices({ speed: args.speed });
        return { result: { speed: args.speed } };
      case 'skip':
        if (typeof args.on !== 'boolean') throw Error('Choose an auto-skip preference.');
        editChoices({ skipIntro: args.on });
        stream.skipIntro = args.on;
        return { result: { on: args.on } };
      case 'subStyle': {
        const value = subtitleAppearance(args);
        if (!value || (stream.mode === 'hls' && stream.sid) || preparing || pending) throw Error('Cannot change the subtitle appearance now.');
        editChoices({ subStyle: value });
        stream.subStyle = value;
        return { result: value };
      }
      case 'device':
        setDeviceQuality(auth.profile, stream.quality);
        return { result: playback(stream) };
      case 'party':
        return { result: await desktopParty(auth, target, input) };
      case 'partySwitch':
        replace(partyTarget(input));
        return { result: { ok: true } };
      case 'subtitles':
      case 'subtitleSelect': {
        const select = operation === 'subtitleSelect';
        const body = { ...auth, token: stream.token, language: args.language, fileId: args.fileId };
        return { result: await api(select ? '/play/subtitles/select' : '/play/subtitles', { body, signal, timeout: 30000 }) };
      }
      case 'cast':
        return prepare(id, { subDelay: typeof args.subDelay === 'number' ? args.subDelay : undefined }, true, args.compatible === true);
      case 'castStop': {
        if (preparing?.cast) cancel();
        const token = casting;
        casting = undefined;
        if (token) await release(token);
        return { result: { ok: true } };
      }
      case 'stream':
        return prepare(id, args as StreamChange, false, false);
      case 'commit':
      case 'discard': {
        if (operation === 'discard' && preparing && !preparing.cast && preparing.id === args.id) {
          cancel();
          return { result: { ok: true } };
        }
        if (!pending || pending.id !== args.id) throw Error('Playback changed.');
        const ticket = pending;
        const { stream: next, change, subtitleId } = ticket;
        if (operation === 'discard') {
          pending = undefined;
          await release(next.token);
          return { result: { ok: true } };
        }
        if (ticket.committing) throw Error('Another player change is in progress.');
        ticket.committing = true;
        await commit(() => {
          // A timeout or close can discard this exact replacement while the
          // viewer finishes sending the original stream's watch progress.
          if (closed || signal.aborted || pending !== ticket) throw Error('Playback changed.');
          const old = stream.token;
          pending = undefined;
          Object.assign(stream, next, { next: stream.next });
          download = subtitleId != null && next.sid ? { id: subtitleId, sid: next.sid } : undefined;
          void release(old);
        });
        if (change.deviceOnly === false) setDeviceQuality(auth.profile);
        if (change.quality) {
          if (deviceQuality(auth.profile)) setDeviceQuality(auth.profile, change.quality);
          else saveQuality(change.quality);
        }
        if (change.subStyle) editChoices({ subStyle: change.subStyle });
        if (change.aid != null) rememberTrack(stream, 'aid', next.aid ?? undefined);
        if (change.sid != null || change.subtitleId != null) {
          rememberTrack(stream, 'sid', next.sid, change.language);
        }
        return { result: playback(stream) };
      }
      default:
        throw Error('This action is unavailable on this server.');
    }
  }

  function close() {
    if (closed) return;
    closed = true;
    cancel();
    if (pending) void release(pending.stream.token);
    if (casting) void release(casting);
    pending = undefined;
    casting = undefined;
  }
  return { run, close, subtitleId: () => download?.sid === stream.sid ? download?.id : undefined };
}
