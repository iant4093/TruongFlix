import SkipMarkers from './SkipMarkers';
import { NativeSubtitleAppearance, ServerQuality, ServerSubtitles } from './ServerOptions';
import { qualityLabel } from '../../lib/quality';
import { changeServerStream, setServerSkip, setServerSpeed } from '../../services/serverStreams';
import { isHandedOff, openServerVlc } from '../../services/serverHandoff';
import ServerHandoff from '../cast/ServerHandoff';
import { PlayOn } from '../../remote/PlayerPicker';
import { pageSize, type QueueEdit } from '../../remote/desktopQueue';
import { nativeReply, saveServerMarkers, serverPlayers, serverSidecarId, type ServerVideo } from '../../services/serverVideo';
import { chapterAt, ChapterList, isSettingsPanel, PlayerMenuButtons, playerMenuActions, PlayerSettings, usePlayerMenus } from './PlayerMenus';
import { useCountdown } from './SleepOptions';
import { editChoices, useProfileChoices } from '../../lib/profileStore';
import {QueueContents, QueueList} from '../library/Queue';
import {playbackDetails} from '../../services/mediainfo';
import { contextActions } from '../../lib/contextActions';
import { PlayerButton, SkipTen } from './PlayerButton';
import { transportActions } from './Transport';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type Ref } from 'react';
import { useNext, EndScreen, KeepButton, useCreditsStart } from './UpNext';
import { keepServerEpisodes, prepareServerEpisode, ServerEndScreen, useServerPreview } from './ServerEpisode';
import { useDesktopParty } from '../../services/watchpartyDesktop';
import { prepareAt } from '../../lib/following';
import { episodeTarget } from '../../store/selectors';
import { canDownload } from '../../lib/downloadAccess';
import { prepareEpisode, rememberEpisode, streamedEpisodes, keepEpisodes } from '../../services/nextEpisode';
import { trackPointerMotion, useTvMode } from '../../lib/tvMode';
import { AnimatePresence, motion, useIsPresent } from 'framer-motion';
import {
  ArrowLeft,
  Cast,
  Check,
  Maximize,
  MessageSquareText,
  Minimize,
  Moon,
  Pause,
  PictureInPicture2,
  Play,
  SkipForward,
  Sparkles,
  Speech,
  Timer,
  Volume1,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import type { AudioDevice, BuiltinPlayerState, PlayerSession, PlayerTrack, Segment } from '../../types/media';
import Dropdown from '../common/Dropdown';
import LivePlayer from '../live/LivePlayer';
import type { LivePlayerSession } from '../../types/live';
import { useLibraryStore } from '../../store/useLibraryStore';
import { formatClock, formatPercent } from '../../lib/format';
import { languageName } from '../../services/subtitles';
import {
  autoAdvance,
  closeBuiltin,
  closeServerPlayback,
  detectVlc,
  dismissPrompt,
  enterMini,
  noteUserActivity,
  setAudioDelay,
  setAudioDevice,
  setPassthrough,
  listAudioDevices,
  setSleepTimer,
  stopForSleep,
  openCurrentInVlc,
  playBuiltin,
  playerCommand,
  chooseTrack, playerSet,
  syncAudioFilters,
  toggleFullscreen,
} from '../../services/player';
import { parseMediaInfo, parseSegments, resolutionLabel } from '../../services/mediainfo';
import { setSegments, subtitleUsedByAnotherTitle } from '../../services/db';
import { cancelFrames, coarseToFine, extractFrames } from '../../services/frames';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { isPlayerShortcut, playerControlTitles, stepSpeed } from './shortcuts';
import { useIntroPrompt } from './useIntroPrompt';
import WatchTogetherButton, { WatchTogetherMenu } from './WatchTogetherButton';
import { usePictureDoubleClick } from './pictureDoubleClick';
import { useResizeSettling } from '../../services/resizeSettle';

const HIDE_AFTER_MS = 3000;
const NEXT_EPISODE_WINDOW_S = 30;
/** Countdown before the next episode starts once the credits begin. */
const CREDITS_COUNTDOWN_S = 10;
const THUMB_WIDTH = 320;
const MAX_THUMBS = 400;

function ServerQueue({ movie }: { movie: ServerVideo }) {
  const page = movie.queue;
  if (!page) return <div className="space-y-3"><h3 className="text-lg font-semibold">{movie.title}</h3><p>Direct play · Desktop player</p>
    {movie.next && <button className="nf-btn-ghost" onClick={() => void closeServerPlayback('next')}>Up next · {movie.next}</button>}
  </div>;
  const edit = (change: Omit<QueueEdit,'revision'>) => void nativeReply(movie,'queue',{revision:page.revision,...change});
  return <>
    <QueueList {...page} clear={()=>edit({clear:true})} change={order=>edit({order})}/>
    {!page.total && movie.next && <button className="nf-btn-ghost" onClick={() => void closeServerPlayback('next')}>Up next · {movie.next}</button>}
    {page.total > pageSize && <div className="flex items-center justify-between gap-2 text-sm">
      <button className="nf-btn-ghost" disabled={!page.offset} onClick={()=>edit({offset:page.offset-pageSize+1})}>Previous</button>
      {page.offset+1}–{page.offset+page.tracks.length} of {page.total}
      <button className="nf-btn-ghost" disabled={page.offset+page.tracks.length>=page.total} onClick={()=>edit({offset:page.offset+pageSize-1})}>Next</button>
    </div>}
  </>;
}

/** Full-window Netflix-style player chrome drawn over the native video surface. */
export default function PlayerScreen() {
  const session = useLibraryStore((s) => s.playerSession);
  const mini = useLibraryStore((s) => s.playerMini);
  const library = session && session.target.type !== 'live' ? (session as PlayerSession) : null;
  const end = useAutoAdvance(library);
  useScrubThumbnails(library);
  return (
    <AnimatePresence>
      {session && (library
        ? !mini && <SettlingChrome key="player"><PlayerChrome session={library} />{end}</SettlingChrome>
        : <LivePlayer key="live-player" session={session as LivePlayerSession} />)}
    </AnimatePresence>
  );
}

/**
 * Going full screen: the movie player's controls stay hidden until the window has its final
 * size, then show once in place (they used to flash and jump with each step of the resize).
 * The Live TV player manages its own controls.
 */
function SettlingChrome({ children }: { children: ReactNode }) {
  const settling = useResizeSettling();
  return (
    <div className="contents" style={settling ? { visibility: 'hidden' } : undefined}>
      {children}
    </div>
  );
}

/** End of file: roll into the next episode, or return to the library (also in the mini-player). */
function useAutoAdvance(session: PlayerSession | null) {
  const eof = useLibraryStore((s) => !!s.playerState?.eof);
  const profile = useLibraryStore(s => s.activeProfile);
  const mini = useLibraryStore(s => s.playerMini);
  const prompt = useLibraryStore(s => s.playerPrompt);
  const guest = useDesktopParty(s => !!s.state?.members.some(m => m.you && !m.host));
  const remote = session?.target.serverVideo;
  const visit = remote?.request ?? session?.loadId;
  const eligible = !remote && !session?.target.queue && session?.target.type === 'episode' && profile?.maturity === 'all';
  const serverEligible = remote?.tools && remote.playback?.prepareNext && !remote.queue?.total && !session?.next;
  const reached = useLibraryStore(s => {
    const ps = s.playerState;
    return !!ps?.duration && (ps.eof || ps.time >= prepareAt(ps.duration)) && s.sleepTimer?.mode !== 'episode';
  });
  const active = !!(eligible || serverEligible) && reached && !guest && !prompt;
  const currentProfile = () => {
    const s = useLibraryStore.getState();
    if (!s.activeProfile || s.activeProfile.id !== profile?.id || s.profileGate || s.playerSession?.loadId !== session?.loadId)
      throw Error('Playback changed');
    return s.activeProfile;
  };
  useEffect(() => {
    if (eligible && profile && session) rememberEpisode(profile.id,session.target.id);
  },[session?.loadId,profile?.id,eligible]);
  const {info,retry} = useNext(visit,active,(signal,quality) =>
    remote ? prepareServerEpisode(remote,signal,quality) : prepareEpisode(session!.target.id,currentProfile,false,signal,quality));
  useEffect(() => {
    if (!session || !info?.ready || !active) return;
    const s = useLibraryStore.getState();
    if (remote) {
      // The viewer owns the next file. The placeholder only asks it to advance.
      if (s.playerSession === session && !session.next && !s.profileGate)
        s.setPlayerSession({...session,next:{...session.target,serverNext:true,label:info.ready.label},nextLabel:info.ready.label});
      return;
    }
    const ep = s.episodes.find(e => e.id === info.ready!.id);
    if (ep && s.playerSession === session && session.next?.id !== ep.id)
      s.setPlayerSession({...session,next:episodeTarget(ep,session),nextLabel:info.ready.label});
  },[info,session,active,remote]);
  const advancedFor = useRef<number | null>(null);
  useEffect(() => { advancedFor.current = null; }, [visit]);
  useEffect(() => {
    if (!session || !eof || prompt || guest || advancedFor.current === session.target.id) return;
    if (stopForSleep()) return;
    if (session.next) {
      advancedFor.current = session.target.id;
      autoAdvance(session.next);
    } else if (mini || !profile || (remote && !remote.tools)) {
      const timer = window.setTimeout(() => void closeBuiltin(), 1200);
      return () => window.clearTimeout(timer);
    }
  }, [eof,session,mini,guest,profile,prompt,remote]);

  // Sleep timer "end of episode": stop as the credits begin rather than after them.
  const row = usePlayingRow(session);
  const creditsStart = useMemo(() => (remote?.segments ?? parseSegments(row?.segments)).find((x) => x.kind === 'credits')?.start ?? null, [remote?.segments,row?.segments]);
  const pastCredits = useLibraryStore((s) => creditsStart != null && !!s.playerState?.loaded && s.playerState.time >= creditsStart);
  const sleepAtEnd = useLibraryStore((s) => s.sleepTimer?.mode === 'episode');
  useEffect(() => {
    if (!guest && pastCredits && sleepAtEnd) stopForSleep();
  }, [pastCredits,sleepAtEnd,guest]);
  if (!session || !profile || !eof || mini || guest || prompt || session.next || sleepAtEnd || (active && info?.ready)) return null;
  if (remote) return remote.tools ? <ServerEndScreen key={remote.request} movie={remote} title={session.title}
    info={info} retry={retry} pending={active && !info} /> : null;
  const s = useLibraryStore.getState();
  const item = s.items.find(i => i.key === session.itemKey);
  const suggestions = s.items.filter(i => i.key !== session.itemKey && i.kind === item?.kind && i.genres.some(g => item.genres.includes(g)))
    .slice(0,3).map(i => ({title:i.title,art:i.backdrop,key:i.key}));
  return <div data-tv-player="" className="fixed inset-0 z-[205]">
    <EndScreen title={session.title} info={info} retry={retry} pending={active && !info} suggestions={suggestions}
      keep={eligible && canDownload(profile,'tv') && streamedEpisodes(profile.id,session.target.id).length ?
        () => keepEpisodes(currentProfile,session.target.id,false) : undefined}
      replay={() => void playBuiltin({...session.target,startTime:0})} back={() => void closeBuiltin()}
      open={key => { void closeBuiltin(); s.openDetail(key); }} />
  </div>;
}

/** Library row (segments, media info, mtime) for what's playing. */
function usePlayingRow(session: PlayerSession | null) {
  return useLibraryStore((s) => {
    if (!session || session.target.serverVideo || session.target.extra) return undefined;
    const { type, id } = session.target;
    return type === 'movie' ? s.movies.find((m) => m.id === id) : s.episodes.find((e) => e.id === id);
  });
}

// Scrub-bar thumbnails, generated in the background by a hidden player core.
const thumbStore = { key: '', started: '', interval: 10, frames: new Map<number, string>(), listeners: new Set<() => void>() };

function useScrubThumbnails(session: PlayerSession | null) {
  const row = usePlayingRow(session);
  // Only whether the length is known: some files (MPEG-TS, AVI, files still downloading) refine
  // their length while playing, and each change used to cancel the pending start for good.
  const hasDuration = useLibraryStore((s) => !!s.playerState?.loaded && s.playerState.duration > 0);
  const path = session?.target.serverVideo ? undefined : session?.target.filePath;
  const mtime = row?.file_mtime ?? 0;
  useEffect(() => {
    if (!path || !hasDuration) return;
    const key = `${path}|${mtime}`;
    if (thumbStore.key !== key) {
      // Another title: never show the previous one's frames while this one's are on their way.
      thumbStore.key = key;
      thumbStore.started = '';
      thumbStore.frames = new Map();
      thumbStore.listeners.forEach((l) => l());
    }
    if (thumbStore.started === key) return;
    // Give playback a head start before the second core begins decoding.
    const t = window.setTimeout(() => {
      const duration = useLibraryStore.getState().playerState?.duration ?? 0;
      if (!(duration > 0) || thumbStore.key !== key || thumbStore.started === key) return;
      thumbStore.started = key;
      const interval = Math.max(10, duration / MAX_THUMBS);
      thumbStore.interval = interval;
      const count = Math.floor((duration - 2) / interval) + 1;
      const times = coarseToFine(count, interval, 1);
      void extractFrames({ path, mtime, times, width: THUMB_WIDTH, lane: 'scrub' }, (f) => {
        if (thumbStore.key !== key) return;
        thumbStore.frames.set(Math.round((f.time - 1) / interval), f.url);
        thumbStore.listeners.forEach((l) => l());
      }).catch(() => {});
    }, 4000);
    return () => window.clearTimeout(t);
  }, [path, mtime, hasDuration]);
  useEffect(() => {
    if (path) return;
    thumbStore.key = '';
    thumbStore.started = '';
    thumbStore.frames = new Map();
    cancelFrames('scrub');
  }, [path]);
}

function thumbAt(time: number): string | null {
  const { frames, interval } = thumbStore;
  if (!frames.size) return null;
  const idx = Math.round(Math.max(0, time - 1) / interval);
  for (let d = 0; d < 48; d++) {
    const hit = frames.get(idx - d) ?? frames.get(idx + d);
    if (hit) return hit;
  }
  return null;
}

function useThumbVersion() {
  const [v, setV] = useState(0);
  useEffect(() => {
    const l = () => setV((x) => x + 1);
    thumbStore.listeners.add(l);
    return () => void thumbStore.listeners.delete(l);
  }, []);
  return v;
}

// ---------------------------------------------------------------------------
// Icons
// ---------------------------------------------------------------------------

function ControlButton({ label, onClick, children, active }: { label: string; onClick: () => void; children: ReactNode; active?: boolean }) {
  return (
    <PlayerButton label={label} active={active}
      autoFocus={label === playerControlTitles.pause || label === playerControlTitles.play}
      onClick={() => { noteUserActivity(); onClick(); }}>
      {children}
    </PlayerButton>
  );
}

// ---------------------------------------------------------------------------
// Scrubber
// ---------------------------------------------------------------------------

const SEGMENT_NAMES: Record<Segment['kind'], string> = { recap: 'Recap', intro: 'Intro', credits: 'Credits' };

function Scrubber({
  time,
  duration,
  onSeek,
  chapters,
  segments,
}: {
  time: number;
  duration: number;
  onSeek: (t: number) => void;
  chapters: { title: string; time: number }[];
  /** Skip markers, shown as lighter stretches (the file's own chapter names can be wrong). */
  segments: Segment[];
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<number | null>(null);
  const [drag, setDrag] = useState<number | null>(null);
  useThumbVersion();

  const ratioAt = (clientX: number) => {
    const r = ref.current!.getBoundingClientRect();
    return Math.min(1, Math.max(0, (clientX - r.left) / r.width));
  };

  const shown = drag ?? (duration ? time / duration : 0);
  const preview = drag ?? hover;
  const previewTime = preview != null ? preview * duration : 0;
  const marks = duration > 0 ? chapters.filter((c) => c.time > 1 && c.time < duration - 1) : [];
  const chapter = preview != null && chapters.length > 1 ? [...chapters].reverse().find((c) => c.time <= previewTime + 0.5) : undefined;
  const bands = duration > 0 ? segments.filter((s) => s.end > s.start && s.start < duration) : [];
  const inSegment = preview != null ? bands.find((s) => previewTime >= s.start && previewTime < s.end) : undefined;
  const label = inSegment ? SEGMENT_NAMES[inSegment.kind] : chapter?.title;
  const serverThumb = useServerPreview(preview != null ? previewTime : null, duration);
  const thumb = serverThumb === undefined && preview != null ? thumbAt(previewTime) : serverThumb;
  // Clamp the centre, never the preview width. Absolute auto-width boxes
  // otherwise shrink as the space to the right of the pointer runs out.
  const half = thumb || label ? '8rem' : '3rem';

  return (
    <div
      ref={ref}
      role="slider"
      tabIndex={duration ? 0 : -1}
      onKeyDown={e => {
        if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
        e.preventDefault();
        onSeek(Math.min(duration, Math.max(0, time + (e.key === 'ArrowRight' ? 10 : -10))));
      }}
      aria-label="Seek"
      aria-valuemin={0}
      aria-valuemax={Math.round(duration)}
      aria-valuenow={Math.round(shown * duration)}
      aria-valuetext={`${formatClock(shown * duration)} of ${formatClock(duration)}`}
      onClick={(e) => e.stopPropagation()}
      onPointerMove={(e) => {
        const r = ratioAt(e.clientX);
        setHover(r);
        if (drag != null) setDrag(r);
      }}
      onPointerLeave={() => setHover(null)}
      onPointerDown={(e) => {
        e.stopPropagation();
        e.currentTarget.setPointerCapture(e.pointerId);
        setDrag(ratioAt(e.clientX));
      }}
      onPointerCancel={() => setDrag(null)}
      onLostPointerCapture={() => setDrag(null)}
      onPointerUp={(e) => {
        if (drag == null) return;
        const r = ratioAt(e.clientX);
        setDrag(null);
        noteUserActivity();
        if (duration) onSeek(r * duration);
      }}
      className="group/scrub relative flex h-6 flex-1 cursor-pointer items-center"
    >
      <div className="relative h-[5px] w-full rounded-full bg-white/30 transition-[height] group-hover/scrub:h-[7px]">
        {bands.map((s) => (
          <div
            key={`${s.kind}:${s.start}`}
            data-segment={s.kind}
            className="absolute inset-y-0 bg-white/30"
            style={{ left: `${(s.start / duration) * 100}%`, width: `${((Math.min(s.end, duration) - s.start) / duration) * 100}%` }}
          />
        ))}
        {hover != null && drag == null && (
          <div className="absolute inset-y-0 left-0 rounded-full bg-white/35" style={{ width: `${hover * 100}%` }} />
        )}
        <div className="absolute inset-y-0 left-0 rounded-full bg-nf-red" style={{ width: `${shown * 100}%` }} />
        {marks.map((c) => (
          <div key={c.time} className="absolute inset-y-0 w-[3px] -translate-x-1/2 bg-black/70" style={{ left: `${(c.time / duration) * 100}%` }} />
        ))}
        <div
          className="absolute top-1/2 h-4 w-4 -translate-x-1/2 -translate-y-1/2 rounded-full bg-nf-red shadow transition-transform group-hover/scrub:scale-125"
          style={{ left: `${shown * 100}%` }}
        />
      </div>
      {preview != null && duration > 0 && (
        <div className="pointer-events-none absolute bottom-7 flex w-64 max-w-full -translate-x-1/2 flex-col items-center gap-1"
          style={{ left: `clamp(min(50%, ${half}), ${preview * 100}%, max(50%, 100% - ${half}))` }}>
          {thumb && (
            <img src={thumb} alt="" className="aspect-video w-full rounded-sm bg-black object-cover shadow-2xl ring-2 ring-white/90" />
          )}
          {label && <div className="max-w-full truncate text-sm font-semibold text-white drop-shadow">{label}</div>}
          <div className="rounded bg-black/85 px-2 py-1 text-sm font-semibold tabular-nums text-white">{formatClock(previewTime)}</div>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Volume
// ---------------------------------------------------------------------------

function VolumeControl({ volume, muted }: { volume: number; muted: boolean }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const dragging = useRef(false);

  const setFrom = (clientY: number) => {
    const r = ref.current!.getBoundingClientRect();
    const v = Math.round(Math.min(1, Math.max(0, (r.bottom - clientY) / r.height)) * 100);
    void playerSet('volume', v);
    if (muted && v > 0) void playerSet('mute', 'no');
  };

  const Icon = muted || volume === 0 ? VolumeX : volume < 50 ? Volume1 : Volume2;
  const level = muted ? 0 : volume / 100;

  return (
    <div className="relative" onMouseEnter={() => setOpen(true)} onMouseLeave={() => !dragging.current && setOpen(false)}
      onFocus={() => { if (useTvMode.getState().keyboard) setOpen(true); }}
      onBlur={() => setOpen(false)}
      onKeyDown={e => {
        if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
        e.preventDefault();
        setOpen(true);
        const next = Math.max(0, Math.min(100, volume + (e.key === 'ArrowUp' ? 5 : -5)));
        void playerSet('volume', next);
        if (muted && next > 0) void playerSet('mute', 'no');
      }}>
      <ControlButton label={muted ? playerControlTitles.unmute : playerControlTitles.mute} onClick={() => void playerCommand('cycle', 'mute')}>
        <Icon className="size-7" />
      </ControlButton>
      <AnimatePresence>
        {open && (
          <motion.div
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 6 }}
            transition={{ duration: 0.12 }}
            onClick={(e) => e.stopPropagation()}
            className="absolute bottom-full left-1/2 mb-1 flex h-36 w-11 -translate-x-1/2 items-center justify-center rounded bg-nf-panel py-4"
          >
            <div
              ref={ref}
              onPointerDown={(e) => {
                dragging.current = true;
                (e.target as HTMLElement).setPointerCapture(e.pointerId);
                setFrom(e.clientY);
              }}
              onPointerMove={(e) => dragging.current && setFrom(e.clientY)}
              onPointerUp={() => (dragging.current = false)}
              onPointerCancel={() => (dragging.current = false)}
              onLostPointerCapture={() => (dragging.current = false)}
              className="relative h-full w-2 cursor-pointer rounded-full bg-white/30"
            >
              <div className="absolute inset-x-0 bottom-0 rounded-full bg-nf-red" style={{ height: `${level * 100}%` }} />
              <div
                className="absolute left-1/2 h-4 w-4 -translate-x-1/2 translate-y-1/2 rounded-full bg-nf-red"
                style={{ bottom: `${level * 100}%` }}
              />
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Audio & subtitles / speed panels
// ---------------------------------------------------------------------------

const CODECS: Record<string, string> = {
  truehd: 'TrueHD',
  eac3: 'Dolby Digital+',
  ac3: 'Dolby Digital',
  dts: 'DTS',
  aac: 'AAC',
  flac: 'FLAC',
  opus: 'Opus',
  mp3: 'MP3',
  vorbis: 'Vorbis',
};
const CHANNELS: Record<number, string> = { 1: 'Mono', 2: 'Stereo', 6: '5.1', 7: '6.1', 8: '7.1' };

function trackLang(t: PlayerTrack) {
  return t.lang && t.lang !== 'und' ? languageName(t.lang) : null;
}

function audioLabel(t: PlayerTrack) {
  const lang = trackLang(t) ?? t.title ?? `Track ${t.id}`;
  const desc = t['codec-desc']?.match(/DTS-HD MA|DTS:X|DTS-HD|Atmos/i)?.[0];
  const codec = desc ?? (t.codec ? (CODECS[t.codec] ?? t.codec.toUpperCase()) : '');
  const ch = CHANNELS[t['demux-channel-count'] ?? t['audio-channels'] ?? 0] ?? '';
  return { main: lang, detail: [t.title && trackLang(t) ? t.title : '', codec, ch].filter(Boolean).join(' · ') };
}

function subLabel(t: PlayerTrack, movie?: ServerVideo) {
  const id = movie && serverSidecarId(movie, t);
  const saved = id == null ? undefined : movie?.playback?.subTracks.find(track => track.id === id);
  if (saved?.label) return { main: saved.label, detail: saved.detail || 'External file' };
  const lang = trackLang(t) ?? t.title ?? `Subtitle ${t.id}`;
  const flags = [t.forced ? 'Forced' : '', t['hearing-impaired'] ? 'SDH' : ''].filter(Boolean).join(', ');
  const detail = [t.external ? 'External file' : t.title && trackLang(t) ? t.title : '', t.codec === 'hdmv_pgs_subtitle' ? 'Image' : '']
    .filter(Boolean)
    .join(' · ');
  return { main: flags ? `${lang} (${flags})` : lang, detail };
}

function TrackRow({ selected, main, detail, onClick }: { selected: boolean; main: string; detail?: string; onClick: () => void }) {
  return (
    <button
      type="button"
      aria-pressed={selected}
      onClick={onClick}
      className={`flex w-full items-start gap-3 rounded px-3 py-2 text-left transition-colors hover:bg-white/10 ${
        selected ? 'text-white' : 'text-nf-dim'
      }`}
    >
      <Check className={`mt-0.5 h-5 w-5 shrink-0 ${selected ? 'text-white' : 'text-transparent'}`} />
      <span className="min-w-0">
        <span className={`block text-lg leading-snug ${selected ? 'font-semibold' : ''}`}>{main}</span>
        {detail && <span className="block truncate text-xs text-nf-faint">{detail}</span>}
      </span>
    </button>
  );
}

function DelayControl({ label, value, prop, onSet }: { label: string; value: number; prop: string; onSet?: (v: number) => void }) {
  const set = (v: number) => (onSet ? onSet(v) : void playerSet(prop, v.toFixed(1)));
  const step = (d: number) => set(Math.round((value + d) * 10) / 10);
  return (
    <div className="flex items-center justify-between gap-3 text-sm text-nf-dim">
      <span>{label}</span>
      <div className="flex items-center gap-1">
        <button type="button" onClick={() => step(-0.1)} className="h-7 w-9 rounded bg-white/10 font-semibold text-white hover:bg-white/20">
          −
        </button>
        <span className="w-16 text-center tabular-nums text-white">{value > 0 ? '+' : ''}{value.toFixed(1)}s</span>
        <button type="button" onClick={() => step(0.1)} className="h-7 w-9 rounded bg-white/10 font-semibold text-white hover:bg-white/20">
          +
        </button>
        {value !== 0 && (
          <button type="button" onClick={() => set(0)} className="ml-1 text-xs text-nf-faint hover:text-white">
            Reset
          </button>
        )}
      </div>
    </div>
  );
}

function TracksPanel({ tracks, state, movie }: { tracks: PlayerTrack[]; state: BuiltinPlayerState | null; movie?: ServerVideo }) {
  const converted = movie?.hls && movie.playback;
  const connected = !!movie;
  const audio = tracks.filter((t) => t.type === 'audio');
  const subs = tracks.filter((t) => t.type === 'sub');
  const subsOff = converted ? !movie.sid : !subs.some((t) => t.selected);
  const selectedSub = subs.find((t) => t.selected);
  const loadId = useLibraryStore((s) => s.playerSession?.loadId);
  const audioOutput = useLibraryStore((s) => s.audioOutput);
  return (
    <div className="max-h-[calc(100dvh-9rem)] w-[min(640px,90vw)] overflow-y-auto rounded-md bg-nf-panel/95 p-5 shadow-2xl backdrop-blur">
      <div className="grid grid-cols-2 gap-6">
        <div className="min-w-0">
          <h3 className="mb-2 px-3 text-2xl font-bold">Audio</h3>
          <div className="max-h-[38vh] overflow-y-auto">
            {converted ? converted.audioTracks.map(t => (
              <TrackRow key={t.id} selected={movie.aid === t.id} main={t.label} detail={t.detail ?? undefined}
                onClick={() => { if (movie.aid !== t.id) void changeServerStream(movie, { aid: t.id }); }} />
            )) : audio.length ? (
              audio.map((t) => {
                const l = audioLabel(t);
                return <TrackRow key={t.id} selected={!!t.selected} main={l.main} detail={l.detail} onClick={() => chooseTrack('aid', t.id)} />;
              })
            ) : (
              <p className="px-3 text-sm text-nf-faint">No audio tracks</p>
            )}
          </div>
        </div>
        <div className="min-w-0">
          <h3 className="mb-2 px-3 text-2xl font-bold">Subtitles</h3>
          <div className="max-h-[38vh] overflow-y-auto">
            <TrackRow selected={subsOff} main="Off" onClick={() => converted
              ? (!subsOff && void changeServerStream(movie, { sid: 0 })) : chooseTrack('sid', 'no')} />
            {converted ? converted.subTracks.map(t => (
              <TrackRow key={t.id} selected={movie.sid === t.id} main={t.label} detail={t.detail ?? undefined}
                onClick={() => { if (movie.sid !== t.id) void changeServerStream(movie, { sid: t.id }); }} />
            )) : subs.map((t) => {
              const l = subLabel(t, movie);
              return <TrackRow key={t.id} selected={!!t.selected} main={l.main} detail={l.detail} onClick={() => chooseTrack('sid', t.id)} />;
            })}
          </div>
        </div>
      </div>
      {movie?.tools && <ServerSubtitles movie={movie} />}
      {(!movie || movie.tools) && !!(converted ? converted.subTracks.length : subs.length) &&
        <NativeSubtitleAppearance movie={movie} />}
      <AudioEnhancements />
      <AudioOutput />
      {state && (
        <div className="mt-4 space-y-2 border-t border-white/10 pt-4">
          {!subsOff && <DelayControl label="Subtitle timing" value={converted ? movie.renderedDelay ?? 0 : state.sub_delay} prop="sub-delay"
            onSet={converted ? subDelay => void changeServerStream(movie, { subDelay: Math.max(-10, Math.min(10, subDelay)) }) : undefined} />}
          {!connected && selectedSub?.external && selectedSub['external-filename'] && <SubtitleSync
            key={JSON.stringify([loadId, selectedSub.id, selectedSub['external-filename']])}
            trackId={selectedSub.id} subtitlePath={selectedSub['external-filename']} />}
          <DelayControl label={`Audio timing${audioOutput ? ` · ${audioOutput.label}` : ''}`} value={state.audio_delay} prop="audio-delay" onSet={(v) => void setAudioDelay(v)} />
        </div>
      )}
    </div>
  );
}

/** Speaker choice and Dolby/DTS passthrough to an AV receiver. */
function AudioOutput() {
  const device = useLibraryStore((s) => s.settings.audio_device);
  const passthrough = useLibraryStore((s) => s.settings.audio_passthrough);
  const [devices, setDevices] = useState<AudioDevice[]>([]);
  useEffect(() => {
    void listAudioDevices(true).then(setDevices);
  }, []);
  const options = (devices.length ? devices : [{ name: 'auto', description: '' }]).map((d) => ({
    value: d.name,
    label: d.name === 'auto' ? 'System default' : d.description || d.name,
  }));
  return (
    <div className="mt-4 flex items-center gap-3 border-t border-white/10 pt-4 text-sm">
      <span className="text-nf-dim">Speaker</span>
      <Dropdown value={device || 'auto'} options={options} onChange={(v) => void setAudioDevice(v)} ariaLabel="Speaker" className="min-w-[220px]" />
      <button
        type="button"
        onClick={() => void setPassthrough(!passthrough)}
        title="Sends Dolby Digital, Dolby Atmos (TrueHD) and DTS untouched to an AV receiver or soundbar over HDMI/optical. Volume, night mode and dialogue boost are then handled by the receiver."
        className={`ml-auto rounded-full border px-3 py-1.5 text-xs font-semibold transition-colors ${
          passthrough ? 'border-white bg-white text-black' : 'border-white/30 text-nf-dim hover:border-white hover:text-white'
        }`}
      >
        Receiver passthrough {passthrough ? 'on' : 'off'}
      </button>
    </div>
  );
}

/** Lines an external subtitle file up with the dialogue, with undo. */
function SubtitleSync({ subtitlePath, trackId }: { subtitlePath: string; trackId: number }) {
  const session = useLibraryStore((s) => s.playerSession);
  const toast = useLibraryStore((s) => s.toast);
  const [busy, setBusy] = useState<number | null>(null);
  const [canUndo, setCanUndo] = useState(false);
  useEffect(() => {
    void invoke<boolean>('subtitle_sync_backup_exists', { subtitlePath }).then(setCanUndo).catch(() => {});
  }, [subtitlePath]);

  const loadId = session?.loadId;
  const current = () => {
    const { playerSession, playerTracks } = useLibraryStore.getState();
    return !!loadId && playerSession?.loadId === loadId && playerTracks.some(track =>
      track.type === 'sub' && track.id === trackId && track.selected && track['external-filename'] === subtitlePath);
  };
  const reload = (resetDelay: boolean) => invoke<boolean>('player_reload_subtitle', { loadId, trackId, resetDelay });

  const run = async () => {
    if (!session || session.target.type === 'live' || !current()) return;
    setBusy(0);
    let off: (() => void) | undefined;
    try {
      off = await listen<{ fraction: number }>('subsync-progress', ({ payload }) => setBusy(payload.fraction));
      const shared = await subtitleUsedByAnotherTitle(subtitlePath, session.target.type, session.target.id);
      if (!current()) return;
      if (shared) {
        toast('This subtitle is shared with another title. Download a separate copy before syncing.', 'info');
        return;
      }
      const res = await invoke<{ applied: boolean; message: string }>('sync_subtitle', { videoPath: session.target.filePath, subtitlePath });
      if (!current()) return;
      if (res.applied) {
        if (!(await reload(true)) || !current()) return;
        setCanUndo(true);
      }
      toast(res.message, res.applied ? 'success' : 'info');
    } catch (e) {
      if (current()) toast(`Couldn’t sync subtitles: ${String(e)}`, 'error');
    } finally {
      off?.();
      setBusy(null);
    }
  };

  const undo = async () => {
    const target = session?.target;
    if (!target || target.type === 'live' || !current()) return;
    const shared = await subtitleUsedByAnotherTitle(subtitlePath, target.type, target.id).catch(() => true);
    if (!current()) return;
    if (shared) {
      toast('This subtitle is shared with another title. Download a separate copy to edit its timing.', 'info');
      return;
    }
    if (await invoke<boolean>('undo_subtitle_sync', { subtitlePath }).catch(() => false)) {
      if (!current() || !(await reload(false).catch(() => false)) || !current()) return;
      setCanUndo(false);
      toast('Subtitle timing restored', 'info');
    }
  };

  return (
    <div className="flex items-center justify-between gap-3 text-sm text-nf-dim">
      <span>Out of sync?</span>
      <div className="flex items-center gap-2">
        {canUndo && busy == null && (
          <button type="button" onClick={() => void undo()} className="text-xs text-nf-faint hover:text-white">
            Undo sync
          </button>
        )}
        <button
          type="button"
          onClick={() => void run()}
          disabled={busy != null}
          className="flex items-center gap-1.5 rounded bg-white/10 px-3 py-1 font-semibold text-white hover:bg-white/20 disabled:opacity-70"
        >
          {busy != null ? `Listening to the dialogue… ${formatPercent(busy * 100)}` : 'Sync to dialogue'}
        </button>
      </div>
    </div>
  );
}

function AudioEnhancements() {
  const night = useLibraryStore((s) => s.settings.audio_night);
  const dialogue = useLibraryStore((s) => s.settings.audio_dialogue);
  const update = useLibraryStore((s) => s.updateSettings);
  const toggle = async (patch: { audio_night?: boolean; audio_dialogue?: boolean }) => {
    await update(patch);
    syncAudioFilters();
  };
  const Chip = ({ on, label, hint, icon, onClick }: { on: boolean; label: string; hint: string; icon: ReactNode; onClick: () => void }) => (
    <button
      type="button"
      onClick={onClick}
      title={hint}
      className={`flex flex-1 items-center gap-3 rounded border px-3 py-2 text-left transition-colors ${
        on ? 'border-white bg-white/15 text-white' : 'border-white/20 text-nf-dim hover:border-white/50 hover:text-white'
      }`}
    >
      {icon}
      <span className="min-w-0">
        <span className="block text-sm font-semibold">{label}</span>
        <span className="block truncate text-xs text-nf-faint">{hint}</span>
      </span>
      <span className={`ml-auto h-5 w-9 shrink-0 rounded-full p-0.5 transition-colors ${on ? 'bg-nf-red' : 'bg-white/25'}`}>
        <span className={`block h-4 w-4 rounded-full bg-white transition-transform ${on ? 'translate-x-4' : ''}`} />
      </span>
    </button>
  );
  return (
    <div className="mt-4 flex gap-3 border-t border-white/10 pt-4">
      <Chip on={dialogue} label="Dialogue boost" hint="Clearer speech" icon={<Speech className="h-5 w-5 shrink-0" />} onClick={() => void toggle({ audio_dialogue: !dialogue })} />
      <Chip on={night} label="Night mode" hint="Evens out loud and quiet" icon={<Moon className="h-5 w-5 shrink-0" />} onClick={() => void toggle({ audio_night: !night })} />
    </div>
  );
}

/** "Are you still watching?" / "Sleep timer ended" over the paused video. */
function PlayerPrompt({ session }: { session: PlayerSession }) {
  const prompt = useLibraryStore((s) => s.playerPrompt);
  const profileName = useLibraryStore((s) => s.activeProfile?.name ?? 'This profile');
  const locked = prompt === 'limit' || prompt === 'bedtime';
  return (
    <AnimatePresence>
      {prompt && (
        <motion.div
          key={prompt}
          role="dialog"
          aria-modal="true"
          aria-label="Playback paused"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.4 }}
          onClick={(e) => e.stopPropagation()}
          className="absolute inset-0 z-20 flex items-center bg-black/75 px-[8%]"
        >
          <div className="max-w-xl space-y-6">
            {prompt === 'still-watching' ? (
              <>
                <h2 className="text-5xl font-bold leading-tight">Are you still watching {session.title}?</h2>
                <p className="text-lg text-nf-dim">We paused so you don’t miss anything.</p>
              </>
            ) : prompt === 'limit' || prompt === 'bedtime' ? (
              <>
                <h2 className="text-5xl font-bold leading-tight">{prompt === 'limit' ? 'That’s all for today!' : 'It’s bedtime'}</h2>
                <p className="text-lg text-nf-dim">
                  {prompt === 'limit'
                    ? `${profileName}’s TV time for today is used up. See you tomorrow!`
                    : `${profileName} can watch again in the morning. Sleep tight!`}
                </p>
              </>
            ) : (
              <>
                <h2 className="flex items-center gap-4 text-5xl font-bold">
                  <Moon className="h-12 w-12" /> Sleep timer ended
                </h2>
                <p className="text-lg text-nf-dim">{session.title} is paused. Good night.</p>
              </>
            )}
            <div className="flex flex-col gap-3 sm:w-72">
              {!locked && (
                <button
                  type="button"
                  autoFocus
                  onClick={dismissPrompt}
                  className="nf-btn-play py-3 text-lg"
                >
                  <Play className="h-5 w-5 fill-black" strokeWidth={0} />
                  {prompt === 'still-watching' ? 'Continue Watching' : 'Resume'}
                </button>
              )}
              <button
                type="button"
                autoFocus={locked}
                onClick={() => void closeBuiltin()}
                className="rounded border border-white/40 px-6 py-3 text-lg font-semibold text-white hover:border-white"
              >
                Back to Browse
              </button>
            </div>
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}


/** Chapter list with thumbnails, plus hand-editing of the intro/credits skip markers. */
function ChaptersPanel({
  session,
  chapters,
  segments,
  time,
  duration,
  onPick,
}: {
  session: PlayerSession;
  chapters: { title: string; time: number }[];
  segments: Segment[];
  time: number;
  duration: number;
  onPick: () => void;
}) {
  const row = usePlayingRow(session);
  const reload = useLibraryStore((s) => s.reload);
  const toast = useLibraryStore((s) => s.toast);
  const [thumbs, setThumbs] = useState<Record<number, string>>({});
  const list = chapters;
  const currentIdx = chapterAt(list, time);

  useEffect(() => {
    if (!list.length || !row) return;
    let alive = true;
    // A few seconds in, so the thumbnail isn't a black transition frame.
    const times = list.map((c, i) => Math.min(c.time + 6, ((list[i + 1]?.time ?? duration) + c.time) / 2));
    void extractFrames({ path: row.file_path, mtime: row.file_mtime, times, width: 240, lane: 'chapters' }, (f) => {
      if (alive) setThumbs((t) => ({ ...t, [f.index]: f.url }));
    }).catch(() => {});
    return () => {
      alive = false;
    };
  }, [row?.file_path, list.length]);

  const editable = !session.target.extra && (!session.target.serverVideo || session.target.serverVideo.edit);
  const save = async (next: Segment[], message: string) => {
    if (!editable) return;
    if (session.target.serverVideo) {
      await saveServerMarkers(session.target.serverVideo,next);
      toast(message, 'success');
      return;
    }
    if (!row) return;
    await setSegments(session.target.type === 'movie' ? 'movies' : 'episodes', row.id, next);
    await reload();
    toast(message, 'success');
  };
  return (
    <div>
      {list.length > 0 && (
        <div className="mb-4 max-h-[40vh] space-y-1 overflow-y-auto pr-1">
          <ChapterList chapters={list} current={currentIdx} thumbnails={row ? thumbs : undefined}
            onPick={position => {
              void playerCommand('seek', position.toFixed(2), 'absolute');
              onPick();
            }} />
        </div>
      )}
      {editable && <SkipMarkers type={session.target.type}
        segments={segments} time={time} duration={duration} divided={list.length>0} onSave={save} />}
      {!editable && !list.length &&
        <p className="text-sm text-nf-secondary">This video has no chapters.</p>}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Main chrome
// ---------------------------------------------------------------------------

function PlayerMenuSurface({ menuRef, settings, children }: {
  menuRef: Ref<HTMLDivElement>;
  settings: boolean;
  children: ReactNode;
}) {
  // The next D-pad press belongs to the transport as soon as the menu closes.
  const present = useIsPresent();
  return (
    <motion.div
      ref={menuRef}
      data-player-menu={present ? '' : undefined}
      aria-hidden={!present || undefined}
      initial={{ opacity: 0, y: 10 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, y: 10 }}
      transition={{ duration: 0.15 }}
      className={`absolute bottom-full right-0 ${settings ? 'mb-10' : 'mb-3'} ${present ? '' : 'pointer-events-none'}`}
    >
      {children}
    </motion.div>
  );
}

function PlayerChrome({ session }: { session: PlayerSession }) {
  const viewer = useLibraryStore(s => s.activeProfile);
  const state = useLibraryStore((s) => s.playerState);
  const tracks = useLibraryStore((s) => s.playerTracks);
  const vlcPath = useLibraryStore((s) => s.settings.vlc_executable_path);
  const [vlcDetected, setVlcDetected] = useState(false);
  useEffect(() => {
    // Connecting during setup skips local playback settings. Check the
    // desktop installation without saving or sending its path to the host.
    if (vlcPath) return;
    let active = true;
    void detectVlc().then(path => {
      if (active) setVlcDetected(!!path);
    }).catch(() => {});
    return () => { active = false; };
  }, [vlcPath]);
  const autoSkipDefault = useLibraryStore((s) => s.settings.skip_intro_auto);
  const remote=session.target.serverVideo;
  const profileSkip = useProfileChoices(s => s.choices.skipIntro);
  const autoSkip = remote?.skip ?? profileSkip ?? autoSkipDefault;
  const liveChapters = useLibraryStore((s) => s.playerChapters);
  const toast = useLibraryStore((s) => s.toast);
  const prompt = useLibraryStore((s) => s.playerPrompt);
  const sleepTimer = useLibraryStore((s) => s.sleepTimer);
  const sleepLeft = useCountdown(sleepTimer?.mode === 'minutes' ? sleepTimer.endsAt : null);
  const row = usePlayingRow(session);
  const segments = useMemo(() => remote?.segments.map(s => ({...s,source:'manual' as const})) ?? parseSegments(row?.segments), [row?.segments, remote]);
  const info = useMemo(() => parseMediaInfo(row?.media_info), [row?.media_info]);
  const chapters = useMemo(() => liveChapters.length ? liveChapters : remote?.playback?.chapters ?? info?.chapters ?? [], [liveChapters, remote?.playback?.chapters, info]);
  const video = tracks.find(t => t.type === 'video' && t.selected && !t.image);
  const width = video?.['demux-w'] || info?.width || 0;
  const height = video?.['demux-h'] || info?.height || 0;
  const quality = width >= 7000 || height >= 4000 ? '8K'
    : height === 1440 ? '1440p' : resolutionLabel(width, height) ?? row?.resolution;
  const [visible, setVisible] = useState(true);
  const { panel, setPanel, back, menuRef } = usePlayerMenus(!prompt);
  // Using a TV remote, keyboard or gamepad: Skip Intro and Next Episode take focus when they appear.
  // (Only with a game controller: on a keyboard, Space must keep pausing rather than press the button.)
  const tvKeys = useTvMode((s) => s.controller);
  const [fullscreen, setFullscreen] = useState(false);
  const pictureDoubleClick = usePictureDoubleClick(() => void toggleFullscreen().then(setFullscreen));
  const [pausedIdle, setPausedIdle] = useState(false);
  const [nextDismissed, setNextDismissed] = useState(false);
  const [flash, setFlash] = useState<'play' | 'pause' | null>(null);
  const hideTimer = useRef<number | null>(null);
  const overControls = useRef(false);
  const draggingControl = useRef(false);
  const pointerMoved = useMemo(trackPointerMotion, []);
  const autoSkipped = useRef(new Set<string>());
  // A connected title retains its request while a quality change reloads mpv.
  const visit = remote?.request ?? session.loadId ?? `${session.target.type}:${session.target.id}`;
  const creditsAdvanced = useRef<string>();

  const loading = !state?.loaded || state.buffering || (state.seeking && !state.paused) || (state.idle && !state.paused && !state.eof);
  const time = state?.time ?? 0;
  const duration = state?.duration ?? 0;
  // A seek command returns before the decoder reports the new timestamp. Keep
  // this visual only so the old playback position is still saved if seeking fails.
  const [seek, setSeek] = useState<{ target: number; load: PlayerSession } | null>(null);
  const pending = seek?.load === session ? seek.target : null;
  useEffect(() => {
    if (!seek) return;
    const timeout = window.setTimeout(() => setSeek(null), 3000);
    return () => window.clearTimeout(timeout);
  }, [seek]);
  useEffect(() => {
    if (seek && (pending == null || (!state?.seeking && Math.abs(time - pending) < 1))) setSeek(null);
  }, [seek, pending, time, state?.seeking]);
  const shownTime = pending ?? time;
  const remaining = duration ? Math.max(0, duration - shownTime) : 0;
  const isHdr = state?.gamma === 'pq' || state?.gamma === 'hlg';

  const skippable: Segment | undefined = state?.loaded
    ? segments.find((x) => (x.kind === 'intro' || x.kind === 'recap') && time >= x.start && time < x.end - 1)
    : undefined;
  const skipTo = (seg: Segment) => void playerCommand('seek', Math.min(seg.end, duration - 1).toFixed(2), 'absolute');
  const followingHost = useDesktopParty(s => !!s.state?.members.some(m => m.you && !m.host));
  useEffect(() => { autoSkipped.current.clear(); }, [visit]);
  useEffect(() => {
    if (!autoSkip || followingHost || skippable?.kind !== 'intro' || state?.paused) return;
    const key = `${visit}:${skippable.start}`;
    if (autoSkipped.current.has(key)) return; // only once, so seeking back into the intro works
    autoSkipped.current.add(key);
    skipTo(skippable);
    toast('Skipped intro', 'info');
  }, [autoSkip,skippable,visit,followingHost,state?.paused]);

  // Next episode: from the start of the credits (with a countdown), else the last 30 seconds.
  const credits = segments.find((x) => x.kind === 'credits' && x.start < duration - 5);
  const nextFrom = credits ? credits.start : duration - NEXT_EPISODE_WINDOW_S;
  const showNext = !panel && !followingHost && !!session.next && duration > 0 && time >= nextFrom && !nextDismissed && !prompt && sleepTimer?.mode !== 'episode';

  const visibleFrom = useCreditsStart(visit, showNext, time, credits?.start);
  const nextUntil = credits ? Math.min(visibleFrom + CREDITS_COUNTDOWN_S, duration) : duration;
  const countdownStart = credits ? visibleFrom : nextFrom;
  // Credits scene: shown once the credits begin (or in the last 8 minutes when they aren't marked).
  const stinger = useLibraryStore((s) =>
    remote ? remote.playback?.stinger : session.target.type === 'movie' ? (s.allItems.find((i) => i.kind === 'movie' && i.versions.some((v) => v.id === session.target.id))?.stinger ?? null) : null,
  );
  const creditsFrom = credits ? credits.start : duration - 480;
  const stingerShown = !panel && !!stinger && duration > 600 && time >= creditsFrom && time < duration - 2 && !prompt;
  const nextProgress = showNext ? Math.min(1, Math.max(0, (time - countdownStart) / Math.max(1, nextUntil - countdownStart))) : 0;
  useEffect(() => {
    if (!showNext || !credits || state?.eof || state?.paused || time < nextUntil || creditsAdvanced.current === visit) return;
    creditsAdvanced.current = visit;
    autoAdvance(session.next!);
  }, [showNext, credits, time, nextUntil, state?.paused, state?.eof, session, visit]);

  // Reset per-item UI when the next episode starts.
  useEffect(() => {
    setNextDismissed(false);
    setPanel(null);
  }, [visit]);

  // Leaving for another display may be the last event this window sees.
  // Re-arm the timer even if it expired over the controls, without waking them.
  const scheduleHide = useCallback(() => {
    if (hideTimer.current !== null) window.clearTimeout(hideTimer.current);
    hideTimer.current = window.setTimeout(() => {
      hideTimer.current = null;
      if (!overControls.current && !draggingControl.current) setVisible(false);
    }, HIDE_AFTER_MS);
  }, []);
  const leaveControls = useCallback(() => {
    if (!overControls.current) return;
    overControls.current = false;
    scheduleHide();
  }, [scheduleHide]);
  const endDrag = () => {
    draggingControl.current = false;
    scheduleHide();
  };
  const poke = useCallback(() => {
    setVisible(true);
    setPausedIdle(false);
    scheduleHide();
  }, [scheduleHide]);
  useEffect(() => {
    poke();
    window.addEventListener('blur', leaveControls);
    document.addEventListener('mouseleave', leaveControls);
    return () => {
      window.removeEventListener('blur', leaveControls);
      document.removeEventListener('mouseleave', leaveControls);
      if (hideTimer.current !== null) window.clearTimeout(hideTimer.current);
    };
  }, [poke, leaveControls]);
  const position = useLibraryStore(s => s.settings.subtitle_style.position);
  const controlsShown = visible || !!panel || !state?.loaded;
  useEffect(() => {
    if (!state?.loaded) return;
    // mpv measures text margins in a virtual 720px frame.
    const margin = position === 'low' ? 30 : position === 'high' ? 94 : 54;
    const update = () => void playerSet('sub-margin-y', controlsShown
      ? Math.max(margin, Math.min(200, Math.ceil(130 * 720 / window.innerHeight))) : margin);
    update();
    if (!controlsShown) return;
    let timer: number;
    const resize = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(update, 120);
    };
    window.addEventListener('resize', resize);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('resize', resize);
    };
  }, [controlsShown, state?.loaded, session.loadId, position]);
  const showSkip = useIntroPrompt(
    session.loadId ?? `${session.target.type}:${session.target.id}`,
    skippable?.kind === 'intro' ? skippable.start : undefined,
    controlsShown,
  );

  // Netflix's "You're watching" screen after a few idle seconds paused.
  useEffect(() => {
    if (!state?.paused || panel || prompt) {
      setPausedIdle(false);
      return;
    }
    const t = window.setTimeout(() => {
      setPausedIdle(true);
      setVisible(false);
    }, 6000);
    return () => window.clearTimeout(t);
  }, [state?.paused, panel, visible, prompt]);

  // Track window fullscreen state.
  useEffect(() => {
    const win = getCurrentWindow();
    const sync = () => void win.isFullscreen().then(setFullscreen);
    sync();
    window.addEventListener('resize', sync);
    return () => window.removeEventListener('resize', sync);
  }, []);

  const togglePause = useCallback(() => {
    if (!state) return;
    setFlash(state.paused ? 'play' : 'pause');
    window.setTimeout(() => setFlash(null), 500);
    void playerCommand('cycle', 'pause');
  }, [state]);

  const changeSpeed = (speed: number) => {
    if (!remote) editChoices({ speed });
    else if (remote.tools) void setServerSpeed(remote, speed);
    void playerSet('speed', speed);
  };

  const seekBy = (s: number) => {
    // A keyframe-only jump can turn a 10-second skip into almost 20 seconds.
    void playerCommand('seek', s, 'relative+exact');
    poke();
  };

  // Keyboard shortcuts (captured so they never reach the library's handlers).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const { castPicker, playerPrompt } = useLibraryStore.getState();
      if ((remote && isHandedOff(remote)) || castPicker || document.querySelector('[data-context-menu]') || !isPlayerShortcut(e)) return;
      noteUserActivity();
      if (playerPrompt) {
        if (e.key === 'Enter' || e.key === ' ') dismissPrompt();
        else if (e.key === 'Escape') void closeBuiltin();
        else return;
        e.preventDefault();
        e.stopImmediatePropagation();
        return;
      }
      // With a menu open, arrows move between its options (TV remotes and gamepads have no mouse).
      if (useTvMode.getState().setting !== 'off' && e.key.startsWith('Arrow')
        && (panel || e.key === 'ArrowDown' || document.activeElement?.closest('[data-tv-player]'))) {
        poke();
        return;
      }
      let handled = true;
      switch (e.key) {
        case ' ':
        case 'k':
        case 'K':
          togglePause();
          break;
        case 'ArrowLeft':
        case 'j':
        case 'J':
          seekBy(-10);
          break;
        case 'ArrowRight':
        case 'l':
        case 'L':
          seekBy(10);
          break;
        case 'ArrowUp':
          void playerCommand('add', 'volume', 5);
          break;
        case 'ArrowDown':
          void playerCommand('add', 'volume', -5);
          break;
        case 'm':
        case 'M':
          void playerCommand('cycle', 'mute');
          break;
        case 'f':
        case 'F':
          void toggleFullscreen().then(setFullscreen);
          break;
        case 'i':
        case 'I':
          void enterMini();
          break;
        case 'c':
        case 'C':
          setPanel(panel === 'chapters' ? null : 'chapters');
          break;
        case 'a':
        case 'A':
          setPanel(panel === 'tracks' ? null : 'tracks');
          break;
        case 's':
        case 'S':
          if (skippable) skipTo(skippable);
          else handled = false;
          break;
        case 'Escape':
          if (panel) back();
          else if (fullscreen) void toggleFullscreen().then(setFullscreen);
          else void closeBuiltin();
          break;
        default:
          handled = stepSpeed(e.key, state?.speed ?? 1, changeSpeed);
      }
      if (handled) {
        e.preventDefault();
        e.stopImmediatePropagation();
        poke();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  });

  const title = useMemo(() => {
    const ep = session.subtitle?.match(/^S\d+:E(\d+) · (.*)$/);
    return ep ? { main: session.title, ep: `E${ep[1]}`, name: ep[2] } : { main: session.title, ep: null, name: null };
  }, [session]);

  return (
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ duration: 0.25 }}
      data-tv-player=""
      onContextMenu={event => {
        if (prompt || !state?.loaded || useLibraryStore.getState().castPicker) return;
        poke();
        contextActions(event, session.title, [
          ...transportActions({ paused: state.paused, toggle: togglePause, seekBy,
            muted: state.muted, mute: () => playerCommand('cycle', 'mute') }),
          'divider',
          { label: 'Audio & subtitles', icon: MessageSquareText, onSelect: () => setPanel('tracks') },
          ...playerMenuActions(setPanel),
          'divider',
          { label: 'Mini player', icon: PictureInPicture2, onSelect: () => enterMini() },
          { label: fullscreen ? 'Exit full screen' : 'Full screen', icon: fullscreen ? Minimize : Maximize, onSelect: () => toggleFullscreen().then(setFullscreen) },
        ]);
      }}
      onMouseMove={event => {
        // Browsers keep :focus-visible on the last remote selection even
        // after the pointer takes over. That would pin the controls open.
        if (pointerMoved(event.nativeEvent) && !panel && !event.buttons && !draggingControl.current) {
          const active = document.activeElement;
          if (active instanceof HTMLElement && active.matches('button, [role="slider"]')
            && event.currentTarget.contains(active) && active.closest('[data-controls]')
            && !active.closest('[data-player-menu], [role="dialog"]')) active.blur();
        }
        poke();
      }}
      onPointerLeave={leaveControls}
      onClick={() => {
        noteUserActivity();
        if (panel) setPanel(null);
        else togglePause();
      }}
      {...pictureDoubleClick}
      className={`fixed inset-0 z-[200] select-none overflow-hidden text-white ${controlsShown || pausedIdle ? '' : 'cursor-none has-[:focus-visible]:cursor-auto'}`}
    >
      {remote && <ServerHandoff movie={remote} />}
      {/* Loading / buffering */}
      {(loading || remote?.changing) && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
          <div className="h-16 w-16 animate-spin rounded-full border-[5px] border-nf-red border-t-transparent" />
        </div>
      )}

      {/* Play/pause flash */}
      <AnimatePresence>
        {flash && (
          <motion.div
            key={flash}
            initial={{ opacity: 0.9, scale: 0.8 }}
            animate={{ opacity: 0, scale: 1.4 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.5 }}
            className="pointer-events-none absolute inset-0 flex items-center justify-center"
          >
            <div className="flex h-24 w-24 items-center justify-center rounded-full bg-black/40">
              {flash === 'play' ? <Play className="ml-1 h-12 w-12 fill-white" strokeWidth={0} /> : <Pause className="h-12 w-12 fill-white" strokeWidth={0} />}
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* "You're watching" (paused & idle) */}
      <AnimatePresence>
        {pausedIdle && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.6 }}
            className="pointer-events-none absolute inset-0 flex items-center bg-black/60 px-[6%]"
          >
            <div className="max-w-[45%] space-y-3">
              <div className="text-lg text-nf-dim">You’re watching</div>
              {session.logo ? (
                <img src={session.logo} alt={session.title} className="max-h-28 max-w-full object-contain object-left" />
              ) : (
                <div className="text-5xl font-black">{session.title}</div>
              )}
              {title.ep && (
                <div className="text-2xl font-bold">
                  {session.subtitle?.split(' · ')[0].replace(':', ' ')}: “{title.name}”
                </div>
              )}
              {session.overview && <p className="line-clamp-4 text-lg leading-snug text-nf-soft">{session.overview}</p>}
            </div>
            <div className="absolute bottom-[8%] right-[6%] text-xl font-semibold text-nf-dim">Paused</div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Chrome */}
      <div
        hidden={!!prompt}
        className={`group/player-chrome pointer-events-none absolute inset-0 transition-opacity ${prompt ? 'hidden' : controlsShown ? 'opacity-100 duration-150' : 'opacity-0 duration-500 has-[:focus-visible]:opacity-100 has-[:focus-visible]:transition-none'}`}
      >
        <div className="pointer-events-none absolute inset-x-0 top-0 h-40 bg-gradient-to-b from-black/80 to-transparent" />
        <div className="pointer-events-none absolute inset-x-0 bottom-0 h-56 bg-gradient-to-t from-black/90 via-black/50 to-transparent" />

        {/* Top bar */}
        <div data-controls="" className={`absolute inset-x-0 top-0 flex items-center justify-between px-6 pt-5 ${controlsShown ? 'pointer-events-auto' : 'group-has-[:focus-visible]/player-chrome:pointer-events-auto'}`}>
          <ControlButton label="Back to browse (Esc)" onClick={() => void closeBuiltin()}>
            <ArrowLeft className="size-8" />
          </ControlButton>
          <div className="flex items-center gap-3" onClick={(e) => e.stopPropagation()}>
            {remote?.tools && remote.playback?.keepEpisodes &&
              <KeepButton key={remote.request} save={() => keepServerEpisodes(remote)} />}
            {!remote && session.target.type === 'episode' && viewer && canDownload(viewer,'tv') &&
              !!streamedEpisodes(viewer.id,session.target.id).length &&
              <KeepButton key={session.loadId} save={() => keepEpisodes(() => {
                const live = useLibraryStore.getState();
                if (live.profileGate || live.activeProfile?.id !== viewer.id) throw Error('Profile changed');
                return live.activeProfile;
              },session.target.id,false)} />}
            {sleepTimer && (
              <button
                type="button"
                onClick={() => setPanel('sleep')}
                title="Sleep timer"
                className="flex items-center gap-1.5 rounded-full bg-black/40 px-3 py-1 text-xs font-semibold tabular-nums text-white/90"
              >
                <Timer className="h-3.5 w-3.5" />
                {sleepTimer.mode === 'minutes' ? `Sleep in ${formatClock(sleepLeft)}` : `Stopping after this ${session.target.type === 'episode' ? 'episode' : 'movie'}`}
              </button>
            )}
            {[quality === 'HD' ? '1080p' : quality, isHdr && 'HDR'].map(badge => badge && (
              <span key={badge} className="rounded-[3px] border border-white/50 px-1.5 py-[1px] text-xs font-semibold tracking-wide">{badge}</span>
            ))}
            {remote?.players && <PlayOn client={serverPlayers(remote)} target={{type:session.target.type,id:session.target.id,resume:time}}
              moved={() => void closeBuiltin()} hold={() => {
                if (useLibraryStore.getState().playerState?.paused) return;
                void playerSet('pause','yes');
                return () => { if (useLibraryStore.getState().playerSession?.loadId === session.loadId) void playerSet('pause','no'); };
              }}/>}
            {remote && !remote.tools ? <button type="button" className="rounded border border-white/30 px-3 py-1.5 text-xs font-semibold hover:border-white"
              title="Watch Together, change streaming quality or find subtitles on the server"
              onClick={() => void closeServerPlayback('web')}>Use web player</button> : <button
              type="button"
              disabled={remote?.changing}
              onClick={() => useLibraryStore.getState().setCastPicker({ target: session.target, start: time })}
              title="Cast to a TV"
              aria-label="Cast to a TV"
              className="nf-glass size-9 text-white/80 hover:text-white"
            >
              <Cast className="h-5 w-5" />
            </button>}
            {(vlcPath || vlcDetected) && (
              <button
                type="button"
                disabled={remote?.changing}
                onClick={() => remote ? void openServerVlc(remote) : void openCurrentInVlc()}
                title="Continue in VLC (for files the built-in player struggles with)"
                className="rounded border border-white/30 px-3 py-1.5 text-xs font-semibold text-white/80 transition-colors hover:border-white hover:text-white"
              >
                Open in VLC
              </button>
            )}
          </div>
        </div>

        {/* Bottom controls */}
        <div
          data-controls=""
          onClickCapture={event => {
            // Menu triggers handle their own toggle. Closing in capture can reopen them on click.
            if (panel && !(event.target as Element).closest('[data-player-menu], button[aria-expanded]')) setPanel(null);
          }}
          className={`absolute inset-x-0 bottom-0 px-6 pb-5 ${controlsShown ? 'pointer-events-auto' : 'group-has-[:focus-visible]/player-chrome:pointer-events-auto'}`}
          onMouseEnter={() => (overControls.current = true)}
          onMouseLeave={leaveControls}
          onGotPointerCapture={() => (draggingControl.current = true)}
          onPointerCancel={() => { leaveControls(); endDrag(); }}
          onLostPointerCapture={endDrag}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="mb-2 flex items-center gap-4">
            <Scrubber time={shownTime} duration={duration} chapters={chapters} segments={segments} onSeek={(target) => {
              setSeek({ target, load: session });
              void playerCommand('seek', target.toFixed(2), 'absolute+exact');
            }} />
            <span className="w-20 text-right text-lg tabular-nums text-white/90">{state?.duration ? formatClock(remaining) : '--:--'}</span>
          </div>

          <div className="flex items-center">
            <div className="flex items-center gap-4">
              <ControlButton label={state?.paused ? playerControlTitles.play : playerControlTitles.pause} onClick={togglePause}>
                {state?.paused ? <Play className="size-8 fill-white" strokeWidth={0} /> : <Pause className="size-8 fill-white" strokeWidth={0} />}
              </ControlButton>
              <ControlButton label={playerControlTitles.rewind} onClick={() => seekBy(-10)}>
                <span className="size-8"><SkipTen /></span>
              </ControlButton>
              <ControlButton label={playerControlTitles.forward} onClick={() => seekBy(10)}>
                <span className="size-8"><SkipTen forward /></span>
              </ControlButton>
              <VolumeControl volume={state?.volume ?? 100} muted={!!state?.muted} />
            </div>

            <div className="min-w-0 flex-1 truncate px-6 text-center text-lg">
              <span className="font-bold">{title.main}</span>
              {title.ep && (
                <>
                  <span className="mx-2 font-bold">{title.ep}</span>
                  <span className="text-nf-soft">{title.name}</span>
                </>
              )}
            </div>

            <div className="relative flex items-center gap-4">
              {session.next && (
                <ControlButton label={`${session.target.queue ? 'Next title' : 'Next episode'}: ${session.nextLabel}`} onClick={() => void playBuiltin(session.next!)}>
                  <SkipForward className="size-7 fill-white" />
                </ControlButton>
              )}
              <ControlButton label={playerControlTitles.tracks} onClick={() => setPanel(panel === 'tracks' ? null : 'tracks')} active={panel === 'tracks'}>
                <MessageSquareText className="size-7" />
              </ControlButton>
              <PlayerMenuButtons panel={panel} timer={!!sleepTimer}
                open={next => { noteUserActivity(); setPanel(next); }} />
              {(!remote?.tools || remote.mediaId) && <WatchTogetherButton active={panel === 'party'} onClick={() => remote && !remote.tools ? void closeServerPlayback('party') : setPanel(panel === 'party' ? null : 'party')} />}
              <ControlButton label="Mini player (I) — keep browsing while you watch" onClick={() => void enterMini()}>
                <PictureInPicture2 className="size-7" />
              </ControlButton>
              <ControlButton label={fullscreen ? playerControlTitles.exitFullscreen : playerControlTitles.fullscreen} onClick={() => void toggleFullscreen().then(setFullscreen)}>
                {fullscreen ? <Minimize className="size-7" /> : <Maximize className="size-7" />}
              </ControlButton>

              <AnimatePresence>
                {panel && !prompt && (
                  <PlayerMenuSurface menuRef={menuRef} settings={isSettingsPanel(panel)}>
                    {panel === 'queue' && (
                      <div className="max-h-[60vh] w-[min(26rem,80vw)] overflow-auto rounded-xl bg-nf-menu p-5 shadow-modal">
                        {remote ? <ServerQueue movie={remote} /> : <QueueContents details={playbackDetails(row ?? undefined, 'Direct · Built-in player')} />}
                      </div>
                    )}
                    {panel === 'party' && <WatchTogetherMenu onClose={() => setPanel(null)} />}
                    {panel === 'tracks' && <TracksPanel tracks={tracks} state={state} movie={remote} />}
                    {isSettingsPanel(panel) && (
                      <div className={`max-h-[calc(100dvh-9rem)] overflow-y-auto rounded-xl border border-white/15 bg-nf-menu/95 p-4 shadow-modal backdrop-blur ${
                        panel === 'chapters' ? 'w-[min(560px,90vw)]' : 'w-[min(440px,90vw)]'
                      }`}>
                        <PlayerSettings panel={panel} open={setPanel}
                          speed={state?.speed ?? 1} setSpeed={changeSpeed}
                          timer={sleepTimer} remaining={sleepLeft} isEpisode={session.target.type === 'episode'} setTimer={setSleepTimer}
                          skipIntro={autoSkip} toggleSkip={remote ?
                            (remote.tools ? () => void setServerSkip(remote, !autoSkip) : undefined) : () => editChoices({ skipIntro: !autoSkip })}
                          chapter={chapters[chapterAt(chapters, time)]?.title}
                          chapters={<ChaptersPanel session={session} chapters={chapters} segments={segments} time={time}
                            duration={duration} onPick={() => setPanel(null)} />}
                          resolution={remote?.playback ? qualityLabel(remote.playback.quality) : quality ?? 'Original'}
                          quality={remote?.tools ? <ServerQuality movie={remote} close={() => setPanel(null)} /> : <div className="space-y-2 px-2 py-1 text-sm">
                            <p className="flex items-center gap-2 font-semibold"><Check className="size-4" />
                              Original{quality && ` · ${quality}`}{isHdr && ' · HDR'}
                            </p>
                            {width > 0 && height > 0 && <p className="pl-6 text-nf-secondary">{width} × {height}</p>}
                            {remote && <button type="button" className="nf-btn-ghost" onClick={() => void closeServerPlayback('web')}>
                              Change quality in web player
                            </button>}
                          </div>}
                        />
                      </div>
                    )}
                  </PlayerMenuSurface>
                )}
              </AnimatePresence>
            </div>
          </div>
        </div>
      </div>

      <PlayerPrompt session={session} />

      {/* "Stay for the credits": a scene during/after them (movies, from TMDB) */}
      <AnimatePresence>
        {stingerShown && (
          <motion.div
            initial={{ opacity: 0, y: -10 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -10 }}
            onClick={(e) => e.stopPropagation()}
            className="absolute left-1/2 top-6 z-10 flex -translate-x-1/2 items-center gap-2 rounded-full bg-black/70 px-5 py-2.5 text-sm font-semibold backdrop-blur"
          >
            <Sparkles className="h-4 w-4 text-nf-gold" />
            {stinger === 'during' ? 'Keep watching: there’s a scene during the credits' : 'Stay tuned: there’s a scene after the credits'}
          </motion.div>
        )}
      </AnimatePresence>

      {/* Skip Intro / Skip Recap */}
      <AnimatePresence>
        {skippable && showSkip && !showNext && !panel && !prompt && (
          <motion.button
            key={skippable.kind}
            type="button"
            data-player-focus=""
            autoFocus={tvKeys}
            title={skippable.kind === 'intro' ? playerControlTitles.skipIntro : playerControlTitles.skipRecap}
            initial={{ opacity: 0, x: 30 }}
            animate={{ opacity: 1, x: 0 }}
            exit={{ opacity: 0, x: 30 }}
            onClick={(e) => {
              e.stopPropagation();
              skipTo(skippable);
            }}
            className={`nf-btn-info absolute right-8 px-7 py-3 text-lg transition-[bottom,background-color] ${
              controlsShown ? 'bottom-36' : 'bottom-12'
            }`}
          >
            {skippable.kind === 'intro' ? 'Skip Intro' : 'Skip Recap'}
          </motion.button>
        )}
      </AnimatePresence>

      {/* Next episode */}
      <AnimatePresence>
        {showNext && (
          <motion.div
            initial={{ opacity: 0, x: 30 }}
            animate={{ opacity: 1, x: 0 }}
            exit={{ opacity: 0, x: 30 }}
            className={`absolute right-8 flex items-center gap-3 transition-[bottom] ${controlsShown ? 'bottom-36' : 'bottom-12'}`}
            onClick={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              onClick={() => setNextDismissed(true)}
              className="rounded bg-[rgba(109,109,110,0.7)] px-5 py-3 text-lg font-semibold text-white hover:bg-[rgba(109,109,110,0.4)]"
            >
              Watch Credits
            </button>
            <button
              type="button"
              data-player-focus=""
              autoFocus={tvKeys}
              onClick={() => {
                noteUserActivity();
                void playBuiltin(session.next!);
              }}
              className="nf-btn-play relative overflow-hidden py-3 text-lg"
            >
              <span
                className="absolute inset-y-0 left-0 bg-black/15 transition-[width] duration-200 ease-linear"
                style={{ width: `${nextProgress * 100}%` }}
              />
              <span className="relative flex items-center gap-2">
                <Play className="h-5 w-5 fill-black" strokeWidth={0} /> Next Episode
              </span>
            </button>
          </motion.div>
        )}
      </AnimatePresence>
    </motion.div>
  );
}
