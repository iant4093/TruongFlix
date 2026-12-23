import { useCallback, useEffect, useRef, useState } from 'react';
import { useSuggestionVisibility } from './useSuggestionVisibility';

/** Keep the same five backdrops across clients. Offline libraries can still
 * offer titles without artwork, and older servers can feature their top pick. */
export function featuredTitles<T extends { backdrop?: string | null }>(titles: T[], fallback: 'none' | 'first' | 'all') {
  const picks: T[] = [];
  for (const title of titles) {
    if (title.backdrop) picks.push(title);
    if (picks.length === 5) break;
  }
  return picks.length || fallback === 'none' ? picks : titles.slice(0, fallback === 'first' ? 1 : 5);
}

export function useFeaturedTitles<T>(slides: T[], id: (slide: T) => number, reducedMotion: boolean | null) {
  const root = useRef<HTMLElement>(null);
  const [index, setIndex] = useState(0);
  const [rotation, onRotate] = useState<boolean | null>(null);
  const count = slides.length;
  const position = count ? index % count : 0;
  const slide = slides[position];
  const move = useCallback((step: number) => {
    if (count) setIndex(i => (i + step + count) % count);
  }, [count]);
  useSuggestionVisibility(root, slide ? id(slide) : 0);
  return { root, slide, controls: { count, position, move, rotating: rotation ?? !reducedMotion, onRotate } };
}

/** Evaluate focus and viewport at the instant a slide would change. A render
 * caused by unrelated status updates must not reset the artwork timer. */
export function useFeaturedRotation(move: (step: number) => void, active: boolean, canAdvance: () => boolean, delay = 12_000) {
  const check = useRef(canAdvance);
  check.current = canAdvance;
  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => {
      if (!document.hidden && check.current()) move(1);
    }, delay);
    return () => window.clearInterval(timer);
  }, [active, move, delay]);
}
