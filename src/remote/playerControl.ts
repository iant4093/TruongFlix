import { useEffect, useRef } from 'react';
import { api, ApiStatusError } from './api';
import type { PlayerState, PlayerCommand, PlayerSync } from '../lib/players';
import type { RemotePlayable } from './types';
import { desktopClient } from './ServerActions';
import { receiverDeadline, receiverSettings, tookEffect } from '../lib/receiver';

export type PlayerAuth = { profile: number; key?: string };
export type ScreenPlayer = {
  native?: boolean;
  ready?: () => boolean;
  replace?: (target: RemotePlayable) => void;
  state: () => PlayerState | undefined;
  control: (command: PlayerCommand) => Promise<void> | void;
  busy?: boolean;
};

// A compatibility fallback may clone its target. Symbols survive that copy
// without leaking this local operation to a server or a persisted queue.
const transfer = Symbol('playback transfer');
export const handoffSignal = (target: RemotePlayable) =>
  (target as RemotePlayable & { [transfer]?: AbortSignal })[transfer];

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
    let visit = 0;
    let pending: PlayerCommand | undefined;
    let deadline = 0;
    let opening: AbortController | undefined;
    let expiry: number | undefined;
    const release = (cancel: boolean) => {
      clearTimeout(expiry);
      if (cancel) opening?.abort();
      opening = undefined;
    };
    let failed = false;
    const armExpiry = () => {
      clearTimeout(expiry);
      expiry = window.setTimeout(() => {
        failed = true;
        release(true);
      }, Math.max(0, deadline - Date.now()));
    };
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
      const started = visit;
      clearTimeout(timer);
      try {
        const receive = canReceive();
        if (!receive && !advertised && !pending) return;
        const state = player?.state();
        const reject = failed || (!!pending && Date.now() >= deadline) || !receive;
        if (reject) release(true);
        const ready = !reject && pending && tookEffect(pending, state, player?.ready?.());
        const ack = pending && (ready || reject) ? pending.id : undefined;
        const body = {
          ...auth,
          name: receiverSettings().name || (desktopClient() ? 'TruongFlix Desktop' : undefined),
          receive,
          state: receive ? state : undefined,
          ack,
          failed: ack && !ready && reject ? true : undefined,
        };
        // Once playback has started, allow an acknowledgement sent before
        // the deadline to come back even if the response itself runs late.
        if (ready) clearTimeout(expiry);
        const polledAt = Date.now();
        const result = await api<PlayerSync>('/players/sync', { body, signal: controller.signal, timeout: 6000 });
        if (retired || started !== visit) return;
        advertised = receive;
        const cmd = result.command;
        if (pending && pending.id !== cmd?.id) {
          release(!ack || !ready || result.accepted === false);
          pending = undefined;
          failed = false;
        }
        if (pending && pending.id === cmd?.id) {
          if (ready && opening) armExpiry();
          return;
        }
        if (!cmd || !canReceive()) return;
        pending = cmd;
        // Account for time already spent waiting to be polled, and leave a
        // margin for the first rendered frame to be acknowledged.
        deadline = receiverDeadline(polledAt, result.remainingMs);
        failed = Date.now() >= deadline;
        if (failed) return;
        if (cmd.action === 'play' && cmd.type && cmd.mediaId) {
          opening = new AbortController();
          const existing = player;
          const next = { type: cmd.type, id: cmd.mediaId, resume: cmd.position ?? -1, label: 'Play on this device',
            [transfer]: opening.signal };
          if (existing && state?.type === cmd.type && state.id === cmd.mediaId) {
            // In-place seek/resume does not mount a new target.
            opening.signal.addEventListener('abort', () => {
              const now = existing.state();
              if (existing === player && now?.id === cmd.mediaId && now?.type === cmd.type) {
                void Promise.resolve().then(() => existing.control({ ...cmd, action: 'pause' })).catch(() => {});
              }
            }, { once: true });
          }
          armExpiry();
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
        if (retired || started !== visit) return;
        if (opening) armExpiry();
        if (e instanceof ApiStatusError && (e.status === 404 || e.status === 403)) {
          release(true);
          retired = true;
        }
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
      visit++;
      release(true);
      pending = undefined;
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
