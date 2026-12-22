import { nativeTv, vegaTv, vegaMessage, NATIVE_INPUT, type NativeInput } from './nativeTv';
import { createSelectHold } from '../lib/cardPress';
import {
  arrowLeavesElement, configureSpatialNav, ensureVisible, initialTarget, isNavigable,
  moveFocus, noteFocus, scopeRoot, type Direction,
} from '../lib/spatialNav';
import { startGamepadLoop } from '../lib/gamepad';
import { isTranslated, runTvAction } from './tvActions';
import { inputGate, padLabels, readTvPreference, testPress, tvAction, tvBrowser, useControllerStatus, type TvAction } from './tvInput';
import { bindTvClasses, trackPointerMotion, useTvMode } from '../lib/tvMode';

const arrows: Record<string, Direction> = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' };

function overlay() {
  return [...document.querySelectorAll<HTMLElement>('dialog[open]')].pop()
    ?? [...document.querySelectorAll<HTMLElement>('[role="dialog"], [role="alertdialog"], [data-player-menu]')]
      .filter(el => !el.closest('[hidden], [inert], [aria-hidden="true"]')).pop()
    ?? document.querySelector<HTMLElement>('[data-tv-player]');
}

/** The browser bundle shares desktop geometry without importing the native player or library store. */
export function installArrowNavigation() {
  configureSpatialNav({ scope: overlay });
  const tv = nativeTv || tvBrowser();
  useTvMode.setState({ setting: readTvPreference(), engaged: tv, keyboard: tv });
  const unbind = bindTvClasses({ focusAtStandardSize: true });
  const previous = new WeakMap<HTMLElement, HTMLElement>();
  const keyboard = () => useTvMode.getState().keyboard;
  let frame = 0;
  // Home and Library can paint their navigation before fetching the featured title.
  // Only upgrade that automatic focus while the viewer hasn't moved it.
  let provisional: HTMLElement | null = null;
  let playing = false;
  let origin: { key: string; row?: string | null } | undefined;
  let returnUntil = 0;
  const returnKey = (el: HTMLElement) => el.dataset.navReturn ? 'action:' + el.dataset.navReturn : el.dataset.itemKey;
  const rowTitle = (el: HTMLElement) => el.closest('[data-nav-row]')?.querySelector('h2')?.textContent;
  const takeControl = () => {
    provisional = null;
    // Playback can return to the title dialog first. The remote is still
    // working inside that title until the viewer goes back to the shelves.
    if (origin && !playing && scopeRoot() === document.body) origin = undefined;
  };
  // An index refresh or poster preference can replace the card after the
  // first render. Allow for that until the next input or the load has settled.
  const restoreCard = () => {
    if (!origin) return;
    if (scopeRoot() !== document.body) return;
    if (!returnUntil) returnUntil = performance.now() + 5000;
    if (performance.now() > returnUntil || document.querySelector('[data-tv-entry]')) {
      origin = undefined;
      return;
    }
    const { key, row } = origin;
    const active = document.activeElement;
    if (active instanceof HTMLElement && returnKey(active) === key && rowTitle(active) === row) return;
    const matches = [...document.querySelectorAll<HTMLElement>('[data-item-key], [data-nav-return]')]
      .filter(card => returnKey(card) === key && isNavigable(card));
    const target = matches.find(card => rowTitle(card) === row) ?? matches[0];
    if (target && active !== target) {
      provisional = null;
      target.focus({ preventScroll: true });
      ensureVisible(target);
    }
  };
  const restore = () => {
    if (!keyboard()) return;
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      if (!keyboard()) return;
      const root = scopeRoot();
      // The song menu is portalled outside Now Playing and owns its focus.
      const active = document.activeElement;
      if (active?.closest('[role="menu"]')) return;
      if (active !== document.body && active !== root && root.contains(active) && !active?.closest('[aria-hidden="true"]')) return;
      const target = initialTarget(root, previous.get(root));
      if (target) {
        target.focus({ preventScroll: true });
        ensureVisible(target);
        if (root === document.body && !window.scrollY && target.closest('header, [data-browse-tab]') &&
          !document.querySelector('[data-nav-hero]')) provisional = target;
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
  const engage = () => {
    if (!keyboard()) useTvMode.setState({ keyboard: true, engaged: true });
  };
  const hold = createSelectHold();
  const release = (event: KeyboardEvent) => {
    if (tvAction(event) === 'accept') hold.release('key');
  };
  window.addEventListener('keyup', release, true);
  const accept = inputGate();
  const repeatable = new Set<TvAction>(['up', 'down', 'left', 'right', 'seekBack', 'seekForward']);
  const capture = (e: KeyboardEvent) => {
    if (isTranslated(e) || e.defaultPrevented || e.isComposing || e.metaKey || e.altKey || e.ctrlKey || e.shiftKey) return;
    takeControl();
    const action = tvAction(e);
    const plain = e.key?.length === 1;
    const code = e.keyCode || e.which;
    const editable = (e.target as Element | null)?.closest?.('input:not([type="range"]),textarea,[contenteditable="true"]');
    if (editable && (e.key === 'Backspace' || code === 8 || plain)) return;
    if ((e.key === 'Backspace' || code === 8) && document.querySelector('[data-tv-digits]')) return;
    const consume = () => { e.preventDefault(); e.stopImmediatePropagation(); };
    if (action && ((e.repeat && !repeatable.has(action)) || !accept(action, 'key:' + (e.key || code)))) {
      consume();
      return;
    }
    const digit = (code >= 48 && code <= 57) || (code >= 96 && code <= 105);
    if (!plain && !digit && !editable && e.key !== 'Tab' && testPress({
      source: 'Remote / keyboard',
      key: [action && e.key !== 'Unidentified' ? e.key : '', code || ''].filter(Boolean).join(' · ') || 'Unknown key',
      action,
    })) {
      consume();
      return;
    }
    if (!action) return;
    if (action !== 'accept') hold.cancel();
    if (action === 'accept' && hold.begin('key', () => runTvAction('accept'))) {
      consume();
      engage();
      return;
    }
    if (arrows[e.key] || e.key === 'Escape' || e.key === 'Enter') return;
    consume();
    engage();
    runTvAction(action);
  };
  // Normalize legacy TV buttons before a dropdown or the player sees them.
  window.addEventListener('keydown', capture, true);
  useControllerStatus.setState({ unavailable: false });
  const native = (event: Event) => {
    const { action, release, repeat, controller } = (event as CustomEvent<NativeInput>).detail;
    if (release) {
      if (action === 'accept') hold.release('pad');
      event.preventDefault();
      return;
    }
    // Let the native host handle Back at connection/profile selection.
    if (action === 'back' && document.querySelector('[data-tv-entry]') &&
      !document.querySelector('[data-tv-test], [aria-modal="true"], dialog[open], [data-tv-player]') && !history.state?.tf) return;
    event.preventDefault();
    if (repeat && !repeatable.has(action)) return;
    takeControl();
    if (controller) useTvMode.setState({ controller: true });
    if (!accept(action, 'native')) return;
    if (testPress({ source: controller ? 'Controller' : 'TV remote', key: action, action })) return;
    engage();
    if (action !== 'accept') hold.cancel();
    if (action === 'accept' && hold.begin('pad', () => runTvAction('accept'))) return;
    runTvAction(action);
  };
  if (nativeTv) {
    if (!vegaTv) window.addEventListener(NATIVE_INPUT, native);
    document.documentElement.dataset.tvReady = 'true';
    vegaMessage('ready');
  }
  const stop = nativeTv && !vegaTv ? () => {} : startGamepadLoop({
    onConnect: () => {
      useControllerStatus.setState({ unavailable: false });
      useTvMode.setState({ controller: true, engaged: true, keyboard: true });
      restore();
    },
    onAcceptRelease: () => hold.release('pad'),
    onDisconnect: () => { hold.cancel(); useTvMode.setState({ controller: false }); },
    onUnavailable: () => useControllerStatus.setState({ unavailable: true }),
    onAction: action => {
      if (document.hidden || !document.hasFocus()) return;
      takeControl();
      if (!accept(action === 'select' ? 'back' : action, 'pad')) return;
      if (testPress({ source: 'Controller', key: padLabels[action], action })) return;
      engage();
      if (action !== 'accept') hold.cancel();
      if (action === 'accept' && hold.begin('pad', () => runTvAction('accept'))) return;
      runTvAction(action);
    },
  });

  const key = (e: KeyboardEvent) => {
    if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const active = document.activeElement;
    const dir = arrows[e.key];
    if (!dir) {
      // WebKit can remove a collection's focused button without a focusout.
      if (e.key === 'Enter' && !isTranslated(e) && (active === document.body || active === scopeRoot())) {
        e.preventDefault();
        engage();
        runTvAction('accept');
        return;
      }
      if (e.key === 'Enter' || e.key === 'Escape') restore();
      if (e.key === 'Escape') {
        const root = scopeRoot();
        if (vegaTv && root === document.body && !history.state?.tf && document.querySelector('[data-tv-entry]')) {
          e.preventDefault();
          vegaMessage('chooser');
        } else if (root.matches('dialog[open]')) {
          // Synthesized Escape doesn't produce a native dialog cancel event.
          e.preventDefault();
          if (root.dispatchEvent(new Event('cancel', { cancelable: true }))) (root as HTMLDialogElement).close();
        } else if (!document.querySelector('[aria-modal="true"], [data-tv-player]')) {
          if (history.state?.tf) {
            e.preventDefault();
            history.back();
          } else if (root === document.body && keyboard()) {
            // Let nested screens handle Escape before returning to navigation.
            window.setTimeout(() => {
              if (e.defaultPrevented || scopeRoot() !== document.body) return;
              const nav = document.querySelector<HTMLElement>('header [data-nav-tabs] [aria-current="page"]');
              if (active?.closest('[data-nav-fixed]')) {
                document.querySelector<HTMLButtonElement>('header .app-wordmark')?.click();
              } else if (nav) {
                nav.focus({ preventScroll: true });
                window.scrollTo({ top: 0, behavior: 'instant' });
              }
            }, 0);
          }
        }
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
    engage();
    moveFocus(dir);
  };
  // As on desktop, motion hides the ring. Wait for a click or touch before
  // resizing the layout so a moving pointer doesn't move the target under it.
  const pointer = () => {
    playing = false;
    takeControl();
    useTvMode.setState({ keyboard: false, engaged: tv });
  };
  const moved = trackPointerMotion();
  const move = (e: PointerEvent) => {
    if (moved(e) && keyboard()) {
      playing = false;
      takeControl();
      useTvMode.setState({ keyboard: false });
    }
  };
  // A TV may have no pointer at all. Keep a visible starting point as
  // sign-in, profiles and async screens replace each other.
  let menu: Element | null = null;
  const observer = new MutationObserver(() => {
    if (!keyboard()) return;
    // Playback unmounts Browse. Remember its triggering action or card, since Continue Watching
    // can move the title and the same movie may also be on several other shelves.
    const player = !!document.querySelector('[data-tv-player]');
    if (player && !playing) {
      const trigger = previous.get(document.body);
      const key = trigger && returnKey(trigger);
      origin = trigger && key ? { key, row: rowTitle(trigger) } : undefined;
    }
    if (!player && playing) returnUntil = 0;
    playing = player;
    if (!playing) restoreCard();
    if (provisional) {
      const hero = document.querySelector<HTMLElement>('[data-nav-hero] [data-nav-autofocus]');
      if (document.activeElement !== provisional || window.scrollY) provisional = null;
      else if (hero && isNavigable(hero) && scopeRoot() === document.body) {
        provisional = null;
        hero.focus({ preventScroll: true });
      }
    }
    const next = document.querySelector('[data-player-menu]');
    if (menu !== next) {
      menu = next;
      restore();
    } else if (document.activeElement === document.body && !playing) restore();
  });
  observer.observe(document.body, { childList: true, subtree: true, attributeFilter: ['data-player-menu'] });
  const lostFocus = (event: FocusEvent) => {
    // When the controls fade out, OK and left/right belong to playback again.
    if (!event.relatedTarget && (event.target as Element)?.closest?.('[data-tv-transport]')) return;
    restore();
  };
  restore();
  document.addEventListener('keydown', key);
  document.addEventListener('focusin', focus);
  document.addEventListener('focusout', lostFocus);
  document.addEventListener('pointerdown', pointer, true);
  document.addEventListener('pointermove', move, { passive: true });
  return () => {
    stop();
    if (nativeTv) {
      window.removeEventListener(NATIVE_INPUT, native);
      delete document.documentElement.dataset.tvReady;
    }
    hold.dispose();
    window.removeEventListener('keyup', release, true);
    observer.disconnect();
    window.removeEventListener('keydown', capture, true);
    cancelAnimationFrame(frame);
    document.removeEventListener('keydown', key);
    document.removeEventListener('focusin', focus);
    document.removeEventListener('focusout', lostFocus);
    document.removeEventListener('pointerdown', pointer, true);
    document.removeEventListener('pointermove', move);
    configureSpatialNav({ scope: () => null });
    useTvMode.setState({ controller: false, keyboard: false, engaged: false, setting: 'auto' });
    unbind();
  };
}
