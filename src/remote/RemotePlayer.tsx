import { chooseLanguage, playbackSpeeds as SPEEDS } from '../lib/profileSync';
import SkipMarkers from '../components/player/SkipMarkers';
import { SleepOptions, useCountdown } from '../components/player/SleepOptions';
import { useVideoSleep } from './useVideoSleep';
import { editChoices, currentChoices, useProfileChoices } from '../lib/profileStore';
import {QueueContents} from '../components/library/Queue';
import {ListVideo as QueueIcon} from 'lucide-react';
import {useVideoQueue,replaceQueue} from '../lib/videoQueue';
import { contextActions, copyText } from '../lib/contextActions';
import { Rewind, FastForward } from 'lucide-react';
import { PlayerButton, SkipTen } from '../components/player/PlayerButton';
import './remoteVideo.css';
import { EndScreen, useNext, KeepButton, useCreditsStart } from '../components/player/UpNext';
import { prepareAt } from '../lib/following';
import { qs } from './api';
import { leavingClass, useLeaving } from '../lib/leaving';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Hls from 'hls.js';
import {
  ArrowLeft,
  Check,
  Gauge,
  ListVideo,
  Loader2,
  Maximize,
  MessageSquareText,
  Minimize,
  Pause,
  PictureInPicture2,
  Play,
  Settings2,
  SkipForward,
  Sparkles,
  Timer,
  Volume1,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import type { RemotePlayable, RemoteProfile, RemoteStream, RemoteSubStyle } from './types';
import { api, ApiStatusError, AuthError } from './api';
import { formatClock } from '../lib/format';
import { errorMessage } from '../lib/errors';
import { isPlayerShortcut, playerControlTitles } from '../components/player/shortcuts';
import { useIntroPrompt } from '../components/player/useIntroPrompt';
import { AUDIO_KBPS, BITRATES, QUALITY_LEVELS, levelLabel, resLabel, type Quality } from '../lib/quality';
import { nativeTv, vegaTv, NATIVE_PAUSE } from './nativeTv';
import { savedQuality, saveQuality, deviceQuality, setDeviceQuality } from './qualityPref';
import PlaybackTiming, {deviceTiming, rememberTiming} from './PlaybackTiming';
import type { OfflineItem } from './offlineLogic';
import { offlineUrl, queueProgress, savePosition } from './offline';
import TimelinePreview from './TimelinePreview';
import SubtitleSearch from './SubtitleSearch';
import { browserVideoFormats } from './videoFormats';
import { PlayOn } from './PlayerPicker';
import { useScreenPlayer } from './playerControl';
import WatchTogether from './WatchTogether';
import { setVideoOwnsMediaSession } from '../music/player';

type Who = { id: number; key?: string; profile: RemoteProfile };
type Panel = 'queue' | 'tracks' | 'speed' | 'chapters' | 'quality' | null;
// Some TV decoders briefly report a few milliseconds at the beginning
// even though the requested resume frame is already on screen.
function awaitingResume(want: number | null, current: number) {
  return want != null && current < Math.min(1, want / 2);
}

function bufferedAt(ranges: TimeRanges, time: number) {
  for (let i = 0; i < ranges.length; i++) {
    if (ranges.start(i) <= time + 0.1 && ranges.end(i) >= time + 1) return true;
  }
  return false;
}

const DEFAULT_SUB_STYLE: RemoteSubStyle = { size: 'medium', background: 'shadow' };

const REPORT_MS = 10_000;
const SUB_SIZES: { id: RemoteSubStyle['size']; label: string }[] = [
  { id: 'small', label: 'S' },
  { id: 'medium', label: 'M' },
  { id: 'large', label: 'L' },
  { id: 'xlarge', label: 'XL' },
];
const SUB_BACKGROUNDS: { id: RemoteSubStyle['background']; label: string }[] = [
  { id: 'none', label: 'None' },
  { id: 'shadow', label: 'Shadow' },
  { id: 'translucent', label: 'Dim' },
  { id: 'solid', label: 'Solid' },
];

/** Prefer Apple's native CoreMedia HLS on iOS / iPadOS / macOS Safari (full VOD scrub bar, AirPlay, PiP). */
const PREFER_NATIVE_HLS =
  typeof navigator !== 'undefined' &&
  (/iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1) ||
    (/Safari/.test(navigator.userAgent) && !/Chrome|Chromium|Edg|Firefox|OPR/.test(navigator.userAgent)));

function stingerText(stinger: RemoteStream['stinger']): string | null {
  if (stinger === 'both') return 'Stay — scenes during and after the credits';
  if (stinger === 'after') return 'Stay — there’s a scene after the credits';
  if (stinger === 'during') return 'Stay — there’s a scene during the credits';
  return null;
}

// The server sends a single rendition without a BANDWIDTH tag. hls.js treats
// maxBufferLength as a minimum, so a 60s floor can request 260 MB at 4K.
// Aim for 60 MB ahead, with at least six segments and at most a minute.
function bufferSeconds(stream: RemoteStream) {
  const q = stream.quality;
  if (!q) return 30;
  const res = q.res === 'original' ? stream.qualities.find((item) => item.res !== 'original')?.res : q.res;
  const kbps = BITRATES[res && res !== 'original' ? res : '480'][q.level] + AUDIO_KBPS;
  return Math.max(12, Math.min(60, Math.floor(480_000 / kbps)));
}

/** Full-screen Netflix-style player for the browser app (phones, tablets and computers). */
export default function RemotePlayer({
  who,
  target,
  onExit,
  onPlay,
  onRecommendation,
  offline,
  initialConversion = false,
  initialParty = false,
  initialPause = false,
  expand,
}: {
  initialParty?: boolean;
  initialPause?: boolean;
  expand?: (target:RemotePlayable)=>void;
  initialConversion?: boolean;
  who: Who;
  target: RemotePlayable;
  onExit: () => void;
  onRecommendation?: (key:string) => void;
  onPlay: (t: RemotePlayable) => void;
  /** Plays this saved copy instead of streaming from the PC. */
  offline?: OfflineItem;
}) {
  const container = useRef<HTMLDivElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const hls = useRef<Hls | null>(null);
  const streamToken = useRef<string | null>(null);
  const pendingSeek = useRef<number | null>(null);
  const retryInitialSeek = useRef(false);
  // Native media and hls.js both report zero while waiting for the first
  // frame at the requested position. Keep the target across rapid switches.
  const initialPosition = useRef<number | null>(null);

  const waiting=useVideoQueue.getState();
  const queueRef=useRef(target.queue??(waiting.owner===who.id&&waiting.tracks.length?waiting.tracks.filter(t=>t.id!==target.id||t.type!==target.type):undefined));
  useEffect(()=>{
    if(offline)return;
    const state=useVideoQueue.getState();
    queueRef.current=target.queue??(state.owner===who.id&&state.tracks.length?state.tracks.filter(t=>t.id!==target.id||t.type!==target.type):undefined);
    if(queueRef.current||waiting.owner!==who.id)replaceQueue(who.id,queueRef.current??[]);
    return useVideoQueue.subscribe(({owner,tracks})=>{
      if(owner!==who.id)return;
      queueRef.current=tracks;
      const [next,...queue]=tracks;
      setStream(s=>s?{...s,next:next?{...next,queue}:null}:null);
    })
  },[who.id,offline,target.type,target.id,target.alternate]);
  const [stream, setStream] = useState<RemoteStream | null>(null);
  /** Where playback last was (seconds into the title), for saving after the video element is gone. */
  const lastPos = useRef<number | null>(null);
  const positionChangedAt = useRef<number | null>(null);
  const acknowledgedPosition = useRef<number | null>(null);
  const [offset, setOffset] = useState(0);
  const [time, setTime] = useState(0);
  const subtitleId = useRef<number | undefined>(undefined);
  const [peek, setPeek] = useState<number | null>(null);
  const peekTimer = useRef(0);
  const hidePeek = () => {
    window.clearTimeout(peekTimer.current);
    setPeek(null);
  };
  const timeline = useRef<HTMLInputElement>(null);
  const reportSeek = useRef<((position: number) => void) | null>(null);
  const [preview, setPreview] = useState<number | null>(null);
  const [bufferedEnd, setBufferedEnd] = useState(0);
  const [paused, setPaused] = useState(true);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [controls, setControls] = useState(true);
  const [ended, setEnded] = useState(false);
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    setSlow(false);
    if (!loading || error || offline || stream?.mode !== 'hls') return;
    const timer = setTimeout(() => setSlow(true), 7000);
    return () => clearTimeout(timer);
  }, [loading, error, offline, stream?.token]);
  const lower = slow && stream?.qualities.find(o => Number(o.res) <= 720 &&
    Number(o.res) < Number(stream.quality.res === 'original' ? stream.qualities.find(q => q.res !== 'original')?.res : stream.quality.res));
  const [panel, setPanel] = useState<Panel>(null);
  // The open menu, kept for a moment after it closes so it can animate out.
  const menu = useLeaving(panel, 220);
  const [showRemaining, setShowRemaining] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [speed, setSpeed] = useState(() => currentChoices().speed ?? 1);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const [dismissedSeg, setDismissedSeg] = useState<string | null>(null);
  const [creditsDismissed, setCreditsDismissed] = useState(false);
  const [countdown, setCountdown] = useState<number | null>(null);
  const [ripple, setRipple] = useState<'left' | 'right' | null>(null);

  const speedRef = useRef(speed);
  speedRef.current = speed;
  const hideTimer = useRef<number | null>(null);
  const watched = useRef({ last: 0, total: 0, acknowledged: 0 });
  const lastTap = useRef<{ at: number; side: 'left' | 'right' } | null>(null);
  const mounted = useRef(true);
  const loadSeq = useRef(0);
  const loadBusy = useRef(0);
  const playPreparation = useRef<Promise<unknown>>(Promise.resolve());
  const pendingPlay = useRef<{ operation: string; controller: AbortController } | null>(null);
  const cancelPreparation = useCallback(() => {
    const current = pendingPlay.current;
    if (!current) return;
    pendingPlay.current = null;
    current.controller.abort();
    void api('/play/cancel', { body: { operation: current.operation }, keepalive: true }).catch(() => {});
  }, []);
  const handoff = useRef<Promise<void>>();
  const leaving = useRef(false);
  const choiceRef = useRef<{ aid: number | null; sid: number; subStyle: RemoteSubStyle } | null>(null);
  /** The quality this browser picked (undefined: the PC's default for each file). */
  const [deviceOnly, setDeviceOnly] = useState(() => !!deviceQuality(who.id));
  const qualityRef = useRef<Quality | undefined>(deviceQuality(who.id) ?? savedQuality());
  const timing = useRef(deviceTiming());
  const blobUrl = useRef<string | null>(null);

  const base = { profile: who.id, key: who.key };
  const absolute = offset + time;
  const duration = stream?.duration || 0;
  const canEditMarkers = !offline && !target.alternate && !target.extra && who.profile.admin && who.profile.maturity==='all' && duration>0;

  const attached = useRef<number | null>(null);
  const detach = useCallback(() => {
    if (attached.current == null) return;
    attached.current = null;
    pendingSeek.current = null;
    initialPosition.current = null;
    const previous = hls.current;
    hls.current = null;
    previous?.destroy();
    const el = video.current;
    if (el?.hasAttribute('src')) {
      el.pause();
      el.removeAttribute('src');
      el.load();
    }
  }, []);

  const forceConversion = useRef(false);
  const reopenedHls = useRef(false);
  const currentSource = useRef<RemoteStream | null>(null);
  const restart = useRef<(safe: boolean, stalled?: HTMLVideoElement) => void>(() => {});
  const playbackFailed = useCallback((decodeFailure = false) => {
    if (!mounted.current || leaving.current || attached.current !== loadSeq.current) return;
    // canPlayType reports codec families, but actual profiles, bit depths and
    // resolutions can exceed the hardware decoder. Retry once for this file.
    if (!forceConversion.current && !offline &&
        (currentSource.current?.remux || (decodeFailure && currentSource.current?.mode === 'direct'))) {
      restart.current(true);
      return;
    }
    void retireRef.current();
    setLoading(false);
    setPaused(true);
    setError('Playback failed. Try again.');
  }, [offline]);

  /** Points `<video>` at a stream URL (native HLS on Apple WebKit; hls.js elsewhere). */
  const attach = useCallback((source: RemoteStream, startAt: number, paused = false) => {
    const el = video.current;
    if (!el) return;
    const url = source.url;
    const seq = loadSeq.current;
    currentSource.current = source;
    attached.current = seq;
    initialPosition.current = startAt > 0.1 ? startAt : null;
    retryInitialSeek.current = false;
    setPreview(null);
    setBufferedEnd(0);

    const isHls = url.includes('.m3u8');
    const canNative = el.canPlayType('application/vnd.apple.mpegurl') !== '';
    if (isHls && !(PREFER_NATIVE_HLS && canNative) && Hls.isSupported()) {
      pendingSeek.current = null;
      let manifestReady = false;
      let recoveredNet = false;
      let recoveredMedia = false;
      const ahead = bufferSeconds(source);
      const h = new Hls({
        startPosition: startAt > 0.1 ? startAt : 0,
        maxBufferLength: ahead,
        maxMaxBufferLength: ahead,
        startFragPrefetch: true,
        backBufferLength: Math.min(30, ahead),
        fragLoadPolicy: {
          default: {
            maxTimeToFirstByteMs: 45_000,
            maxLoadTimeMs: 60_000,
            timeoutRetry: { maxNumRetry: 2, retryDelayMs: 600, maxRetryDelayMs: 2000 },
            errorRetry: { maxNumRetry: 3, retryDelayMs: 600, maxRetryDelayMs: 3000 },
          },
        },
      });
      hls.current = h;
      if (paused && !vegaTv) {
        // Android WebView needs a seek to replace its placeholder. Vega
        // paints the frame itself and can stall after this extra seek.
        h.once(Hls.Events.FRAG_BUFFERED, () => {
          if (hls.current === h && el.paused && !el.currentTime && el.buffered.length) {
            el.currentTime = el.buffered.start(0) + 0.01;
          }
        });
      }
      h.on(Hls.Events.MANIFEST_PARSED, () => {
        if (hls.current !== h) return;
        manifestReady = true;
        el.playbackRate = speedRef.current;
        if (paused) return;
        void el.play().catch(reason => {
          if (hls.current !== h) return;
          setPaused(true);
          if (reason?.name === 'NotAllowedError') setLoading(false);
        });
      });
      h.on(Hls.Events.ERROR, (_, d) => {
        if (!d.fatal || hls.current !== h) return;
        if (d.type === Hls.ErrorTypes.NETWORK_ERROR && !recoveredNet) {
          recoveredNet = true;
          // startLoad only resumes segments after the playlist has been parsed.
          if (manifestReady) h.startLoad();
          else h.loadSource(url);
          return;
        }
        if (d.type === Hls.ErrorTypes.MEDIA_ERROR && !recoveredMedia) {
          recoveredMedia = true;
          h.recoverMediaError();
          return;
        }
        playbackFailed();
      });
      h.loadSource(url);
      if (hls.current === h) h.attachMedia(el);
      return;
    }

    pendingSeek.current = startAt > 0.1 ? startAt : null;
    el.src = isHls && startAt > 0.1 ? `${url}#t=${startAt}` : url;
    el.playbackRate = speedRef.current;
    if (paused) { el.preload = 'auto'; return; }
    void el.play().catch((reason) => {
      if (attached.current !== seq) return;
      if (reason?.name === 'NotSupportedError') playbackFailed(true);
      else {
        setPaused(true);
        if (reason?.name === 'NotAllowedError') setLoading(false);
      }
    });
  }, [playbackFailed]);

  const loadStream = useCallback(
    async (opts: { start?: number; aid?: number; sid?: number; subStyle?: Partial<RemoteSubStyle>; prevToken?: string; paused?: boolean; hlsRetry?: boolean } = {}) => {
      const seq = ++loadSeq.current;
      cancelPreparation();
      loadBusy.current = seq;
      // The same video element survives episode and quality changes. Stop any buffered
      // playback before waiting for the replacement stream, even if preparation fails.
      detach();
      setPaused(true);
      setLoading(true);
      setError('');
      setEnded(false);
      if (offline) {
        try {
          await Promise.resolve();
          if (!mounted.current || seq !== loadSeq.current) return null;
          return await loadOffline(seq, opts.start);
        } finally {
          if (loadBusy.current === seq) loadBusy.current = 0;
        }
      }
      const run = playPreparation.current.then(async () => {
        await handoff.current;
        if (!mounted.current || seq !== loadSeq.current) return null;
        const operation = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('');
        const controller = new AbortController();
        pendingPlay.current = { operation, controller };
        try {
          const s = await api<RemoteStream>('/play', {
            timeout: 190_000,
            signal: controller.signal,
            body: {
              ...base,
              operation,
              formats: browserVideoFormats(),
              alternate:target.alternate,
              forceConversion: forceConversion.current,
              noBFrames: vegaTv || undefined,
              type: target.type,
              id: target.id,
              start: opts.start,
              aid: opts.aid,
              sid: opts.sid,
              subtitleId: subtitleId.current,
              subStyle: opts.subStyle,
              prevToken: opts.prevToken,
              quality: qualityRef.current,
              ...(timing.current.audioDelay && {audioDelay:timing.current.audioDelay}),
              ...(timing.current.subDelay && {subDelay:timing.current.subDelay}),
            },
          });
          if (!mounted.current || seq !== loadSeq.current) {
            void api('/stop', { body: { token: s.token } }).catch(() => {});
            return null;
          }
          if (!choiceRef.current && s.speed && SPEEDS.includes(s.speed)) {
            speedRef.current = s.speed;
            setSpeed(s.speed);
          }
          streamToken.current = s.token;
          reopenedHls.current = !!opts.hlsRetry;
          watched.current = { last: 0, total: 0, acknowledged: 0 };
          choiceRef.current = { aid: s.aid, sid: s.sid, subStyle: s.subStyle };
          if (queueRef.current) {
            const [next,...queue] = queueRef.current;
            s.next = next ? {...next,queue} : null;
          }
          setStream(s);
          setOffset(s.offset);
          setTime(s.start - s.offset);
          attach(s, Math.max(0, s.start - s.offset), opts.paused);
          return s;
        } catch (e) {
          if (pendingPlay.current?.operation === operation) cancelPreparation();
          if (mounted.current && seq === loadSeq.current) {
            setLoading(false);
            setError(errorMessage(e));
          }
          return null;
        } finally {
          if (pendingPlay.current?.operation === operation) pendingPlay.current = null;
        }
      }).finally(() => {
        if (loadBusy.current === seq) loadBusy.current = 0;
      });
      playPreparation.current = run.catch(() => {});
      return run;
    },
    [attach, base.key, base.profile, cancelPreparation, detach, target.id, target.type, offline?.id],
  );

  /**
   * A saved copy. When the PC can be reached it checks viewing limits first and hands out a token
   * so watch time counts; without a connection it just plays.
   */
  async function loadOffline(seq: number, start?: number) {
    if (!offline) return null;
    if (!offline.generation || offline.generation !== who.profile.generation || offline.profile !== who.id) {
      setLoading(false);
      setError('This save belongs to a different library. Download a new copy.');
      return null;
    }
    if (!offline.mediaVersion) {
      setLoading(false);
      setError('This saved copy could not be verified. Delete it and download it again.');
      return null;
    }
    try {
      // A few seconds at most: away from home the PC can't answer, and a saved copy should just play.
      const { token } = await api<{ token: string }>('/offline/start', {
        body: { ...base, type: offline.type, id: offline.mediaId, generation: offline.generation, mediaVersion: offline.mediaVersion, sourceVersion: offline.sourceVersion },
        timeout: 4000,
      });
      if (!mounted.current || seq !== loadSeq.current) {
        void api('/stop', { body: { token } }).catch(() => {});
        return null;
      }
      streamToken.current = token;
    } catch (e) {
      if (!mounted.current || seq !== loadSeq.current) return null;
      if (e instanceof AuthError || (e instanceof ApiStatusError && [401, 403, 409].includes(e.status))) {
        setLoading(false);
        setError(e.message);
        return null;
      }
      streamToken.current = null;
    }
    try {
      if (!blobUrl.current) {
        const url = await offlineUrl(offline);
        if (!mounted.current || seq !== loadSeq.current) {
          URL.revokeObjectURL(url);
          return null;
        }
        blobUrl.current = url;
      }
    } catch (e) {
      if (!mounted.current || seq !== loadSeq.current) return null;
      setLoading(false);
      setError(errorMessage(e));
      return null;
    }
    if (!mounted.current || seq !== loadSeq.current) return null;
    const resume = start ?? (offline.position > 0 && offline.position < offline.duration - 30 ? offline.position : 0);
    const s: RemoteStream = {
      token: streamToken.current ?? '',
      mediaVersion: offline.mediaVersion,
      url: blobUrl.current,
      offset: 0,
      duration: offline.duration,
      mode: 'direct',
      title: offline.title,
      subtitle: offline.subtitle,
      start: resume,
      next: null,
      aid: null,
      sid: 0,
      audioTracks: [],
      subTracks: [],
      chapters: offline.chapters,
      segments: offline.segments,
      stinger: offline.stinger,
      subStyle: DEFAULT_SUB_STYLE,
      quality: offline.quality ?? { res: 'original', level: 'high' },
      qualities: [],
    };
    setStream(s);
    setOffset(0);
    setTime(resume);
    attach(s, resume);
    return s;
  }

  restart.current = (safe, stalled) => {
    const source = currentSource.current;
    let start = target.resume >= 0 ? target.resume : undefined;
    if (source) {
      if (initialPosition.current != null) start = source.offset + initialPosition.current;
      else if (stalled) start = source.offset + stalled.currentTime;
      else start = lastPos.current ?? source.start;
    }
    const prevToken = streamToken.current ?? undefined;
    streamToken.current = null;
    leaving.current = false;
    if (safe) {
      forceConversion.current = true;
      qualityRef.current = { res: '720', level: 'medium' };
    }
    const choice = choiceRef.current;
    void loadStream({
      start, prevToken, paused: stalled?.paused, hlsRetry: !!stalled && !safe,
      aid: choice?.aid ?? undefined, sid: choice?.sid, subStyle: choice?.subStyle,
    });
  };

  // Vega can silently stop decoding a supported profile or stall on the first
  // HLS seek. Retry each new stream once. A subtitle, quality or audio
  // change starts a fresh stream, even within the same title.
  useEffect(() => {
    if (!vegaTv || !stream || offline) return;
    const direct = stream.mode === 'direct';
    if (direct ? forceConversion.current : reopenedHls.current) return;
    let stuck = 0;
    let last = -1;
    const timer = setInterval(() => {
      const el = video.current;
      if (!el || !mounted.current || leaving.current || stream.token !== currentSource.current?.token ||
          attached.current !== loadSeq.current || document.hidden || el.ended ||
          (!el.seeking && el.readyState >= (el.paused ? HTMLMediaElement.HAVE_CURRENT_DATA : HTMLMediaElement.HAVE_FUTURE_DATA)) ||
          !bufferedAt(el.buffered, el.currentTime)) {
        stuck = 0;
        return;
      }
      if (Math.abs(el.currentTime - last) > 0.03) stuck = 0;
      last = el.currentTime;
      if (++stuck < 4) return;
      clearInterval(timer);
      restart.current(direct, el);
    }, 1000);
    return () => clearInterval(timer);
  }, [stream?.token, stream?.mode, offline]);

  // Start playback when target changes.
  useEffect(() => {
    leaving.current = false;
    currentSource.current = null;
    choiceRef.current = null;
    subtitleId.current = undefined;
    hidePeek();
    timing.current = deviceTiming();
    qualityRef.current = deviceQuality(who.id) ?? savedQuality();
    forceConversion.current = initialConversion;
    setDismissedSeg(null);
    setCreditsDismissed(false);
    setCountdown(null);
    setPanel(null);
    setStream(null);
    lastPos.current = null;
    positionChangedAt.current = null;
    acknowledgedPosition.current = null;
    watched.current = { last: 0, total: 0, acknowledged: 0 };
    const prev = streamToken.current ?? undefined;
    streamToken.current = null;
    void loadStream({ start: target.resume >= 0 ? target.resume : undefined, prevToken: prev, paused: initialPause });
    return () => {
      loadSeq.current++;
    };
  }, [target.type, target.id,target.alternate]);

  // The lock screen, Control Center and headphones control this video (not the music it paused).
  useEffect(() => {
    const ms = navigator.mediaSession;
    if (!ms || !stream) return;
    setVideoOwnsMediaSession(true);
    try {
      ms.metadata = new MediaMetadata({
        title: stream.subtitle ?? stream.title,
        artist: stream.subtitle ? stream.title : '',
      });
    } catch {
      /* MediaMetadata missing */
    }
    const set = (action: MediaSessionAction, fn: MediaSessionActionHandler | null) => {
      try {
        ms.setActionHandler(action, fn);
      } catch {
        /* unsupported action */
      }
    };
    set('play', () => void video.current?.play().catch(() => {}));
    set('stop', () => exitRef.current());
    set('pause', () => video.current?.pause());
    set('seekto', (d) => d.seekTime != null && seekRef.current(d.seekTime));
    set('seekbackward', (d) => seekRef.current(offset + (video.current?.currentTime ?? 0) - (d.seekOffset ?? 10)));
    set('seekforward', (d) => seekRef.current(offset + (video.current?.currentTime ?? 0) + (d.seekOffset ?? 10)));
    set('previoustrack', null);
    set('nexttrack', stream.next ? () => void playNextRef.current() : null);
    return () => set('stop', null);
  }, [stream, offset]);
  useEffect(() => () => setVideoOwnsMediaSession(false), []);

  // Leaving by any route (the phone's Back button, closing the tab, swiping the app away) saves the
  // place first; only the player's own Back button used to.
  useEffect(() => {
    const save = () => {
      cancelPreparation();
      if (!leaving.current) void reportRef.current(true);
    };
    const disconnect = () => {
      cancelPreparation();
      void retireRef.current();
    };
    window.addEventListener('pagehide', save);
    window.addEventListener(NATIVE_PAUSE, save);
    window.addEventListener('tf-tv-disconnect', disconnect);
    return () => {
      window.removeEventListener('pagehide', save);
      window.removeEventListener(NATIVE_PAUSE, save);
      window.removeEventListener('tf-tv-disconnect', disconnect);
    };
  }, [cancelPreparation]);

  // Release any active stream on unmount.
  useEffect(() => {
    mounted.current = true;
    return () => {
      // Save the place, then release the stream (in that order: the PC checks the stream with the save).
      void retireRef.current();
      cancelPreparation();
      mounted.current = false;
      loadSeq.current++;
      if (blobUrl.current) {
        URL.revokeObjectURL(blobUrl.current);
        blobUrl.current = null;
      }
    };
  }, [cancelPreparation]);

  const report = useCallback(
    async (final = false, advancing = false) => {
      if (attached.current == null || !stream || !duration || (!final && (leaving.current || loadBusy.current))) return;
      const at = Date.now();
      const load = loadSeq.current;
      const token = streamToken.current;
      const viewing = watched.current;
      const totalWatched = viewing.total;
      const seconds = totalWatched - viewing.acknowledged;
      // On the way out the video element may already be gone: the last known place is used then.
      if (initialPosition.current != null && video.current?.seeking) return;
      if (awaitingResume(initialPosition.current, video.current?.currentTime ?? 0)) return;
      const position = video.current ? offset + video.current.currentTime : lastPos.current;
      if (position == null) return;
      const inCredits = advancing && stream.segments.some((segment) => segment.kind === 'credits' && position >= segment.start);
      const cur = inCredits ? duration : position;
      const mediaVersion = offline?.mediaVersion ?? stream.mediaVersion;
      const generation = who.profile.generation;
      // A failed final stream report is replayed without its session. The host can no
      // longer recognize a paused heartbeat, so never queue an acknowledged position
      // or stamp it with the time the tab was closed.
      const last = acknowledgedPosition.current;
      const unchanged = !inCredits && ((last != null && Math.abs(last - cur) < 1)
        || (positionChangedAt.current == null && (offline != null || Math.abs(stream.start - cur) < 1)));
      const observedAt = inCredits || lastPos.current == null || Math.abs(lastPos.current - cur) >= 1
        ? at : positionChangedAt.current ?? at;
      const positionAt = offline ? observedAt : undefined;
      if (offline) void savePosition(offline, cur).catch(() => {});
      const stopPlayback = (message: string) => {
        if (final || !mounted.current || leaving.current || load !== loadSeq.current || token !== streamToken.current) return;
        leaving.current = true;
        streamToken.current = null;
        if (token) void api('/stop', { body: { token }, keepalive: true }).catch(() => {});
        detach();
        setPaused(true);
        setLoading(false);
        setError(message);
      };
      let denied = false;
      const res = await api<{ blocked: string | null; token?: string }>('/progress', {
        body: { ...base, type: target.type, id: target.id, time: cur, duration, watched: seconds, totalWatched, token, generation: offline || !token ? generation : undefined, mediaVersion, sourceVersion: offline?.sourceVersion, offline: !!offline, unchanged, positionAt },
        keepalive: final,
      }).catch((error: unknown) => {
        denied = error instanceof AuthError || (error instanceof ApiStatusError && error.status < 500 && error.status !== 429);
        // A verified save can still play if the PC has since removed the title.
        const removedCopy = offline && error instanceof ApiStatusError && error.status === 404;
        if (denied && !removedCopy) stopPlayback(errorMessage(error));
        return null;
      });
      // Saved copies keep their place for the PC until it can be reached again.
      if ((offline || final) && !unchanged && !res && !denied && generation && mediaVersion) {
        void queueProgress({ generation, mediaVersion, sourceVersion: offline?.sourceVersion, profile: who.id, profileKey: who.key, type: target.type, id: target.id, time: cur, duration }, observedAt);
      }
      if (res && !res.blocked && load === loadSeq.current) acknowledgedPosition.current = cur;
      if (res) viewing.acknowledged = Math.max(viewing.acknowledged, totalWatched);
      if (res?.blocked) stopPlayback(res.blocked);
      else if (res?.token) {
        if (!final && mounted.current && !leaving.current && load === loadSeq.current && token === streamToken.current) streamToken.current = res.token;
        else if (res.token !== streamToken.current) void api('/stop', { body: { token: res.token }, keepalive: true }).catch(() => {});
      }
    },
    [stream, offset, duration, detach, target.type, target.id, offline, base.profile, base.key, who.profile.generation],
  );

  // One steady timer for the whole playback. (It used to be restarted with every time update, so it
  // never fired: progress went unsaved and the PC closed the stream as idle after two minutes.)
  const reportRef = useRef(report);
  reportRef.current = report;
  const retire = useCallback((advancing = false) => {
    if (leaving.current) return Promise.resolve();
    leaving.current = true;
    const token = streamToken.current;
    const saved = reportRef.current(true, advancing);
    detach();
    streamToken.current = null;
    return saved.finally(() => {
      if (token) void api('/stop', { body: { token }, keepalive: true }).catch(() => {});
    });
  }, [detach]);
  const retireRef = useRef(retire);
  useEffect(() => {
    const t = window.setInterval(() => { if (!leaving.current) void reportRef.current(); }, REPORT_MS);
    return () => window.clearInterval(t);
  }, []);

  const exit = useCallback(() => {
    const done = retire();
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
    if (nativeTv) {
      // A TV returns directly into Continue Watching. Give the server a
      // chance to commit the final position even on a slower home network.
      void Promise.race([done, new Promise(resolve => setTimeout(resolve, 750))])
        .then(() => { if (mounted.current) onExit(); });
    } else onExit();
  }, [retire, onExit]);

  const exitRef = useRef(exit);
  exitRef.current = exit;

  const seekTo = useCallback(
    (t: number, fromParty = false) => {
      const el = video.current;
      if (!el || !stream || leaving.current) return;
      const clamped = Math.max(0, Math.min(Math.max(0, duration - 0.5), t));
      if (!fromParty) reportSeek.current?.(clamped);
      setEnded(false);
      // A growing EVENT playlist can't seek before its first segment or
      // past what FFmpeg has produced. Reopen at that point instead of
      // silently clamping the playhead to the edge of the current window.
      const end = el.seekable.length ? el.seekable.end(el.seekable.length - 1) : el.duration;
      const beforeCache = stream.remux && clamped < offset + el.currentTime && !bufferedAt(el.buffered, clamped - offset);
      if (clamped < offset || beforeCache || (stream.growing && (!Number.isFinite(end) || clamped > offset + end))) {
        const paused = el.paused;
        const prevToken = streamToken.current ?? undefined;
        streamToken.current = null;
        const choice = choiceRef.current;
        setTime(clamped - offset);
        void loadStream({ start: clamped, prevToken, paused, aid: choice?.aid ?? undefined, sid: choice?.sid, subStyle: choice?.subStyle });
        return;
      }
      initialPosition.current = null;
      if (pendingSeek.current != null) pendingSeek.current = Math.max(0, clamped - offset);
      setTime(clamped - offset);
      el.currentTime = Math.max(0, clamped - offset);
    },
    [duration, offset, stream, loadStream],
  );

  const seekRef = useRef(seekTo);
  seekRef.current = seekTo;

  // React's range onChange runs on every input. Only the native change
  // commits a drag, avoiding a series of range requests or encoder restarts.
  useEffect(() => {
    const slider = timeline.current;
    if (!slider) return;
    const commit = () => {
      setPreview(null);
      window.clearTimeout(peekTimer.current);
      setPeek(slider.valueAsNumber);
      peekTimer.current = window.setTimeout(() => setPeek(null), 1600);
      seekRef.current(slider.valueAsNumber);
    };
    slider.addEventListener('change', commit);
    return () => {
      slider.removeEventListener('change', commit);
      window.clearTimeout(peekTimer.current);
    };
  }, []);

  const switchPosition = () => {
    const el = video.current;
    if (attached.current == null || !el) return absolute;
    return offset + (el.currentTime || initialPosition.current || 0);
  };

  const activateDownloadedSubtitle = (id: number, language: string) => {
    if (!stream || streamToken.current !== stream.token) return;
    const start = switchPosition();
    const prevToken = stream.token;
    streamToken.current = null;
    subtitleId.current = id;
    const scope = stream.trackScope;
    if (scope) editChoices(chooseLanguage(scope, currentChoices().languages?.[scope], 'sub', language));
    setPanel(null);
    void loadStream({ start, prevToken, aid: stream.aid ?? undefined, subStyle: stream.subStyle, paused: video.current?.paused });
  };

  const changeTracks = async (next: { aid?: number; sid?: number; subStyle?: Partial<RemoteSubStyle> }) => {
    const baseChoice = choiceRef.current ?? (stream ? { aid: stream.aid, sid: stream.sid, subStyle: stream.subStyle } : null);
    if (!stream || !baseChoice) return;
    const aid = next.aid !== undefined ? next.aid : baseChoice.aid;
    const sid = next.sid !== undefined ? next.sid : baseChoice.sid;
    if (sid !== baseChoice.sid) timing.current.subDelay = 0;
    const subStyle: RemoteSubStyle = { ...baseChoice.subStyle, ...next.subStyle };
    const scope = stream.trackScope;
    if (scope && next.aid !== undefined)
      editChoices(chooseLanguage(scope, currentChoices().languages?.[scope], 'audio', stream.audioTracks.find(t=>t.id===aid)?.lang));
    if (scope && next.sid !== undefined)
      editChoices(chooseLanguage(scope, currentChoices().languages?.[scope], 'sub', sid === 0 ? 'off' : stream.subTracks.find(t=>t.id===sid)?.lang));
    if (next.subStyle) editChoices({ subStyle });
    choiceRef.current = { aid, sid, subStyle };
    setStream((prev) =>
      prev
        ? {
            ...prev,
            aid,
            sid,
            subStyle,
            audioTracks: prev.audioTracks.map((a) => ({ ...a, selected: a.id === aid })),
            subTracks: prev.subTracks.map((t) => ({ ...t, selected: t.id === sid })),
          }
        : prev,
    );
    const cur = switchPosition();
    const prev = streamToken.current ?? undefined;
    streamToken.current = null;
    await loadStream({
      start: cur,
      aid: aid ?? undefined,
      sid,
      subStyle,
      prevToken: prev,
      paused: video.current?.paused && !loading,
    });
  };

  /** Restarts the stream at the current time in another quality, and remembers the choice. */
  const changeQuality = async (q: Quality, remember = true) => {
    if (!stream || offline) return;
    qualityRef.current = q;
    if (remember) {
      if (deviceOnly) setDeviceQuality(who.id,q);
      else saveQuality(q);
    }
    if (!loadBusy.current && stream.quality.res === q.res && (q.res === 'original' || stream.quality.level === q.level)) return;
    const choice = choiceRef.current ?? { aid: stream.aid, sid: stream.sid, subStyle: stream.subStyle };
    const cur = switchPosition();
    const prev = streamToken.current ?? undefined;
    streamToken.current = null;
    await loadStream({ start: cur, aid: choice.aid ?? undefined, sid: choice.sid, subStyle: choice.subStyle, prevToken: prev, paused: video.current?.paused && !loading });
  };

  const applySpeed = (s: number) => {
    editChoices({speed:s});
    setSpeed(s);
    if (video.current) video.current.playbackRate = s;
  };

  const poke = useCallback(() => {
    setControls(true);
    if (hideTimer.current) window.clearTimeout(hideTimer.current);
    hideTimer.current = window.setTimeout(() => {
      if (!video.current?.paused && !panel) {
        const active = document.activeElement;
        if (active instanceof HTMLElement && active.closest('[data-tv-transport]') && container.current?.contains(active)) active.blur();
        setControls(false);
      }
    }, 3500);
  }, [panel]);

  useEffect(() => {
    poke();
    return () => {
      if (hideTimer.current) window.clearTimeout(hideTimer.current);
    };
  }, [poke, paused]);

  const toggle = useCallback(() => {
    const el = video.current;
    if (!el) return;
    if (el.paused) void el.play().catch(() => {});
    else el.pause();
    poke();
  }, [poke]);

  const fullscreen = useCallback(() => {
    const el = video.current as (HTMLVideoElement & { webkitEnterFullscreen?: () => void }) | null;
    const box = container.current;
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => {});
    } else if (box?.requestFullscreen && !/iPhone|iPod/.test(navigator.userAgent)) {
      void box.requestFullscreen().catch(() => el?.webkitEnterFullscreen?.());
    } else {
      el?.webkitEnterFullscreen?.();
    }
  }, []);

  useEffect(() => {
    const onFs = () => setIsFullscreen(!!document.fullscreenElement);
    document.addEventListener('fullscreenchange', onFs);
    return () => document.removeEventListener('fullscreenchange', onFs);
  }, []);

  const canPip =
    typeof document !== 'undefined' &&
    (document.pictureInPictureEnabled || typeof (HTMLVideoElement.prototype as unknown as { webkitSetPresentationMode?: unknown }).webkitSetPresentationMode === 'function');

  const togglePip = () => {
    const el = video.current as (HTMLVideoElement & {
      webkitPresentationMode?: string;
      webkitSetPresentationMode?: (m: string) => void;
    }) | null;
    if (!el) return;
    if (document.pictureInPictureElement) void document.exitPictureInPicture().catch(() => {});
    else if (el.requestPictureInPicture) void el.requestPictureInPicture().catch(() => {});
    else if (el.webkitSetPresentationMode) el.webkitSetPresentationMode(el.webkitPresentationMode === 'picture-in-picture' ? 'inline' : 'picture-in-picture');
  };

  const [guest,setGuest] = useState(false);
  const [room, setRoom] = useState(false);
  const privatePlayback = !!offline || room || !!target.alternate || !!target.extra;
  useScreenPlayer(who.profile.players ? {
    busy: privatePlayback,
    ready: () => {
      const el = video.current;
      return !!el && !el.seeking && el.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA;
    },
    state: () => {
      const el = video.current;
      if (!stream || !el || !el.readyState || el.ended || error || leaving.current) return;
      return { type: target.type, id: target.id, title: stream.title, time: offset + el.currentTime,
        duration: Number.isFinite(duration) ? duration : 0, paused: el.paused };
    },
    replace: t => {
      if (t.type === target.type && t.id === target.id && video.current && stream && !error) {
        if (t.resume >= 0) seekTo(t.resume);
        void video.current.play().catch(() => {});
      } else onPlay(t);
    },
    control: async cmd => {
      const el = video.current;
      if (!el || leaving.current) throw Error('The player is closed.');
      if (cmd.action === 'pause') el.pause();
      else if (cmd.action === 'resume') await el.play();
      else if (cmd.action === 'seek' && cmd.position != null) seekTo(cmd.position);
      else if (cmd.action === 'stop') exitRef.current();
    },
  } : undefined);
  const sleep = useVideoSleep(video, target.type + '-' + target.id, guest);
  const remaining = useCountdown(sleep.timer?.mode === 'minutes' ? sleep.timer.endsAt : null);
  const skipIntro = useProfileChoices(s => s.choices.skipIntro) ?? stream?.skipIntro ?? false;
  const skipped = useRef('');
  useEffect(() => { skipped.current = ''; }, [target.id, target.type]);
  const [picks,setPicks] = useState<import('../components/player/UpNext').Suggestion[]>([]);
  const prepare = !sleep.stopAtEnd && !queueRef.current && !offline && !guest && target.type === 'episode' && who.profile.maturity === 'all' &&
    !!duration && (ended || absolute >= prepareAt(duration));
  const {info,retry} = useNext(stream?.token,prepare,(signal,quality) => api('/play/next',{
    body:{...base,token:stream?.token,quality:quality ?? target.sourceQuality},signal,timeout:170000,
  }));
  useEffect(() => {
    const next = info?.ready;
    if (next && prepare) setStream(prev => !prev || prev.next?.id === next.id ? prev :
      {...prev,next:{...next,type:'episode',resume:-1}});
  },[info,prepare]);
  useEffect(() => {
    if (!ended || offline || stream?.next || !onRecommendation) return;
    const controller = new AbortController();
    void api<import('./types').RemoteLibrary>('/library'+qs(base),{signal:controller.signal}).then(lib => {
      const current = lib.all.find(i => i.title === stream?.title);
      if (!controller.signal.aborted) setPicks(lib.all.filter(i => i !== current && i.genres.some(g => current?.genres.includes(g)))
        .slice(0,3).map(i => ({title:i.title,key:i.key,art:i.backdrop})));
    }).catch(() => {});
    return () => controller.abort();
  },[ended,stream?.token,!!stream?.next,offline]);
  const ask = !!stream?.askAfter && (target.streak ?? 0) + 1 >= stream.askAfter;
  const playNext = useCallback((automatic = false) => {
    if (!stream?.next || leaving.current) return;
    handoff.current = retire(true);
    onPlay({...stream.next, ...(automatic ? {streak:(target.streak ?? 0)+1} : {}),
      ...(target.sourceQuality ? {sourceQuality:target.sourceQuality} : {})});
  }, [onPlay, retire, stream?.next, target.streak, target.sourceQuality]);

  const playNextRef = useRef(playNext);
  playNextRef.current = playNext;

  // Active intro / recap / credits segments.
  const activeSkip = useMemo(() => {
    const seg = stream?.segments.find((s) => (s.kind === 'intro' || s.kind === 'recap') && absolute >= s.start && absolute < s.end - 1);
    if (!seg) return null;
    const key = `${seg.kind}-${seg.start}`;
    return dismissedSeg === key ? null : { ...seg, key };
  }, [absolute, dismissedSeg, stream?.segments]);
  const skipActive = useCallback(() => {
    if (!activeSkip) return;
    seekTo(activeSkip.end);
    setDismissedSeg(activeSkip.key);
  }, [activeSkip, seekTo]);

  useEffect(() => {
    // Only act once, even if the viewer seeks back or HLS is reopened.
    if (!skipIntro || guest || loading || paused || ended || activeSkip?.kind !== 'intro' || skipped.current === activeSkip.key) return;
    skipped.current = activeSkip.key;
    seekTo(activeSkip.end);
  }, [skipIntro, guest, loading, paused, ended, activeSkip, seekTo]);

  const creditsSeg = useMemo(() => stream?.segments.find((s) => s.kind === 'credits') ?? null, [stream?.segments]);
  const inCredits = creditsSeg ? absolute >= creditsSeg.start : duration > 300 && absolute >= duration - 210;
  const showNextPrompt = !sleep.stopAtEnd && !guest && !!stream?.next && !ended && !creditsDismissed && duration > 0 &&
    absolute >= (creditsSeg?.start ?? duration - Math.min(30,duration * .1));
  const stingerNote = stream?.stinger && inCredits ? stingerText(stream.stinger) : null;

  const visibleFrom = useCreditsStart(stream?.token, showNextPrompt, absolute, creditsSeg?.start);
  // Drive the countdown from media time so pauses, stalls and seeks stay in sync.
  useEffect(() => {
    const seconds = Math.ceil((creditsSeg ? Math.min(duration,visibleFrom+10) : duration) - absolute);
    setCountdown(showNextPrompt && !ask ? Math.max(0,seconds) : null);
    if (sleep.stopAtEnd || guest || ask || offline || !stream?.next || error) return;
    if (ended || (showNextPrompt && !paused && !loading && seconds <= 0)) playNextRef.current(true);
  }, [sleep.stopAtEnd, showNextPrompt, visibleFrom, absolute, duration, creditsSeg, ask, paused, loading, guest, stream?.next, error, offline, ended, creditsDismissed]);

  // Keyboard shortcuts (desktop / iPad keyboard).
  useEffect(() => {
    if (expand) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented && e.key.startsWith('Arrow')) { poke(); return; }
      if (!isPlayerShortcut(e)) return;
      const k = e.key;
      if (k.startsWith('Arrow') && (panel || k === 'ArrowDown' || container.current?.contains(document.activeElement))) {
        poke();
        return;
      }
      if (k === ' ' || k === 'k' || k === 'K') {
        e.preventDefault();
        toggle();
      } else if (k === 'ArrowLeft' || k === 'j' || k === 'J') {
        e.preventDefault();
        seekTo(absolute - 10);
        poke();
      } else if (k === 'ArrowRight' || k === 'l' || k === 'L') {
        e.preventDefault();
        seekTo(absolute + 10);
        poke();
      } else if (k === 'ArrowUp') {
        e.preventDefault();
        const el = video.current;
        if (el) {
          el.muted = false;
          el.volume = Math.min(1, el.volume + 0.1);
        }
        poke();
      } else if (k === 'ArrowDown') {
        e.preventDefault();
        const el = video.current;
        if (el) el.volume = Math.max(0, el.volume - 0.1);
        poke();
      } else if (k === 'm' || k === 'M') {
        if (video.current) video.current.muted = !video.current.muted;
        poke();
      } else if (k === 'f' || k === 'F') {
        fullscreen();
      } else if ((k === 's' || k === 'S') && activeSkip && !ended && !error) {
        e.preventDefault();
        skipActive();
      } else if ((k === 'a' || k === 'A') && !offline) {
        setPanel((p) => (p === 'tracks' ? null : 'tracks'));
        poke();
      } else if ((k === 'c' || k === 'C') && (stream?.chapters.length || canEditMarkers)) {
        setPanel((p) => (p === 'chapters' ? null : 'chapters'));
        poke();
      } else if (k === '>' || k === '.') {
        const idx = SPEEDS.indexOf(speedRef.current);
        if (idx >= 0 && idx + 1 < SPEEDS.length) applySpeed(SPEEDS[idx + 1]);
        poke();
      } else if (k === '<' || k === ',') {
        const idx = SPEEDS.indexOf(speedRef.current);
        if (idx > 0) applySpeed(SPEEDS[idx - 1]);
        poke();
      } else if ((k === 'n' || k === 'N') && stream?.next) {
        void playNext();
      } else if (k === 'Escape') {
        e.preventDefault();
        if (panel) setPanel(null);
        else void exit();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [absolute, activeSkip, ended, error, exit, fullscreen, panel, playNext, poke, seekTo, skipActive, stream?.chapters.length, canEditMarkers, stream?.next, toggle]);

  const currentChapterIdx = useMemo(() => {
    if (!stream?.chapters.length) return -1;
    let idx = 0;
    for (let i = 0; i < stream.chapters.length; i++) {
      if (absolute >= stream.chapters[i].time - 0.5) idx = i;
    }
    return idx;
  }, [absolute, stream?.chapters]);

  const onVideoClick = (e: React.MouseEvent<HTMLVideoElement>) => {
    if (panel) {
      setPanel(null);
      return;
    }
    // Touch double-tap left/right third seeks ±10s.
    const isTouch = window.matchMedia?.('(pointer: coarse)').matches;
    if (isTouch) {
      const rect = e.currentTarget.getBoundingClientRect();
      const frac = (e.clientX - rect.left) / Math.max(1, rect.width);
      const side: 'left' | 'right' | null = frac < 0.35 ? 'left' : frac > 0.65 ? 'right' : null;
      const now = Date.now();
      if (side && lastTap.current && lastTap.current.side === side && now - lastTap.current.at < 320) {
        lastTap.current = null;
        seekTo(absolute + (side === 'left' ? -10 : 10));
        setRipple(side);
        window.setTimeout(() => setRipple(null), 500);
        poke();
        return;
      }
      if (!side && paused) { toggle(); return; }
      if (side) lastTap.current = { at: now, side };
      if (controls) setControls(false);
      else poke();
      return;
    }
    toggle();
  };

  const shown = preview ?? absolute;
  const progressPct = duration > 0 ? Math.min(100, (shown / duration) * 100) : 0;
  const bufferedPct = duration > 0 ? Math.min(100, ((offset + bufferedEnd) / duration) * 100) : 0;
  const VolumeIcon = muted || volume === 0 ? VolumeX : volume < 0.5 ? Volume1 : Volume2;
  const controlsShown = controls || paused || !!panel || preview != null;
  const showSkip = useIntroPrompt(
    `${target.type}:${target.id}`,
    activeSkip?.kind === 'intro' ? activeSkip.start : undefined,
    controlsShown,
  );
  const chromePointer = controlsShown ? 'pointer-events-auto' : 'group-has-[:focus-visible]/player-chrome:pointer-events-auto';

  const expandPlayer = () => {
    if (!expand || leaving.current) return;
    const resume = switchPosition();
    void retire();
    expand({...target,resume});
  };
  return (
    <div ref={container} data-tv-player={expand ? undefined : ''} role={expand ? 'region' : undefined}
      aria-label={expand ? 'Mini player' : undefined} onContextMenu={event => contextActions(event, target.label, [
      { label: paused ? 'Play' : 'Pause', icon: paused ? Play : Pause, onSelect: toggle },
      { label: 'Back 10 seconds', icon: Rewind, onSelect: () => seekTo(absolute - 10) },
      { label: 'Forward 10 seconds', icon: FastForward, onSelect: () => seekTo(absolute + 10) },
      { label: muted ? 'Unmute' : 'Mute', icon: VolumeIcon, onSelect: () => { if (video.current) video.current.muted = !video.current.muted; } },
      'divider',
      canPip && { label: 'Picture in picture', icon: PictureInPicture2, onSelect: togglePip },
      { label: isFullscreen ? 'Exit full screen' : 'Full screen', icon: isFullscreen ? Minimize : Maximize, onSelect: fullscreen },
      copyText(target.label),
    ])} className={expand
      ? 'nf-fade fixed bottom-6 right-6 z-[116] w-[min(24rem,45vw)] select-none overflow-hidden rounded-xl bg-nf-menu text-white shadow-modal ring-1 ring-white/20'
      : 'nf-fade fixed inset-0 select-none bg-black text-white'} onPointerMove={(event) => { if (event.pointerType === 'mouse') poke(); }}>
      <video
        ref={video}
        playsInline
        controls={false}
        className={expand ? 'tf-inline-video aspect-video w-full bg-black object-contain' : 'tf-inline-video h-full w-full'}
        onError={(e) => {
          // hls.js owns recovery for its media element. Native HLS and direct files
          // report terminal failures through the video element itself.
          const failure = e.currentTarget.error;
          if (!hls.current && failure && failure.code !== 1) playbackFailed(failure.code === 3 || failure.code === 4);
        }}
        onLoadedMetadata={(e) => {
          if (attached.current !== loadSeq.current) return;
          const el = e.currentTarget;
          el.playbackRate = speedRef.current;
          // Saved copies of files the PC hadn't measured: take the length from the video itself.
          if (Number.isFinite(el.duration) && el.duration > 0) setStream((s) => (s && !s.duration ? { ...s, duration: el.duration } : s));
          if (pendingSeek.current != null) {
            const want = pendingSeek.current;
            pendingSeek.current = null;
            if (Math.abs(el.currentTime - want) > 0.1) {
              retryInitialSeek.current = initialPosition.current != null;
              el.currentTime = want;
            }
          }
        }}
        onTimeUpdate={(e) => {
          if (attached.current !== loadSeq.current) return;
          const el = e.currentTarget;
          const t = el.currentTime;
          if (initialPosition.current != null && el.seeking) return;
          if (awaitingResume(initialPosition.current, t)) return;
          initialPosition.current = null;
          const dt = t - watched.current.last;
          if (dt > 0 && dt < 2.5 && !el.paused && !el.seeking) watched.current.total += dt / el.playbackRate;
          watched.current.last = t;
          const previous = lastPos.current ?? stream?.start;
          if (previous != null && Math.abs(previous - offset - t) > 0.001) positionChangedAt.current = Date.now();
          lastPos.current = offset + t;
          setTime(t);
          if (el.buffered.length) setBufferedEnd(el.buffered.end(el.buffered.length - 1));
        }}
        onProgress={(e) => {
          const el = e.currentTarget;
          if (el.buffered.length) setBufferedEnd(el.buffered.end(el.buffered.length - 1));
        }}
        onVolumeChange={(e) => {
          setVolume(e.currentTarget.volume);
          setMuted(e.currentTarget.muted);
        }}
        onPlaying={() => {
          if (attached.current !== loadSeq.current) return;
          sleep.resume();
          setLoading(false);
          setPaused(false);
          setError('');
        }}
        onCanPlay={() => { if (attached.current != null) setLoading(false); }}
        onSeeking={() => { if (attached.current != null) setLoading(true); }}
        onSeeked={(e) => {
          if (attached.current !== loadSeq.current) return;
          const el = e.currentTarget;
          const t = el.currentTime;
          const wanted = initialPosition.current;
          if (wanted != null && el.seeking) return;
          // A pause during the metadata seek can report the target in a
          // timeupdate, then settle on the first frame. Restore it once,
          // keeping playback paused. An explicit seek clears initialPosition.
          if (retryInitialSeek.current && wanted != null && awaitingResume(wanted, t)) {
            retryInitialSeek.current = false;
            el.currentTime = wanted;
            return;
          }
          if (!awaitingResume(wanted, t)) {
            initialPosition.current = null;
            lastPos.current = offset + t;
            setTime(t);
          }
          setLoading(false);
        }}
        onPause={() => {
          if (attached.current !== loadSeq.current) return;
          setPaused(true);
          void report();
        }}
        onWaiting={() => { if (attached.current != null) setLoading(true); }}
        onEnded={() => {
          if (attached.current !== loadSeq.current) return;
          setEnded(true);
          setLoading(false);
          void report(true);
        }}
        onClick={onVideoClick}
        onDoubleClick={() => {
          if (expand) return expandPlayer();
          if (!window.matchMedia?.('(pointer: coarse)').matches) fullscreen();
        }}
      />

      {expand ? <>
        <div className="h-1 bg-white/20"><div className="h-full bg-nf-red" style={{width:duration>0?Math.min(100,100*absolute/duration)+'%':'0%'}}/></div>
        <div className="flex items-center gap-1 p-2">
          <button className="nf-circle-btn size-9" aria-label={paused?'Play':'Pause'} onClick={toggle}>{paused?<Play size={17}/>:<Pause size={17}/>}</button>
          <button className="nf-circle-btn size-9" aria-label="Back 10 seconds" onClick={()=>seekTo(absolute-10)}><Rewind size={17}/></button>
          <span className="flex-1 truncate px-1 text-xs">{error || stream?.title || target.label}</span>
          {stream?.next && <button className="nf-circle-btn size-9" aria-label="Next" onClick={()=>playNext()}><SkipForward size={17}/></button>}
          <button className="nf-circle-btn size-9" aria-label="Expand" onClick={expandPlayer}><Maximize size={17}/></button>
          <button className="nf-circle-btn size-9" aria-label="Stop" onClick={exit}><X size={17}/></button>
        </div>
      </> : <>
      {ripple && (
        <div
          className={`pointer-events-none absolute inset-y-0 flex w-1/3 items-center justify-center bg-white/10 text-sm font-semibold ${
            ripple === 'left' ? 'left-0 rounded-r-full' : 'right-0 rounded-l-full'
          }`}
        >
          {ripple === 'left' ? '−10s' : '+10s'}
        </div>
      )}

      {paused && !loading && !error && !ended && !panel && stream && (
        <button aria-label="Resume playback" onClick={toggle}
          className="absolute left-1/2 top-1/2 hidden h-16 w-16 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full bg-black/55 [@media(pointer:coarse)]:flex">
          <Play className="ml-1 h-8 w-8 fill-white" />
        </button>
      )}
      {loading && !error && (
        <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-4">
          <Loader2 className="h-12 w-12 animate-spin text-nf-red" />
          {lower && !panel && !loadBusy.current && <button className="pointer-events-auto relative z-20 nf-btn-play px-5 py-3"
            onClick={e => { e.stopPropagation(); void changeQuality({ res: lower.res, level: 'medium' }, false); }}>
            Try {lower.label} for this video
          </button>}
        </div>
      )}

      {error && (
        <div className="absolute inset-0 z-30 flex flex-col items-center justify-center gap-4 bg-black/85 px-6 text-center">
          <p className="max-w-md text-lg">{error}</p>
          <div className="flex flex-wrap justify-center gap-3">
            <button onClick={() => restart.current(false)} className="nf-btn-play px-5 py-2">Retry</button>
            {!offline && stream && <button onClick={() => restart.current(true)} className="nf-btn-info px-5 py-2">Try compatible playback</button>}
          </div>
          <button onClick={() => void exit()} className="nf-btn-ghost px-6 py-2">
            Back
          </button>
        </div>
      )}

      {/* Stinger ("Stay for the credits") reminder */}
      {stingerNote && !ended && (
        <div className="pointer-events-none absolute left-1/2 top-20 z-20 flex -translate-x-1/2 items-center gap-2 rounded-full border border-white/20 bg-black/80 px-4 py-2 text-xs font-medium shadow-lg backdrop-blur sm:text-sm">
          <Sparkles className="h-4 w-4 shrink-0 text-[#f5c518]" />
          <span>{stingerNote}</span>
        </div>
      )}

      {/* Skip Intro / Skip Recap */}
      {activeSkip && showSkip && !ended && !error && (
        <div className="absolute bottom-28 right-4 z-20 flex items-center gap-2 max-[539px]:bottom-[calc(9.75rem+env(safe-area-inset-bottom))] sm:right-8">
          <button
            onClick={skipActive}
            title={activeSkip.kind === 'recap' ? playerControlTitles.skipRecap : playerControlTitles.skipIntro}
            className="nf-btn-play px-5 py-2 text-sm sm:text-base"
          >
            {activeSkip.kind === 'recap' ? 'Skip Recap' : 'Skip Intro'}
          </button>
          <button
            onClick={() => setDismissedSeg(activeSkip.key)}
            aria-label="Dismiss"
            className="rounded-full bg-black/60 p-2 text-white/70 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {/* Next Episode countdown during credits */}
      {showNextPrompt && stream?.next && (
        <div className="absolute bottom-28 right-4 z-20 flex flex-col gap-2 rounded-lg border border-white/15 bg-[#181818]/95 p-4 shadow-2xl backdrop-blur max-[539px]:bottom-[calc(9.75rem+env(safe-area-inset-bottom))] sm:right-8 sm:min-w-[280px]">
          <div className="text-xs uppercase tracking-wider text-nf-secondary">{ask ? 'Are you still watching?' : 'Up next'}{countdown != null ? ` in ${countdown}s` : ''}</div>
          <div className="truncate text-sm font-semibold sm:text-base">{stream.next.label}</div>
          <div className="mt-1 flex gap-2">
            <button onClick={() => void playNext()} className="nf-btn-play flex-1 py-2 text-sm">
              <Play className="h-4 w-4 fill-black" strokeWidth={0} /> Next Episode
            </button>
            <button onClick={() => setCreditsDismissed(true)} className="nf-btn-info px-4 py-2 text-sm">
              Watch Credits
            </button>
          </div>
        </div>
      )}

      {/* Ended overlay */}
      {ended && !guest && stream && !stream.next && !error && (
        <EndScreen title={stream.title} info={info} retry={retry} pending={prepare && !info}
          replay={() => { void loadStream({start:0,prevToken:stream.token}); }} back={exit}
          suggestions={picks} open={key => { void retire(); onRecommendation?.(key); }}
          keep={stream.keepEpisodes ? async () => { await api('/play/keep',{body:{...base,token:stream.token}}); } : undefined} />
      )}
      {ended && !guest && stream?.next && (
        <div className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-4 bg-black/85 px-6 text-center">
          <p className="text-sm uppercase tracking-widest text-nf-secondary">{ask ? 'Are you still watching?' : 'Up next'}</p>
          <p className="text-xl font-semibold sm:text-2xl">{stream.next.label}</p>
          <div className="flex gap-3">
            <button onClick={() => void playNext()} className="nf-btn-play px-6">
              <Play className="h-5 w-5 fill-black" strokeWidth={0} /> Play Next
            </button>
            <button onClick={() => void exit()} className="nf-btn-info px-6">
              Back
            </button>
          </div>
        </div>
      )}

      {/* Audio & Subtitles / Speed / Chapters popovers */}
      {menu.shown && stream && (
        <div
          aria-hidden={menu.closing || undefined}
          data-player-menu={menu.closing ? undefined : ''}
          key={menu.shown}
          className={`nf-pop-in ${leavingClass(menu.closing)} absolute inset-x-3 bottom-24 z-30 mx-auto max-h-[calc(100dvh-7rem)] max-w-xl overflow-y-auto rounded-xl border border-white/15 bg-[#181818]/95 p-4 shadow-2xl backdrop-blur max-[539px]:bottom-[calc(8.75rem+env(safe-area-inset-bottom))] max-[539px]:max-h-[calc(100dvh-10rem-env(safe-area-inset-bottom))] max-[539px]:overflow-y-auto sm:inset-x-auto sm:right-6 sm:w-[440px]`}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="mb-3 flex items-center justify-between border-b border-white/10 pb-2">
            <h3 className="text-sm font-bold uppercase tracking-wider text-white/90">
              {menu.shown==='queue'?'Queue and playback info':menu.shown === 'tracks' ? 'Audio & Subtitles' : menu.shown === 'speed' ? 'Playback Speed' : menu.shown === 'quality' ? 'Quality' : 'Chapters'}
            </h3>
            <button onClick={() => setPanel(null)} aria-label="Close menu" className="rounded-full p-1 text-white/70 hover:bg-white/10 hover:text-white">
              <X className="h-4 w-4" />
            </button>
          </div>

          {menu.shown==='queue'&&<QueueContents details={stream?.details}/>}
          {menu.shown === 'tracks' && (
            <div className="space-y-4">
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div>
                  <div className="mb-1.5 text-xs font-semibold uppercase tracking-wider text-nf-muted">Audio</div>
                  <div className="max-h-48 space-y-0.5 overflow-y-auto pr-1">
                    {stream.audioTracks.length === 0 && <div className="px-2 py-1 text-xs text-nf-muted">Default audio</div>}
                    {stream.audioTracks.map((a) => (
                      <button
                        key={a.id}
                        onClick={() => {
                          setPanel(null);
                          void changeTracks({ aid: a.id });
                        }}
                        className={`flex w-full items-center gap-2 rounded px-2.5 py-2 text-left text-sm transition ${
                          a.selected ? 'bg-white/15 font-semibold text-white' : 'text-nf-secondary hover:bg-white/5 hover:text-white'
                        }`}
                      >
                        <Check className={`h-4 w-4 shrink-0 ${a.selected ? 'opacity-100' : 'opacity-0'}`} />
                        <div className="min-w-0 flex-1">
                          <div className="truncate">{a.label}</div>
                          {a.detail && <div className="truncate text-[11px] text-nf-muted">{a.detail}</div>}
                        </div>
                      </button>
                    ))}
                  </div>
                </div>

                <div>
                  <div className="mb-1.5 text-xs font-semibold uppercase tracking-wider text-nf-muted">Subtitles</div>
                  <div className="max-h-48 space-y-0.5 overflow-y-auto pr-1">
                    <button
                      onClick={() => {
                        setPanel(null);
                        void changeTracks({ sid: 0 });
                      }}
                      className={`flex w-full items-center gap-2 rounded px-2.5 py-2 text-left text-sm transition ${
                        stream.sid === 0 ? 'bg-white/15 font-semibold text-white' : 'text-nf-secondary hover:bg-white/5 hover:text-white'
                      }`}
                    >
                      <Check className={`h-4 w-4 shrink-0 ${stream.sid === 0 ? 'opacity-100' : 'opacity-0'}`} />
                      <span>Off</span>
                    </button>
                    {stream.subTracks.map((s) => (
                      <button
                        key={s.id}
                        onClick={() => {
                          setPanel(null);
                          void changeTracks({ sid: s.id });
                        }}
                        className={`flex w-full items-center gap-2 rounded px-2.5 py-2 text-left text-sm transition ${
                          s.selected ? 'bg-white/15 font-semibold text-white' : 'text-nf-secondary hover:bg-white/5 hover:text-white'
                        }`}
                      >
                        <Check className={`h-4 w-4 shrink-0 ${s.selected ? 'opacity-100' : 'opacity-0'}`} />
                        <div className="min-w-0 flex-1">
                          <div className="truncate">{s.label}</div>
                          {s.detail && <div className="truncate text-[11px] text-nf-muted">{s.detail}</div>}
                        </div>
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              {!offline && typeof stream.audioDelay === 'number' && <PlaybackTiming key={'timing-' + stream.token}
                active={timing.current} subtitles={stream.sid > 0}
                apply={value => {
                  timing.current = value;
                  rememberTiming(value);
                  setPanel(null);
                  void changeTracks({});
                }} />}
              {!offline && !menu.closing && <SubtitleSearch key={stream.token} viewer={base} stream={stream} select={activateDownloadedSubtitle} />}
              {stream.subTracks.length > 0 && (
                <div className="flex flex-wrap items-center justify-between gap-3 border-t border-white/10 pt-3 text-xs">
                  <div className="flex items-center gap-1.5">
                    <span className="text-nf-muted">Size</span>
                    {SUB_SIZES.map((sz) => (
                      <button
                        key={sz.id}
                        onClick={() => void changeTracks({ subStyle: { size: sz.id } })}
                        className={`rounded px-2 py-1 font-medium ${
                          stream.subStyle.size === sz.id ? 'bg-white text-black' : 'bg-white/10 text-nf-secondary hover:text-white'
                        }`}
                      >
                        {sz.label}
                      </button>
                    ))}
                  </div>
                  <div className="flex items-center gap-1.5">
                    <span className="text-nf-muted">Window</span>
                    {SUB_BACKGROUNDS.map((bg) => (
                      <button
                        key={bg.id}
                        onClick={() => void changeTracks({ subStyle: { background: bg.id } })}
                        className={`rounded px-2 py-1 font-medium ${
                          stream.subStyle.background === bg.id ? 'bg-white text-black' : 'bg-white/10 text-nf-secondary hover:text-white'
                        }`}
                      >
                        {bg.label}
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          {menu.shown === 'quality' && (
            <div className="space-y-1">
              <button type="button" role="switch" aria-checked={deviceOnly}
                className="flex w-full items-center justify-between gap-3 rounded px-3 py-2 text-sm hover:bg-white/10"
                onClick={() => {
                  const on = !deviceOnly;
                  setDeviceOnly(on);
                  setDeviceQuality(who.id, on ? stream.quality : undefined);
                  if (!on) void changeQuality(savedQuality() ?? { res:'original',level:'high' }, false);
                }}>
                <span>Quality for this device only</span><span className="text-nf-secondary">{deviceOnly ? 'On' : 'Off'}</span>
              </button>
              {stream.qualities.map((o) => {
                const active = stream.quality.res === o.res;
                const detail =
                  o.res === 'original' ? (o.asIs ? 'Plays the file as it is' : stream.remux === 'copy' ? 'Original video and audio' :
                    stream.remux === 'audio' ? 'Original video with AAC audio' : 'Converted on the server at full resolution') : null;
                return (
                  <div key={o.res} className={`flex items-center gap-2 rounded px-2.5 py-1.5 ${active ? 'bg-white/15' : ''}`}>
                    <button
                      onClick={() => {
                        setPanel(null);
                        void changeQuality({ res: o.res, level: active ? stream.quality.level : (qualityRef.current?.level ?? 'high') });
                      }}
                      className={`flex min-w-0 flex-1 items-center gap-2 py-1 text-left text-sm ${active ? 'font-semibold text-white' : 'text-nf-secondary hover:text-white'}`}
                    >
                      <Check className={`h-4 w-4 shrink-0 ${active ? 'opacity-100' : 'opacity-0'}`} />
                      <div className="min-w-0">
                        <div>{o.label}</div>
                        {detail && <div className="truncate text-[11px] font-normal text-nf-muted">{detail}</div>}
                      </div>
                    </button>
                    {o.res !== 'original' && (
                      <div className="flex shrink-0 gap-1" role="group" aria-label={`${o.label} bitrate`}>
                        {QUALITY_LEVELS.map((level) => (
                          <button
                            key={level}
                            onClick={() => {
                              setPanel(null);
                              void changeQuality({ res: o.res, level });
                            }}
                            aria-pressed={active && stream.quality.level === level}
                            className={`rounded px-2 py-1 text-xs font-medium ${
                              active && stream.quality.level === level ? 'bg-white text-black' : 'bg-white/10 text-nf-secondary hover:text-white'
                            }`}
                          >
                            {levelLabel(level)}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {menu.shown === 'speed' && <>
            <div className="grid grid-cols-4 gap-2 sm:grid-cols-7">
              {SPEEDS.map((s) => (
                <button
                  key={s}
                  onClick={() => {
                    applySpeed(s);
                    setPanel(null);
                  }}
                  className={`rounded-md py-2 text-center text-sm font-semibold transition ${
                    speed === s ? 'bg-white text-black' : 'bg-white/10 text-nf-secondary hover:bg-white/20 hover:text-white'
                  }`}
                >
                  {s}×
                </button>
              ))}
            </div>
            {!guest && <>
              {!offline && <button type="button" role="switch" aria-checked={skipIntro}
                onClick={() => editChoices({skipIntro: !skipIntro})}
                className="mt-4 flex w-full items-center justify-between gap-3 border-t border-white/10 py-3 text-sm">
                Skip intros automatically
                <span aria-hidden className={`flex h-5 w-9 items-center rounded-full px-0.5 ${skipIntro ? 'justify-end bg-nf-red' : 'bg-white/30'}`}>
                  <span className="size-4 rounded-full bg-white" />
                </span>
              </button>}
              <div className="mt-1 border-t border-white/10 pt-3">
                <h3 className="flex items-center gap-2 text-sm font-bold uppercase tracking-wider text-white/90"><Timer size={16}/> Sleep timer</h3>
                <SleepOptions timer={sleep.timer} isEpisode={target.type==='episode'} pick={c=>{sleep.pick(c);setPanel(null);}}/>
              </div>
            </>}
          </>}

          {menu.shown === 'chapters' && (
            <div className="max-h-64 space-y-1 overflow-y-auto pr-1">
              {stream.chapters.map((c, idx) => (
                <button
                  key={`${c.time}-${idx}`}
                  onClick={() => {
                    seekTo(c.time);
                    setPanel(null);
                  }}
                  className={`flex w-full items-center justify-between gap-3 rounded px-3 py-2 text-left text-sm transition ${
                    idx === currentChapterIdx ? 'bg-white/15 font-semibold text-white' : 'text-nf-secondary hover:bg-white/5 hover:text-white'
                  }`}
                >
                  <span className="truncate">{c.title || `Chapter ${idx + 1}`}</span>
                  <span className="shrink-0 font-mono text-xs text-nf-muted">{formatClock(c.time)}</span>
                </button>
              ))}
              {canEditMarkers && <SkipMarkers type={target.type} time={absolute} duration={duration}
                divided={stream.chapters.length>0} segments={stream.segments.map(s=>({...s,source:'manual' as const}))}
                onSave={async segments=>{
                  const saved=await api<{segments:RemoteStream['segments']}>('/admin/markers',{
                    body:{...base,type:target.type,id:target.id,segments}
                  });
                  setStream(prev=>prev?.token===stream.token?{...prev,segments:saved.segments}:prev);
                }} />}
            </div>
          )}
        </div>
      )}

      {/* Top & bottom player chrome */}
      <div data-tv-transport="" className={`group/player-chrome pointer-events-none absolute inset-0 transition-opacity duration-300 ${controlsShown ? 'opacity-100' : 'opacity-0 has-[:focus-visible]:opacity-100 has-[:focus-visible]:transition-none'}`}>
        <div className={`absolute inset-x-0 top-0 flex items-center gap-3 bg-gradient-to-b from-black/85 to-transparent px-4 pb-8 pt-[max(1rem,env(safe-area-inset-top))] ${chromePointer}`}>
          <button onClick={() => void exit()} aria-label="Back" title="Back (Esc)" className="nf-glass size-10">
            <ArrowLeft className="size-6" />
          </button>
          <div className="min-w-0 flex-1">
            <div className="truncate font-semibold sm:text-lg">{stream?.title}</div>
            {stream?.subtitle && <div className="truncate text-xs text-nf-secondary sm:text-sm">{stream.subtitle}</div>}
          </div>
          {stream?.quality && stream.quality.res !== 'original' && <span className="rounded border border-white/50 px-1.5 text-xs font-semibold">{resLabel(stream.quality.res)}</span>}
          {stream?.keepEpisodes && <KeepButton save={async () => {
            await api('/play/keep',{body:{...base,token:stream.token}});
          }} />}
          {(sleep.timer || sleep.expired) && <button onClick={() => setPanel('speed')} className="flex shrink-0 items-center gap-2 rounded-full bg-black/50 px-3 py-1.5 text-xs font-semibold">
            <Timer size={16}/>{sleep.expired ? 'Sleep timer ended' : sleep.timer?.mode === 'minutes' ? 'Sleep in ' + formatClock(remaining) : 'Stop at end'}
          </button>}
          {who.profile.players && stream && !privatePlayback && !error && !ended && <PlayOn auth={base}
            target={{ type: target.type, id: target.id, resume: absolute }} moved={exit} position={switchPosition}
            hold={() => {
              const el = video.current;
              if (!el || el.paused) return;
              el.pause();
              return () => { if (!leaving.current && el === video.current) void el.play().catch(() => {}); };
            }} />}
          {!offline && <WatchTogether initiallyOpen={initialParty} onRoom={setRoom} onGuest={setGuest} who={who} target={target} video={video} offset={offset} seek={(t) => seekTo(t, true)} reportSeek={reportSeek} onSwitch={onPlay} />}
        </div>

        <div className={`absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/95 via-black/70 to-transparent px-4 pb-[max(1rem,env(safe-area-inset-bottom))] pt-10 max-[539px]:px-3 ${chromePointer}`}>
          {/* Timeline scrubber with buffer bar & chapter ticks */}
          <div className="flex items-center gap-3">
            <span className="w-12 text-right font-mono text-xs tabular-nums sm:w-14">{formatClock(shown)}</span>
            <div className="group relative flex h-9 flex-1 items-center rounded-full has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-white">
              <div className="relative h-1 w-full overflow-hidden rounded-full bg-white/25 transition-all group-hover:h-1.5">
                <div className="absolute inset-y-0 left-0 bg-white/35" style={{ width: `${bufferedPct}%` }} />
                <div className="absolute inset-y-0 left-0 bg-nf-red" style={{ width: `${progressPct}%` }} />
                {duration > 0 &&
                  stream?.chapters.map((c, i) =>
                    c.time > 1 && c.time < duration - 1 ? (
                      <span
                        key={i}
                        className="absolute inset-y-0 w-[2px] bg-black/70"
                        style={{ left: `${(c.time / duration) * 100}%` }}
                      />
                    ) : null,
                  )}
              </div>
              <span className="pointer-events-none absolute h-3 w-3 -translate-x-1/2 rounded-full bg-nf-red" style={{ left: progressPct + '%' }} />
              {stream && !panel && <TimelinePreview key={stream.token} viewer={base} stream={stream} position={preview ?? peek} duration={duration} />}
              <input
                ref={timeline}
                type="range"
                data-tv-seek=""
                aria-label="Seek"
                min={0}
                max={Math.max(1, duration)}
                step={0.5}
                value={Math.min(shown, Math.max(1, duration))}
                onInput={(e) => setPreview(e.currentTarget.valueAsNumber)}
                onPointerMove={(e) => {
                  if (e.pointerType !== 'mouse' || e.buttons) return;
                  const rect = e.currentTarget.getBoundingClientRect();
                  window.clearTimeout(peekTimer.current);
                  setPeek(Math.min(1, Math.max(0, (e.clientX - rect.left) / Math.max(1, rect.width))) * duration);
                }}
                onPointerLeave={hidePeek}
                // A drag back to its starting point fires no change event.
                onPointerUp={() => window.setTimeout(() => setPreview(null), 0)}
                onPointerCancel={() => { setPreview(null); hidePeek(); }}
                onBlur={() => { setPreview(null); hidePeek(); }}
                className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
              />
            </div>
            <button
              onClick={() => setShowRemaining((r) => !r)}
              className="w-14 text-left font-mono text-xs tabular-nums text-nf-secondary hover:text-white"
              title="Toggle remaining time"
            >
              {showRemaining ? `−${formatClock(Math.max(0, duration - shown))}` : formatClock(duration)}
            </button>
          </div>

          {/* Transport & utility buttons */}
          <div data-nav-row="" className="mt-2.5 flex items-center justify-between gap-2 max-[699px]:flex-col max-[699px]:items-stretch">
            <div className="flex items-center gap-2 max-[699px]:justify-between lg:gap-4">
              <PlayerButton responsive autoFocus onClick={toggle} label={paused ? 'Play' : 'Pause'} title={paused ? playerControlTitles.play : playerControlTitles.pause}>
                {paused ? <Play className="size-6 fill-white lg:size-8" strokeWidth={0} /> : <Pause className="size-6 fill-white lg:size-8" strokeWidth={0} />}
              </PlayerButton>
              <PlayerButton responsive onClick={() => seekTo(absolute - 10)} label="Back 10 seconds" title={playerControlTitles.rewind}>
                <span className="size-6 lg:size-8"><SkipTen /></span>
              </PlayerButton>
              <PlayerButton responsive onClick={() => seekTo(absolute + 10)} label="Forward 10 seconds" title={playerControlTitles.forward}>
                <span className="size-6 lg:size-8"><SkipTen forward /></span>
              </PlayerButton>
              {/* Left and Right stay on the buttons. As in the desktop player, Up and Down on Mute
                  adjust the volume. The slider is still available by pointer and Tab. */}
              <div className="flex items-center gap-2" onKeyDown={event => {
                if (!(event.target instanceof HTMLButtonElement) || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return;
                const el = video.current;
                if (!el) return;
                event.preventDefault();
                const step = Math.round(el.volume * 20) + (event.key === 'ArrowUp' ? 1 : -1);
                el.volume = Math.max(0, Math.min(20, step)) / 20;
                el.muted = el.volume === 0;
              }}>
                <PlayerButton responsive onClick={() => {
                  if (video.current) video.current.muted = !video.current.muted;
                }} label={muted ? 'Unmute' : 'Mute'} title={muted ? playerControlTitles.unmute : playerControlTitles.mute}>
                  <VolumeIcon className="size-5 lg:size-7" />
                </PlayerButton>
                <input
                  type="range"
                  aria-label="Volume"
                  data-nav-skip=""
                  min={0}
                  max={1}
                  step={0.05}
                  value={muted ? 0 : volume}
                  onChange={(e) => {
                    const el = video.current;
                    if (!el) return;
                    const v = Number(e.target.value);
                    el.volume = v;
                    el.muted = v === 0;
                  }}
                  className="hidden h-1 w-20 accent-white sm:block"
                />
              </div>
            </div>

            <div className="flex items-center gap-1 max-[699px]:justify-between sm:gap-2 lg:gap-4">
              {stream?.next && (
                <PlayerButton responsive onClick={() => void playNext()} label={queueRef.current ? "Next title" : "Next episode"} title={`Next: ${stream.next.label}`}>
                  <SkipForward className="size-5 fill-white lg:size-7" />
                </PlayerButton>
              )}
              {!offline && (
                <PlayerButton responsive onClick={() => setPanel(p => p === 'tracks' ? null : 'tracks')}
                  label="Audio & Subtitles" title={playerControlTitles.tracks} active={panel === 'tracks'}>
                  <MessageSquareText className="size-5 lg:size-7" />
                  {(stream?.sid ?? 0) > 0 && <span className="absolute right-1.5 top-1.5 size-2 rounded-full bg-nf-red" />}
                </PlayerButton>
              )}
              {!guest&&!offline&&<PlayerButton responsive onClick={()=>setPanel(panel==='queue'?null:'queue')} label="Queue and playback info" title="Queue and playback info" active={panel==='queue'}><QueueIcon className="size-5 lg:size-7"/></PlayerButton>}
              <PlayerButton responsive onClick={() => setPanel(p => p === 'speed' ? null : 'speed')}
                label="Playback speed" title={`Playback speed · ${speed}×${guest ? "" : " · Sleep timer"}`} active={panel === 'speed'}>
                <Gauge className="size-5 lg:size-7" />
              </PlayerButton>
              {(!!stream?.chapters.length || canEditMarkers) && (
                <PlayerButton responsive onClick={() => setPanel(p => p === 'chapters' ? null : 'chapters')}
                  label="Chapters" title={playerControlTitles.chapters} active={panel === 'chapters'}>
                  <ListVideo className="size-5 lg:size-7" />
                </PlayerButton>
              )}
              {!offline && !!stream?.qualities.length && (
                <PlayerButton responsive onClick={() => setPanel(p => p === 'quality' ? null : 'quality')}
                  label="Quality" title={`Quality · ${resLabel(stream.quality.res)}`} active={panel === 'quality'}>
                  <Settings2 className="size-5 lg:size-7" />
                </PlayerButton>
              )}
              {canPip && (
                <PlayerButton responsive onClick={togglePip} label="Picture in Picture" className="hidden sm:inline-flex">
                  <PictureInPicture2 className="size-5 lg:size-7" />
                </PlayerButton>
              )}
              <PlayerButton responsive onClick={fullscreen} label={isFullscreen ? 'Exit full screen' : 'Full screen'}
                title={isFullscreen ? playerControlTitles.exitFullscreen : playerControlTitles.fullscreen}>
                {isFullscreen ? <Minimize className="size-5 lg:size-7" /> : <Maximize className="size-5 lg:size-7" />}
              </PlayerButton>
            </div>
          </div>
        </div>
      </div>
      </>}
    </div>
  );
}
