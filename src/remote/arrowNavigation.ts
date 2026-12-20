import {
  arrowLeavesElement, configureSpatialNav, ensureVisible, initialTarget, isNavigable,
  moveFocus, noteFocus, scopeRoot, type Direction,
} from '../lib/spatialNav';

const arrows: Record<string, Direction> = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' };

function overlay() {
  return document.querySelector<HTMLElement>('dialog[open]')
    ?? [...document.querySelectorAll<HTMLElement>('[role="dialog"], [data-player-menu]')].at(-1)
    ?? document.querySelector<HTMLElement>('[data-tv-player]');
}

/** The browser bundle shares desktop geometry without importing the native player or library store. */
export function installArrowNavigation() {
  configureSpatialNav({ scope: overlay });
  const html = document.documentElement;
  const previous = new WeakMap<HTMLElement, HTMLElement>();
  const keyboard = () => html.classList.contains('tv-focus');
  let frame = 0;
  const restore = () => {
    if (!keyboard()) return;
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      if (!keyboard()) return;
      const root = scopeRoot();
      // The song menu is portalled outside Now Playing and owns its focus.
      if (document.activeElement?.closest('[role="menu"]')) return;
      if (document.activeElement !== document.body && root.contains(document.activeElement)) return;
      const target = initialTarget(root, previous.get(root));
      if (target) {
        target.focus({ preventScroll: true });
        ensureVisible(target);
      }
    });
  };
  const focus = (event: FocusEvent) => {
    const el = event.target;
    if (el instanceof HTMLElement && !el.closest('[role="menu"]') && isNavigable(el)) {
      noteFocus(el);
      previous.set(scopeRoot(), el);
    }
  };
  const key = (e: KeyboardEvent) => {
    if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const active = document.activeElement;
    const dir = arrows[e.key];
    if (!dir) {
      if (e.key === 'Escape' && !document.querySelector('dialog[open], [aria-modal="true"], [data-tv-player]') && history.state?.tf) {
        e.preventDefault();
        history.back();
      } else if (e.key === 'Enter' && active instanceof HTMLInputElement && ['checkbox', 'radio'].includes(active.type)) {
        e.preventDefault();
        active.click();
      }
      return;
    }
    if (!arrowLeavesElement(active, dir)) return;
    const root = scopeRoot();
    if (root.matches('[data-tv-player]') && !root.contains(active) && dir !== 'down') return;
    e.preventDefault();
    html.classList.add('tv-focus');
    moveFocus(dir);
  };
  const pointer = () => html.classList.remove('tv-focus');
  const move = (e: PointerEvent) => { if (e.movementX || e.movementY) pointer(); };
  document.addEventListener('keydown', key);
  document.addEventListener('focusin', focus);
  document.addEventListener('focusout', restore);
  document.addEventListener('pointerdown', pointer, true);
  document.addEventListener('pointermove', move, { passive: true });
  return () => {
    cancelAnimationFrame(frame);
    document.removeEventListener('keydown', key);
    document.removeEventListener('focusin', focus);
    document.removeEventListener('focusout', restore);
    document.removeEventListener('pointerdown', pointer, true);
    document.removeEventListener('pointermove', move);
    configureSpatialNav({ scope: () => null });
    pointer();
  };
}
