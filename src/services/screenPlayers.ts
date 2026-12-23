import { useLibraryStore } from '../store/useLibraryStore';
import { ApiError, type Caller } from '../lib/apiError';
import { createPlayers, type PlayerState, type PlayerSync, type PlayerCommand } from '../lib/players';
import type { Profile } from '../types/media';
import { receiverSettings, tookEffect } from '../lib/receiver';
import { useMusicPlayer } from '../music/player';
import { command } from './remotecontrol';
import { parties } from './watchparty';

export const players = createPlayers();
const local = 'desktop';
let connected = false;
let handling = false;

export function setConnected(value: boolean) {
  connected = value;
  if (value) players.drop(local);
}

export function acceptsPlayback() {
  const { playerSession, profileGate } = useLibraryStore.getState();
  return (
    !connected &&
    !profileGate &&
    !parties.current('desktop') &&
    receiverSettings().receive &&
    playerSession?.target.type !== 'live' &&
    !playerSession?.target.serverVideo
  );
}

function available() {
  const { activeProfile, settings, profileGate, playerPrompt, cast, playerSession } = useLibraryStore.getState();
  const target = playerSession?.target;
  return activeProfile &&
    settings.remote_access &&
    acceptsPlayback() &&
    !profileGate &&
    !playerPrompt &&
    !cast &&
    !useMusicPlayer.getState().playing &&
    target?.type !== 'live' &&
    !target?.extra &&
    !target?.alternate
    ? activeProfile
    : undefined;
}

function position(): PlayerState | undefined {
  const { playerSession: s, playerState: p, playback } = useLibraryStore.getState();
  if (s && s.target.type !== 'live' && s.target.id > 0 && p?.loaded && !p.eof) {
    return {
      type: s.target.type,
      id: s.target.id,
      time: Math.max(0, p.time),
      duration: Math.max(0, p.duration),
      paused: p.paused,
      title: s.title,
    };
  }
  if (!s && playback?.active && playback.type && playback.id && playback.length) {
    return {
      type: playback.type,
      id: playback.id,
      time: Math.max(0, playback.time ?? 0),
      duration: playback.length,
      paused: !!playback.paused,
      title: 'VLC playback',
    };
  }
}

type Start = (cmd: PlayerCommand) => Promise<unknown>;

/** The host is in-process. Only refresh it when someone asks for a player, with no idle polling. */
export function syncDesktop(caller: Caller, profile: Profile, start?: Start) {
  const active = available();
  if (!active) {
    players.disable(local);
    return;
  }
  if (active.id !== profile.id || handling) return;
  const name =
    receiverSettings().name || useLibraryStore.getState().settings.server_name || caller.pc || 'This computer';
  const sync = (state: PlayerState | undefined, ack?: string, failed?: boolean) =>
    players.route(local, name, profile.id, '/players/sync', { receive: true, state, ack, failed }) as PlayerSync;
  const cmd = sync(position()).command;
  if (!cmd || !start) return;
  handling = true;
  const run = async () => {
    const end = Date.now() + 16000;
    if (cmd.action === 'play') await start(cmd);
    else
      await command(caller, profile, cmd.action === 'resume' ? 'play' : cmd.action, cmd.position, {
        type: cmd.type,
        id: cmd.mediaId,
      });
    while (Date.now() < end && available()?.id === profile.id) {
      const state = position();
      const native = useLibraryStore.getState().playerSession && useLibraryStore.getState().playerState;
      const ready =
        cmd.action === 'stop' ||
        cmd.action === 'pause' ||
        !native ||
        (native.rendered !== false && !native.buffering && !native.seeking);
      if (ready && tookEffect(cmd, state)) {
        sync(state, cmd.id);
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 350));
    }
    throw Error('The player did not respond.');
  };
  void run()
    .catch(() => {
      if (available()?.id === profile.id) sync(position(), cmd.id, true);
      else players.disable(local);
    })
    .finally(() => {
      handling = false;
    });
}

export const localPlayers: import('../remote/PlayerPicker').ControlClient = async <T>(
  path: string,
  body: Record<string, unknown>,
) => {
  const { activeProfile, profileGate, settings } = useLibraryStore.getState();
  if (connected || !settings.remote_access || !activeProfile || profileGate || path === '/players/sync')
    throw new ApiError(403, 'Open a profile and enable browser access to use playback devices.');
  return players.route(local, 'This computer', activeProfile.id, path, body) as T;
};
