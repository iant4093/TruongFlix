// Dispatch through the same bubbling path as a right click, including the existing music menus.
const origins = new WeakMap<Event, 'touch' | 'tv' | 'keyboard'>();
export const menuOrigin = (event: Event) => origins.get(event);
const HOLD_MS = 520;
const card = '[data-context-card], [data-item-key], [data-context-title]';

function eligible(target: EventTarget | null | undefined): target is HTMLElement {
  return target instanceof HTMLElement && !!target.closest(card) &&
    !target.closest('input,textarea,select,[contenteditable="true"],[role="menu"],[inert],[aria-hidden="true"]');
}

export function requestMenu(target: Element, origin: 'touch' | 'tv' | 'keyboard', x?: number, y?: number) {
  const rect = target.getBoundingClientRect();
  const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true,
    clientX: x ?? rect.left + Math.min(rect.width / 2, 24), clientY: y ?? rect.top + Math.min(rect.height / 2, 32) });
  origins.set(event, origin);
  return !target.dispatchEvent(event);
}

// Defer OK only on cards. A tap activates on release. A hold never clicks through to the menu.
export function createSelectHold() {
  let press: { source: 'key' | 'pad'; target: HTMLElement; tap: () => void; opened: boolean } | undefined;
  let timer: number | undefined;
  function cancel() {
    clearTimeout(timer);
    press = undefined;
  }
  function begin(source: 'key' | 'pad', tap: () => void) {
    if (press) return true;
    const target = document.activeElement;
    if (!eligible(target)) return false;
    const current = press = { source, target, tap, opened: false };
    timer = window.setTimeout(() => {
      if (press !== current || document.activeElement !== target || !target.isConnected) return cancel();
      press.opened = requestMenu(target, 'tv');
    }, HOLD_MS);
    return true;
  }
  function release(source: 'key' | 'pad') {
    if (!press || press.source !== source) return;
    const { target, opened, tap } = press;
    cancel();
    if (!opened && target.isConnected && document.activeElement === target) tap();
  }
  window.addEventListener('blur', cancel);
  document.addEventListener('visibilitychange', cancel);
  document.addEventListener('pointerdown', cancel, true);
  return { begin, release, cancel, dispose() {
    cancel();
    window.removeEventListener('blur', cancel);
    document.removeEventListener('visibilitychange', cancel);
    document.removeEventListener('pointerdown', cancel, true);
  } };
}

export function installTouchMenus() {
  let timer: number | undefined;
  let finger: { id: number; x: number; y: number; target: HTMLElement } | undefined;
  let suppressUntil = 0;
  const cancel = () => { clearTimeout(timer); finger = undefined; };
  const down = (event: PointerEvent) => {
    cancel();
    suppressUntil = 0;
    if (event.pointerType !== 'touch' || !event.isPrimary) return;
    const element = event.target instanceof Element ? event.target.closest<HTMLElement>(
      'button, [data-context-card], [data-context-title], input, textarea, select, [contenteditable="true"]'
    ) : null;
    if (!eligible(element)) return;
    const { pointerId: id, clientX: x, clientY: y } = event;
    finger = { id, x, y, target: element };
    timer = window.setTimeout(open, HOLD_MS);
  };
  function open() {
    if (!finger || !finger.target.isConnected || suppressUntil) return;
    clearTimeout(timer);
    if (requestMenu(finger.target, 'touch', finger.x, finger.y)) suppressUntil = Infinity;
  }
  const up = () => {
    if (suppressUntil) suppressUntil = performance.now() + 800;
    cancel();
  };
  const move = (event: PointerEvent) => {
    if (finger && finger.id === event.pointerId && Math.hypot(finger.x - event.clientX, finger.y - event.clientY) > 10) cancel();
  };
  const click = (event: MouseEvent) => {
    if (event.detail && performance.now() < suppressUntil) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  };
  // Android can emit a native contextmenu before or after the timer.
  const native = (event: MouseEvent) => {
    if (menuOrigin(event)) return;
    if (finger) open();
    if (performance.now() < suppressUntil) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  };
  window.addEventListener('pointerdown', down, true);
  window.addEventListener('pointermove', move, true);
  window.addEventListener('pointerup', up, true);
  window.addEventListener('pointercancel', up, true);
  window.addEventListener('scroll', cancel, true);
  window.addEventListener('blur', up);
  window.addEventListener('contextmenu', native, true);
  window.addEventListener('click', click, true);
  return () => {
    cancel();
    window.removeEventListener('pointerdown', down, true);
    window.removeEventListener('pointermove', move, true);
    window.removeEventListener('pointerup', up, true);
    window.removeEventListener('pointercancel', up, true);
    window.removeEventListener('scroll', cancel, true);
    window.removeEventListener('blur', up);
    window.removeEventListener('contextmenu', native, true);
    window.removeEventListener('click', click, true);
  };
}
