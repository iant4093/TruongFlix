import { useLayoutEffect, useRef, useState, type Ref } from 'react';
import { motion } from 'framer-motion';
import { RotateCcw, Volume2, VolumeX } from 'lucide-react';
import type { useBannerTrailer } from './useBannerTrailer';
import { backdropSrcSet } from '../../lib/images';
import BackdropFade from '../common/BackdropFade';

type Trailer = ReturnType<typeof useBannerTrailer>;

export function BillboardMedia({ title, backdrop, trailer }: { title: string; backdrop: string | null; trailer?: Trailer }) {
  const [loadedBackdrop, setLoadedBackdrop] = useState<string | null>(null);
  const [cached, setCached] = useState<string | null>(null);
  const image = useRef<HTMLImageElement>(null);
  const loaded = backdrop === loadedBackdrop;
  // Artwork already in the cache (coming back to a page) appears at once instead of fading again.
  useLayoutEffect(() => {
    if (backdrop && image.current?.complete && image.current.naturalWidth > 0) {
      setCached(backdrop);
      setLoadedBackdrop(backdrop);
    }
  }, [backdrop]);
  return (
    <>
      {backdrop && (
        <motion.img
          ref={image}
          key={backdrop}
          src={backdrop}
          srcSet={backdropSrcSet(backdrop)}
          sizes="100vw"
          alt=""
          draggable={false}
          onLoad={() => setLoadedBackdrop(backdrop)}
          initial={{ opacity: 0, scale: 1.04 }}
          animate={{ opacity: loaded ? 1 : 0, scale: loaded ? 1 : 1.04 }}
          transition={cached === backdrop ? { duration: 0 } : { duration: 1.1, ease: 'easeOut' }}
          className="absolute inset-0 h-full w-full object-cover object-top"
        />
      )}
      {trailer && <TrailerLayer title={title} trailer={trailer} />}
      <div className="pointer-events-none absolute inset-0"
        style={{ background: 'linear-gradient(77deg, #000d, transparent 80%)', opacity: trailer?.active ? 0.68 : 1, transition: 'opacity 500ms ease' }} />
      <BackdropFade to="page" side={0} height={trailer?.active ? '40%' : '55%'} />
    </>
  );
}

function TrailerLayer({ title, trailer }: { title: string; trailer: Trailer }) {
  const { source, active, muted, videoRef, frameStyle } = trailer;
  if (!source) return null;
  return (
    <motion.div
      className="pointer-events-none absolute inset-0 overflow-hidden bg-black"
      initial={{ opacity: 0 }}
      animate={{ opacity: active ? 1 : 0 }}
      transition={{ duration: active ? 0.6 : 0, ease: 'easeOut' }}
    >
      <video
        key={source.videoUrl}
        ref={videoRef}
        crossOrigin="anonymous"
        aria-label={`${title} trailer`}
        muted={muted}
        playsInline
        preload="auto"
        disablePictureInPicture
        disableRemotePlayback
        controlsList="nodownload nofullscreen noremoteplayback"
        tabIndex={-1}
        className="trailer-video absolute left-1/2 top-1/2 max-w-none border-0 object-cover"
        style={frameStyle}
      />
    </motion.div>
  );
}

export function BillboardControls({ trailer, certification, controlsRef }: {
  trailer: Trailer;
  certification: string | null;
  controlsRef?: Ref<HTMLDivElement>;
}) {
  return (
    <>
      {certification && <span className="absolute bottom-[calc(var(--hero-inset)+3.5rem)] right-[4%] z-10 rounded border border-white/50 bg-black/35 px-2 py-0.5 text-sm font-semibold">
        {certification}
      </span>}
      <div ref={controlsRef} className="relative z-10 flex items-center empty:hidden">
        <TrailerControl trailer={trailer} />
      </div>
    </>
  );
}

function TrailerControl({ trailer }: { trailer: Trailer }) {
  const { phase, source, muted, toggleMute } = trailer;
  if (phase !== 'playing' && phase !== 'ended' && phase !== 'failed') return null;
  const label = phase === 'failed' ? 'Retry trailer' : phase === 'ended' ? 'Replay trailer' : muted ? 'Unmute trailer' : 'Mute trailer';
  const Icon = phase === 'ended' || phase === 'failed' ? RotateCcw : muted ? VolumeX : Volume2;
  return (
    <button
      onClick={toggleMute}
      aria-label={label}
      title={source ? `${label} · ${source.height}p` : label}
      className="nf-trailer-button"
    >
      <Icon className="h-4 w-4" />
    </button>
  );
}
