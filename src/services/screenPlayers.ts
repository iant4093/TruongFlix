import { useLibraryStore } from '../store/useLibraryStore';
import { ApiError, type Caller } from '../lib/apiError';
import type { PlayerState, PlayerSync, PlayerCommand } from '../lib/players';
import { invoke } from '@tauri-apps/api/core';
import { localMedia } from './libraryHost';
import type { Profile } from '../types/media';
import { RECEIVER_TIMEOUT, receiverSettings, tookEffect } from '../lib/receiver';
import { useMusicPlayer } from '../music/player';
import { command } from './remotecontrol';
import { useDesktopParty } from './watchpartyDesktop';

export function disconnectPlayer(receiverOnly = false) {
  return invoke<void>('disconnect_local_player', { receiverOnly }).catch(() => {});
}
let connected = false;
let handling = false;

export function setConnected(value: boolean) {
  connected = value;
  if (value) void disconnectPlayer();
}

export function acceptsPlayback() {
  const { playerSession, profileGate } = useLibraryStore.getState();
  return (
    !connected &&
    !profileGate &&
    !useDesktopParty.getState().state &&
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
export async function syncDesktop(caller: Caller, profile: Profile, start?: Start) {
  const active = available();
  if (!active) {
    return disconnectPlayer(true);
  }
  if (active.id !== profile.id || handling) return;
  const name =
    receiverSettings().name || useLibraryStore.getState().settings.server_name || caller.pc || 'This computer';
  const client = localMedia(() => profile.id);
  const sync = (state: PlayerState | undefined, ack?: string, failed?: boolean) =>
    client.post<PlayerSync>('/players/sync', { receive: true, name, state, ack, failed });
  const cmd = (await sync(position())).command;
  if (available()?.id !== profile.id) return disconnectPlayer(true);
  if (!cmd || !start || handling) return;
  handling = true;
  const run = async () => {
    const end = Date.now() + RECEIVER_TIMEOUT;
    if (cmd.action === 'play') await start(cmd);
    else
      await command(caller, profile, cmd.action === 'resume' ? 'play' : cmd.action, cmd.position, {
        type: cmd.type,
        id: cmd.mediaId,
      });
    while (Date.now() < end && available()?.id === profile.id) {
      const state = position();
      const native = useLibraryStore.getState().playerSession && useLibraryStore.getState().playerState;
      const ready = !native || (native.rendered !== false && !native.buffering && !native.seeking);
      if (tookEffect(cmd, state, ready)) {
        await sync(state, cmd.id);
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 350));
    }
    throw Error('The player did not respond.');
  };
  void run()
    .catch(() => {
      if (available()?.id === profile.id) return sync(position(), cmd.id, true).catch(() => {});
      return disconnectPlayer(true);
    })
    .finally(() => {
      handling = false;
    });
}

export const localPlayers: import('../lib/mediaClient').ControlClient = async (path, body) => {
  const { activeProfile, profileGate, settings } = useLibraryStore.getState();
  if (connected || !settings.remote_access || !activeProfile || profileGate)
    throw new ApiError(403, 'Open a profile and enable browser access to use playback devices.');
  return localMedia(() => activeProfile.id).control(path, body);
};
