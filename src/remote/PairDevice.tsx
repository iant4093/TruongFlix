import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import Dialog from '../components/common/Dialog';
import DeviceQr from '../components/settings/DeviceQr';
import { errorMessage } from '../lib/errors';
import { api, setToken } from './api';
import { useBackToClose } from './backStack';
import { useNumberPad } from './ServerActions';
import TvDigits from './TvDigits';

type Ticket = { code: string; secret: string; expiresIn: number };
type Auth = { profile: number; key?: string };
type Confirm = (code: string, approve: boolean) => Promise<{ device?: string; ok?: boolean }>;

export function readPairCode() {
  return /^#pair=(\d{6})$/.exec(location.hash)?.[1];
}

export function PairScreen({ done, close }: { done: () => void; close: () => void }) {
  const [ticket, setTicket] = useState<Ticket>();
  const [error, fail] = useState('');
  const [attempt, refresh] = useState(0);
  const finish = useRef(done);
  finish.current = done;
  useBackToClose(true, close);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number | undefined;
    let secret: string | undefined;
    const cancel = () => {
      if (!secret) return;
      void api('/pair/cancel', { body: { secret }, keepalive: true, timeout: 4000 }).catch(() => {});
      secret = undefined;
    };
    async function start() {
      if (signal.aborted) return;
      try {
        const request = await api<Ticket>('/pair/start', { body: {}, signal, timeout: 8000 });
        if (!request.secret || !/^\d{6}$/.test(request.code))
          throw new Error('Use the server access code on this device.');
        secret = request.secret;
        if (signal.aborted) return cancel();
        setTicket(request);
        const end = Date.now() + Math.min(120, request.expiresIn) * 1000;
        async function check() {
          if (signal.aborted) return;
          try {
            if (Date.now() >= end) throw new Error('The code expired. Request a new one to continue.');
            const response = await api<{ token?: string; pending?: boolean }>('/pair/status', {
              body: { secret },
              signal,
              timeout: 8000,
            });
            if (signal.aborted) return;
            if (response.token) {
              secret = undefined;
              setToken(response.token);
              finish.current();
              return;
            }
            if (!response.pending) throw new Error('Request another code.');
            timer = window.setTimeout(check, 2000);
          } catch (e) {
            if (!signal.aborted) {
              cancel();
              fail(errorMessage(e));
            }
          }
        }
        timer = window.setTimeout(check, 1800);
      } catch (e) {
        if (!signal.aborted) fail(errorMessage(e));
      }
    }
    queueMicrotask(() => void start());
    return () => {
      clearTimeout(timer);
      controller.abort();
      cancel();
    };
  }, [attempt]);
  return (
    <Dialog title="Sign in with your phone" priority={146} size="sm" onClose={close} focusKey={error}>
      <div className="flex flex-col items-center gap-4 text-center">
        {error ? (
          <>
            <p role="alert" className="text-red-300">
              {error}
            </p>
            <button
              className="nf-btn-red"
              onClick={() => {
                fail('');
                setTicket(undefined);
                refresh((n) => n + 1);
              }}
            >
              New code
            </button>
          </>
        ) : ticket ? (
          <>
            <DeviceQr text={location.origin + '/#pair=' + ticket.code} label="Scan to link this device" />
            <div className="text-4xl font-bold tabular-nums tracking-[0.18em]">{ticket.code}</div>
            <p>
              Scan the QR code or open your profile menu on a signed-in device and choose <b>Link a device</b>.
            </p>
            <p className="text-sm text-nf-secondary">Approve from the owner profile within two minutes.</p>
          </>
        ) : (
          <p role="status">Getting a code…</p>
        )}
        <button className="nf-btn-ghost" onClick={close}>
          Use access code
        </button>
      </div>
    </Dialog>
  );
}

/** Scanning only previews a request. The owner must recognize the code and explicitly approve. */
export function LinkDevice({
  auth,
  confirm,
  initial = '',
  close,
  chooseOwner,
}: {
  auth?: Auth;
  confirm?: Confirm;
  initial?: string;
  close: () => void;
  chooseOwner?: () => void;
}) {
  const [code, enter] = useState(initial);
  const [device, show] = useState('');
  const [busy, wait] = useState(false);
  const [error, fail] = useState('');
  const [done, linked] = useState(false);
  const remote = useNumberPad();
  const next = useRef<HTMLButtonElement>(null);
  useBackToClose(!!auth || !!chooseOwner, close);
  const submit = async (approve: boolean) => {
    if (busy || code.length !== 6 || (approve && !device)) return;
    wait(true);
    fail('');
    try {
      const reply = confirm
        ? await confirm(code, approve)
        : await api<{ device?: string; ok?: boolean }>(approve ? '/pair/approve' : '/pair/inspect', {
            body: { ...auth, code },
          });
      if (approve && reply.ok) linked(true);
      else if (!approve && reply.device) show(reply.device);
      else throw new Error('Check the code and try again.');
    } catch (e) {
      fail(errorMessage(e));
      show('');
    } finally {
      wait(false);
    }
  };
  useEffect(() => {
    if (code.length === 6 && !device && !busy) next.current?.focus();
  }, [code, device, busy]);
  return createPortal(
    <Dialog title="Link a device" priority={147} size="sm" onClose={close} focusKey={done || device || error}>
      <div className="flex flex-col items-center gap-4 text-center">
        {chooseOwner ? (
          <>
            <p>Choose the owner profile to link this device.</p>
            <button className="nf-btn-play" onClick={chooseOwner}>
              Choose profile
            </button>
          </>
        ) : done ? (
          <>
            <p role="status">Approved. Choose a profile on the other device.</p>
            <button className="nf-btn-play" onClick={close}>
              Done
            </button>
          </>
        ) : device ? (
          <>
            <p>
              Sign in on <strong>{device}</strong>?
            </p>
            <strong className="text-3xl tracking-widest">{code}</strong>
            <p className="text-sm text-nf-secondary">
              Approve only if this code is on your own screen. This device will have access to your server.
            </p>
            <div className="flex gap-3">
              <button className="nf-btn-ghost" disabled={busy} onClick={close}>
                Cancel
              </button>
              <button className="nf-btn-red" disabled={busy} onClick={() => void submit(true)}>
                Approve
              </button>
            </div>
          </>
        ) : (
          <>
            <p>Enter the temporary code shown on your other screen.</p>
            {remote ? (
              <TvDigits label="Link code" length={6} value={code} disabled={busy} onChange={enter} />
            ) : (
              <input
                aria-label="Link code"
                inputMode="numeric"
                autoFocus
                autoComplete="off"
                value={code}
                disabled={busy}
                onChange={(e) => enter(e.target.value.replace(/\D/g, '').slice(0, 6))}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void submit(false);
                  }
                }}
                className="w-52 rounded bg-white/10 px-3 py-2 text-center text-2xl tracking-widest"
              />
            )}
            {error && (
              <p role="alert" className="text-red-300">
                {error}
              </p>
            )}
            <button
              ref={next}
              className="nf-btn-play"
              disabled={busy || code.length !== 6}
              onClick={() => void submit(false)}
            >
              Check device
            </button>
          </>
        )}
      </div>
    </Dialog>,
    document.body,
  );
}
