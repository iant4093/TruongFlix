import type { ReactNode } from 'react';
import { motion } from 'framer-motion';
import { BillboardMedia } from '../../components/home/BannerTrailer';
import { BillboardSkeleton } from '../../components/common/Skeleton';
import { FadeImage } from '../../components/common/Artwork';
import { useSkipEntrance } from '../../lib/sectionMemory';
import { fade } from '../../lib/motion';
import type { GameDetail } from '../types';
import { useCachedImage } from './GameCover';

/** Year, download size and genres in the billboard's metadata style. */
export function gameFacts(detail: GameDetail | null | undefined) {
  if (!detail) return { year: null, size: null, genres: [] as string[] };
  const year = detail.date ? new Date(detail.date).getFullYear() : null;
  return { year: year && Number.isFinite(year) ? year : null, size: detail.repackSize || null, genres: detail.genres.slice(0, 3) };
}

export function MetaLine({ detail, extra, genres: showGenres = true, size: showSize = true }: { detail: GameDetail | null | undefined; extra?: ReactNode; genres?: boolean; size?: boolean }) {
  const facts = gameFacts(detail);
  const { year } = facts;
  const size = showSize && facts.size;
  const genres = showGenres ? facts.genres : [];
  if (!year && !size && !genres.length && !extra) return null;
  return (
    <div className="text-shadow flex flex-wrap items-center gap-x-3 gap-y-1 text-[clamp(0.85rem,1.1vw,1.05rem)] font-medium text-[#e5e5e5]">
      {extra}
      {year && <span>{year}</span>}
      {size && <span className="rounded-[3px] border border-white/40 px-1.5 py-px text-[0.85em] leading-tight">{size}</span>}
      {genres.length > 0 && <span>{genres.join(' • ')}</span>}
    </div>
  );
}

/** Full-bleed hero matching the Home and Movies billboard: backdrop, gradients, copy and buttons. */
export default function GameBillboard({ id, title, detail, cover, eyebrow, extra, overview, actions, controls }: {
  id: string;
  title: string;
  detail: GameDetail | null | undefined;
  cover: string | null;
  eyebrow?: ReactNode;
  extra?: ReactNode;
  overview?: string;
  actions: ReactNode;
  controls?: ReactNode;
}) {
  const shot = detail?.screenshots[0];
  const backdrop = useCachedImage(shot?.full ?? null, shot?.thumb);
  const coverSrc = useCachedImage(shot ? null : cover);
  const skipEntrance = useSkipEntrance();
  return (
    <section data-nav-row="" aria-label={`Featured: ${title}`} data-nav-hero="" className="nf-billboard nf-video-hero">
      {coverSrc && <div className="absolute inset-0 opacity-50"><FadeImage src={coverSrc} alt="" eager className="h-full w-full scale-110 blur-2xl" /></div>}
      <BillboardMedia title={title} backdrop={backdrop} />
      <motion.div
        key={id}
        variants={fade}
        initial={skipEntrance ? false : 'initial'}
        animate="animate"
        className="nf-billboard-copy"
      >
        {eyebrow && <div className="text-shadow flex items-center gap-2 text-sm font-semibold text-white/90">
          <span aria-hidden className="h-4 w-1 shrink-0 rounded-full bg-nf-red" />
          <span className="truncate">{eyebrow}</span>
        </div>}
        <h1 className={`nf-billboard-title line-clamp-2 break-words ${title.length > 26 ? '!text-[clamp(1.8rem,3.4vw,3.4rem)]' : ''}`}>{title}</h1>
        <MetaLine detail={detail} extra={extra} size={!extra} />
        {overview && <p className="nf-billboard-overview">{overview}</p>}
        <div className="mt-1 flex flex-wrap items-center gap-3">{actions}</div>
      </motion.div>
      {controls}
    </section>
  );
}

/** Placeholder shown while the featured game loads, in the billboard's exact footprint. */
export const GameBillboardSkeleton = BillboardSkeleton;
