import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { MonitorPlay, Pause, Play, RefreshCw, Square, Tv } from 'lucide-react';
import Dialog from '../components/common/Dialog';
import { formatClock } from '../lib/format';
import { errorMessage } from '../lib/errors';
import type { Player, PlayerList, PlayerResult, PlayerSent } from '../lib/players';
import { PLAYER_LIFETIME } from '../lib/serverTypes';
import { useBackToClose } from './backStack';
import { remoteMedia } from './libraryClient';
import type { ControlClient } from '../lib/mediaClient';
import type { PlayerAuth } from './playerControl';
import { receiverSettings, saveReceiver } from '../lib/receiver';
import type { RemotePlayable } from './types';

export type { ControlClient } from '../lib/mediaClient';
function errorStatus(error: unknown) {
  return error && typeof error === 'object' && 'status' in error ? Number(error.status) : 0;
}

type Target = Pick<RemotePlayable, 'type' | 'id' | 'resume'>;
type Props = {
  prominent?: boolean;
  position?: () => number;
  hold?: () => void | (() => void);
  auth?: PlayerAuth;
  client?: ControlClient;
  target?: Target;
  moved?: () => void;
  close: () => void;
};

export function PlayOn({ prominent, auth, target, moved, client, hold, position }: Omit<Props, 'close'>) {
  const [open, setOpen] = useState(false);
  const label = moved ? 'Move playback' : target ? 'Play on another device' : 'Playback devices';
  return (
    <>
      <button
        type="button"
        aria-label={label}
        title={label}
        className={
          prominent
            ? 'nf-press nf-btn-info min-h-12 justify-center px-4 sm:px-6'
            : target
              ? 'nf-glass size-10 shrink-0'
              : 'nf-btn-ghost'
        }
        onClick={(e) => {
          e.stopPropagation();
          setOpen(true);
        }}
      >
        <MonitorPlay size={21} />
        {prominent ? 'Play on…' : !target ? label : null}
      </button>
      {open && (
        <PlayerPicker
          position={position}
          hold={hold}
          client={client}
          auth={auth}
          target={target}
          moved={moved}
          close={() => setOpen(false)}
        />
      )}
    </>
  );
}

export function PlayerPicker({ auth, client, target, moved, close, hold, position: currentTime }: Props) {
  const call: ControlClient = client ?? remoteMedia(() => {
    if (!auth) throw Error('Pick a profile first');
    return auth;
  }).control;
  const [players, show] = useState<Player[]>();
  const [message, tell] = useState('');
  const [busy, wait] = useState(false);
  const [retry, refresh] = useState(0);
  const [settings, change] = useState(receiverSettings);
  const mounted = useRef(true);
  const moving = useRef(false);
  const dismiss = () => {
    if (!moving.current) close();
  };
  const goBack = useBackToClose(!!auth, dismiss, () => moving.current);
  useEffect(() => {
    mounted.current = true;
    let timer: number | undefined;
    let active = true;
    async function update() {
      try {
        const result = await call<PlayerList>('/players/list', {});
        if (!active) return;
        show(result.players);
        timer = window.setTimeout(update, 3500);
      } catch (e) {
        if (active) tell(errorMessage(e));
      }
    }
    void update();
    return () => {
      active = false;
      mounted.current = false;
      clearTimeout(timer);
    };
  }, [retry, auth?.profile, auth?.key]);
  const send = async (p: Player, action: string, position?: number) => {
    // Keep seek and pause focusable during the round trip. Disabling the
    // focused button sends the next remote press to the dialog's close button.
    if (busy || moving.current) return;
    moving.current = !!moved && action === 'play';
    const resume = moving.current && hold?.();
    let sent = false;
    let safeToResume = false;
    wait(true);
    tell('Waiting for ' + p.name + '…');
    try {
      const { command } = await call<PlayerSent>('/players/send', {
        id: p.id,
        action,
        position,
        ...(action === 'play' && target && { type: target.type, mediaId: target.id }),
        ...(action !== 'play' && p.state && { type: p.state.type, mediaId: p.state.id }),
      });
      sent = true;
      const end = Date.now() + PLAYER_LIFETIME + 1000;
      while (Date.now() < end) {
        await new Promise((resolve) => window.setTimeout(resolve, 650));
        if (!mounted.current) return;
        let result: PlayerResult;
        try {
          result = await call<PlayerResult>('/players/result', { command });
        } catch (error) {
          if (Date.now() < end) continue;
          throw error;
        }
        const { status, delivered } = result;
        safeToResume = status === 'failed' || (status === 'expired' && delivered === false);
        if (status === 'pending') continue;
        if (status !== 'ok') throw Error('The device did not confirm playback. Check the other screen.');
        if (!mounted.current) return;
        if (action === 'play' && moved) {
          moving.current = false;
          goBack(moved);
          return;
        }
        tell(action === 'play' ? 'Playing on ' + p.name + '.' : '');
        refresh((n) => n + 1);
        return;
      }
      throw Error('No response. Try again on the other screen.');
    } catch (e) {
      if (mounted.current) {
        // A dropped response is not proof that the TV didn't start. Only
        // resume after a rejection, or expiry before delivery.
        const rejected = !sent && errorStatus(e) >= 400 && errorStatus(e) < 500;
        if (resume && (safeToResume || rejected)) resume();
        tell(errorMessage(e));
      }
    } finally {
      moving.current = false;
      if (mounted.current) wait(false);
    }
  };
  return createPortal(
    <div onClick={(e) => e.stopPropagation()}>
      <Dialog
        title={moved ? 'Move playback' : target ? 'Play on another device' : 'Playback devices'}
        size="sm"
        priority={245}
        backdropProps={moved ? { 'data-cast-dialog': 'move' } : undefined}
        onClose={dismiss}
        closeDisabled={busy && !!moved}
        focusKey={players?.length}
      >
        <div className="space-y-4">
          {players && !players.length && (
            <p className="text-sm text-nf-secondary">
              Open TruongFlix on another device and choose this profile to see it here.
            </p>
          )}
          {!players && !message && <p role="status">Looking for devices…</p>}
          {players?.map((p) => (
            <div key={p.id} className="space-y-2 rounded-lg bg-white/5 p-3">
              <div className="flex items-center gap-3">
                <Tv size={20} className="shrink-0" />
                <div className="min-w-0 flex-1">
                  <div className="truncate font-semibold">{p.name}</div>
                  <p className="truncate text-sm text-nf-secondary">
                    {p.state ? p.state.title + ' · ' + formatClock(p.state.time) : 'Ready'}
                  </p>
                </div>
                {target && (
                  <button
                    className="nf-btn-play"
                    disabled={busy}
                    onClick={() => {
                      const at = currentTime?.() ?? target.resume;
                      void send(p, 'play', at >= 0 ? at : undefined);
                    }}
                  >
                    {moved ? 'Move here' : 'Play here'}
                  </button>
                )}
              </div>
              {p.state && (
                <div className="flex items-center gap-2">
                  <button
                    className="nf-btn-ghost aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                    aria-disabled={busy || undefined}
                    aria-label="Back 10 seconds"
                    onClick={() => void send(p, 'seek', Math.max(0, p.state!.time - 10))}
                  >
                    −10
                  </button>
                  <button
                    className="nf-btn-info aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                    aria-disabled={busy || undefined}
                    aria-label={p.state.paused ? 'Resume' : 'Pause'}
                    onClick={() => void send(p, p.state!.paused ? 'resume' : 'pause')}
                  >
                    {p.state.paused ? <Play size={17} /> : <Pause size={17} />}
                  </button>
                  <button
                    className="nf-btn-ghost aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                    aria-disabled={busy || undefined}
                    aria-label="Forward 10 seconds"
                    onClick={() => void send(p, 'seek', Math.min(p.state!.duration, p.state!.time + 10))}
                  >
                    +10
                  </button>
                  <button
                    className="nf-btn-ghost"
                    disabled={busy}
                    aria-label="Stop"
                    onClick={() => void send(p, 'stop')}
                  >
                    <Square size={16} />
                  </button>
                </div>
              )}
            </div>
          ))}
          {message && (
            <p role="status" className="text-sm text-nf-secondary">
              {message}
            </p>
          )}
          {!target && (
            <div className="space-y-3 border-t border-white/15 pt-4">
              <button
                role="switch"
                aria-checked={settings.receive}
                className="flex w-full justify-between gap-3 py-2"
                onClick={() => {
                  saveReceiver(settings.name, !settings.receive);
                  change(receiverSettings());
                }}
              >
                <span>Allow control from this profile</span>
                <span className="text-nf-secondary">{settings.receive ? 'On' : 'Off'}</span>
              </button>
              <input
                className="w-full rounded bg-white/10 px-4 py-2"
                aria-label="Device name"
                placeholder="Device name"
                maxLength={48}
                value={settings.name}
                onChange={(e) => change({ ...settings, name: e.target.value })}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') e.currentTarget.blur();
                }}
                onBlur={() => saveReceiver(settings.name, settings.receive)}
              />
            </div>
          )}
          <button
            className="nf-btn-ghost"
            disabled={busy}
            onClick={() => {
              tell('');
              refresh((n) => n + 1);
            }}
          >
            <RefreshCw size={16} />
            Refresh
          </button>
        </div>
      </Dialog>
    </div>,
    document.fullscreenElement ?? document.body,
  );
}
