import { useNextAiring } from '../../hooks/useNextAiring';
import { warmScores } from '../../hooks/usePublicScores';
import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Clock, Download } from 'lucide-react';
import type { ContinueEntry, MediaItem } from '../../types/media';
import { useLibraryStore, type HoverState } from '../../store/useLibraryStore';
import { airDayLabel, epLabel, formatRemaining, newEpisodeSoon } from '../../store/selectors';
import { formatEta, formatExpiryRemaining, isActiveDownload, torrentStatusLabel } from '../../services/torrents';
import { formatClock, formatSpeed } from '../../lib/format';
import { useItemTorrent } from './useItemTorrent';
import { resize } from '../../services/tmdb';
import Artwork from '../common/Artwork';
import ProgressBar from '../common/ProgressBar';
import { HOVER_DELAY_MS, useHoverIntentCore, type HoverRect } from '../common/HoverCard';

export { HOVER_DELAY_MS };

/** Hover intent for library cards: opens the shared library hover card held in the store. */
export function useHoverIntent(build: () => Omit<HoverState, 'rect'>) {
  const setHover = useLibraryStore((s) => s.setHover);
  const open = useCallback((rect: HoverRect) => {
    setHover({ ...build(), rect });
  }, [build, setHover]);
  // Scroll/reloads can dismiss a preview without a new mouseenter on the underlying card.
  return useHoverIntentCore(open, () => !!useLibraryStore.getState().hover, () => {
    const { item } = build();
    warmScores(item.kind, item.tmdbId);
  });
}

// Once a slow lookup has fallen back to text, keep it until the tile leaves
// the viewport. Decoding the logo in the meantime makes the next visit instant.
const visibility = new WeakMap<Element, (visible: boolean) => void>();
let logoObserver: IntersectionObserver | undefined;

/** Small ClearLogo (or title) overlaid on 16:9 boxart, like Netflix title treatments. */
export function CardTitleOverlay({ item, preview = false }: { preview?: boolean; item: { title: string; logo?: string | null } }) {
  const [ready, setReady] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const logo = item.logo;
  const image = useRef<HTMLImageElement>(null);
  // A preview remounts the same image as the tile underneath. Read its cache
  // state before paint so the overlay never fades out and back in on hover.
  useLayoutEffect(() => {
    if (logo && image.current?.complete && image.current.naturalWidth) setReady(logo);
  }, [logo]);
  const host = useRef<HTMLDivElement>(null);
  const [fallback, setFallback] = useState(false);
  const decoded = !!logo && ready === logo;
  const loaded = useRef(decoded);
  loaded.current = decoded;
  useEffect(() => {
    const node = host.current;
    if (!node) return;
    let timer: number | undefined;
    const changed = (visible: boolean) => {
      window.clearTimeout(timer);
      if (!visible) setFallback(false);
      else if (!loaded.current) timer = window.setTimeout(() => {
        if (!loaded.current) setFallback(true);
      }, 1000);
    };
    if (typeof IntersectionObserver !== 'undefined') {
      logoObserver ??= new IntersectionObserver(entries => {
        for (const e of entries) visibility.get(e.target)?.(e.isIntersecting);
      });
      visibility.set(node, changed);
      logoObserver.observe(node);
    } else changed(true);
    return () => {
      window.clearTimeout(timer);
      visibility.delete(node);
      logoObserver?.unobserve(node);
    };
  }, [item.title]);
  const visible = decoded && !fallback;
  return (
    <div ref={host} className="pointer-events-none absolute inset-x-0 bottom-0 h-1/2 bg-gradient-to-t from-black/60 to-transparent">
      <div className="absolute inset-x-[6%] bottom-[21%] flex h-[58%] items-end">
        {logo && failed !== logo && <img ref={image} src={logo} alt="" draggable={false} loading={preview ? 'eager' : 'lazy'} decoding="async"
          onLoad={() => setReady(logo)} onError={() => setFailed(logo)}
          className={`absolute bottom-0 max-h-full max-w-[60%] object-contain object-left-bottom drop-shadow-[0_1px_4px_rgba(0,0,0,0.7)] ${preview ? '' : 'transition-opacity duration-300 motion-reduce:transition-none'} ${visible ? 'opacity-100' : 'opacity-0'}`} />}
        <span aria-hidden className={`line-clamp-2 text-[clamp(0.7rem,1vw,1rem)] font-bold uppercase leading-tight tracking-tight text-white drop-shadow ${fallback || logo === null || (logo && failed === logo) ? 'tf-logo-in' : 'opacity-0'}`}>
          {item.title}
        </span>
      </div>
    </div>
  );
}

interface Props {
  item: MediaItem;
  entry?: ContinueEntry;
}

/** 16:9 boxart card used in every row and grid. */
export default memo(MediaCard);

function MediaCard({ item, entry }: Props) {
  const openDetail = useLibraryStore((s) => s.openDetail);
  const torrent = useItemTorrent(item);
  const nextEpisode = useNextAiring(item);
  const [, setClockTick] = useState(0);

  useEffect(() => {
    if (!torrent?.expiresAt) return;
    const id = window.setInterval(() => setClockTick((n) => n + 1), 30_000);
    return () => window.clearInterval(id);
  }, [torrent?.expiresAt]);

  const build = useCallback(
    () => ({
      item,
      subtitle: entry?.episode ? `${epLabel(entry.episode)} “${entry.episode.title}”` : undefined,
      progress: entry?.progress,
      episodeId: entry?.episode?.id,
    }),
    [item, entry],
  );
  const hover = useHoverIntent(build);

  const thumb = entry?.episode?.still_path && !item.backdrop ? entry.episode.still_path : resize(item.backdrop, 'w780');
  const isDownloading = Boolean(torrent && !torrent.finished);
  const expiry = torrent?.mode === 'stream' ? formatExpiryRemaining(torrent.expiresAt, true) : null;
  const expiryFull = torrent?.mode === 'stream' ? formatExpiryRemaining(torrent.expiresAt, false) : null;
  const pct = torrent ? Math.min(100, Math.max(torrent.state === 'resolving' ? 4 : 0, torrent.progressPct)) : 0;

  return (
    <div className="w-full">
      <div
        ref={hover.ref}
        onPointerMove={hover.onPointerMove}
        onPointerLeave={hover.onPointerLeave}
        onFocus={hover.onFocus}
        onBlur={hover.onBlur}
        data-tv-card=""
        data-item-key={item.key}
        data-context-episode={entry?.episode?.id}
        data-torrent-downloading={isDownloading ? 'true' : undefined}
        className="relative aspect-video w-full cursor-pointer overflow-hidden rounded-sm bg-[#232323]"
      >
        <button type="button" aria-label={`View ${item.title}`} onClick={() => openDetail(item.key)}
          className="absolute inset-0 z-10 rounded-sm focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-white" />
        <Artwork
          src={thumb}
          alt={item.title}
          fallbackTitle={item.title}
          className={`h-full w-full transition-all duration-300 ${isDownloading ? 'opacity-45 grayscale' : ''}`}
        />
        {isDownloading && <div className="pointer-events-none absolute inset-0 bg-black/30" />}
        {item.backdrop && <CardTitleOverlay item={item} />}

        {!item.matched && !isDownloading && (
          <span className="absolute left-1.5 top-1.5 rounded-sm bg-nf-red/90 px-1.5 py-[1px] text-[9px] font-bold uppercase tracking-wide">
            Unmatched
          </span>
        )}

        {isDownloading && torrent && (
          <span className="absolute left-1.5 top-1.5 inline-flex items-center gap-1 rounded bg-black/80 px-1.5 py-0.5 text-[10px] font-semibold tabular-nums text-nf-download-text ring-1 ring-white/15 backdrop-blur-xs">
            <Download className="h-2.5 w-2.5" />
            {torrentStatusLabel(torrent)} · {torrent.progressPct.toFixed(0)}%
          </span>
        )}

        {expiry && (
          <span
            title={expiryFull?.label ?? 'Stream cache expiration'}
            className={`absolute right-1.5 top-1.5 inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-semibold tabular-nums shadow backdrop-blur-xs ${
              expiry.urgent
                ? 'bg-nf-red/90 text-white ring-1 ring-white/20'
                : 'bg-black/80 text-amber-200 ring-1 ring-amber-300/35'
            }`}
          >
            <Clock className="h-2.5 w-2.5" />
            {expiry.label}
          </span>
        )}

        {isDownloading && (
          <ProgressBar value={pct / 100} size="regular" tone="download" track="overlay" animated className="pointer-events-none absolute inset-x-0 bottom-0" />
        )}

        {!isDownloading && item.kind === 'tv' && newEpisodeSoon(nextEpisode) && (
          <NewEpisodeBadge date={nextEpisode!.air_date} />
        )}
      </div>

      {entry ? (
        <div className="mt-1.5 px-0.5">
          <ProgressBar value={entry.progress} height={3} className="rounded-sm" />
          <div className="mt-1 flex items-center justify-between gap-2 text-[11px] text-nf-secondary">
            <span className="truncate">{entry.episode ? epLabel(entry.episode) : 'Resume'}</span>
            <span className="shrink-0 tabular-nums">
              {entry.target.startTime > 0
                ? formatRemaining(entry.remainingSeconds) || formatClock(entry.target.startTime)
                : 'Next Up'}
            </span>
          </div>
        </div>
      ) : isDownloading && torrent ? (
        <div className="mt-1.5 px-0.5">
          <ProgressBar value={pct / 100} height={3} tone="download" animated className="rounded-sm" />
          <div className="mt-1 flex items-center justify-between gap-2 text-[11px] text-nf-secondary">
            <span className="truncate text-nf-download-text">
              {isActiveDownload(torrent) && torrent.downloadSpeedBps > 0
                ? `↓ ${formatSpeed(torrent.downloadSpeedBps)}`
                : torrentStatusLabel(torrent)}
            </span>
            <span className="shrink-0 tabular-nums">
              {torrent.etaSecs != null && isActiveDownload(torrent) ? formatEta(torrent.etaSecs) : `${torrent.progressPct.toFixed(0)}%`}
            </span>
          </div>
        </div>
      ) : null}
    </div>
  );
}

/** Netflix's red ribbon at the bottom of a card for shows with an episode airing this week. */
export function NewEpisodeBadge({ date }: { date: string }) {
  const aired = new Date(`${date}T12:00:00`).getTime() < Date.now() - 432e5;
  return (
    <span className="absolute bottom-0 left-1/2 -translate-x-1/2 whitespace-nowrap rounded-t-sm bg-nf-red px-2 py-[2px] text-[10px] font-bold leading-tight text-white shadow">
      {aired ? 'New Episode' : `New Episode ${airDayLabel(date)}`}
    </span>
  );
}
