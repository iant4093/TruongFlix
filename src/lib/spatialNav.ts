/**
 * Spatial navigation for TV mode: arrow keys / D-pad move focus to the nearest focusable element
 * in that direction, confined to the top dialog layer. Rows (`data-nav-row`) keep horizontal moves
 * inside the row and page it at the edges. Vertical moves preserve the current column.
 *
 * Markup hooks:
 * - `data-nav-row`      a carousel/row; receives a cancelable `spatialnav:edge` event at its ends.
 * - `data-nav-column` prefer the next row of controls in this column before leaving it vertically.
 * - `data-nav-fixed`    fixed chrome (the navbar); measured in viewport space, never scrolled to.
 * - `data-nav-hero`     top-of-page preview; reveal the artwork together with its controls.
 * - `data-nav-skip`     never a target (toasts, hidden chevrons).
 * - `data-nav-autofocus` preferred first target when nothing is focused in a scope.
 * - `data-hover-card`   an expanded hover card; only reachable from the card under it.
 */

import { scrollBehavior } from './scroll';

export type Direction = 'up' | 'down' | 'left' | 'right';

export interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export const EDGE_EVENT = 'spatialnav:edge';
export type EdgeEventDetail = { direction: Direction; from: HTMLElement };

const horizontal = (dir: Direction) => dir === 'left' || dir === 'right';
const cx = (b: Box) => (b.left + b.right) / 2;
const cy = (b: Box) => (b.top + b.bottom) / 2;

/** Is `to` past `from` in `dir`? (Centre beyond, and its near edge not behind ours.) */
export function isInDirection(from: Box, to: Box, dir: Direction): boolean {
  switch (dir) {
    case 'right': return cx(to) > cx(from) + 0.5 && to.left > from.left + 0.5;
    case 'left': return cx(to) < cx(from) - 0.5 && to.right < from.right - 0.5;
    case 'down': return cy(to) > cy(from) + 0.5 && to.top > from.top + 0.5;
    case 'up': return cy(to) < cy(from) - 0.5 && to.bottom < from.bottom - 0.5;
  }
}

function gap(a0: number, a1: number, b0: number, b1: number) {
  return Math.max(0, b0 - a1, a0 - b1);
}

/**
 * Lower is better. The distance along the direction counts once; being out of line on the
 * other axis counts heavily, so the next card in the same row (or the card right below) wins.
 * `anchor` is a remembered column (x) or line (y) used instead of the origin's own range.
 */
export function score(from: Box, to: Box, dir: Direction, anchor?: number): number {
  const primary = dir === 'right' ? to.left - from.right
    : dir === 'left' ? from.left - to.right
      : dir === 'down' ? to.top - from.bottom
        : from.top - to.bottom;
  const along = Math.max(0, primary);
  let ortho: number;
  let offset: number;
  if (horizontal(dir)) {
    ortho = anchor != null ? gap(anchor, anchor, to.top, to.bottom) : gap(from.top, from.bottom, to.top, to.bottom);
    offset = Math.abs((anchor ?? cy(from)) - cy(to));
  } else {
    ortho = anchor != null ? gap(anchor, anchor, to.left, to.right) : gap(from.left, from.right, to.left, to.right);
    offset = Math.abs((anchor ?? cx(from)) - cx(to));
  }
  return along + ortho * 3 + offset * 0.05;
}

function primaryGap(from: Box, to: Box, dir: Direction) {
  return Math.max(0, dir === 'right' ? to.left - from.right : dir === 'left' ? from.left - to.right : dir === 'down' ? to.top - from.bottom : from.top - to.bottom);
}

/** Within a 45° cone of the direction (edge to edge), so Right never jumps far up or down. */
export function inCone(from: Box, to: Box, dir: Direction) {
  const ortho = horizontal(dir) ? gap(from.top, from.bottom, to.top, to.bottom) : gap(from.left, from.right, to.left, to.right);
  return ortho <= primaryGap(from, to, dir);
}

export function pickNearest<T>(from: Box, candidates: { item: T; box: Box }[], dir: Direction, anchor?: number, nearestLine = false): T | null {
  let ahead = candidates.filter((c) => isInDirection(from, c.box, dir));
  // Sideways moves stay within the cone; up/down prefer it but may reach further (e.g. navbar → content).
  if (horizontal(dir) || !nearestLine) {
    const coned = ahead.filter((c) => inCone(from, c.box, dir));
    if (horizontal(dir) || coned.length) ahead = coned;
  }
  if (nearestLine && !horizontal(dir) && ahead.length) {
    // Between rows, up/down always lands on the next row first, even a short one, then the closest column.
    const nearest = ahead.reduce((a, b) => (primaryGap(from, b.box, dir) < primaryGap(from, a.box, dir) ? b : a));
    const band = primaryGap(from, nearest.box, dir) + Math.max(16, (nearest.box.bottom - nearest.box.top) * 0.5);
    ahead = ahead.filter((c) => primaryGap(from, c.box, dir) <= band);
  }
  let best: T | null = null;
  let bestScore = Infinity;
  for (const c of ahead) {
    const s = score(from, c.box, dir, anchor);
    if (s < bestScore) {
      bestScore = s;
      best = c.item;
    }
  }
  return best;
}

// ---------------------------------------------------------------------------
// DOM
// ---------------------------------------------------------------------------

const FOCUSABLE = [
  'a[href]', 'button', 'input:not([type="hidden"])', 'select', 'textarea', 'summary',
  '[tabindex]', '[contenteditable="true"]',
].join(',');

export interface NavHooks {
  /** Root of the top-most dialog layer, or null for the page. */
  scope: () => HTMLElement | null;
  /** Close any open hover card (focus moved away from its card). */
  closeHover: () => void;
}

let hooks: NavHooks = { scope: () => null, closeHover: () => {} };

export function configureSpatialNav(next: Partial<NavHooks>) {
  hooks = { ...hooks, ...next };
}

let column: { x: number; origin: HTMLElement } | null = null;
let hoverOrigin: HTMLElement | null = null;
let miniOrigin: HTMLElement | null = null;
let miniControl: HTMLElement | null = null;

/** Forget the current column and hover origin (tests). */
export function resetSpatialNav() {
  column = null;
  hoverOrigin = null;
  miniOrigin = miniControl = null;
  lastContent = null;
}

export function scopeRoot(): HTMLElement {
  return hooks.scope() ?? document.body;
}

/** X / Square belongs to the focused card, even inside a title dialog. */
export function focusedSecondary(root: HTMLElement) {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement) || !root.contains(active)) return null;
  if (active.matches('[data-tv-secondary]')) return active;
  const card = active.closest<HTMLElement>('[data-context-title], [data-nav-tile], [data-nav-hero]');
  return card && root.contains(card) ? card.querySelector<HTMLElement>('[data-tv-secondary]') : null;
}

export function isNavigable(el: HTMLElement): boolean {
  if (!el.isConnected) return false;
  // A collapsed disclosure can retain its children's old boxes after closing.
  if (el.closest('details:not([open]) > :not(summary)')) return false;
  if (el.tabIndex < 0 && !el.matches('a[href], button, input, select, textarea, summary')) return false;
  if (el.getAttribute('tabindex') === '-1') return false;
  if ((el as HTMLButtonElement).disabled || el.matches(':disabled')) return false;
  if (el.closest('[inert], [hidden], [aria-hidden="true"], [data-nav-skip]')) return false;
  const rect = el.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return false;
  const style = getComputedStyle(el);
  if (style.visibility === 'hidden' || style.visibility === 'collapse' || style.pointerEvents === 'none') return false;
  return true;
}

/** Page-space box: content scrolls with the page, fixed chrome (and dialog contents) stay put. */
export function boxOf(el: Element, pageScope = scopeRoot() === document.body): Box {
  const r = el.getBoundingClientRect();
  // A fixed bottom player belongs after the last row. Its screen position
  // otherwise intercepts Down midway through a long channel list.
  const shift = pageScope && el.closest('[data-browser-bar], [data-music-bar]')
    ? Math.max(0, document.documentElement.scrollHeight - window.innerHeight)
    : pageScope && !el.closest('[data-nav-fixed], [data-hover-card]') ? window.scrollY : 0;
  return { left: r.left, right: r.right, top: r.top + shift, bottom: r.bottom + shift };
}

export function navigableIn(root: ParentNode): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(isNavigable);
}

/** Shoulder buttons cycle sections. Inputs such as Settings search remain
 * accessible with the D-pad without becoming a stop between categories. */
export function cycleSection(group: HTMLElement, step: 1 | -1) {
  const tabs = navigableIn(group).filter(el => el.matches('button, a[href], [role="tab"]'));
  if (!tabs.length) return;
  const current = tabs.findIndex(el => el.matches('[aria-current="page"], [aria-current="true"], [aria-selected="true"], [aria-pressed="true"]'));
  const index = current < 0 ? (step > 0 ? 0 : tabs.length - 1) : (current + step + tabs.length) % tabs.length;
  const next = tabs[index];
  next.focus({ preventScroll: true });
  ensureVisible(next);
  next.click();
}

function inViewport(el: Element) {
  const r = el.getBoundingClientRect();
  return r.bottom > 0 && r.top < window.innerHeight && r.right > 0 && r.left < window.innerWidth;
}

/** Where focus should land when nothing in the scope is focused yet. */
export function initialTarget(root = scopeRoot(), remembered?: HTMLElement | null): HTMLElement | null {
  if (remembered && root.contains(remembered) && isNavigable(remembered)) return remembered;
  const all = navigableIn(root).filter((el) => !el.closest('[data-hover-card]'));
  const preferred = all.find((el) => el.matches('[data-nav-autofocus]') && !el.closest('[data-music-bar]') && inViewport(el));
  if (preferred) return preferred;
  if (root instanceof HTMLElement && root.hasAttribute('data-now-playing')) {
    const play = all.find(el => el.hasAttribute('data-nav-autofocus'));
    if (play) return play;
  }
  const visible = all.filter((el) => inViewport(el) && !el.closest('[data-nav-fixed]'));
  // Land on content rather than a dialog's close button (Back closes it anyway).
  const content = visible.filter((el) => !/^(close( menu)?|cancel)$/i.test(el.getAttribute('aria-label') ?? ''));
  const pool = content.length ? content : visible.length ? visible : all;
  return pool.slice().sort((a, b) => {
    const ra = a.getBoundingClientRect();
    const rb = b.getBoundingClientRect();
    return Math.round(ra.top - rb.top) || ra.left - rb.left;
  })[0] ?? null;
}

function openHoverCardOver(el: HTMLElement): HTMLElement | null {
  const card = document.querySelector<HTMLElement>('[data-hover-card]');
  if (!card) return null;
  const a = el.getBoundingClientRect();
  const b = card.getBoundingClientRect();
  const overlaps = a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
  return overlaps ? card : null;
}

function rowOf(el: Element | null) {
  return el?.closest<HTMLElement>('[data-nav-row]') ?? null;
}

export type MoveResult = { moved: true; target: HTMLElement } | { moved: false; paged?: boolean };

function focusTarget(target: HTMLElement) {
  target.focus({ preventScroll: true });
  ensureVisible(target);
}

/** The mini player is a fixed toolbar, independent of the page's scroll position.
 * Up from the top navigation is a shortcut. Down at the end of the page also
 * enters the bar. Up from its buttons goes back to the exact starting point. */
function miniMove(bar: HTMLElement, from: HTMLElement, dir: Direction): MoveResult {
  const controls = navigableIn(bar);
  const seek = controls.find(el => el.matches('[role="slider"]'));
  const volume = controls.find(el => el.matches('input[type="range"]'));
  const buttons: HTMLElement[] = controls.filter(el => el.matches('button'));
  let target: HTMLElement | undefined;
  if (!bar.contains(from)) {
    miniOrigin = from;
    target = buttons.find(el => el.hasAttribute('data-music-open')) ?? buttons[0];
  } else if (from === seek || from === volume) {
    if (dir === 'down' && from === volume) target = seek;
    if (dir === 'up') target = miniControl && buttons.includes(miniControl) ? miniControl : buttons[0];
  } else if (horizontal(dir)) {
    target = buttons[buttons.indexOf(from) + (dir === 'right' ? 1 : -1)];
  } else if (dir === 'down') {
    miniControl = from;
    target = from.hasAttribute('data-mini-mute') ? volume : seek;
    target ??= document.querySelector<HTMLElement>('[data-browser-bar] button') ?? undefined;
  } else {
    target = miniOrigin && isNavigable(miniOrigin) ? miniOrigin :
      navigableIn(document.body).find(el => !el.closest('[data-music-bar]') && inViewport(el));
  }
  if (!target) return { moved: false };
  column = null;
  hooks.closeHover();
  focusTarget(target);
  return { moved: true, target };
}

/**
 * Move focus from `from` (default: the active element) in `dir`. Returns what happened so the
 * caller can decide whether to swallow the key.
 */
export function moveFocus(dir: Direction, from: HTMLElement | null = document.activeElement as HTMLElement | null, leavingHover = false): MoveResult {
  const root = scopeRoot();
  const pageScope = root === document.body;

  if (!from || from === document.body || from === root || !root.contains(from) || !isNavigable(from)) {
    const first = initialTarget(root);
    if (!first) return { moved: false };
    focusTarget(first);
    return { moved: true, target: first };
  }
  const mini = pageScope ? document.querySelector<HTMLElement>('[data-music-bar]') : null;
  const fixed = from.closest('[data-nav-fixed]');
  const topRow = mini && fixed && dir === 'up' && ![...document.querySelectorAll<HTMLElement>('[data-nav-fixed]')]
    .some(nav => navigableIn(nav).some(el => el.getBoundingClientRect().bottom <= from.getBoundingClientRect().top + 1));
  if (mini && dir === 'up' && from.closest('[data-browser-bar]')) {
    const button = mini.querySelector<HTMLElement>('[data-music-open]');
    if (button && isNavigable(button)) {
      focusTarget(button);
      return { moved: true, target: button };
    }
  }
  if (mini && (mini.contains(from) || topRow)) {
    return miniMove(mini, from, dir);
  }

  // Inside an expanded hover card: its buttons are a little horizontal toolbar.
  const hoverCard = from.closest<HTMLElement>('[data-hover-card]');
  if (hoverCard) {
    if (horizontal(dir)) {
      const target = pickNearest(boxOf(from, pageScope), navigableIn(hoverCard).map((item) => ({ item, box: boxOf(item, pageScope) })), dir);
      if (!target) return { moved: false };
      focusTarget(target);
      return { moved: true, target };
    }
    const origin = hoverOrigin && hoverOrigin.isConnected ? hoverOrigin : null;
    if (dir === 'up' && origin) {
      focusTarget(origin);
      return { moved: true, target: origin };
    }
    if (dir === 'down' && origin) {
      hooks.closeHover();
      return moveFocus('down', origin, true);
    }
    return { moved: false };
  }

  // A card with its hover card open: Down steps into the card's buttons.
  if (dir === 'down' && !leavingHover) {
    const card = openHoverCardOver(from);
    const first = card ? navigableIn(card)[0] : null;
    if (first) {
      hoverOrigin = from;
      first.focus({ preventScroll: true });
      return { moved: true, target: first };
    }
  }

  // The music sheet resizes and slides its panels. Follow the control rows
  // in layout order, even while their animated bounding boxes overlap.
  const sheet = from.closest<HTMLElement>('[data-now-playing]');
  if (sheet && root === sheet) {
    const band = from.closest<HTMLElement>('[data-music-row]');
    const side = sheet.querySelector<HTMLElement>('[data-music-side]');
    const link = (target?: HTMLElement | null): MoveResult => {
      if (!target) return { moved: false };
      column = null;
      focusTarget(target);
      return { moved: true, target };
    };
    if (band) {
      const items = navigableIn(band);
      const other = side && (dir === 'right' || (dir === 'down' && band.dataset.musicRow === 'panels'))
        ? side.querySelector<HTMLElement>('[data-lyrics] [aria-current="true"]') ?? navigableIn(side)[0] : null;
      if (horizontal(dir)) return link(items[items.indexOf(from) + (dir === 'right' ? 1 : -1)] ?? other);
      const bands = [...sheet.querySelectorAll<HTMLElement>('[data-music-row]')].filter(b => navigableIn(b).length);
      const next = bands[bands.indexOf(band) + (dir === 'down' ? 1 : -1)];
      if (!next) return link(other);
      const targets = navigableIn(next);
      if (next.dataset.musicRow === 'transport') return link(targets.find(t => t.hasAttribute('data-nav-autofocus')) ?? targets[0]);
      if (next.dataset.musicRow === 'info') return link(targets[0]);
      const x = cx(boxOf(from));
      return link(targets.sort((a, b) => Math.abs(cx(boxOf(a)) - x) - Math.abs(cx(boxOf(b)) - x))[0]);
    }
    if (side?.contains(from)) {
      const targets = navigableIn(side).filter(el => el !== from &&
        (horizontal(dir) || !el.closest('[data-nav-tile]') || el.hasAttribute('data-nav-primary')));
      const choice = pickNearest(boxOf(from), targets.map(item => ({ item, box: boxOf(item) })), dir, undefined, !horizontal(dir));
      if (choice) return link(choice);
      return link(dir === 'left' || dir === 'up' ? sheet.querySelector<HTMLElement>('[data-music-row="panels"] [aria-pressed="true"]') : null);
    }
  }

  const fromBox = boxOf(from, pageScope);
  const row = rowOf(from);
  let pool = navigableIn(row && horizontal(dir) && root.contains(row) ? row : root).filter((el) => el !== from && !el.closest('[data-hover-card]'));
  if (mini) pool = pool.filter(el => !mini.contains(el));

  const tile = from.closest<HTMLElement>('[data-nav-tile]');
  const grid = from.closest<HTMLElement>('[data-nav-grid]');
  if (tile && horizontal(dir)) {
    // Never move diagonally into a neighbouring row to reach a little
    // secondary icon. Traverse actions in reading order, then the next tile.
    const line = grid ? [...grid.querySelectorAll<HTMLElement>('[data-nav-tile]')].filter(t =>
      Math.abs(t.getBoundingClientRect().top - tile.getBoundingClientRect().top) < 3) : [tile];
    const actions = line.flatMap(navigableIn);
    const target = actions[actions.indexOf(from) + (dir === 'right' ? 1 : -1)];
    if (target) {
      column = null;
      focusTarget(target);
      return { moved: true, target };
    }
    if (grid) return { moved: false };
  }
  if (!horizontal(dir)) pool = pool.filter(el => {
    const parent = el.closest('[data-nav-tile]');
    return !parent || (parent !== tile && el.hasAttribute('data-nav-primary'));
  });

  if (row && horizontal(dir)) {
    const inRow = pool.filter((el) => row.contains(el));
    const target = pickNearest(fromBox, inRow.map((item) => ({ item, box: boxOf(item, pageScope) })), dir);
    if (target) {
      column = null;
      hooks.closeHover();
      focusTarget(target);
      return { moved: true, target };
    }
    const edge = new CustomEvent<EdgeEventDetail>(EDGE_EVENT, { cancelable: true, detail: { direction: dir, from } });
    row.dispatchEvent(edge);
    if (edge.defaultPrevented) hooks.closeHover();
    return { moved: false, paged: edge.defaultPrevented };
  }

  // Leaving fixed chrome downwards: go back to where you were on the page if it's still in view.
  if (dir === 'down' && pageScope && from.closest('[data-nav-fixed]')) {
    // Narrow web layouts stack main navigation above the media tabs.
    for (const tabs of document.querySelectorAll<HTMLElement>('[data-nav-fixed] [data-nav-tabs], [data-media-tabs]')) {
      if (tabs.contains(from) || tabs.getBoundingClientRect().top <= fromBox.top + 10) continue;
      const items = navigableIn(tabs);
      const target = items.find(el => el.matches('[aria-current="page"],[aria-pressed="true"],[aria-selected="true"]')) ?? items[0];
      if (target) { focusTarget(target); return { moved: true, target }; }
    }
    const below = pool.filter(el => el.closest('[data-nav-fixed]') && el.getBoundingClientRect().top >= fromBox.bottom - 1);
    const nextLine = pickNearest(fromBox, below.map(item => ({ item, box: boxOf(item, pageScope) })), dir);
    if (nextLine) { focusTarget(nextLine); return { moved: true, target: nextLine }; }
    // At the top, always go through the preview, even if a stale shelf
    // selection still peeks into view or the actions are below a short screen.
    const hero = window.scrollY === 0 ? pool.find(el => el.matches('[data-nav-hero] [data-nav-autofocus]')) : null;
    const back = lastContent && isNavigable(lastContent) && (hero
      ? lastContent.closest('[data-nav-hero]')
      : inViewport(lastContent));
    const visible = pool.filter(el => !el.closest('[data-nav-fixed]') && inViewport(el));
    const target = back ? lastContent : hero ?? visible.find(el => el.matches('[data-nav-autofocus]'))
      ?? visible.find(el => el.matches('[data-browse-tab][aria-pressed="true"]'));
    if (target) {
      hooks.closeHover();
      focusTarget(target);
      return { moved: true, target };
    }
    if (visible.length) pool = visible.concat(pool.filter((el) => el.closest('[data-nav-fixed]')));
  }

  // Cards hidden beyond a horizontal viewport are reachable by moving
  // sideways, but should never steal Down from a visible card.
  if (!horizontal(dir)) pool = pool.filter(el => {
    const rect = el.getBoundingClientRect();
    if (rect.right <= 0 || rect.left >= window.innerWidth) return false;
    const rail = el.closest('[data-track], .overflow-x-auto');
    if (!rail) return true;
    const bounds = rail.getBoundingClientRect();
    return !bounds.width || (rect.right > bounds.left && rect.left < bounds.right);
  });
  const anchor = !horizontal(dir) && column && column.origin === from ? column.x : undefined;
  let candidates = pool.map((item) => ({ item, box: boxOf(item, pageScope) }));
  const origin = tile && !horizontal(dir) ? boxOf(tile, pageScope) : fromBox;
  if (pageScope && !fixed) {
    // A distant tab aligned with the cursor must not win over the previous
    // content row just because that row has fewer items.
    const content = candidates.filter(c => !c.item.closest('[data-nav-fixed]'));
    if (dir !== 'up' || content.some(c => isInDirection(origin, c.box, dir))) candidates = content;
  }
  // Short labels and right-aligned controls can put the next row outside the directional cone.
  const panel = horizontal(dir) ? null : from.closest('[data-nav-column]');
  const nextRow = panel && pickNearest(origin, candidates.filter(c => panel.contains(c.item)), dir, anchor, true);
  let target = nextRow ?? pickNearest(origin, candidates, dir, anchor, !!row || !!grid || !!tile || !!from.closest('[data-music-library]'));
  if (mini && dir === 'down' && (!target || target.closest('[data-browser-bar]')) && !from.closest('[data-browser-bar]'))
    return miniMove(mini, from, dir);
  // Native selects and number inputs use Up/Down for their values. A lone
  // selector in a column still needs a route out to the controls above/below.
  if (!target && horizontal(dir) && from.matches('select, input[type="number"]')) {
    return moveFocus(dir === 'left' ? 'up' : 'down', from);
  }
  if (!target) return { moved: false };

  // Retain the intended column even when crossing a shorter row.
  const x = anchor ?? cx(origin);

  // Entering a tab list (navbar, settings sidebar) lands on the current tab.
  const tabs = target.closest<HTMLElement>('[data-nav-tabs], [data-media-tabs]');
  if (tabs && !tabs.contains(from)) {
    const current = tabs.querySelector<HTMLElement>('[aria-current="page"], [aria-current="true"], [aria-selected="true"], [data-browse-tab][aria-pressed="true"]');
    if (current && isNavigable(current)) target = current;
  }

  // Even on a short screen where the preview controls don't fit at scrollY=0,
  // going up to the header should always reveal the top of the preview.
  if (pageScope && dir === 'up' && from.closest('[data-nav-hero]') && target.closest('[data-nav-fixed]') && window.scrollY)
    window.scrollTo({ top: 0, behavior: 'instant' });

  column = horizontal(dir) ? null : { x, origin: target };
  hooks.closeHover();
  focusTarget(target);
  return { moved: true, target };
}

let lastContent: HTMLElement | null = null;

/** Track the last focused element outside fixed chrome, for coming back down from the navbar. */
export function noteFocus(el: HTMLElement) {
  if (!el.closest('[data-nav-fixed], [data-hover-card], [data-music-bar], [role="dialog"], dialog') && el !== document.body) lastContent = el;
}

const SCROLL_MARGIN = 48;
const NAV_INSET = 68;

function scrollable(el: HTMLElement) {
  const { overflowY } = getComputedStyle(el);
  return (overflowY === 'auto' || overflowY === 'scroll') && el.scrollHeight > el.clientHeight + 1;
}

/** Scroll just enough (vertically) to show `el`, below the fixed navbar on the page. */
export function ensureVisible(el: HTMLElement) {
  if (el.closest('[data-hover-card], [data-music-bar], [data-browser-bar]')) return;
  el = el.closest<HTMLElement>('[data-nav-tile]') ?? el;
  // A held D-pad can outrun a smooth scroll, repeatedly cancelling it before
  // the new target ever appears. Reveal the focused control in the same frame.
  const behavior = document.documentElement.classList.contains('tv-focus') ? 'instant' : scrollBehavior();
  let { top, bottom } = el.getBoundingClientRect();
  for (let parent = el.parentElement; parent && parent !== document.body && parent !== document.documentElement; parent = parent.parentElement) {
    if (parent.scrollWidth > parent.clientWidth && /auto|scroll/.test(getComputedStyle(parent).overflowX)) {
      const bounds = parent.getBoundingClientRect();
      const item = el.getBoundingClientRect();
      const dx = item.left < bounds.left ? item.left - bounds.left - 12 : item.right > bounds.right ? item.right - bounds.right + 12 : 0;
      if (dx) parent.scrollTo({ left: parent.scrollLeft + dx, behavior });
    }
    if (!scrollable(parent)) continue;
    const box = parent.getBoundingClientRect();
    const margin = Math.min(SCROLL_MARGIN, box.height / 6);
    const delta = top < box.top + margin ? top - box.top - margin
      : bottom > box.bottom - margin ? Math.min(bottom - box.bottom + margin, top - box.top - margin) : 0;
    const previous = parent.scrollTop;
    const destination = Math.max(0, Math.min(previous + delta, parent.scrollHeight - parent.clientHeight));
    if (destination === previous) continue;
    parent.scrollTo({ top: destination, behavior });
    // Outer scrollers need the target's eventual position while the inner one animates.
    top -= destination - previous;
    bottom -= destination - previous;
  }
  if (scopeRoot() !== document.body || el.closest('[data-nav-fixed]')) return;
  // Keep a row's title in view along with its cards.
  const row = rowOf(el);
  if (row && row.getBoundingClientRect().height < window.innerHeight - NAV_INSET - SCROLL_MARGIN * 2)
    top = Math.min(top, row.getBoundingClientRect().top);
  let delta = 0;
  const inset = Math.max(NAV_INSET, ...[...document.querySelectorAll('[data-nav-fixed]')].map(n => n.getBoundingClientRect().bottom));
  const bars = document.querySelectorAll('[data-music-bar], [data-browser-bar]');
  const bottomEdge = Math.min(window.innerHeight, ...[...bars].map(b => b.getBoundingClientRect()).filter(r => r.height).map(r => r.top));
  // A visible More Info button can still be hundreds of pixels below the
  // start of the artwork. Reveal it all, unless a fixed player would cover
  // the action or the viewport is too short to fit it.
  const hero = el.closest('[data-nav-hero]');
  if (hero) {
    const offset = Math.max(0, bottom + window.scrollY + 8 - bottomEdge);
    delta = Math.min(offset, Math.max(0, top + window.scrollY - inset - 8)) - window.scrollY;
  } else if (el.closest('[data-live-browser]') && (top < inset + 58 || bottom > bottomEdge - 24)) {
    // Give the next event breathing room and keep context on both sides.
    delta = (top + bottom - inset - bottomEdge) / 2;
  } else if (top < inset + 8) delta = top - inset - SCROLL_MARGIN;
  else if (bottom > bottomEdge - SCROLL_MARGIN) delta = Math.min(bottom - bottomEdge + SCROLL_MARGIN, top - inset - 8);
  // At the top of the page, show the billboard rather than stopping just under the navbar.
  if (!hero && !el.closest('[data-live-browser]') && bottom - top < window.innerHeight && bottom + window.scrollY < bottomEdge && delta && window.scrollY + delta < window.innerHeight * 0.35 && delta < 0) delta = -window.scrollY;
  if (delta) {
    const last = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
    const destination = Math.max(0, Math.min(last, window.scrollY + delta));
    if (destination !== window.scrollY) window.scrollTo({ top: destination, behavior });
  }
}

/** Gamepad arrows do not get the browser's caret movement or slider default action. */
export function stepHorizontalInput(active: Element | null, delta: -1 | 1) {
  if (active instanceof HTMLInputElement && active.type === 'range') stepRange(active, delta);
  else if ((active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) &&
    active.selectionStart != null && active.selectionEnd != null) {
    const edge = delta < 0 ? active.selectionStart : active.selectionEnd;
    const caret = active.selectionStart === active.selectionEnd ? Math.max(0, edge + delta) : edge;
    active.setSelectionRange(caret, caret);
  }
}

function stepRange(input: HTMLInputElement, delta: number) {
  const before = input.value;
  if (input.hasAttribute('data-tv-seek')) input.valueAsNumber += delta * 10;
  else if (input.step === 'any') input.valueAsNumber += delta * ((Number(input.max || 100) - Number(input.min)) / 20);
  else input.stepUp(delta);
  if (input.value === before) return;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

/** Should an arrow key on this element move focus, or does the element need it (text caret, sliders…)? */
export function arrowLeavesElement(el: Element | null, dir: Direction): boolean {
  if (!(el instanceof HTMLElement)) return true;
  if (el.closest('[role="slider"]')) return !horizontal(dir);
  if (el.closest('[role="menu"], [role="listbox"], [role="grid"], [role="radiogroup"], [role="tree"]')) return false;
  if (el instanceof HTMLSelectElement) return horizontal(dir);
  if (el instanceof HTMLTextAreaElement) {
    if (horizontal(dir)) return dir === 'left' ? el.selectionStart === 0 : el.selectionEnd === el.value.length;
    const at = el.selectionStart ?? 0;
    return dir === 'up' ? at === 0 : at === el.value.length;
  }
  if (el instanceof HTMLInputElement) {
    const type = el.type;
    if (type === 'number') return horizontal(dir);
    if (['range', 'radio', 'date', 'time', 'datetime-local', 'month', 'week', 'color'].includes(type)) return !horizontal(dir);
    if (['checkbox', 'button', 'submit', 'reset', 'file', 'image'].includes(type)) return true;
    if (!horizontal(dir)) return true;
    let start: number | null = null;
    let end: number | null = null;
    try {
      start = el.selectionStart;
      end = el.selectionEnd;
    } catch {
      return true;
    }
    if (start == null || end == null) return true;
    return dir === 'left' ? start === 0 && end === 0 : start === el.value.length && end === el.value.length;
  }
  if (el.isContentEditable) return false;
  return true;
}

/** Elements that a synthetic (gamepad) Enter should click. */
export function isActivatable(el: Element | null): el is HTMLElement {
  return el instanceof HTMLElement
    && el.matches('button, a[href], summary, input[type="checkbox"], input[type="radio"], input[type="button"], input[type="submit"], [role="button"], [role="switch"], [role="tab"], [role="option"], [role="menuitem"], [role="checkbox"], [role="link"]');
}
