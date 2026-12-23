import { playbackSpeeds } from '../../lib/profileSync';

/** The browser and native player use the same speed steps as the Settings menu. */
export function stepSpeed(key: string, current: number, set: (speed: number) => void) {
  const delta = key === '>' || key === '.' ? 1 : key === '<' || key === ',' ? -1 : 0;
  if (!delta) return false;
  const index = playbackSpeeds.indexOf(current);
  const next = playbackSpeeds[index + delta];
  if (index >= 0 && next !== undefined) set(next);
  return true;
}

/** Let focused controls handle their own keyboard input before player shortcuts. */
export function isPlayerShortcut(event: KeyboardEvent) {
  if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return false;
  // Move playback is portalled outside the player. Its own Back and navigation
  // handlers must run before a player shortcut can seek or close the video.
  if (document.querySelector('[data-cast-dialog="move"]')) return false;
  if (event.target instanceof Element && event.target.closest('[data-tv-keyboard]')) return false;
  if (event.key === 'Escape') return true;
  const target = event.target;
  if (!(target instanceof Element)) return true;
  if (target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="listbox"], [role="slider"]')) return false;
  if (event.key !== ' ' && event.key !== 'Enter') return true;
  const control = target.closest('button, a[href], [role="button"]');
  if (!control) return true;
  // Only a control reached with the keyboard (or a TV remote) keeps Space/Enter. One that merely
  // kept focus from a mouse click used to take them: Space after clicking "Forward 10s" jumped
  // again instead of pausing. It loses focus, so the key doesn't also click it.
  if (control.matches(':focus-visible')) return false;
  if (control instanceof HTMLElement) control.blur();
  return true;
}

export const playerControlTitles = {
  play: 'Play (Space)',
  pause: 'Pause (Space)',
  rewind: 'Back 10 seconds (←)',
  forward: 'Forward 10 seconds (→)',
  chapters: 'Chapters (C)',
  tracks: 'Audio & Subtitles (A)',
  fullscreen: 'Full screen (F)',
  exitFullscreen: 'Exit full screen (F)',
  mute: 'Mute (M)',
  unmute: 'Unmute (M)',
  skipIntro: 'Skip Intro (S)',
  skipRecap: 'Skip Recap (S)',
};
