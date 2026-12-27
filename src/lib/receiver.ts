import type { PlayerState, PlayerCommand } from './players';
import { PLAYER_LIFETIME, SEEK_TOLERANCE } from './serverTypes';

// Leave room for a poll on either side of the receiver's work.
export const RECEIVER_TIMEOUT = PLAYER_LIFETIME - 5000;

/** Count the poll round trip and leave a second to acknowledge a rendered frame. */
export function receiverDeadline(requested: number, remainingMs?: number) {
  return requested + (remainingMs == null ? RECEIVER_TIMEOUT : Math.min(RECEIVER_TIMEOUT, Math.max(0, remainingMs - 1000)));
}

const ENABLED = 'tf-player-control';
const NAME = 'tf-player-name';
export const receiverSettings = () => ({
  receive: localStorage.getItem(ENABLED) !== 'off',
  name: localStorage.getItem(NAME) ?? '',
});
export function saveReceiver(name: string, receive: boolean) {
  localStorage.setItem(ENABLED, receive ? 'on' : 'off');
  localStorage.setItem(NAME, name.trim().slice(0, 48));
  window.dispatchEvent(new Event('tf-player-settings'));
}

/** Require the player to confirm a command. Sending a play request alone never stops the source. */
export function tookEffect(command: PlayerCommand, state?: PlayerState, ready = true) {
  if (command.action === 'stop') return !state;
  if (!state || state.id !== command.mediaId || state.type !== command.type) return false;
  if (command.action !== 'pause' && !ready) return false;
  switch (command.action) {
    case 'play':
    case 'resume':
      return !state.paused;
    case 'pause':
      return state.paused;
    case 'seek':
      return Math.abs(state.time - (command.position ?? 0)) < SEEK_TOLERANCE;
  }
}
