import { usePublicScores } from '../../hooks/usePublicScores';
import { useState, type ReactNode, type Ref } from 'react';
import { motion } from 'framer-motion';
import { Info, Play } from 'lucide-react';
import type { MediaItem } from '../../types/media';
import CriticScores from '../common/CriticScores';
import ImdbRating from '../common/ImdbRating';
import TechBadges from '../common/TechBadges';
import { useSkipEntrance } from '../../lib/sectionMemory';
import { billboardCopy } from '../../lib/motion';

type BillboardDetails = Pick<MediaItem, 'title' | 'logo' | 'year' | 'kind' | 'seasonCount' | 'overview' | 'imdbRating' | 'rtScore' | 'metacritic'>
  & Partial<Pick<MediaItem, 'tech' | 'tmdbId'>>;

export default function BillboardCopy({ item, trailerActive, onInfo, play, copyRef, logoPending, reason, extraAction }: {
  item: BillboardDetails;
  reason?: string;
  extraAction?: ReactNode;
  trailerActive: boolean;
  onInfo: () => void;
  play?: { resume: boolean; onClick: () => void };
  copyRef?: Ref<HTMLDivElement>;
  /** For titles whose logo is still being looked up: true while it is, so the space stays empty
   *  instead of flashing the plain title first (and the logo's space is kept, so nothing jumps). */
  logoPending?: boolean;
}) {
  const [failedLogo, setFailedLogo] = useState<string | null>(null);
  const [loadedLogo, setLoadedLogo] = useState<string | null>(null);
  const logo = item.logo && item.logo !== failedLogo ? item.logo : null;
  const scores = usePublicScores(item.kind, item.tmdbId ?? null);
  const reserve = logoPending !== undefined;
  const skipEntrance = useSkipEntrance();
  return (
    <motion.div
      ref={copyRef}
      variants={billboardCopy}
      initial={skipEntrance ? false : 'initial'}
      animate="animate"
      className="nf-billboard-copy" data-playing={trailerActive || undefined}
    >
      <div className="nf-billboard-heading flex min-w-0 flex-col gap-3">
        {reason && <div aria-hidden={trailerActive} className="nf-billboard-reason text-shadow flex min-w-0 items-center gap-2 text-sm font-semibold text-white/90">
          <span aria-hidden className="h-4 w-1 shrink-0 rounded-full bg-nf-red" />
          <span className="truncate">{reason}</span>
        </div>}
        {logoPending ? (
          <>
            <h1 className="sr-only">{item.title}</h1>
            <div aria-hidden className="h-[100px]" />
          </>
        ) : logo ? (
          <h1 className={`max-w-full self-start ${reserve ? 'flex h-[100px] items-end' : ''}`}>
            {/* Faded in once it has loaded, rather than drawn in as it arrives. */}
            <img
              key={logo}
              src={logo}
              alt={item.title}
              draggable={false}
              onLoad={() => setLoadedLogo(logo)}
              onError={() => setFailedLogo(logo)}
              className={`max-h-[100px] max-w-full object-contain object-left drop-shadow-[0_2px_12px_rgba(0,0,0,0.6)] transition-opacity duration-300 ${loadedLogo === logo ? 'opacity-100' : 'opacity-0'}`}
            />
          </h1>
        ) : (
          <div className={reserve ? 'flex h-[100px] items-end' : undefined}>
            <h1 className="nf-billboard-title line-clamp-2 break-words">{item.title}</h1>
          </div>
        )}

        <div className="text-shadow flex flex-wrap items-center gap-x-3 gap-y-1 text-[clamp(0.8rem,1vw,1rem)] font-medium">
          <ImdbRating rating={item.imdbRating} size="md" />
          <CriticScores rt={item.rtScore ?? scores?.rt ?? null} metacritic={item.metacritic ?? scores?.metacritic ?? null} letterboxd={scores?.letterboxd} size="md" />
          {item.year && <span className="text-[#e5e5e5]">{item.year}</span>}
          {item.kind === 'tv' && item.seasonCount > 0 && (
            <span className="text-[#e5e5e5]">
              {item.seasonCount} Season{item.seasonCount > 1 ? 's' : ''}
            </span>
          )}
          {item.tech && <TechBadges tech={item.tech} showCodec={false} size="md" />}
        </div>
      </div>
      {item.overview && (
        <div className="nf-billboard-description" aria-hidden={trailerActive}>
          <div className="min-h-0 overflow-hidden">
            <p className="nf-billboard-overview mt-3">{item.overview}</p>
          </div>
        </div>
      )}

      <div className="mt-2 flex h-11 w-max items-center gap-3">
        {play && (
          <button onClick={play.onClick} data-nav-autofocus="" className="nf-btn-play text-lg">
            <Play className="h-7 w-7 fill-black" strokeWidth={0} />
            {play.resume ? 'Resume' : 'Play'}
          </button>
        )}
        <button onClick={onInfo} data-nav-autofocus={play ? undefined : ''} className="nf-btn-info text-lg">
          <Info className="h-7 w-7" />
          More Info
        </button>
        {extraAction}
      </div>
    </motion.div>
  );
}
