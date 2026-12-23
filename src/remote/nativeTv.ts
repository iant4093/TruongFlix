import { useEffect } from 'react';
import type { TvAction } from './tvInput';

export const nativeTv = typeof navigator !== 'undefined' && /TruongFlixTV\//.test(navigator.userAgent);
export const vegaTv = nativeTv && navigator.userAgent.includes('VegaTV/');
export function vegaMessage(message: 'ready' | 'chooser') {
  if (!vegaTv) return;
  (window as Window & { ReactNativeWebView?: { postMessage: (message: string) => void } })
    .ReactNativeWebView?.postMessage(message);
}

export const NATIVE_INPUT = 'tf-tv-input';
export const NATIVE_PAUSE = 'tf-tv-background';
export type NativeInput = { action: TvAction; release?: boolean; repeat?: boolean; controller?: boolean };

/** Only leave the profile after any nested browser, menu or player has handled Back. */
export function useTvHomeBack(home: boolean, leave: () => void) {
  useEffect(() => {
    const desktop = (window as Window & { __TRUONGFLIX_CLIENT__?: boolean }).__TRUONGFLIX_CLIENT__;
    if (!(nativeTv || desktop) || !home) return;
    function back(e: KeyboardEvent) {
      if (e.key !== 'Escape' || e.defaultPrevented || history.state?.tf ||
          document.querySelector('dialog[open], [aria-modal="true"], [role="menu"]:not([hidden]), [data-tv-test], [data-tv-player]')) return;
      e.preventDefault();
      leave();
    }
    window.addEventListener('keydown', back);
    return () => window.removeEventListener('keydown', back);
  }, [home, leave]);
}

// Native controllers already arrive via Android's input dispatcher. Polling
// navigator.getGamepads as well would deliver some presses twice.
export function prepareTvWindow() {
  if (!nativeTv) return;
  if (location.hash === '#tf-tv-sign-in') {
    localStorage.removeItem('tf-remote-token');
    sessionStorage.removeItem('tf-remote-who');
    history.replaceState(history.state, '', location.pathname + location.search);
  }
  document.documentElement.classList.add('tf-native-tv');
  if (vegaTv) document.documentElement.classList.add('tf-vega-tv');
  document.querySelector('meta[name="viewport"]')?.setAttribute('content', 'width=1280, viewport-fit=cover');
  window.addEventListener(NATIVE_PAUSE, () => {
    for (const player of document.querySelectorAll<HTMLMediaElement>('audio,video')) player.pause();
  });
}
