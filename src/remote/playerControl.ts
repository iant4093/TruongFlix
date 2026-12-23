import { useEffect, useRef } from 'react';
import { api, ApiStatusError } from './api';
import type { PlayerState, PlayerCommand, PlayerSync } from '../lib/players';
import type { RemotePlayable } from './types';
import { desktopClient } from './ServerActions';
import { receiverSettings, tookEffect } from '../lib/receiver';

export type PlayerAuth = { profile: number; key?: string };
export type ScreenPlayer = {
  native?: boolean;
  ready?: () => boolean;
  replace?: (target: RemotePlayable) => void;
  state: () => PlayerState | undefined;
  control: (command: PlayerCommand) => Promise<void> | void;
  busy?: boolean;
};

let player: ScreenPlayer | undefined;
export function useScreenPlayer(screen: ScreenPlayer | undefined) {
  const next = useRef(screen);
  next.current = screen;
  useEffect(() => {
    if (!screen) return;
    const live: ScreenPlayer = {
      get native() {
        return next.current?.native;
      },
      get ready() {
        return next.current?.ready;
      },
      get busy() {
        return next.current?.busy;
      },
      get replace() {
        return next.current?.replace;
      },
      state: () => next.current?.state(),
      control: (command) => next.current?.control(command),
    };
    player = live;
    return () => {
      if (player === live) player = undefined;
    };
  }, [!!screen]);
}

export function useScreenReceiver(
  auth: PlayerAuth | undefined,
  blocked: boolean,
  play: (target: RemotePlayable) => void,
) {
  const current = useRef({ play, blocked });
  current.current = { play, blocked };
  useEffect(() => {
    if (!auth) return;
    let busy = false,
      retired = false,
      advertised = false;
    let timer: number | undefined;
    let pending: PlayerCommand | undefined;
    let receivedAt = 0;
    let failed = false;
    const controller = new AbortController();
    const canReceive = () =>
      receiverSettings().receive &&
      !current.current.blocked &&
      !player?.busy &&
      (!document.hidden || !!player?.native || !!document.pictureInPictureElement) &&
      !document.querySelector('[data-live-browser],dialog[data-tv-player], video.trailer-video, [data-tv-digits]');
    async function sync() {
      if (retired || busy) return;
      busy = true;
      clearTimeout(timer);
      try {
        const receive = canReceive();
        if (!receive && !advertised && !pending) return;
        const state = player?.state();
        const ready =
          pending &&
          tookEffect(pending, state) &&
          (pending.action === 'stop' || pending.action === 'pause' || player?.ready?.() !== false);
        const reject = failed || (!!pending && Date.now() - receivedAt > 15000) || !receive;
        const ack = pending && (ready || reject) ? pending.id : undefined;
        const body = {
          ...auth,
          name: receiverSettings().name || (desktopClient() ? 'TruongFlix Desktop' : undefined),
          receive,
          state: receive ? state : undefined,
          ack,
          failed: ack && !ready && reject ? true : undefined,
        };
        const result = await api<PlayerSync>('/players/sync', { body, signal: controller.signal, timeout: 6000 });
        if (retired) return;
        advertised = receive;
        if (ack) {
          pending = undefined;
          failed = false;
        }
        const cmd = result.command;
        if (!cmd) {
          pending = undefined;
          failed = false;
          return;
        }
        if (!canReceive() || pending?.id === cmd.id) return;
        pending = cmd;
        receivedAt = Date.now();
        failed = false;
        if (cmd.action === 'play' && cmd.type && cmd.mediaId) {
          const next = { type: cmd.type, id: cmd.mediaId, resume: cmd.position ?? -1, label: 'Play on this device' };
          (player?.replace ?? current.current.play)(next);
        } else {
          const playing = player?.state();
          if (player && playing && playing.id === cmd.mediaId && playing.type === cmd.type) {
            try {
              await player.control(cmd);
            } catch {
              failed = true;
            }
          } else failed = true;
        }
      } catch (e) {
        if (e instanceof ApiStatusError && (e.status === 404 || e.status === 403)) retired = true;
      } finally {
        busy = false;
        if (!retired) timer = window.setTimeout(sync, pending ? 450 : 3000);
      }
    }
    const refresh = () => void sync();
    const changes = () => {
      if (!busy) refresh();
    };
    const leave = () => {
      if (advertised)
        void api('/players/sync', { body: { ...auth, receive: false }, keepalive: true, timeout: 3000 }).catch(
          () => {},
        );
      advertised = false;
    };
    window.addEventListener('tf-player-settings', refresh);
    window.addEventListener('tf-player-refresh', changes);
    window.addEventListener('pagehide', leave);
    document.addEventListener('visibilitychange', refresh);
    queueMicrotask(refresh);
    return () => {
      retired = true;
      clearTimeout(timer);
      controller.abort();
      window.removeEventListener('tf-player-settings', refresh);
      window.removeEventListener('tf-player-refresh', changes);
      window.removeEventListener('pagehide', leave);
      document.removeEventListener('visibilitychange', refresh);
      leave();
    };
  }, [auth?.key, auth?.profile]);
  useEffect(() => {
    window.dispatchEvent(new Event('tf-player-refresh'));
  }, [blocked]);
}
