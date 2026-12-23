import type { PlayerState, PlayerCommand } from './players';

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
export function tookEffect(command: PlayerCommand, state?: PlayerState) {
  if (command.action === 'stop') return !state;
  if (!state || state.id !== command.mediaId || state.type !== command.type) return false;
  switch (command.action) {
    case 'play':
    case 'resume':
      return !state.paused;
    case 'pause':
      return state.paused;
    case 'seek':
      return Math.abs(state.time - (command.position ?? 0)) < 3;
  }
}
