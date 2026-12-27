import { ensureVisible, focusedSecondary, initialTarget, isActivatable, navigableIn, scopeRoot, stepHorizontalInput } from '../lib/spatialNav';
import * as music from '../music/player';
import { directions, type TvAction } from './tvInput';

// Go through the same keyboard handlers as native keys, including portalled
// dropdowns. Synthetic key events don't perform browser default actions.
const translated = new WeakSet<KeyboardEvent>();
export const isTranslated = (event: KeyboardEvent) => translated.has(event);

function send(key: string, target: Element = document.activeElement ?? document.body) {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, composed: true });
  translated.add(event);
  const free = target.dispatchEvent(event);
  target.dispatchEvent(new KeyboardEvent('keyup', { key, bubbles: true, cancelable: true, composed: true }));
  return free;
}

function moveTab(root: HTMLElement, step: number) {
  const group = document.activeElement?.closest<HTMLElement>('[data-library-tabs], [data-media-tabs], [data-nav-tabs]')
    ?? root.querySelector<HTMLElement>('[data-nav-tabs]');
  if (!group || !root.contains(group)) return;
  const tabs = navigableIn(group);
  const current = tabs.findIndex(el => el.matches('[aria-current="page"],[aria-selected="true"],[aria-pressed="true"]'));
  const next = tabs[(current + step + tabs.length) % tabs.length];
  if (!next) return;
  next.focus({ preventScroll: true });
  ensureVisible(next);
  next.click();
}

function media(action: TvAction, root: HTMLElement) {
  const player = root.closest<HTMLElement>('[data-tv-player]') ?? (root.querySelector('video.trailer-video') ? root : null);
  const video = player?.querySelector('video');
  if (video) {
    if (action === 'stop') send('Escape');
    else if (action === 'start' || action === 'play' || action === 'pause') {
      if (action !== 'start' && (action === 'pause') === video.paused) return true;
      if (player?.hasAttribute('data-tv-player') && player.tagName !== 'DIALOG') send(' ', document.body);
      else player?.querySelector<HTMLButtonElement>('[data-nav-autofocus]')?.click();
    } else if (action === 'seekBack' || action === 'seekForward') {
      if (player?.tagName === 'DIALOG') return false;
      if (player?.hasAttribute('data-tv-player')) send(action === 'seekBack' ? 'j' : 'l', document.body);
      else if (Number.isFinite(video.duration)) video.currentTime = Math.max(0, Math.min(video.duration, video.currentTime + (action === 'seekBack' ? -10 : 10)));
    } else if (action === 'next' && player?.hasAttribute('data-tv-player')) send('n', document.body);
    else return false;
    return true;
  }
  if (!music.useMusicPlayer.getState().track) return false;
  switch (action) {
    case 'start': music.toggle(); break;
    case 'play': music.resume(); break;
    case 'pause': case 'stop': music.pause(); break;
    case 'seekForward': case 'seekBack': music.seek(music.musicClock() + (action === 'seekBack' ? -10 : 10)); break;
    case 'next': music.next(); break;
    case 'previous': music.previous(); break;
    default: return false;
  }
  return true;
}

export function runTvAction(action: TvAction) {
  const root = scopeRoot();
  const active = document.activeElement;
  if (action in directions) {
    const key = directions[action as keyof typeof directions];
    if (!send(key) || (action !== 'left' && action !== 'right')) return;
    stepHorizontalInput(active, action === 'right' ? 1 : -1);
    return;
  }
  switch (action) {
    case 'accept': {
      if (!active || active === document.body || active === root || (!root.contains(active) && !active.closest('[role="menu"]'))) {
        if (root.matches('[data-tv-player]') && !root.matches('dialog')) send(' ', document.body);
        else {
          const first = initialTarget(root);
          first?.focus({ preventScroll: true });
          if (first) ensureVisible(first);
        }
        return;
      }
      if (send('Enter', active) && active.isConnected && isActivatable(active)) active.click();
      return;
    }
    case 'back': case 'select': send('Escape'); return;
    case 'prevTab': case 'nextTab': moveTab(root, action === 'prevTab' ? -1 : 1); return;
    case 'search': {
      if (root.matches('[data-tv-player]')) return;
      const input = root.querySelector<HTMLInputElement>('#library-search input, input[type="search"]');
      if (input) input.focus();
      else root.querySelector<HTMLButtonElement>('button[aria-label="Search"]')?.click();
      return;
    }
    case 'secondary': {
      if (root.matches('[data-tv-player]')) send('a', document.body);
      else {
        const button = focusedSecondary(root) ?? (root === document.body ? null : root.querySelector<HTMLElement>('[data-tv-secondary]'));
        if (button && button.getAttribute('aria-disabled') !== 'true') button.click();
      }
      return;
    }
    default: media(action, root);
  }
}
