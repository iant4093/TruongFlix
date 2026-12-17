import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent, type ReactNode } from 'react';
import { ArrowRight, ChevronLeft, ChevronRight } from 'lucide-react';
import type { ContinueEntry, MediaItem } from '../../types/media';
import { useLibraryStore } from '../../store/useLibraryStore';
import MediaCard from './MediaCard';
import { RowWheel, rowWheelHandler } from '../common/rowWheel';
import { useSectionState } from '../../lib/sectionMemory';
import { useTvActive } from '../../lib/tvMode';
import { EDGE_EVENT, type EdgeEventDetail } from '../../lib/spatialNav';

export function useItemsPerRow() {
  const calc = () => {
    const w = window.innerWidth;
    if (w >= 1400) return 6;
    if (w >= 1100) return 5;
    if (w >= 800) return 4;
    if (w >= 500) return 3;
    return 2;
  };
  const [n, setN] = useState(calc);
  // TV mode: one card fewer per row, so each is bigger from across the room.
  const tv = useTvActive();
  useEffect(() => {
    const onResize = () => setN(calc());
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  return tv ? Math.max(2, n - 1) : n;
}

interface SliderProps {
  title: string;
  memoryKey?: string;
  subtitle?: string;
  shape?: 'portrait' | 'wide' | 'round' | 'square' | 'song';
  onSeeAll?: () => void;
  onNearEnd?: () => void;
  count: number;
  perPage: number;
  renderItem: (index: number) => ReactNode;
  itemKey: (index: number) => string;
}

/** Continuous trackpad scrolling and page-sized button and controller steps. */
export const Slider = memo(function Slider({
  title, subtitle, shape = 'portrait', memoryKey, count, perPage, renderItem, itemKey, onSeeAll, onNearEnd,
}: SliderProps) {
  const slots = count + (onSeeAll ? 1 : 0);
  // Each row keeps its fractional card position when you leave the section and come back.
  const [savedStart, setStart] = useSectionState(`row:${memoryKey ?? title}`, 0);
  const track = useRef<HTMLDivElement>(null);
  const section = useRef<HTMLElement>(null);
  /** Card to focus once the page has moved (keyboard paging), or null. */
  const focusIndex = useRef<number | null>(null);
  const setHover = useLibraryStore((s) => s.setHover);
  const pages = Math.max(1, Math.ceil(slots / perPage));
  const maxStart = Math.max(0, slots - perPage);
  const start = Math.min(savedStart, maxStart);
  const firstVisible = Math.floor(start);
  const afterVisible = Math.ceil(start) + perPage;
  const page = start === maxStart ? pages - 1 : Math.round(start / perPage);
  const [animate, setAnimate] = useState(false);
  // Keep both ends of a one-page slide mounted. Offset the track by the omitted
  // cards so its transform can still animate between absolute page positions.
  const first = Math.max(0, firstVisible - perPage);
  const end = Math.min(slots, afterVisible + perPage);

  useEffect(() => {
    if (savedStart > maxStart) setStart(maxStart);
  }, [savedStart, maxStart]);

  useLayoutEffect(() => {
    const index = focusIndex.current;
    if (index == null) return;
    focusIndex.current = null;
    track.current?.children[index - first]?.querySelector<HTMLButtonElement>('button')?.focus({ preventScroll: true });
  }, [start, first]);

  // The last page may overlap the previous one. Move by page number so
  // reversing direction brings back the same cards, including on narrow rows.
  const pageStart = (current: number, dir: 1 | -1) => {
    // A resize or a row getting more results can leave us between pages.
    const from = dir > 0 ? Math.floor(current / perPage) : Math.ceil(current / perPage);
    return Math.min(maxStart, Math.max(0, (from + dir) * perPage));
  };
  const requested = useRef<string | null>(null);
  const prefetch = (position: number) => {
    if (!onNearEnd || position + 2 * perPage < count) return;
    const key = JSON.stringify([memoryKey ?? title, count, count ? itemKey(0) : null]);
    if (requested.current === key) return;
    requested.current = key;
    onNearEnd();
  };

  // Only update the two small controls during pointer movement. Avoid rendering a
  // row of artwork or intercepting clicks on the posters beside the edge gutters.
  const previousButton = useRef<HTMLButtonElement>(null);
  const nextButton = useRef<HTMLButtonElement>(null);
  const indicators = useRef<HTMLDivElement>(null);
  const hideTimer = useRef<number>();
  useEffect(() => () => window.clearTimeout(hideTimer.current), []);
  const showPage = () => {
    indicators.current?.classList.remove('opacity-0');
    window.clearTimeout(hideTimer.current);
    hideTimer.current = window.setTimeout(() => indicators.current?.classList.add('opacity-0'), 1400);
  };
  const fadeEdges = (left: number, right: number) => {
    previousButton.current?.style.setProperty('--proximity', String(left));
    nextButton.current?.style.setProperty('--proximity', String(right));
  };
  const approach = (event: PointerEvent<HTMLDivElement>) => {
    if (event.pointerType === 'touch' || pages <= 1) return;
    const rect = event.currentTarget.getBoundingClientRect();
    if (!rect.width) return;
    const gutter = rect.width * 0.04;
    const zone = Math.min(64, rect.width * 0.06);
    const fade = (distance: number) => Math.max(0, Math.min(1, 1 - (distance - gutter) / zone));
    const left = fade(event.clientX - rect.left);
    const right = fade(rect.right - event.clientX);
    fadeEdges(left, right);
    if ((right && start < maxStart) || (left && start > 0)) showPage();
    if (right) prefetch(start);
  };
  const go = (dir: 1 | -1, focus: number | null) => {
    showPage();
    if (dir > 0) prefetch(pageStart(start, dir));
    setHover(null);
    focusIndex.current = focus;
    setAnimate(true);
    setStart((s) => pageStart(s, dir));
  };
  const goRef = useRef(go);
  goRef.current = go;
  const startRef = useRef(start);
  startRef.current = start;

  const move = useRef<(delta: number, mode: number) => void>(() => {});
  move.current = (delta, mode) => {
    const el = track.current;
    if (!el) return;
    const width = el.getBoundingClientRect().width;
    if (!width) return;
    let position = startRef.current;
    // Take over an arrow animation at its current visual position.
    if (animate && el.getAnimations?.().length) {
      const matrix = new DOMMatrixReadOnly(getComputedStyle(el).transform);
      position = -matrix.m41 * perPage / width;
    }
    const pixels = delta * (mode === 1 ? 16 : mode === 2 ? width : 1);
    const next = Math.min(maxStart, Math.max(0, position + pixels * perPage / width));
    if (next === position) return;
    startRef.current = next;
    setAnimate(false);
    setStart(next);
    showPage();
    if (delta > 0) prefetch(next);
    if (useLibraryStore.getState().hover) setHover(null);
  };
  const [wheel] = useState(() => rowWheelHandler((delta, mode) => move.current(delta, mode)));
  const onWheel = pages > 1 ? wheel : undefined;
  useEffect(() => {
    const el = section.current;
    if (!el || !onWheel) return;
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [onWheel]);

  // TV mode: moving past the first/last visible card pages the row and focuses the next card.
  useEffect(() => {
    const el = section.current;
    if (!el) return;
    const onEdge = (event: Event) => {
      const { direction } = (event as CustomEvent<EdgeEventDetail>).detail;
      const s = startRef.current;
      if (direction === 'right' && s < maxStart) {
        event.preventDefault();
        goRef.current(1, Math.floor(s) + perPage);
      } else if (direction === 'left' && s > 0) {
        event.preventDefault();
        goRef.current(-1, Math.ceil(s) - 1);
      }
    };
    el.addEventListener(EDGE_EVENT, onEdge);
    return () => el.removeEventListener(EDGE_EVENT, onEdge);
  }, [maxStart, perPage]);

  // Between card boundaries only the transform changes.
  const cards = useMemo(() => Array.from({ length: end - first }, (_, offset) => {
    const i = first + offset;
    return (
      <div key={i === count ? 'more' : 'item:' + itemKey(i)} {...(i < firstVisible || i >= afterVisible ? { inert: '' } : {})} className="shrink-0 px-[0.2vw]" style={{ width: `${100 / perPage}%` }}>
        {i === count ? (
          <button type="button" onClick={onSeeAll} aria-label={'See more ' + title}
            className={`group/more flex w-full flex-col items-center justify-center gap-2 border border-white/10 bg-white/5 text-sm font-semibold text-white/80 transition-colors hover:border-white/30 hover:bg-white/10 hover:text-white focus-visible:text-white ${shape === 'round' ? 'rounded-full' : 'rounded-md'} ${shape === 'portrait' ? 'aspect-[2/3]' : shape === 'wide' ? 'aspect-video' : shape === 'song' ? 'h-full min-h-16' : 'aspect-square'}`}>
            <ArrowRight aria-hidden className="h-6 w-6 motion-safe:transition-transform motion-safe:group-hover/more:translate-x-1" />
            See more
          </button>
        ) : renderItem(i)}
      </div>
    );
  }), [first, end, firstVisible, afterVisible, count, perPage, itemKey, renderItem, title, shape, onSeeAll]);

  return (
    <section ref={section} data-nav-row="" className="relative my-[3vw] first:mt-0">
      <div className="mb-2 flex items-center gap-3 px-[4%]">
        <div className="min-w-0 flex-1">
          <h2 className="nf-row-title">{title}</h2>
          {subtitle && <p className="mt-0.5 text-sm text-white/55">{subtitle}</p>}
        </div>
        {pages > 1 && (
          <div ref={indicators} aria-hidden="true" className="flex gap-[2px] opacity-0 transition-opacity motion-reduce:transition-none max-sm:hidden">
            {pages > 16 ? (
              <span className="text-xs tabular-nums text-nf-secondary">{page + 1} / {pages}</span>
            ) : Array.from({ length: pages }, (_, i) => (
              <span key={i} className={`h-[2px] w-3 ${i === page ? 'bg-[#aaa]' : 'bg-[#4d4d4d]'}`} />
            ))}
          </div>
        )}
        {onSeeAll && <button type="button" data-nav-skip="" data-see-all={title} onClick={onSeeAll} aria-label={'See all ' + title}
          className="inline-flex shrink-0 items-center gap-0.5 rounded py-1 text-sm font-medium text-white/65 transition-colors hover:text-white focus-visible:text-white">
          See all<ChevronRight aria-hidden className="h-4 w-4" />
        </button>}
      </div>

      <div className="relative" onPointerMove={approach}
        onPointerLeave={() => fadeEdges(0, 0)} onFocusCapture={showPage}>
        {/* Vertical padding (cancelled by the margin) leaves room for the TV focus ring. */}
        <div className="-my-2 overflow-hidden px-[4%] py-2">
          <div
            ref={track}
            className={animate ? 'flex transition-[transform] duration-[500ms] ease-[cubic-bezier(0.5,0,0.1,1)] motion-reduce:transition-none' : 'flex'}
            style={{ translate: `${(first / perPage) * 100}%`, transform: `translate3d(${-(start / perPage) * 100}%,0,0)` }}
          >
            <RowWheel.Provider value={onWheel}>
              {cards}
            </RowWheel.Provider>
          </div>
        </div>

        {start > 0 && (
          <button
            onClick={(event) => go(-1, event.detail === 0 ? pageStart(start, -1) : null)}
            ref={previousButton}
            aria-label="Previous"
            data-nav-skip=""
            className="group/chev absolute bottom-0 left-0 top-0 z-20 flex w-[4%] items-center justify-center rounded-r bg-[rgba(20,20,20,0.5)] opacity-[var(--proximity,0)] transition-opacity duration-150 hover:bg-[rgba(20,20,20,0.7)] hover:opacity-100 focus-visible:opacity-100 motion-reduce:transition-none [@media(hover:none)]:opacity-100"
          >
            <ChevronLeft className="h-9 w-9 transition-transform group-hover/chev:scale-125" />
          </button>
        )}
        {start < maxStart && (
          <button
            onClick={(event) => go(1, event.detail === 0 ? pageStart(start, 1) : null)}
            ref={nextButton}
            aria-label="Next"
            data-nav-skip=""
            className="group/chev absolute bottom-0 right-0 top-0 z-20 flex w-[4%] items-center justify-center rounded-l bg-[rgba(20,20,20,0.5)] opacity-[var(--proximity,0)] transition-opacity duration-150 hover:bg-[rgba(20,20,20,0.7)] hover:opacity-100 focus-visible:opacity-100 motion-reduce:transition-none [@media(hover:none)]:opacity-100"
          >
            <ChevronRight className="h-9 w-9 transition-transform group-hover/chev:scale-125" />
          </button>
        )}
      </div>
    </section>
  );
});

export interface RowEntry {
  item: MediaItem;
  entry?: ContinueEntry;
}

interface Props {
  title: string;
  entries: RowEntry[];
  onSeeAll?: (title: string) => void;
}

export default memo(function MediaRow({ title, entries, onSeeAll }: Props) {
  const perPage = useItemsPerRow();
  const itemKey = useCallback((i: number) => entries[i].item.key, [entries]);
  const renderItem = useCallback((i: number) => <MediaCard item={entries[i].item} entry={entries[i].entry} />, [entries]);
  if (!entries.length) return null;
  return <Slider title={title} count={entries.length} perPage={perPage} itemKey={itemKey} renderItem={renderItem}
    shape="wide" onSeeAll={onSeeAll && entries.length > perPage ? () => onSeeAll(title) : undefined} />;
});
