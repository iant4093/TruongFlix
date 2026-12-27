import { createSelectHold } from '../../lib/cardPress';
import ControllerKeyboard from './ControllerKeyboard';
import { IS_MAC } from '../../lib/platform';
import { useEffect } from 'react';
import { useLibraryStore } from '../../store/useLibraryStore';
import { topDialogRoot } from '../../hooks/useModalDialog';
import { bindTvClasses, isTvActive, trackPointerMotion, useTvMode } from '../../lib/tvMode';
import { scrollBehavior } from '../../lib/scroll';
import { startGamepadLoop, type PadAction } from '../../lib/gamepad';
import {
  arrowLeavesElement,
  configureSpatialNav,
  ensureVisible,
  focusedSecondary,
  initialTarget,
  isActivatable,
  isNavigable,
  moveFocus,
  navigableIn,
  noteFocus,
  scopeRoot,
  stepHorizontalInput,
  type Direction,
} from '../../lib/spatialNav';

const ARROWS: Record<string, Direction> = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' };
const CODES: Record<string, string> = { ' ': 'Space', a: 'KeyA', Enter: 'Enter', Escape: 'Escape' };
const CURSOR_IDLE_MS = 3000;

const root = () => document.documentElement;
const playerOpen = () => {
  const s = useLibraryStore.getState();
  return !!s.playerSession && !s.playerMini;
};

/**
 * The player's open menu (Audio & Subtitles, chapters, speed…): while one is open, a TV remote's
 * or gamepad's arrows move between its options instead of seeking or changing the volume.
 */
const playerMenu = () => (playerOpen() ? document.querySelector<HTMLElement>('[data-player-menu]') : null);
const playerRoot = () => playerOpen() ? document.querySelector<HTMLElement>('[data-tv-player]') : null;
const playerControl = () => document.activeElement?.closest('[data-tv-player]');
// Casting panels sit above the video in a portal. A library detail dialog
// underneath the player must not take focus when the panel goes away.
const castOverlay = () => playerOpen() && document.querySelector('[data-cast-dialog] [role="dialog"]:not([aria-hidden="true"])')
  ? topDialogRoot() : null;

/** Keydown as if from a keyboard, so every existing shortcut and dialog handles controller input too. */
export function sendKey(key: string, target: EventTarget = document.activeElement ?? document.body) {
  const event = new KeyboardEvent('keydown', { key, code: CODES[key] ?? key, bubbles: true, cancelable: true, composed: true });
  target.dispatchEvent(event);
  target.dispatchEvent(new KeyboardEvent('keyup', { key, code: CODES[key] ?? key, bubbles: true, cancelable: true, composed: true }));
  if (!event.defaultPrevented && target instanceof Element && (key === 'ArrowLeft' || key === 'ArrowRight')) {
    stepHorizontalInput(target, key === 'ArrowRight' ? 1 : -1);
  }
  return event.defaultPrevented;
}

function engageAuto() {
  if (!useTvMode.getState().engaged) useTvMode.setState({ engaged: true });
}

let lastFocused: HTMLElement | null = null;
let hoverOrigin: HTMLElement | null = null;

function closeHovers() {
  if (useLibraryStore.getState().hover) useLibraryStore.getState().setHover(null);
}

/** Put focus back somewhere sensible after the focused element disappeared. */
function restoreFocus() {
  const active = document.activeElement;
  if (playerOpen() || (active && active !== document.body && active !== document.documentElement)) return;
  const scope = scopeRoot();
  const candidates = [hoverOrigin, lastFocused].filter((el): el is HTMLElement => !!el && scope.contains(el) && isNavigable(el));
  const target = candidates[0] ?? initialTarget(scope);
  target?.focus({ preventScroll: true });
  if (target) ensureVisible(target);
}

/** Back with nothing left to close: up to the navbar, then Home. */
function goBack() {
  if (playerOpen() || topDialogRoot()) return;
  if (document.querySelector('[data-hover-card]')) {
    closeHovers();
    return;
  }
  const active = document.activeElement;
  const nav = document.querySelector<HTMLElement>('[data-nav-tabs]');
  if (!nav) return;
  if (!(active instanceof HTMLElement) || !active.closest('[data-nav-fixed]')) {
    const current = nav.querySelector<HTMLElement>('[aria-current="page"]') ?? navigableIn(nav)[0];
    current?.focus({ preventScroll: true });
    window.scrollTo({ top: 0, behavior: scrollBehavior() });
    return;
  }
  const s = useLibraryStore.getState();
  const home = s.activeProfile?.maturity === 'all' ? 'browse' : 'home';
  if (s.search) { s.setSearch(''); return; }
  if (s.view !== home || (home === 'browse' && s.browseKind !== 'movie')) {
    if (home === 'browse') s.setBrowseKind('movie');
    else s.setView(home);
    nav.querySelector<HTMLElement>('button')?.focus({ preventScroll: true });
  }
}

/** LB/RB: the open dialog's tabs (e.g. the Settings sidebar), else the navbar sections. */
function cycleTabs(step: 1 | -1) {
  const scope = topDialogRoot();
  const container = scope ? scope.querySelector<HTMLElement>('[data-nav-tabs]') : document.activeElement?.closest<HTMLElement>('[data-library-tabs], [data-media-tabs]') ?? document.querySelector<HTMLElement>('header [data-nav-tabs]');
  if (!container) return;
  const items = navigableIn(container);
  if (!items.length) return;
  const current = items.findIndex((el) => el.matches('[aria-current="page"], [aria-current="true"], [aria-selected="true"], [aria-pressed="true"]'));
  const next = items[(current + step + items.length) % items.length];
  next.click();
  next.focus({ preventScroll: true });
}

const MY_LIST = /my list|save to browse|saved in browse/i;

/** X: add/remove the focused title from My List (or the screen's secondary action). */
function secondaryAction() {
  const active = document.activeElement as HTMLElement | null;
  const scope = scopeRoot();
  const button = focusedSecondary(scope);
  if (button) {
    if (button.getAttribute('aria-disabled') !== 'true') button.click();
    return;
  }
  const card = active && scope.contains(active) ? active.closest<HTMLElement>('[data-item-key]') : null;
  const s = useLibraryStore.getState();
  if (card) {
    const item = s.items.find((i) => i.key === card.dataset.itemKey);
    if (item) {
      void s.toggleMyList(item);
      return;
    }
  }
  const hover = document.querySelector<HTMLElement>('[data-hover-card]');
  const pools = [hover && scope.contains(hover) ? hover : null, scope].filter((el): el is HTMLElement => !!el);
  for (const pool of pools) {
    const button = pool.querySelector<HTMLElement>('[data-tv-secondary]')
      ?? navigableIn(pool).find((el) => MY_LIST.test(el.getAttribute('aria-label') ?? el.textContent ?? ''));
    if (button && isNavigable(button)) {
      button.click();
      return;
    }
  }
}

/** Y: the current screen's search field. */
function focusSearch() {
  const scope = topDialogRoot();
  const field = scope
    ? navigableIn(scope).find((el) => el instanceof HTMLInputElement && (el.type === 'search' || /search/i.test(el.getAttribute('aria-label') ?? el.placeholder)))
    : document.querySelector<HTMLInputElement>('#library-search input');
  if (field) {
    field.focus({ preventScroll: true });
    ensureVisible(field);
    return;
  }
  if (!scope) document.querySelector<HTMLElement>('header button[aria-label^="Search"]')?.click();
}

/** In the player the D-pad and buttons are transport controls, sent to the page so a focused button never eats them. */
function handlePlayerPad(action: PadAction) {
  const body = document.body;
  switch (action) {
    case 'left': case 'seekBack': sendKey('ArrowLeft', body); break;
    case 'right': case 'seekForward': sendKey('ArrowRight', body); break;
    case 'up': sendKey('ArrowUp', body); break;
    case 'down': sendKey('ArrowDown', body); break;
    case 'accept': {
      // OK presses a focused player button (Skip Intro, Next Episode); otherwise play/pause.
      const focused = document.activeElement;
      if (focused instanceof HTMLElement && focused.closest('[data-player-focus]')) focused.click();
      else sendKey(useLibraryStore.getState().playerPrompt ? 'Enter' : ' ', body);
      break;
    }
    case 'start': sendKey(' ', body); break;
    case 'back': case 'select': sendKey('Escape', body); break;
    case 'secondary': sendKey('a', body); break;
    default: break;
  }
}

function handlePad(action: PadAction) {
  useTvMode.setState({ keyboard: true, controller: true });
  engageAuto();
  const overlay = castOverlay();
  if (overlay?.closest('[data-cast-dialog="controls"]') && (action === 'start' || action === 'seekBack' || action === 'seekForward')) {
    sendKey(action === 'start' ? 'k' : action === 'seekBack' ? 'j' : 'l', overlay);
    return;
  }
  if (
    playerOpen() &&
    !overlay &&
    !document.activeElement?.closest('[data-tv-keyboard]') &&
    !playerMenu() &&
    (!playerControl() || action === 'start') &&
    !playerRoot()?.querySelector('[role="dialog"]')
  ) {
    handlePlayerPad(action);
    return;
  }
  switch (action) {
    case 'seekBack': case 'seekForward':
      if (playerOpen() && !overlay) sendKey(action === 'seekBack' ? 'j' : 'l', document.body);
      break;
    case 'up': sendKey('ArrowUp'); break;
    case 'down': sendKey('ArrowDown'); break;
    case 'left': sendKey('ArrowLeft'); break;
    case 'right': sendKey('ArrowRight'); break;
    case 'accept': case 'start': sendKey('Enter'); break;
    case 'back': case 'select': sendKey('Escape'); break;
    case 'secondary': secondaryAction(); break;
    case 'search': focusSearch(); break;
    case 'prevTab': cycleTabs(-1); break;
    case 'nextTab': cycleTabs(1); break;
    default: break;
  }
}

/**
 * TV mode: arrow-key / remote / controller navigation, the focus ring, the larger layout and
 * cursor hiding. Mounted once at the app root.
 */
export default function TvNavigation() {
  const setting = useLibraryStore((s) => s.settings.tv_mode);

  useEffect(() => {
    useTvMode.setState({ setting, ...(setting === 'off' ? { keyboard: false, engaged: false } : {}) });
  }, [setting]);

  useEffect(() => {
    const unsubscribe = bindTvClasses();
    configureSpatialNav({
      scope: () =>
        document.querySelector<HTMLElement>('[data-tv-keyboard] [role="dialog"]') ??
        castOverlay() ??
        playerMenu() ??
        playerRoot()?.querySelector<HTMLElement>('[role="dialog"]') ??
        playerRoot() ??
        topDialogRoot() ??
        document.querySelector<HTMLElement>('[data-now-playing]'),
      closeHover: closeHovers,
    });
    return () => {
      unsubscribe();
      root().classList.remove('tv-cursor-hidden');
    };
  }, []);

  // WKWebView can rubber-band the entire native surface even with CSS
  // overscroll disabled. Intercept only outward gestures at document edges.
  useEffect(() => {
    if (!IS_MAC) return;
    const stopBounce = (event: WheelEvent) => {
      if (!event.cancelable || event.defaultPrevented || event.ctrlKey || event.shiftKey ||
          Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
      const up = event.deltaY < 0;
      if (up ? window.scrollY > 0 : window.scrollY + innerHeight < document.documentElement.scrollHeight - 1) return;
      for (let el = event.target instanceof Element ? event.target : null; el && el !== document.body; el = el.parentElement) {
        if (el.scrollHeight > el.clientHeight && /auto|scroll/.test(getComputedStyle(el).overflowY) &&
            (up ? el.scrollTop > 0 : el.scrollTop + el.clientHeight < el.scrollHeight - 1)) return;
      }
      event.preventDefault();
    };
    // Avoid a blocking wheel listener during ordinary scrolling.
    let listening = false;
    const sync = () => {
      const edge = scrollY <= 0 || scrollY + innerHeight >= document.documentElement.scrollHeight - 1;
      if (edge === listening) return;
      listening = edge;
      if (edge) window.addEventListener('wheel', stopBounce, { passive: false });
      else window.removeEventListener('wheel', stopBounce);
    };
    sync();
    window.addEventListener('scroll', sync, { passive: true });
    window.addEventListener('resize', sync);
    return () => {
      window.removeEventListener('scroll', sync);
      window.removeEventListener('resize', sync);
      window.removeEventListener('wheel', stopBounce);
    };
  }, []);

  // Keyboard: arrows move focus, synthetic Enter clicks, Backspace = Back, Escape falls back to the navbar/Home.
  useEffect(() => {
    if (setting === 'off') return;
    const onKey = (e: KeyboardEvent) => {
      if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      const target = e.target instanceof Element ? e.target : null;
      const dir = ARROWS[e.key];
      if (dir) {
        if (e.defaultPrevented || (playerOpen() && !playerMenu() && !playerRoot() && !topDialogRoot())) return;
        if (!arrowLeavesElement(document.activeElement, dir)) return;
        if (!useTvMode.getState().keyboard) useTvMode.setState({ keyboard: true });
        const current = document.activeElement;
        if ((!current || current === document.body) && lastFocused && scopeRoot().contains(lastFocused) && isNavigable(lastFocused)) {
          // Nothing focused (e.g. back from the player): pick up where you were.
          e.preventDefault();
          lastFocused.focus({ preventScroll: true });
          ensureVisible(lastFocused);
          return;
        }
        // Consume a navigation key even at the last control. Native arrow scrolling
        // otherwise moves the page after the focus engine has hit a boundary.
        e.preventDefault();
        const result = moveFocus(dir);
        if (result.moved || ('paged' in result && result.paged)) {
          engageAuto();
          hideCursor();
        }
        return;
      }
      if (e.key === 'Enter' && (target instanceof HTMLInputElement && ['checkbox', 'radio'].includes(target.type) || !e.isTrusted) && !e.defaultPrevented && isActivatable(target)) {
        e.preventDefault();
        target.click();
        return;
      }
      if (e.key === 'Backspace' && !e.defaultPrevented && !target?.closest('input, textarea, select, [contenteditable="true"]')) {
        e.preventDefault();
        sendKey('Escape');
        return;
      }
      if (e.key === 'Escape') {
        // Let the dialogs and the app's own Escape handling run first.
        window.setTimeout(() => {
          if (!e.defaultPrevented) goBack();
        }, 0);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [setting]);

  // Focus bookkeeping: remember rows/positions, land inside newly opened dialogs, recover lost focus.
  useEffect(() => {
    if (setting === 'off') return;
    let restoreTimer = 0;
    const onFocusIn = (e: FocusEvent) => {
      const el = e.target;
      if (!(el instanceof HTMLElement)) return;
      if (el.closest('[data-hover-card]')) {
        const prev = e.relatedTarget;
        if (prev instanceof HTMLElement && !prev.closest('[data-hover-card]')) hoverOrigin = prev;
      } else {
        hoverOrigin = null;
        if (isNavigable(el)) lastFocused = el;
      }
      noteFocus(el);
      // A dialog focuses its own panel; in TV mode put the ring on its first control instead.
      if (useTvMode.getState().keyboard && el.getAttribute('role')?.match(/dialog/) && el.tabIndex === -1) {
        requestAnimationFrame(() => {
          if (document.activeElement === el) initialTarget(el)?.focus({ preventScroll: true });
        });
      }
    };
    const onFocusOut = (e: FocusEvent) => {
      if (e.relatedTarget || !useTvMode.getState().keyboard) return;
      window.clearTimeout(restoreTimer);
      restoreTimer = window.setTimeout(restoreFocus, 60);
    };
    document.addEventListener('focusin', onFocusIn);
    document.addEventListener('focusout', onFocusOut);
    return () => {
      document.removeEventListener('focusin', onFocusIn);
      document.removeEventListener('focusout', onFocusOut);
      window.clearTimeout(restoreTimer);
    };
  }, [setting]);

  // Mouse: moving it shows the cursor and the normal hover behaviour again.
  useEffect(() => {
    if (setting === 'off') return;
    const moved = trackPointerMotion();
    let idle = 0;
    const scheduleHide = () => {
      window.clearTimeout(idle);
      idle = window.setTimeout(hideCursor, CURSOR_IDLE_MS);
    };
    const onMove = (e: MouseEvent) => {
      if (!moved(e)) return;
      root().classList.remove('tv-cursor-hidden');
      if (useTvMode.getState().keyboard) useTvMode.setState({ keyboard: false });
      if (isTvActive(useTvMode.getState())) scheduleHide();
    };
    const onDown = (e: PointerEvent) => {
      if (e.pointerType !== 'mouse') return;
      root().classList.remove('tv-cursor-hidden');
      const s = useTvMode.getState();
      useTvMode.setState({ keyboard: false, ...(s.setting === 'auto' && !s.controller ? { engaged: false } : {}) });
    };
    window.addEventListener('mousemove', onMove, { passive: true });
    window.addEventListener('pointerdown', onDown, { passive: true, capture: true });
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('pointerdown', onDown, { capture: true });
      window.clearTimeout(idle);
      root().classList.remove('tv-cursor-hidden');
    };
  }, [setting]);

  // Game controllers.
  useEffect(() => {
    if (setting === 'off') return;
    const hold = createSelectHold();
    const down = (event: KeyboardEvent) => {
      if (!event.isTrusted || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      if (event.key !== 'Enter') return hold.cancel();
      if (hold.begin('key', () => sendKey('Enter'))) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    };
    const up = (event: KeyboardEvent) => { if (event.key === 'Enter') hold.release('key'); };
    window.addEventListener('keydown', down, true);
    window.addEventListener('keyup', up, true);
    const stop = startGamepadLoop({
      onAcceptRelease: () => hold.release('pad'),
      onAction: action => {
        if (action !== 'accept') hold.cancel();
        if (action === 'accept' && hold.begin('pad', () => handlePad(action))) return;
        handlePad(action);
      },
      onConnect: () => {
        useTvMode.setState({ controller: true });
        engageAuto();
        if (!controllerAnnounced) {
          controllerAnnounced = true;
          useLibraryStore.getState().toast('Controller connected — TV mode on', 'info');
        }
      },
      onDisconnect: () => { hold.cancel(); useTvMode.setState({ controller: false }); },
    });
    return () => {
      stop();
      hold.dispose();
      window.removeEventListener('keydown', down, true);
      window.removeEventListener('keyup', up, true);
    };
  }, [setting]);

  return <ControllerKeyboard />;
}

let controllerAnnounced = false;

function hideCursor() {
  if (isTvActive(useTvMode.getState())) root().classList.add('tv-cursor-hidden');
}
