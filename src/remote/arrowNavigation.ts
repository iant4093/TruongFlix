import {
  arrowLeavesElement, configureSpatialNav, ensureVisible, initialTarget, isNavigable,
  moveFocus, noteFocus, scopeRoot, type Direction,
} from '../lib/spatialNav';
import { bindTvClasses, trackPointerMotion, useTvMode } from '../lib/tvMode';

const arrows: Record<string, Direction> = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' };

function overlay() {
  return [...document.querySelectorAll<HTMLElement>('dialog[open]')].at(-1)
    ?? [...document.querySelectorAll<HTMLElement>('[role="dialog"], [role="alertdialog"], [data-player-menu]')]
      .filter(el => !el.closest('[hidden], [inert], [aria-hidden="true"]')).at(-1)
    ?? document.querySelector<HTMLElement>('[data-tv-player]');
}

/** The browser bundle shares desktop geometry without importing the native player or library store. */
export function installArrowNavigation() {
  configureSpatialNav({ scope: overlay });
  const unbind = bindTvClasses();
  const previous = new WeakMap<HTMLElement, HTMLElement>();
  const keyboard = () => useTvMode.getState().keyboard;
  let frame = 0;
  const restore = () => {
    if (!keyboard()) return;
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      if (!keyboard()) return;
      const root = scopeRoot();
      // The song menu is portalled outside Now Playing and owns its focus.
      const active = document.activeElement;
      if (active?.closest('[role="menu"]')) return;
      if (active !== document.body && active !== root && root.contains(active)) return;
      const target = initialTarget(root, previous.get(root));
      if (target) {
        target.focus({ preventScroll: true });
        ensureVisible(target);
      }
    });
  };
  const focus = (event: FocusEvent) => {
    const el = event.target;
    if (!(el instanceof HTMLElement) || el.closest('[role="menu"]')) return;
    // A modal may initially focus its panel. Give the ring to an action
    // after mount, unless the dialog already chose its own control.
    if (el.matches('[role="dialog"], [role="alertdialog"]') && el.tabIndex < 0) {
      restore();
    } else if (isNavigable(el)) {
      noteFocus(el);
      previous.set(scopeRoot(), el);
    }
  };
  const key = (e: KeyboardEvent) => {
    if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const active = document.activeElement;
    const dir = arrows[e.key];
    if (!dir) {
      // WebKit can remove a collection's focused button without a focusout.
      if (e.key === 'Enter' || e.key === 'Escape') restore();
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
    if (!keyboard()) useTvMode.setState({ keyboard: true, engaged: true });
    moveFocus(dir);
  };
  // As on desktop, motion hides the ring. Wait for a click or touch before
  // resizing the layout so a moving pointer doesn't move the target under it.
  const pointer = () => {
    if (keyboard() || useTvMode.getState().engaged) useTvMode.setState({ keyboard: false, engaged: false });
  };
  const moved = trackPointerMotion();
  const move = (e: PointerEvent) => {
    if (moved(e) && keyboard()) useTvMode.setState({ keyboard: false });
  };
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
    unbind();
  };
}
