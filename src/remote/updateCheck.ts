import { useMusicPlayer } from '../music/player';
import { downloading } from './offline';

/**
 * Picks up a new version of the browser app after the PC's TruongFlix updates.
 *
 * A phone can keep the browser app (especially one added to the home screen) open for days without
 * reloading it, so it went on running the old version, and showing lyrics it had fetched before the
 * update, long after the desktop app had moved on. When the app comes back to the front (and every
 * so often), it compares its own script with the one the PC serves now, and reloads when they
 * differ, but only while nothing is playing, so music or a video is never cut off.
 */

/** The app's own script, which has a new name in every build. */
function scriptOf(doc: Document): string | null {
  const el = doc.querySelector<HTMLScriptElement>('script[type="module"][src]');
  return el ? new URL(el.getAttribute('src')!, location.href).pathname : null;
}

export async function serverHasNewVersion(): Promise<boolean> {
  const mine = scriptOf(document);
  if (!mine) return false;
  const res = await fetch(location.pathname, { cache: 'no-store', credentials: 'same-origin' });
  if (!res.ok) return false;
  const theirs = scriptOf(new DOMParser().parseFromString(await res.text(), 'text/html'));
  return !!theirs && theirs !== mine;
}

// Check again after the network round trip. A user can open an editor or
// start typing while the server is still responding. Controlled inputs can
// update defaultValue on each render, so value !== defaultValue isn't enough.
function busy() {
  if (useMusicPlayer.getState().playing || downloading() ||
      document.querySelector('video,dialog[open],[aria-modal="true"],[role="dialog"],[role="alertdialog"],form,[contenteditable="true"]') ||
      [...document.querySelectorAll('audio')].some(m => !m.paused)) return true;
  return [...document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input,textarea')].some(field =>
    !field.disabled && !field.readOnly && !['hidden', 'range', 'button', 'submit', 'reset'].includes(field.type) &&
    (field === document.activeElement || (field instanceof HTMLInputElement && ['checkbox', 'radio'].includes(field.type)
      ? field.checked !== field.defaultChecked : !!field.value || !!field.defaultValue)));
}

let checking = false;
export async function checkForUpdate(reload = () => location.reload()) {
  if (checking || document.visibilityState !== 'visible' || busy()) return;
  checking = true;
  try {
    if ((await serverHasNewVersion()) && document.visibilityState === 'visible' && !busy()) reload();
  } catch {
    /* the PC isn't reachable right now: try again next time */
  } finally {
    checking = false;
  }
}

export function startUpdateCheck() {
  if (import.meta.env.DEV) return;
  document.addEventListener('visibilitychange', () => void checkForUpdate());
  window.setInterval(() => void checkForUpdate(), 10 * 60_000);
}
