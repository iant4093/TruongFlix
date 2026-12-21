import { create } from 'zustand';
import type { PadAction } from '../lib/gamepad';
import { parseTvMode, useTvMode, type TvModeSetting } from '../lib/tvMode';

export type TvAction = PadAction | 'play' | 'pause' | 'stop' | 'next' | 'previous';
export const directions = { up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight' } as const;
export const padLabels: Record<PadAction, string> = {
  accept: 'A / Cross', back: 'B / Circle', secondary: 'X / Square', search: 'Y / Triangle',
  prevTab: 'LB / L1', nextTab: 'RB / R1', seekBack: 'LT / L2', seekForward: 'RT / R2',
  select: 'Select', start: 'Start / Options',
  up: '↑', down: '↓', left: '←', right: '→',
};
const keys = new Map<string, TvAction>([
  ['ArrowUp', 'up'], ['ArrowDown', 'down'], ['ArrowLeft', 'left'], ['ArrowRight', 'right'],
  ['Up', 'up'], ['Down', 'down'], ['Left', 'left'], ['Right', 'right'],
  ['Enter', 'accept'], ['Select', 'accept'], ['OK', 'accept'], ['Accept', 'accept'], ['DPadCenter', 'accept'],
  ['BrowserBack', 'back'], ['GoBack', 'back'], ['Back', 'back'], ['Return', 'back'], ['Escape', 'back'],
  ['Esc', 'back'], ['Backspace', 'back'], ['BrowserSearch', 'search'], ['Search', 'search'],
  ['MediaPlayPause', 'start'], ['MediaPlay', 'play'], ['MediaPause', 'pause'], ['Pause', 'pause'], ['MediaStop', 'stop'],
  ['MediaRewind', 'seekBack'], ['MediaFastForward', 'seekForward'],
  ['MediaTrackNext', 'next'], ['MediaTrackPrevious', 'previous'],
]);
// Samsung Tizen, LG webOS and browsers which expose only legacy key codes.
// Android's raw D-pad codes overlap desktop keys and Samsung's Pause.
const codes = new Map<number, TvAction>([
  [37, 'left'], [38, 'up'], [39, 'right'], [40, 'down'], [13, 'accept'], [23, 'accept'],
  [27, 'back'], [8, 'back'], [166, 'back'], [10009, 'back'], [461, 'back'],
  [10252, 'start'], [179, 'start'], [415, 'play'], [19, 'pause'], [413, 'stop'], [178, 'stop'],
  [412, 'seekBack'], [417, 'seekForward'], [10232, 'previous'], [10233, 'next'],
]);
const android = new Map<number, TvAction>([
  [4, 'back'], [19, 'up'], [20, 'down'], [21, 'left'], [22, 'right'], [23, 'accept'],
  [85, 'start'], [86, 'stop'], [87, 'next'], [88, 'previous'], [89, 'seekBack'], [90, 'seekForward'],
  [126, 'play'], [127, 'pause'],
]);

export function tvBrowser(ua = navigator.userAgent) {
  return /Smart[-_ ]?TV|HbbTV|NetCast|Web[0O]S|Tizen|Android TV|Google ?TV|\bAFT\w+|CrKey|BRAVIA|Viera|\bTV;|Xbox|PlayStation/i.test(ua);
}

export function tvAction(event: KeyboardEvent, ua = navigator.userAgent): TvAction | undefined {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.isComposing) return;
  const named = keys.get(event.key);
  if (named) return named;
  if (event.key && event.key !== 'Unidentified') return;
  const code = event.keyCode || event.which;
  return (/Android|AFT\w+/i.test(ua) ? android.get(code) : undefined) ?? codes.get(code);
}

/** One physical press can arrive as both a Gamepad snapshot and a DOM key.
 * Only filter echoes from a different source, preserving fast taps and held arrows. */
export function inputGate() {
  const last = new Map<TvAction, { source: string; at: number }>();
  return (action: TvAction, source: string, at = performance.now()) => {
    const prev = last.get(action);
    if (prev && source !== prev.source && at - prev.at < 110) return false;
    last.set(action, { source, at });
    return true;
  };
}

export const useControllerStatus = create<{ unavailable: boolean }>(() => ({ unavailable: false }));

const preference = 'tf-remote-tv-mode';
export function readTvPreference() {
  try { return parseTvMode(localStorage.getItem(preference) ?? undefined); }
  catch { return 'auto' as const; }
}

export function setTvPreference(setting: TvModeSetting) {
  useTvMode.setState({ setting });
  try { localStorage.setItem(preference, setting); return true; }
  catch { return false; }
}

// Only the explicit input test subscribes. Never record typed characters,
// device identifiers or PINs, and never send diagnostics to the server.
export const TV_TEST_EVENT = 'tf-tv-test';
export type TestPress = { source: string; key: string; action?: TvAction };
export function testPress(press: TestPress) {
  if (!document.querySelector('[data-tv-test]')) return false;
  window.dispatchEvent(new CustomEvent<TestPress>(TV_TEST_EVENT, { detail: press }));
  return true;
}
