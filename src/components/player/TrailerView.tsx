import { useEffect, useRef, useState } from 'react';
import { Pause, Play, Volume2, VolumeX, RotateCcw, RotateCw } from 'lucide-react';
import { formatClock } from '../../lib/format';
import { createPortal } from 'react-dom';
import { pause, useMusicPlayer } from '../../music/player';
import { attachTrailerMedia } from '../../services/trailerMedia';
import type { resolveTrailer as Resolver } from '../../services/trailers';
import type { SearchResult } from '../../services/tmdb';
import { FullScreenOverlay, OverlayCloseButton } from '../common/Dialog';
import Spinner from '../common/Spinner';

/** Use the banner's trailer sources without recording a trailer as a movie view. */
export default function TrailerView({ item, onClose, resolveTrailer }: { item: SearchResult; onClose: () => void; resolveTrailer: typeof Resolver }) {
  const controlsRef = useRef<HTMLButtonElement>(null);
  const [paused, setPaused] = useState(true);
  const [muted, setMuted] = useState(false);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [visible, show] = useState(true);
  const [waiting, setWaiting] = useState(false);
  const idle = useRef<number>();
  const wake = () => {
    show(true);
    clearTimeout(idle.current);
    idle.current = window.setTimeout(() => {
      if (video.current && !video.current.paused && document.documentElement.classList.contains('tv-focus')
        && controlsRef.current?.closest('[role="dialog"]')?.contains(document.activeElement)) {
        controlsRef.current.focus({ preventScroll: true });
      }
      show(false);
    }, 3000);
  };
  useEffect(() => {
    window.addEventListener('keydown', wake, true);
    return () => {
      window.removeEventListener('keydown', wake, true);
      clearTimeout(idle.current);
    };
  }, []);
  const video = useRef<HTMLVideoElement>(null);
  const [{ retry, progressive }, setAttempt] = useState({ retry: 0, progressive: false });
  const [phase, setPhase] = useState<'loading' | 'ready' | 'failed'>('loading');
  useEffect(() => {
    const el = video.current!;
    let alive = true;
    let dispose: (() => void) | undefined;
    setPhase('loading');
    setTime(0);
    setDuration(0);
    setWaiting(false);
    setPaused(true);
    const reset = () => {
      alive = false;
      window.clearTimeout(timeout);
      el.onerror = el.onloadeddata = null;
      el.pause();
      el.removeAttribute('src');
      dispose?.();
      el.load();
    };
    const fail = () => {
      if (!alive) return;
      reset();
      // Some webviews cannot decode separate audio and video tracks. Only then
      // request a combined rendition, which isn't available for every trailer.
      if (!progressive) {
        setPhase('loading');
        setAttempt({ retry, progressive: true });
      } else setPhase('failed');
    };
    const timeout = window.setTimeout(fail, 30000);
    el.onerror = fail;
    el.onloadeddata = () => {
      window.clearTimeout(timeout);
      if (alive) setPhase('ready');
    };
    void resolveTrailer({ kind: item.kind, tmdbId: item.id, trailerKey: null }, retry > 0, progressive).then(source => {
      if (!alive) return;
      const { videoUrl, audioUrl, videoCodec, audioCodec } = source;
      if (audioUrl) {
        if (!videoCodec || !audioCodec) return fail();
        const media = attachTrailerMedia(el, { videoUrl, audioUrl, videoCodec, audioCodec }, fail, 'player');
        dispose = media.dispose;
        el.src = media.url;
      } else el.src = videoUrl;
      void el.play().catch(error => {
        // If the webview requires another gesture, leave the play control available.
        if (error?.name !== 'NotAllowedError' && error?.name !== 'AbortError') fail();
      });
    }).catch(fail);
    return () => { if (alive) reset(); };
  }, [item.kind, item.id, retry, progressive, resolveTrailer]);
  const seek = (t: number) => {
    if (video.current && duration > 0) video.current.currentTime = Math.max(0, Math.min(duration, t));
  };
  const toggle = () => {
    const el = video.current;
    if (!el || phase !== 'ready') return;
    if (el.paused) void el.play().catch(() => setPaused(true));
    else el.pause();
    wake();
  };
  useEffect(() => {
    if (phase === 'ready' && document.documentElement.classList.contains('tv-focus'))
      controlsRef.current?.focus({ preventScroll: true });
  }, [phase]);
  const controls = visible || paused || phase !== 'ready' || waiting;
  const chrome = controls ? 'opacity-100' : 'opacity-0';
  return createPortal(
    <FullScreenOverlay label={item.title + ' trailer'} priority={160} className="bg-black" onClose={onClose}>
      <div className="absolute inset-0" onPointerMove={wake} onFocusCapture={wake} onKeyDown={event => {
        wake();
        if (event.key === ' ') { event.preventDefault(); toggle(); }
        if (event.key.toLowerCase() === 'm') setMuted(v => !v);
      }}>
        <video key={item.kind + ':' + item.id + ':' + retry + ':' + progressive} ref={video}
          onPlaying={() => { if (useMusicPlayer.getState().playing) pause(); setPaused(false); setWaiting(false); wake(); }}
          onWaiting={() => setWaiting(true)} onCanPlay={() => setWaiting(false)}
          onPause={() => setPaused(true)} muted={muted}
          onDurationChange={e => setDuration(Number.isFinite(e.currentTarget.duration) ? e.currentTarget.duration : 0)}
          onTimeUpdate={e => setTime(e.currentTarget.currentTime)}
          onClick={toggle} playsInline disablePictureInPicture disableRemotePlayback preload="auto"
          className="trailer-video absolute inset-0 h-full w-full object-contain" onEnded={onClose} />
        {(phase !== 'ready' || waiting) && <div className="absolute inset-0 grid place-items-center bg-black/50">
          {phase !== 'failed' ? <Spinner label="Loading trailer" className="h-9 w-9" /> :
            <div className="space-y-4 text-center"><p role="alert">This trailer is unavailable.</p>
              <button className="nf-btn-red" onClick={() => setAttempt({ retry: retry + 1, progressive: false })}>Try again</button></div>}
        </div>}
        <div className={`absolute inset-x-0 top-0 flex items-center justify-between gap-4 bg-gradient-to-b from-black/80 to-transparent p-6 transition-opacity ${chrome}`}>
          <span className="truncate font-semibold">{item.title} · Trailer</span>
          <OverlayCloseButton onClose={onClose} />
        </div>
        {phase === 'ready' && <div className={`absolute inset-x-0 bottom-0 space-y-3 bg-gradient-to-t from-black via-black/70 to-transparent px-[4%] pb-7 pt-16 transition-opacity ${chrome}`}>
          <div className="flex items-center gap-3">
            <span className="text-sm tabular-nums">{formatClock(time)}</span>
            <input type="range" min={0} max={duration} step={1} value={time} disabled={!duration} aria-label="Seek trailer"
              className="h-6 min-w-0 flex-1 cursor-pointer rounded-full accent-nf-red" onChange={e => seek(Number(e.target.value))} />
            <span className="text-sm tabular-nums">{formatClock(duration)}</span>
          </div>
          <div data-nav-row="" className="flex items-center gap-3">
            <button ref={controlsRef} className="nf-circle-btn h-12 w-12" data-nav-autofocus="" aria-label={paused ? 'Play trailer' : 'Pause trailer'} onClick={toggle}>
              {paused ? <Play fill="currentColor" /> : <Pause fill="currentColor" />}
            </button>
            <button className="nf-circle-btn h-10 w-10" aria-label="Back 10 seconds" onClick={() => seek(time - 10)}><RotateCcw size={18} /></button>
            <button className="nf-circle-btn h-10 w-10" aria-label="Forward 10 seconds" onClick={() => seek(time + 10)}><RotateCw size={18} /></button>
            <button className="nf-circle-btn ml-auto h-10 w-10" aria-label={muted ? 'Unmute trailer' : 'Mute trailer'} onClick={() => setMuted(!muted)}>
              {muted ? <VolumeX size={20} /> : <Volume2 size={20} />}
            </button>
          </div>
        </div>}
      </div>
    </FullScreenOverlay>, document.body);
}
