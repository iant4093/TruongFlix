import { afterEach, describe, expect, it, vi } from 'vitest';
import { installArrowNavigation } from '../src/remote/arrowNavigation';
import { inputGate, readTvPreference, setTvPreference, TV_TEST_EVENT, tvAction, tvBrowser, useControllerStatus } from '../src/remote/tvInput';
import { runTvAction } from '../src/remote/tvActions';
import { useTvMode } from '../src/lib/tvMode';

const event = (keyCode: number, key = 'Unidentified', repeat = false) =>
  new KeyboardEvent('keydown', { key, keyCode, bubbles: true, cancelable: true, repeat });

describe('TV browser inputs', () => {
  it('uses named keys before platform-specific numbers and preserves ordinary typing', () => {
    expect(tvAction(event(19), 'Android TV')).toBe('up');
    expect(tvAction(event(19), 'SMART-TV Tizen')).toBe('pause');
    expect(tvAction(event(19, 'ArrowLeft'), 'Android TV')).toBe('left');
    expect(tvAction(event(85, 'u'), 'Android TV')).toBeUndefined();
    expect(tvAction(event(4), 'Android TV')).toBe('back');
    expect(tvAction(event(4), 'desktop')).toBeUndefined();
    expect(tvAction(event(0, 'BrowserBack'))).toBe('back');
    expect(tvAction(event(0, 'MediaPlayPause'))).toBe('start');
    expect(tvAction(event(0, 'OK'))).toBe('accept');
    expect(tvAction(event(0, 'Select'))).toBe('accept');
    expect([10009, 461, 10252, 412, 417, 415, 413].map(code => tvAction(event(code)))).toEqual(
      ['back', 'back', 'start', 'seekBack', 'seekForward', 'play', 'stop']);
  });

  it('recognizes living room browsers without treating every Android device as a TV', () => {
    for (const ua of ['SMART-TV; Tizen 7', 'Web0S', 'webOS.TV', 'Android TV', 'AFTMM', 'BRAVIA', 'PlayStation 5'])
      expect(tvBrowser(ua)).toBe(true);
    expect(tvBrowser('Android 13; Pixel 6a Mobile Safari')).toBe(false);
    expect(tvBrowser('Macintosh; Intel Mac OS X')).toBe(false);
  });

  it('rejects cross-source echoes in either order, preserving quick taps and other directions', () => {
    const accept = inputGate();
    expect(accept('accept', 'key', 0)).toBe(true);
    expect(accept('accept', 'pad', 30)).toBe(false);
    expect(accept('accept', 'key', 80)).toBe(true);
    expect(accept('back', 'pad', 85)).toBe(true);
    expect(accept('back', 'key', 90)).toBe(false);
    expect(accept('back', 'key', 300)).toBe(true);
  });

  let dispose: (() => void) | undefined;
  const original = Object.getOwnPropertyDescriptor(navigator, 'getGamepads');
  afterEach(() => {
    dispose?.();
    dispose = undefined;
    document.body.replaceChildren();
    vi.restoreAllMocks();
    localStorage.clear();
    if (original) Object.defineProperty(navigator, 'getGamepads', original);
    else Reflect.deleteProperty(navigator, 'getGamepads');
  });

  it('keeps remote keys working when gamepad polling is blocked, including standard sizing', () => {
    Object.defineProperty(navigator, 'getGamepads', { configurable: true, value: () => { throw new DOMException('Blocked'); } });
    setTvPreference('off');
    dispose = installArrowNavigation();
    expect(useControllerStatus.getState().unavailable).toBe(true);
    const button = document.createElement('button');
    document.body.append(button);
    const clicked = vi.fn();
    button.onclick = clicked;
    button.focus();
    button.dispatchEvent(event(13));
    button.dispatchEvent(event(13, 'Unidentified', true));
    expect(clicked).toHaveBeenCalledTimes(1);
    expect(document.documentElement.matches('.tv-focus:not(.tv-mode)')).toBe(true);
    setTvPreference('on');
    expect(document.documentElement.matches('.tv-mode')).toBe(true);
    expect(readTvPreference()).toBe('on');
  });

  it('detects already connected controllers and removes listeners on shutdown', () => {
    let pads: unknown[] = [null, { connected: true, buttons: [], axes: [] }];
    Object.defineProperty(navigator, 'getGamepads', { configurable: true, value: () => pads });
    dispose = installArrowNavigation();
    expect(useTvMode.getState().controller).toBe(true);
    pads = [];
    window.dispatchEvent(new Event('gamepaddisconnected'));
    expect(useTvMode.getState().controller).toBe(false);
    dispose();
    dispose = undefined;
    window.dispatchEvent(new Event('gamepadconnected'));
    expect(document.documentElement.matches('.tv-mode, .tv-focus')).toBe(false);
  });

  it('isolates local button testing and ignores typed digits', () => {
    dispose = installArrowNavigation();
    const button = document.createElement('button');
    document.body.append(button);
    button.dataset.tvTest = '';
    button.focus();
    button.onclick = vi.fn();
    const observed = vi.fn();
    window.addEventListener(TV_TEST_EVENT, observed);
    try {
      button.dispatchEvent(event(49, '1'));
      button.dispatchEvent(event(13));
      expect(observed).toHaveBeenCalledTimes(1);
      expect(observed.mock.calls[0][0].detail.action).toBe('accept');
      expect(button.onclick).not.toHaveBeenCalled();
    } finally { window.removeEventListener(TV_TEST_EVENT, observed); }
  });

  it('respects text editing, toggles checkboxes once and adjusts sliders', () => {
    dispose = installArrowNavigation();
    const field = document.createElement('input');
    document.body.append(field);
    field.focus();
    field.value = 'test';
    field.setSelectionRange(2, 2);
    expect(field.dispatchEvent(event(8, 'Backspace'))).toBe(true);
    runTvAction('left');
    expect(field.selectionStart).toBe(1);
    field.type = 'checkbox';
    runTvAction('accept');
    expect(field.checked).toBe(true);
    field.type = 'range';
    field.value = '50';
    field.dataset.tvSeek = '';
    runTvAction('right');
    expect(field.value).toBe('60');
    runTvAction('left');
    expect(field.value).toBe('50');
  });
});
