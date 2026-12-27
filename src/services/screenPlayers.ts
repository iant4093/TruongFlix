import { useLibraryStore } from '../store/useLibraryStore';
import { ApiError, type Caller } from '../lib/apiError';
import type { PlayerState, PlayerSync, PlayerCommand } from '../lib/players';
import { invoke } from '@tauri-apps/api/core';
import { localMedia } from './libraryHost';
import type { Profile } from '../types/media';
import { receiverDeadline, receiverSettings, tookEffect } from '../lib/receiver';
import { useMusicPlayer } from '../music/player';
import { command } from './remotecontrol';
import { useDesktopParty } from './watchpartyDesktop';

export function disconnectPlayer(receiverOnly = false) {
  handling?.abort();
  return invoke<void>('disconnect_local_player', { receiverOnly }).catch(() => {});
}
let connected = false;
let handling: AbortController | undefined;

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

type Start = (cmd: PlayerCommand, guard: () => AbortSignal) => Promise<unknown>;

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
  const requested = Date.now();
  const { command: cmd, remainingMs } = await sync(position());
  if (available()?.id !== profile.id) return disconnectPlayer(true);
  if (!cmd || !start || handling) return;
  const operation = new AbortController();
  handling = operation;
  const end = receiverDeadline(requested, remainingMs);
  const guard = () => {
    if (operation.signal.aborted || Date.now() >= end || available()?.id !== profile.id)
      throw Error('The player did not respond.');
    return operation.signal;
  };
  const checkSettings = () => {
    if (!receiverSettings().receive) operation.abort();
  };
  window.addEventListener('tf-player-settings', checkSettings);
  const timeout = setTimeout(() => operation.abort(), Math.max(0, end - Date.now()));
  const run = async () => {
    guard();
    if (cmd.action === 'play') {
      // The source can be on a sleeping share. Release the receiver promptly
      // and keep the guard on the deferred launch even after we stop waiting.
      const cancelled = new Promise<never>((_, reject) => {
        operation.signal.addEventListener('abort', () => reject(Error('Playback request ended.')), { once: true });
      });
      await Promise.race([start(cmd, guard), cancelled]);
    } else {
      await command(caller, profile, cmd.action === 'resume' ? 'play' : cmd.action, cmd.position, {
        type: cmd.type,
        id: cmd.mediaId,
      });
    }
    for (;;) {
      guard();
      const state = position();
      const native = useLibraryStore.getState().playerSession && useLibraryStore.getState().playerState;
      const ready = !native || (native.rendered !== false && !native.buffering && !native.seeking);
      if (tookEffect(cmd, state, ready)) {
        clearTimeout(timeout);
        const { accepted } = await sync(state, cmd.id);
        if (accepted === false) operation.abort();
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(350, end - Date.now())));
    }
  };
  void run()
    .catch(() => {
      operation.abort();
      if (available()?.id === profile.id) return sync(position(), cmd.id, true).catch(() => {});
      return disconnectPlayer(true);
    })
    .finally(() => {
      clearTimeout(timeout);
      window.removeEventListener('tf-player-settings', checkSettings);
      handling = undefined;
    });
}

export const localPlayers: import('../lib/mediaClient').ControlClient = async (path, body) => {
  const { activeProfile, profileGate, settings } = useLibraryStore.getState();
  if (connected || !settings.remote_access || !activeProfile || profileGate)
    throw new ApiError(403, 'Open a profile and enable browser access to use playback devices.');
  return localMedia(() => activeProfile.id).control(path, body);
};
