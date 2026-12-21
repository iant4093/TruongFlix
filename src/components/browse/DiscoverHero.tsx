import { contextActions, copyText } from '../../lib/contextActions';
import { listAction, watchTrailer } from '../common/ContextMenu';
import { useSuggestionVisibility } from '../../hooks/useSuggestionVisibility';
import { cachedLogo } from '../../services/catalogArtwork';
import { useCallback, useEffect, useRef, useState, useMemo } from 'react';
import { useReducedMotion } from 'framer-motion';
import FeaturedControls from '../home/FeaturedControls';
import { Bookmark, Info } from 'lucide-react';
import { getCatalogDetail, type SearchResult } from '../../services/tmdb';
import type { CatalogDetail } from '../../types/browse';
import { useLibraryStore } from '../../store/useLibraryStore';
import { playTargetFor } from '../../store/selectors';
import { playItem } from '../../services/player';
import useCatalogRatings from '../../hooks/useCatalogRatings';
import { BillboardControls, BillboardMedia } from '../home/BannerTrailer';
import BillboardCopy from '../home/BillboardCopy';
import { useBannerTrailer, useBannerVisibility } from '../home/useBannerTrailer';

const ARTWORK_DURATION = 12_000;
const TRAILER_LOAD_LIMIT = 45_000;

interface Watchlist {
  isSaved: (item: SearchResult) => boolean;
  pending: boolean;
  toggle: (item: SearchResult) => void;
}

export default function DiscoverHero({ watchlist, titles, blocked, onSelect, reasons }: {
  watchlist?: Watchlist;
  titles: SearchResult[];
  reasons?: Record<number, string>;
  blocked: boolean;
  onSelect: (item: SearchResult) => void;
}) {
  const [index, setIndex] = useState(0);
  const [rotation, setRotation] = useState<boolean | null>(null);
  const reducedMotion = useReducedMotion();
  const rotating = rotation ?? !reducedMotion;
  const count = titles.length;
  const position = index % count;
  const item = titles[position];
  const root = useRef<HTMLElement>(null);
  useSuggestionVisibility(root, item.id);
  const move = useCallback((step: number) => setIndex((i) => (i + step + count) % count), [count]);

  return (
    <section ref={root} data-context-card="" onContextMenu={event => contextActions(event, item.title, [
      { label: 'More info', icon: Info, onSelect: () => onSelect(item) },
      watchTrailer(item),
      watchlist && !watchlist.pending && listAction(watchlist.isSaved(item), () => watchlist.toggle(item)),
      copyText(item.title),
    ])} aria-label="Featured titles" data-nav-hero="" className="nf-billboard nf-video-hero browse-hero">
      <FeaturedSlide watchlist={watchlist} key={`${item.kind}:${item.id}`} item={item} reason={reasons?.[item.id]} blocked={blocked}
        multiple={count > 1} rotating={rotating} move={move} onSelect={onSelect} />
      <FeaturedControls item="title" rotating={rotating} onRotate={setRotation} move={move} position={position} count={count} />
    </section>
  );
}

function FeaturedSlide({ watchlist, item, reason, blocked, multiple, rotating, move, onSelect }: {
  watchlist?: Watchlist;
  item: SearchResult;
  reason?: string;
  blocked: boolean;
  multiple: boolean;
  rotating: boolean;
  move: (step: number) => void;
  onSelect: (item: SearchResult) => void;
}) {
  const titleActions = useRef<HTMLDivElement>(null);
  const trailerActions = useRef<HTMLDivElement>(null);
  const tmdbKey = useLibraryStore((s) => s.settings.tmdb_api_key);
  // Looked up when the library or the title changes, not on every store update.
  const libraryItems = useLibraryStore((s) => s.items);
  const owned = useMemo(() => libraryItems.find((entry) => entry.kind === item.kind && entry.tmdbId === item.id), [libraryItems, item.kind, item.id]);
  const episodesBySeries = useLibraryStore((s) => s.episodesBySeries);
  const [detail, setDetail] = useState<CatalogDetail | null>(null);
  const [detailFailed, setDetailFailed] = useState(false);
  const enabled = useLibraryStore((s) => s.settings.trailers_autoplay);
  const visible = useBannerVisibility(blocked);
  const trailer = useBannerTrailer({ key: `${item.kind}:${item.id}`, kind: item.kind, tmdbId: item.id, trailerKey: null }, enabled, visible);
  const ratings = useCatalogRatings(owned ? null : detail?.imdbId);
  const metadata = owned ?? {
    ...item,
    ...ratings,
    tmdbId: item.id,
    logo: detail?.logo ?? cachedLogo(item.kind + ':' + item.id)?.logo ?? null,
    overview: detail?.overview || item.overview,
    backdrop: detail?.backdrop || item.backdrop,
    year: detail?.year ?? item.year,
    seasonCount: detail?.seasons.length ?? 0,
    certification: detail?.certification ?? null,
  };
  const blockedDownloads = useLibraryStore((s) => s.blockedDownloads);
  const target = owned ? playTargetFor(owned, episodesBySeries, blockedDownloads) : null;

  useEffect(() => {
    if (owned || !tmdbKey) return;
    let alive = true;
    // Cached artwork and text are usable while an offline detail request retries.
    const timer = window.setTimeout(() => setDetailFailed(true), 900);
    void getCatalogDetail(item).then((data) => { if (alive) setDetail(data); }).catch(() => { if (alive) setDetailFailed(true); });
    return () => { alive = false; window.clearTimeout(timer); };
  }, [item, owned, tmdbKey]);

  useEffect(() => {
    if (!visible || !rotating || !multiple || (enabled && trailer.phase === 'playing')) return;
    // Give the trailer time to start. Leave its artwork up briefly after playback ends or fails.
    const delay = enabled && trailer.phase === 'loading' ? TRAILER_LOAD_LIMIT : ARTWORK_DURATION;
    const timer = window.setInterval(() => {
      const focus = document.activeElement;
      if (!titleActions.current?.contains(focus) && !trailerActions.current?.contains(focus)) move(1);
    }, delay);
    return () => window.clearInterval(timer);
  }, [move, multiple, visible, rotating, enabled, trailer.phase]);

  return (
    <>
      <BillboardMedia title={metadata.title} backdrop={metadata.backdrop ?? item.backdrop} trailer={trailer} />
      <BillboardCopy
        copyRef={titleActions}
        extraAction={watchlist && <button className="nf-circle-btn h-11 w-11" aria-label="Save featured title"
          title={watchlist.isSaved(item) ? 'Remove from My List' : 'Save to My List'}
          aria-pressed={watchlist.isSaved(item)} disabled={watchlist.pending} onClick={() => watchlist.toggle(item)}>
          <Bookmark className="h-5 w-5" fill={watchlist.isSaved(item) ? 'currentColor' : 'none'} />
        </button>}
        reason={reason}
        item={metadata}
        trailerActive={trailer.active}
        onInfo={() => onSelect(item)}
        // Until the details say whether there's a logo, nothing shows (not the plain title first).
        logoPending={!metadata.logo && !owned && !!tmdbKey && !detail && !detailFailed}
        play={owned && target ? { resume: target.startTime > 0, onClick: () => playItem(owned) } : undefined}
      />
      <BillboardControls controlsRef={trailerActions} trailer={trailer} certification={metadata.certification} />
    </>
  );
}
