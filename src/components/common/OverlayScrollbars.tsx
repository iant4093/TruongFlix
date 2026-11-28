import { useEffect } from 'react';
import { scrollBehavior } from '../../lib/scroll';
import { pageDirection, pagedScrollTop, scrollTopForDrag, thumbFor, type ScrollMetrics, type Thumb } from '../../lib/scrollbarMath';
import { pageCovered, pageScroller } from './BackToTop';

/**
 * The app's scrollbars, drawn over the content instead of by the web view.
 *
 * index.css hides the native vertical scrollbars, but every container still scrolls natively (wheel,
 * keyboard, touch, scrollIntoView). This draws two bars on top: one for the page, and one that
 * follows whichever inner scroller (a dialog, a settings panel, a menu) was scrolled or is hovered
 * near its right edge. Each is a thin rounded thumb that widens under the pointer, fades out when
 * idle, and is grabbable across a strip wider than it looks.
 *
 * Containers opt out by setting `scrollbar-width` (none to hide the bar, thin for the native one).
 * The bar is a mouse affordance only (aria-hidden): keyboard and assistive tech scroll natively.
 */

/** Width of the grabbable strip along the scroller's right edge. */
const HIT = 18;
/** Gap between the track and the edge, and between the track and the strip's ends. */
const EDGE_GAP = 2;
const END_GAP = 4;
/** Fade out this long after the last scroll, unless the pointer is on the bar. */
const IDLE_MS = 1200;
/** Holding the pointer on the track keeps paging after this delay, every REPEAT_MS. */
const HOLD_MS = 350;
const REPEAT_MS = 60;

/** Overflowing vertically, scrolled by CSS overflow, and not opted out of the overlay bar. */
export function ownsScrollbar(el: Element): el is HTMLElement {
  if (!(el instanceof HTMLElement) || el.scrollHeight - el.clientHeight < 1) return false;
  const style = getComputedStyle(el);
  if (style.overflowY !== 'auto' && style.overflowY !== 'scroll') return false;
  const width = (style as CSSStyleDeclaration & { scrollbarWidth?: string }).scrollbarWidth;
  return !width || width === 'auto';
}

/** The z-index the bar needs to paint over its scroller: that of the outermost stacking ancestor. */
function stackLevel(el: HTMLElement): number {
  let z = 1;
  for (let node: HTMLElement | null = el; node && node !== document.body; node = node.parentElement) {
    const style = getComputedStyle(node);
    if (style.position === 'static' || style.zIndex === 'auto') continue;
    const value = Number.parseInt(style.zIndex, 10);
    if (Number.isFinite(value)) z = value;
  }
  return z;
}

/** Wheel deltas in pixels, whatever unit the device reports. */
function wheelPixels(e: WheelEvent, page: number): number {
  if (e.deltaMode === 1) return e.deltaY * 40;
  if (e.deltaMode === 2) return e.deltaY * page;
  return e.deltaY;
}

type Hold = { pointerId: number; at: number; direction: -1 | 1; target: number; timer: number };
type Drag = { pointerId: number; startY: number; startTop: number };

class Bar {
  readonly wrap = document.createElement('div');
  private readonly track = document.createElement('div');
  private readonly thumbEl = document.createElement('div');
  host: HTMLElement | null = null;
  private visible = false;
  private hover = false;
  private drag: Drag | null = null;
  private hold: Hold | null = null;
  private hideTimer = 0;
  private thumb: Thumb | null = null;
  /** Track position on screen, measured each frame. */
  private trackTop = 0;
  private trackLength = 0;
  private drawn = '';

  constructor(
    private readonly page: boolean,
    private readonly autoHide: boolean,
    private readonly wake: () => void,
  ) {
    this.wrap.className = page ? 'nf-sb nf-sb-page' : 'nf-sb';
    this.wrap.setAttribute('aria-hidden', 'true');
    this.wrap.dataset.navSkip = '';
    this.track.className = 'nf-sb-track';
    this.thumbEl.className = 'nf-sb-thumb';
    this.track.appendChild(this.thumbEl);
    this.wrap.appendChild(this.track);
    if (page) this.host = pageScroller();

    this.wrap.addEventListener('pointerenter', () => this.setHover(true));
    this.wrap.addEventListener('pointerleave', () => this.setHover(false));
    this.wrap.addEventListener('pointerdown', this.onPointerDown);
    this.wrap.addEventListener('pointermove', this.onPointerMove);
    this.wrap.addEventListener('pointerup', this.onPointerEnd);
    this.wrap.addEventListener('pointercancel', this.onPointerEnd);
    this.wrap.addEventListener('lostpointercapture', this.onPointerEnd);
    // Over an inner scroller's bar the wheel would scroll whatever is behind it: send it to the host.
    if (!page) this.wrap.addEventListener('wheel', this.onWheel, { passive: false });
  }

  get busy(): boolean {
    return !!this.drag || !!this.hold;
  }

  /** Follow a different inner scroller (not while the pointer is working this one). */
  attach(el: HTMLElement) {
    if (this.host === el || this.busy) return;
    this.host = el;
    this.drawn = '';
    this.wrap.style.zIndex = String(stackLevel(el));
  }

  show() {
    if (!this.host) return;
    this.visible = true;
    this.paintState();
    this.scheduleHide();
    this.wake();
  }

  private hide() {
    window.clearTimeout(this.hideTimer);
    if (!this.visible && !this.busy) return;
    this.endHold();
    this.drag = null;
    this.visible = false;
    this.hover = false;
    this.paintState();
  }

  private scheduleHide() {
    window.clearTimeout(this.hideTimer);
    if (!this.autoHide) return;
    this.hideTimer = window.setTimeout(() => {
      if (this.hover || this.busy) return;
      this.visible = false;
      this.paintState();
    }, IDLE_MS);
  }

  private setHover(hover: boolean) {
    this.hover = hover;
    this.paintState();
    if (hover) this.show();
    else this.scheduleHide();
  }

  private paintState() {
    const list = this.wrap.classList;
    list.toggle('is-visible', this.visible);
    list.toggle('is-wide', this.visible && (this.hover || this.busy));
    list.toggle('is-dragging', !!this.drag);
  }

  private metrics(scrollTop?: number): ScrollMetrics | null {
    const host = this.host;
    if (!host) return null;
    return { viewport: host.clientHeight, content: host.scrollHeight, scrollTop: scrollTop ?? host.scrollTop, track: this.trackLength };
  }

  /** Whether the bar can show for its host right now. */
  private usable(host: HTMLElement): boolean {
    if (!host.isConnected) return false;
    if (this.page) return !pageCovered() && host.scrollHeight - host.clientHeight >= 1;
    return ownsScrollbar(host) && getComputedStyle(host).pointerEvents !== 'none';
  }

  /** Measure and draw. Returns whether it should be drawn again next frame. */
  update(): boolean {
    const host = this.host;
    if (!host || !this.usable(host)) {
      this.hide();
      if (!this.page) this.host = null;
      return false;
    }
    if (!this.autoHide && !this.visible) {
      this.visible = true;
      this.paintState();
    }
    if (!this.visible && !this.busy) return false;

    let top: number;
    let height: number;
    if (this.page) {
      // Placed by CSS (full height, above the music bar).
      const box = this.wrap.getBoundingClientRect();
      top = box.top;
      height = box.height;
    } else {
      const rect = host.getBoundingClientRect();
      // Dialogs scale in: map the scroller's box through its transform.
      const scale = host.offsetHeight > 0 ? rect.height / host.offsetHeight : 1;
      const right = rect.left + (host.clientLeft + host.clientWidth) * scale;
      const boxTop = rect.top + host.clientTop * scale;
      // Only the part on screen gets a track.
      top = Math.max(0, boxTop);
      height = Math.min(window.innerHeight, boxTop + host.clientHeight * scale) - top;
      const position = `${Math.round(right - HIT)}px,${Math.round(top)}px,${Math.round(height)}px`;
      if (position !== this.wrap.dataset.at) {
        this.wrap.dataset.at = position;
        this.wrap.style.left = `${Math.round(right - HIT)}px`;
        this.wrap.style.top = `${Math.round(top)}px`;
        this.wrap.style.height = `${Math.max(0, Math.round(height))}px`;
      }
    }
    this.trackTop = top + END_GAP;
    this.trackLength = Math.max(0, height - END_GAP * 2);

    const metrics = this.metrics();
    this.thumb = metrics && thumbFor(metrics);
    if (!this.thumb) {
      this.hide();
      return false;
    }
    const drawn = `${this.thumb.size.toFixed(1)}:${this.thumb.offset.toFixed(1)}`;
    if (drawn !== this.drawn) {
      this.drawn = drawn;
      this.thumbEl.style.height = `${this.thumb.size}px`;
      this.thumbEl.style.transform = `translateY(${this.thumb.offset}px)`;
    }
    return true;
  }

  private onPointerDown = (e: PointerEvent) => {
    const host = this.host;
    if (e.button !== 0 || !host || !this.visible) return;
    this.update();
    const thumb = this.thumb;
    if (!thumb) return;
    e.preventDefault();
    e.stopPropagation();
    this.wrap.setPointerCapture?.(e.pointerId);
    const at = e.clientY - this.trackTop;
    const direction = pageDirection(at, thumb);
    if (direction === 0) {
      // Anywhere across the strip at the thumb's height grabs it.
      this.drag = { pointerId: e.pointerId, startY: e.clientY, startTop: host.scrollTop };
    } else {
      const metrics = this.metrics()!;
      const target = pagedScrollTop(host.scrollTop, direction, metrics);
      host.scrollTo({ top: target, behavior: scrollBehavior() });
      this.hold = { pointerId: e.pointerId, at, direction, target, timer: window.setTimeout(this.repeatPage, HOLD_MS) };
    }
    this.paintState();
    this.show();
  };

  private onPointerMove = (e: PointerEvent) => {
    const host = this.host;
    if (this.hold && e.pointerId === this.hold.pointerId) this.hold.at = e.clientY - this.trackTop;
    if (!this.drag || e.pointerId !== this.drag.pointerId || !host) return;
    const metrics = this.metrics();
    if (!metrics) return;
    const top = scrollTopForDrag(this.drag.startTop, e.clientY - this.drag.startY, metrics);
    host.scrollTo({ top, behavior: 'instant' });
    this.wake();
  };

  private onPointerEnd = (e: PointerEvent) => {
    if (this.drag && e.pointerId === this.drag.pointerId) this.drag = null;
    if (this.hold && e.pointerId === this.hold.pointerId) this.endHold();
    if (this.wrap.hasPointerCapture?.(e.pointerId)) this.wrap.releasePointerCapture(e.pointerId);
    this.paintState();
    this.scheduleHide();
  };

  /** Keep paging toward a held pointer until the thumb reaches it. */
  private repeatPage = () => {
    const hold = this.hold;
    const host = this.host;
    if (!hold || !host) return;
    const metrics = this.metrics(hold.target);
    const thumb = metrics && thumbFor(metrics);
    if (!metrics || !thumb || pageDirection(hold.at, thumb) !== hold.direction) return;
    hold.target = pagedScrollTop(hold.target, hold.direction, metrics);
    host.scrollTo({ top: hold.target, behavior: 'instant' });
    hold.timer = window.setTimeout(this.repeatPage, REPEAT_MS);
  };

  private endHold() {
    if (this.hold) window.clearTimeout(this.hold.timer);
    this.hold = null;
  }

  private onWheel = (e: WheelEvent) => {
    const host = this.host;
    if (!host || e.ctrlKey) return;
    e.preventDefault();
    host.scrollBy({ top: wheelPixels(e, host.clientHeight), behavior: 'instant' });
  };

  dispose() {
    window.clearTimeout(this.hideTimer);
    this.endHold();
    this.wrap.remove();
  }
}

/**
 * Mounts the page's and the inner scrollers' overlay bars. With `autoHide` off they stay visible
 * whenever their scroller can scroll.
 */
export default function OverlayScrollbars({ autoHide = true }: { autoHide?: boolean }) {
  useEffect(() => {
    let frame = 0;
    const tick = () => {
      frame = 0;
      const pageLive = page.update();
      const innerLive = inner.update();
      if (pageLive || innerLive) frame = requestAnimationFrame(tick);
    };
    const wake = () => {
      if (!frame) frame = requestAnimationFrame(tick);
    };
    const page = new Bar(true, autoHide, wake);
    const inner = new Bar(false, autoHide, wake);
    document.body.append(page.wrap, inner.wrap);

    const onScroll = (e: Event) => {
      const target = e.target;
      if (target === document || target === document.documentElement || target === document.body) {
        page.host = pageScroller();
        page.show();
      } else if (target instanceof HTMLElement && ownsScrollbar(target)) {
        inner.attach(target);
        if (inner.host === target) inner.show();
      }
    };

    // Coming up to a scroller's right edge brings its bar back.
    let probe = 0;
    let pointer = { x: 0, y: 0 };
    const findEdge = () => {
      probe = 0;
      if (page.busy || inner.busy) return;
      const { x, y } = pointer;
      const hit = document.elementFromPoint?.(x, y);
      if (!hit || page.wrap.contains(hit) || inner.wrap.contains(hit)) return;
      for (let el: Element | null = hit; el && el !== document.body && el !== document.documentElement; el = el.parentElement) {
        if (el.scrollHeight - el.clientHeight < 1) continue;
        const rect = el.getBoundingClientRect();
        if (x <= rect.right && x > rect.right - HIT - EDGE_GAP && ownsScrollbar(el)) {
          inner.attach(el);
          if (inner.host === el) inner.show();
          return;
        }
      }
      if (x > document.documentElement.clientWidth - HIT - EDGE_GAP) page.show();
    };
    const onPointerMove = (e: PointerEvent) => {
      if (e.pointerType === 'touch') return;
      pointer = { x: e.clientX, y: e.clientY };
      if (!probe) probe = requestAnimationFrame(findEdge);
    };

    document.addEventListener('scroll', onScroll, { capture: true, passive: true });
    window.addEventListener('pointermove', onPointerMove, { passive: true });
    window.addEventListener('resize', wake);
    wake();
    return () => {
      document.removeEventListener('scroll', onScroll, { capture: true });
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('resize', wake);
      cancelAnimationFrame(frame);
      cancelAnimationFrame(probe);
      page.dispose();
      inner.dispose();
    };
  }, [autoHide]);

  return null;
}
