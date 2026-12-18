import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { pause, useMusicPlayer } from '../../music/player';
import { resolveTrailer } from '../../services/trailers';
import type { SearchResult } from '../../services/tmdb';
import { FullScreenOverlay, OverlayCloseButton } from '../common/Dialog';
import Spinner from '../common/Spinner';

/** Use a seekable combined stream without recording a trailer as a movie view. */
export default function TrailerPlayer({ item, onClose }: { item: SearchResult; onClose: () => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const [retry, setRetry] = useState(0);
  const [phase, setPhase] = useState<'loading' | 'ready' | 'failed'>('loading');
  useEffect(() => {
    const el = video.current!;
    let alive = true;
    setPhase('loading');
    const fail = () => {
      if (!alive) return;
      alive = false;
      el.pause();
      setPhase('failed');
    };
    const timeout = window.setTimeout(fail, 30000);
    el.onerror = fail;
    el.onloadeddata = () => {
      window.clearTimeout(timeout);
      if (alive) setPhase('ready');
    };
    void resolveTrailer({ kind: item.kind, tmdbId: item.id, trailerKey: null }, retry > 0, true).then(source => {
      if (!alive) return;
      el.src = source.videoUrl;
      void el.play().catch(error => {
        // If the webview requires another gesture, leave the play control available.
        if (error?.name !== 'NotAllowedError' && error?.name !== 'AbortError') fail();
      });
    }).catch(fail);
    return () => {
      alive = false;
      window.clearTimeout(timeout);
      el.onerror = el.onloadeddata = null;
      el.pause();
      el.removeAttribute('src');
      el.load();
    };
  }, [item.kind, item.id, retry]);
  return createPortal(
    <FullScreenOverlay label={item.title + ' trailer'} priority={160} className="bg-black" onClose={onClose}>
      <video ref={video} onPlaying={() => { if (useMusicPlayer.getState().playing) pause(); }} controls playsInline preload="auto" className="absolute inset-0 h-full w-full object-contain" onEnded={onClose} />
      {phase !== 'ready' && <div className="absolute inset-0 grid place-items-center bg-black">
        {phase === 'loading' ? <div role="status"><Spinner /> Loading trailer…</div> :
          <div className="space-y-4 text-center"><p role="alert">This trailer is unavailable.</p>
            <button className="nf-btn-ghost" onClick={() => setRetry(n => n + 1)}>Try again</button></div>}
      </div>}
      <div className="absolute inset-x-0 top-0 flex items-center justify-between gap-4 bg-gradient-to-b from-black/80 to-transparent p-6">
        <span className="truncate font-semibold">{item.title} · Trailer</span>
        <OverlayCloseButton onClose={onClose} />
      </div>
    </FullScreenOverlay>, document.body);
}
