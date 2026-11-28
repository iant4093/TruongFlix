/**
 * Geometry for the overlay scrollbar (src/components/common/OverlayScrollbars.tsx): how long the
 * thumb is, where it sits, and how pointer moves on the bar turn into scroll positions.
 * Lengths are CSS pixels along the track.
 */

/** Shortest thumb, so very long pages still have something to grab. */
export const MIN_THUMB = 40;

export interface ScrollMetrics {
  /** Visible height of the scroller (clientHeight). */
  viewport: number;
  /** Full scrollable height (scrollHeight). */
  content: number;
  /** Current scroll position (scrollTop). */
  scrollTop: number;
  /** Length of the track the thumb moves along. */
  track: number;
}

export interface Thumb {
  /** Thumb length. */
  size: number;
  /** Distance from the top of the track to the top of the thumb. */
  offset: number;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** How far the scroller can scroll. */
export function scrollRange(m: Pick<ScrollMetrics, 'viewport' | 'content'>): number {
  return Math.max(0, m.content - m.viewport);
}

/** The thumb for these metrics, or null when there's nothing to scroll (or no room for a track). */
export function thumbFor(m: ScrollMetrics, minThumb = MIN_THUMB): Thumb | null {
  const range = scrollRange(m);
  // Sub-pixel overflow from rounding isn't worth a scrollbar.
  if (range < 1 || m.viewport <= 0 || m.track <= 0) return null;
  const size = Math.min(m.track, Math.max(Math.min(minThumb, m.track), (m.track * m.viewport) / m.content));
  const travel = m.track - size;
  const offset = travel * clamp(m.scrollTop / range, 0, 1);
  return { size, offset };
}

/** The scroll position for a drag that moved the pointer `delta` px from where it grabbed the thumb. */
export function scrollTopForDrag(startScrollTop: number, delta: number, m: Omit<ScrollMetrics, 'scrollTop'>, minThumb = MIN_THUMB): number {
  const range = scrollRange(m);
  const thumb = thumbFor({ ...m, scrollTop: 0 }, minThumb);
  if (!thumb) return 0;
  const travel = m.track - thumb.size;
  if (travel <= 0) return clamp(startScrollTop, 0, range);
  return clamp(startScrollTop + (delta * range) / travel, 0, range);
}

/** One page for a click on the track: most of a screen, keeping a little of the old view in sight. */
export function pageStep(viewport: number): number {
  return Math.max(1, Math.round(Math.max(viewport * 0.875, viewport - 80)));
}

/**
 * Which way a press on the track at `at` (px from the top of the track) pages: -1 up, 1 down,
 * 0 when the thumb is already under it.
 */
export function pageDirection(at: number, thumb: Thumb): -1 | 0 | 1 {
  if (at < thumb.offset) return -1;
  if (at > thumb.offset + thumb.size) return 1;
  return 0;
}

/** The scroll position one page from `scrollTop` in `direction`, kept inside the range. */
export function pagedScrollTop(scrollTop: number, direction: -1 | 0 | 1, m: Pick<ScrollMetrics, 'viewport' | 'content'>): number {
  return clamp(scrollTop + direction * pageStep(m.viewport), 0, scrollRange(m));
}
