import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { pause, useMusicPlayer } from '../../music/player';
import { attachTrailerMedia } from '../../services/trailerMedia';
import { resolveTrailer } from '../../services/trailers';
import type { SearchResult } from '../../services/tmdb';
import { FullScreenOverlay, OverlayCloseButton } from '../common/Dialog';
import Spinner from '../common/Spinner';

/** Use the banner's trailer sources without recording a trailer as a movie view. */
export default function TrailerPlayer({ item, onClose }: { item: SearchResult; onClose: () => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const [{ retry, progressive }, setAttempt] = useState({ retry: 0, progressive: false });
  const [phase, setPhase] = useState<'loading' | 'ready' | 'failed'>('loading');
  useEffect(() => {
    const el = video.current!;
    let alive = true;
    let dispose: (() => void) | undefined;
    setPhase('loading');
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
  }, [item.kind, item.id, retry, progressive]);
  return createPortal(
    <FullScreenOverlay label={item.title + ' trailer'} priority={160} className="bg-black" onClose={onClose}>
      <video key={item.kind + ':' + item.id + ':' + retry + ':' + progressive} ref={video}
        onPlaying={() => { if (useMusicPlayer.getState().playing) pause(); }}
        controls playsInline preload="auto" className="absolute inset-0 h-full w-full object-contain" onEnded={onClose} />
      {phase !== 'ready' && <div className="absolute inset-0 grid place-items-center bg-black">
        {phase === 'loading' ? <Spinner label="Loading trailer" className="h-9 w-9" /> :
          <div className="space-y-4 text-center"><p role="alert">This trailer is unavailable.</p>
            <button className="nf-btn-ghost" onClick={() => setAttempt({ retry: retry + 1, progressive: false })}>Try again</button></div>}
      </div>}
      <div className="absolute inset-x-0 top-0 flex items-center justify-between gap-4 bg-gradient-to-b from-black/80 to-transparent p-6">
        <span className="truncate font-semibold">{item.title} · Trailer</span>
        <OverlayCloseButton onClose={onClose} />
      </div>
    </FullScreenOverlay>, document.body);
}
