import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { Loader2, ShieldCheck, X } from 'lucide-react';
import type { CheckClient, CheckStatus } from '../../lib/following';
import { useBackToClose } from '../../remote/backStack';
import Dialog from './Dialog';

type Access = { status: CheckStatus; begin: () => void };
const Checks = createContext<Access | null>(null);

export function CheckBadge() {
  return useContext(Checks)?.status.count ? (
    <span className="absolute right-0 top-0 size-2.5 rounded-full bg-amber-300 ring-2 ring-black" />
  ) : null;
}

export function CheckNotice({ dismiss }: { dismiss?: () => void }) {
  const access = useContext(Checks);
  const inline = !dismiss;
  useEffect(() => {
    if (inline) window.dispatchEvent(new Event('tf-auto-check-refresh'));
  }, [inline]);
  if (!access?.status.count) return null;
  const { count, busy } = access.status;
  return (
    <section
      data-auto-notice=""
      data-nav-row=""
      className="mb-4 flex flex-wrap items-center gap-3 rounded-xl border border-white/10 bg-[#262626] p-4"
    >
      <ShieldCheck size={22} className="shrink-0 text-amber-300" />
      <div role="status" className="min-w-[11rem] flex-1">
        <p className="text-sm font-bold">Verify auto-downloads</p>
        <p className="mt-1 text-sm text-white/75">
          {busy
            ? 'Verification is open on another screen.'
            : count === 1
              ? 'One download is waiting for a source check.'
              : count + ' downloads are waiting for the same check.'}
        </p>
      </div>
      {!busy && (
        <button className="nf-btn-red min-h-11 text-sm max-sm:flex-auto" onClick={access.begin}>
          Verify now
        </button>
      )}
      {dismiss && (
        <button className="nf-glass size-10" aria-label="Dismiss notification" onClick={dismiss}>
          <X size={18} />
        </button>
      )}
    </section>
  );
}

export type CheckPanelProps = { status: CheckStatus; close: () => void; retry: () => void };

type Props = {
  children: ReactNode;
  client: CheckClient;
  profile?: number;
  web?: boolean;
  quiet?: boolean;
  panel: (props: CheckPanelProps) => ReactNode;
};

// One owner across all entry points, including when a dialog is on top of My List.
export default function AutoChecks({ children, client, profile, web, quiet, panel }: Props) {
  const [status, setStatus] = useState<CheckStatus>({ count: 0 });
  const [notice, show] = useState(false);
  const [request, setRequest] = useState('');
  const [error, fail] = useState(false);
  const [success, done] = useState(false);
  const current = useRef('');
  const mounted = useRef(false);
  const opening = useRef(false);
  const storage = 'tf-auto-notified:' + profile;

  function close() {
    const id = current.current;
    current.current = '';
    opening.current = false;
    setRequest('');
    fail(false);
    if (id) void client('cancel', id).catch(() => {});
  }
  function begin() {
    if (opening.current || (current.current && !error && !status.native)) return;
    const previous = current.current;
    const id = Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-');
    current.current = id;
    opening.current = true;
    show(false);
    fail(false);
    setStatus({ count: status.count });
    setRequest(id);
    const cancelled = previous ? client('cancel', previous).catch(() => {}) : Promise.resolve();
    void cancelled
      .then(() => {
        if (id !== current.current) return;
        return client('start', id);
      })
      .then((next) => {
        if (!next) return;
        if (!mounted.current || id !== current.current) {
          void client('cancel', id).catch(() => {});
          return;
        }
        setStatus(next);
        if (!next.running) close();
      })
      .catch(() => {
        if (mounted.current && id === current.current) fail(true);
      })
      .finally(() => {
        if (id === current.current) opening.current = false;
      });
  }
  useBackToClose(!!web && !!request, close);
  useEffect(() => {
    mounted.current = true;
    setStatus({ count: 0 });
    setRequest('');
    show(false);
    fail(false);
    done(false);
    return () => {
      mounted.current = false;
      if (current.current) void client('cancel', current.current).catch(() => {});
      opening.current = false;
      current.current = '';
    };
  }, [client, profile]);

  useEffect(() => {
    if (!profile || error) return;
    let live = true;
    let polling = false;
    async function update() {
      if (!live || opening.current || polling || document.hidden || request !== current.current) return;
      polling = true;
      try {
        const next = await client('status', request || undefined);
        if (!live || request !== current.current) return;
        setStatus(next);
        if (request && !next.running) {
          if (next.count && !next.busy && !next.verified) {
            fail(true);
            return;
          }
          current.current = '';
          setRequest('');
          done(!!next.verified);
          window.dispatchEvent(new Event('tf-following-change'));
        }
      } catch {
        if (live && request && request === current.current) fail(true);
      } finally {
        polling = false;
      }
    }
    void update();
    const timer = window.setInterval(update, request ? 1000 : status.busy ? 5000 : web ? 20000 : 30000);
    document.addEventListener('visibilitychange', update);
    window.addEventListener('tf-following-change', update);
    const refresh = () => {
      show(false);
      void update();
    };
    window.addEventListener('tf-auto-check-refresh', refresh);
    window.addEventListener('online', update);
    return () => {
      live = false;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', update);
      window.removeEventListener('tf-following-change', update);
      window.removeEventListener('tf-auto-check-refresh', refresh);
      window.removeEventListener('online', update);
    };
  }, [profile, client, web, request, error, status.busy]);

  useEffect(() => {
    if (!profile || !status.count || request || quiet || status.busy) {
      show(false);
      return;
    }
    // Persist the cooldown across restarts. Inline actions and the badge remain available.
    try {
      const last = Number(localStorage.getItem(storage)) || 0;
      if (Date.now() - last < 12 * 3600000) return;
      localStorage.setItem(storage, String(Date.now()));
    } catch {
      /* storage may be disabled */
    }
    if (!document.querySelector('[data-auto-notice]')) show(true);
  }, [storage, profile, quiet, status.count, status.busy, request]);
  useEffect(() => {
    if (!notice && !success) return;
    const timer = setTimeout(
      () => {
        show(false);
        done(false);
      },
      success ? 4500 : 14000
    );
    return () => clearTimeout(timer);
  }, [notice, success]);

  return (
    <Checks.Provider value={profile ? { status, begin } : null}>
      {children}
      {profile && !quiet && (notice || success) && (
        <div className="fixed inset-x-4 top-20 z-[90] ml-auto max-w-md drop-shadow-xl">
          {success ? (
            <p role="status" className="rounded-xl bg-[#262626] p-4 text-sm font-semibold">
              Check complete. Rechecking pending downloads.
            </p>
          ) : (
            <CheckNotice dismiss={() => show(false)} />
          )}
        </div>
      )}
      {profile &&
        request &&
        (!error && status.token ? (
          panel({ status, close, retry: begin })
        ) : (
          <Dialog
            title="Verify auto-downloads"
            priority={210}
            onClose={close}
            size="sm"
            icon={<ShieldCheck size={20} />}
          >
            <p role="status" className="flex items-center gap-3 text-sm text-white/80">
              {!error && <Loader2 className="shrink-0 animate-spin text-nf-red" size={18} />}
              {error ? 'The check didn’t finish. Your downloads are still queued.' : 'Checking the download source…'}
            </p>
            <div className="mt-5 flex gap-2">
              {error && (
                <button className="nf-btn-red" onClick={begin}>
                  Retry verification
                </button>
              )}
              <button className="nf-btn-ghost" onClick={close}>
                Cancel
              </button>
            </div>
          </Dialog>
        ))}
    </Checks.Provider>
  );
}
