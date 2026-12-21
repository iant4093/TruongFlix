import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type FocusEvent, type PointerEvent, type ReactNode } from 'react';
import { motion } from 'framer-motion';
import { ChevronDown } from 'lucide-react';
import { RowWheel } from './rowWheel';
import { FOCUS_HOVER_DELAY_MS, HOVER_DELAY_MS, HOVER_SCALE, hoverCard } from '../../lib/motion';

export { HOVER_DELAY_MS };

export interface HoverRect {
  top: number;
  left: number;
  width: number;
  height: number;
  onWheel?: (event: WheelEvent) => void;
}

const EDGE = 0.04; // matches the rows' 4% gutters
const navHeight = () => Math.max(68, document.querySelector('[data-media-tabs]')?.getBoundingClientRect().bottom ?? 0);

/** A moving carousel or scrolling page can bring a card under a stationary
 * cursor. Only start a pointer preview on movement over a settled card. */
export function useHoverIntentCore(open: (rect: HoverRect) => void, isOpen: () => boolean, warm?: () => void) {
  const prepare = useRef(warm);
  prepare.current = warm;
  const early = useRef<number>();
  const ref = useRef<HTMLDivElement>(null);
  const timer = useRef<number | null>(null);
  const openRef = useRef(open);
  openRef.current = open;
  const isOpenRef = useRef(isOpen);
  isOpenRef.current = isOpen;
  const onWheel = useContext(RowWheel);

  const cancel = useCallback(function clearIntent() {
    window.clearTimeout(early.current);
    if (timer.current == null) return;
    window.clearTimeout(timer.current);
    timer.current = null;
    window.removeEventListener('wheel', clearIntent, true);
    window.removeEventListener('scroll', clearIntent, true);
  }, []);

  const onPointerMove = useCallback((event: PointerEvent<HTMLElement>) => {
    if (event.pointerType === 'touch' || event.buttons || timer.current != null || isOpenRef.current() || keyboardNavigating()) return;
    const el = ref.current;
    if (!el || el.closest('[inert]')) return;
    const first = el.getBoundingClientRect();
    // Listen only while a pointer preview is pending, even on a large grid.
    early.current = window.setTimeout(() => prepare.current?.(), 150);
    window.addEventListener('wheel', cancel, { passive: true, capture: true });
    window.addEventListener('scroll', cancel, { passive: true, capture: true });
    timer.current = window.setTimeout(() => {
      cancel();
      if (document.querySelector('[data-context-menu]') || el !== ref.current || el.closest('[inert]') || keyboardNavigating() || isOpenRef.current()) return;
      const r = el.getBoundingClientRect();
      if (Math.abs(r.left - first.left) > 0.5 || Math.abs(r.top - first.top) > 0.5) return;
      if (r.right <= 0 || r.left >= window.innerWidth || r.bottom <= navHeight() || r.top >= window.innerHeight) return;
      openRef.current({ top: r.top, left: r.left, width: r.width, height: r.height, onWheel });
    }, HOVER_DELAY_MS);
  }, [cancel, onWheel]);

  /** TV mode: a card focused with arrows/D-pad opens its hover card once it has settled in place. */
  const onFocus = useCallback((event: FocusEvent<HTMLElement>) => {
    if (!keyboardNavigating() || isOpenRef.current()) return;
    if (!(event.target instanceof Node) || !event.currentTarget.contains(event.target)) return;
    cancel();
    const holdsFocus = (el: HTMLElement) => {
      const active = document.activeElement;
      return !!active && (el.contains(active) || active.contains(el));
    };
    const settle = (delay: number) => {
      timer.current = window.setTimeout(() => {
        const el = ref.current;
        if (!el || !holdsFocus(el) || !keyboardNavigating()) return void (timer.current = null);
        const first = el.getBoundingClientRect();
        // Wait out row paging and smooth scrolling: open only when the card has stopped moving.
        timer.current = window.setTimeout(() => {
          timer.current = null;
          if (!holdsFocus(el) || !keyboardNavigating() || document.querySelector('[data-context-menu]')) return;
          const r = el.getBoundingClientRect();
          if (Math.abs(r.left - first.left) > 0.5 || Math.abs(r.top - first.top) > 0.5) return settle(120);
          if (r.right <= 0 || r.left >= window.innerWidth || r.bottom <= navHeight() || r.top >= window.innerHeight) return;
          openRef.current({ top: r.top, left: r.left, width: r.width, height: r.height, onWheel });
        }, 80);
      }, delay);
    };
    early.current = window.setTimeout(() => prepare.current?.(), 180);
    settle(FOCUS_HOVER_DELAY_MS);
  }, [cancel, onWheel]);

  const onBlur = useCallback((event: FocusEvent<HTMLElement>) => {
    if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) cancel();
  }, [cancel]);

  useEffect(() => cancel, [cancel]);

  return { ref, onPointerMove, onPointerLeave: cancel, onFocus, onBlur };
}

/** Arrow keys or a controller drove the last input (TV mode's focus ring is showing). */
function keyboardNavigating() {
  return document.documentElement.classList.contains('tv-focus');
}

/** Closes a hover card when the page moves underneath it or the pointer leaves the window. */
function useDismiss(onClose: () => void) {
  useEffect(() => {
    window.addEventListener('scroll', onClose, { passive: true });
    window.addEventListener('wheel', onClose, { passive: true });
    window.addEventListener('resize', onClose);
    document.documentElement.addEventListener('mouseleave', onClose);
    return () => {
      window.removeEventListener('scroll', onClose);
      window.removeEventListener('wheel', onClose);
      window.removeEventListener('resize', onClose);
      document.documentElement.removeEventListener('mouseleave', onClose);
    };
  }, [onClose]);
}

/**
 * The expanded hover card frame: 16:9 artwork on top, a row of round buttons, then metadata.
 * Fixed-positioned over the card it grew from, clamped at the row edges like Netflix.
 */
export function HoverCardFrame({ rect, onClose, media, onMediaClick, actions, children, label, itemKey, episodeId, onContextMenu }: {
  itemKey?: string;
  episodeId?: number;
  onContextMenu?: React.MouseEventHandler<HTMLDivElement>;
  rect: HoverRect;
  onClose: () => void;
  /** Artwork (and overlays) filling the 16:9 top area. */
  media: ReactNode;
  onMediaClick?: () => void;
  /** Round buttons; put the More Info button last (it sits at the far right). */
  actions: ReactNode;
  children?: ReactNode;
  label?: string;
}) {
  const cardRef = useRef<HTMLDivElement>(null);
  const [cardHeight, setCardHeight] = useState(0);
  useDismiss(onClose);
  useEffect(() => {
    const el = cardRef.current;
    if (!el || !rect.onWheel) return;
    const handle = rect.onWheel;
    el.addEventListener('wheel', handle, { passive: false });
    return () => el.removeEventListener('wheel', handle);
  }, [rect.onWheel]);
  useLayoutEffect(() => {
    const el = cardRef.current;
    if (!el) return;
    const update = () => setCardHeight(el.offsetHeight);
    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const layout = useMemo(() => {
    const vw = window.innerWidth;
    const width = Math.min(Math.max(280, rect.width * HOVER_SCALE), vw - 16);
    const imgH = (width * 9) / 16;
    const center = rect.left + rect.width / 2;
    let left = center - width / 2;
    let originX = 'center';
    if (rect.left < vw * EDGE + 8) {
      left = rect.left;
      originX = 'left';
    } else if (rect.left + rect.width > vw * (1 - EDGE) - 8) {
      left = rect.left + rect.width - width;
      originX = 'right';
    }
    left = Math.max(8, Math.min(left, vw - width - 8));
    const anchor = rect.top + rect.height / 2;
    // Kept above the music bar when it shows, so the card's details never slide under it.
    const bar = document.querySelector('[data-music-bar] > div')?.getBoundingClientRect().top;
    const bottom = bar && bar > 0 ? Math.min(window.innerHeight, bar) : window.innerHeight;
    const top = Math.max(navHeight() + 4, Math.min(anchor - imgH / 2, bottom - cardHeight - 8));
    return { width, left, top, origin: `${originX} ${anchor - top}px` };
  }, [rect, cardHeight]);

  return (
    <motion.div
      ref={cardRef}
      role={label ? 'group' : undefined}
      aria-label={label}
      data-hover-card=""
      data-context-title={itemKey}
      data-context-episode={episodeId}
      onContextMenu={onContextMenu}
      onMouseLeave={onClose}
      {...hoverCard}
      style={{ position: 'fixed', top: layout.top, left: layout.left, width: layout.width, transformOrigin: layout.origin }}
      className="z-40 overflow-hidden rounded-md bg-nf-surface shadow-card"
    >
      <div className={`relative aspect-video w-full overflow-hidden bg-nf-hover ${onMediaClick ? 'cursor-pointer' : ''}`} onClick={onMediaClick}>
        {media}
      </div>
      <div className="space-y-2.5 bg-nf-surface p-[5%] pt-3">
        <div className="flex items-center gap-2">{actions}</div>
        {children}
      </div>
    </motion.div>
  );
}

const ROUND = 'flex h-9 w-9 shrink-0 items-center justify-center rounded-full transition-colors disabled:cursor-not-allowed disabled:opacity-50';

/** A round hover-card button: `primary` is the captioned Play/Download action. */
export function HoverButton({ label, caption, onClick, primary = false, disabled, pressed, className = '', children }: {
  label: string;
  caption?: string;
  onClick: () => void;
  primary?: boolean;
  disabled?: boolean;
  pressed?: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={label}
      aria-label={label}
      aria-pressed={pressed}
      className={primary ? `${ROUND} ${caption ? '!w-auto gap-1.5 px-4 text-sm font-bold' : ''} nf-glass ${className}` : `nf-circle-btn h-9 w-9 disabled:cursor-not-allowed disabled:opacity-50 ${className}`}
    >
      {children}{caption}
    </button>
  );
}

export function MoreInfoButton({ onClick }: { onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} title="More info" aria-label="More info" className="nf-circle-btn ml-auto h-9 w-9">
      <ChevronDown className="h-5 w-5" />
    </button>
  );
}

/** Genres separated by Netflix's small grey dots. */
export function GenreDots({ genres }: { genres: string[] }) {
  if (!genres.length) return null;
  return (
    <div className="flex flex-wrap items-center text-xs text-white">
      {genres.map((g, i) => (
        <span key={g} className="flex items-center">
          {i > 0 && <span className="mx-1.5 text-[8px] text-[#646464]">●</span>}
          {g}
        </span>
      ))}
    </div>
  );
}
