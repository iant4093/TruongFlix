import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Loader2, RefreshCw, ShieldCheck, Smartphone } from 'lucide-react';
import qrcode from 'qrcode-generator';
import Dialog from '../components/common/Dialog';
import { useTvMode } from '../lib/tvMode';
import { api, ApiStatusError } from './api';
import { useBackToClose } from './backStack';

type Props = {
  who: { id: number; key?: string };
  token: string;
  close: () => void;
  companion?: boolean;
  parentHandlesBack?: boolean;
  switchProfile?: () => void;
  onAuthError: (error: unknown) => void;
};

export function PhoneCode({ token, origin = location.origin }: { token: string; origin?: string }) {
  const src = useMemo(() => {
    const qr = qrcode(0, 'M');
    // The fragment stays out of HTTP requests. The phone must authenticate separately.
    qr.addData(origin + '/#verify=' + token);
    qr.make();
    return qr.createDataURL(6, 24);
  }, [origin, token]);
  return <div className="flex flex-wrap items-center justify-center gap-6 rounded-xl bg-black/25 p-5">
    <img src={src} className="w-56 max-w-full rounded-lg" alt="Scan to verify on your phone" />
    <div className="max-w-56 space-y-2"><p className="text-lg font-semibold">Scan with your phone</p>
      <p className="text-sm text-white/75">Sign in to the same profile. Complete the check there and this screen will continue automatically.</p></div>
  </div>;
}

type Frame = { busy?: boolean; image?: string };
// A retry changes the check token. Keep one Back entry across that handoff.
export default function RemoteVerification(props: Props) {
  useBackToClose(!props.parentHandlesBack, props.close);
  return <Panel key={props.token} {...props} />;
}

function Panel({ who, token, close, companion, switchProfile, onAuthError }: Props) {
  const [phone, setPhone] = useState(() => !companion && (useTvMode.getState().keyboard || useTvMode.getState().setting === 'on'));
  const [image, setImage] = useState('');
  const [message, setMessage] = useState('');
  const [ended, setEnded] = useState(0);
  const [zoom, setZoom] = useState(false);
  const [sending, setSending] = useState(false);
  const viewport = useRef<HTMLDivElement>(null);
  const send = useRef<(action: string, point?: { x: number; y: number }) => void>();

  useEffect(() => {
    if (ended) return;
    const ctrl = new AbortController();
    let next: ReturnType<typeof setTimeout>;
    let polling = false;
    let acting = false;
    const body = { profile: who.id, key: who.key, token };
    async function update(action: string, point?: { x: number; y: number }) {
      const poll = action === 'frame';
      if (acting || (poll && (polling || phone || document.hidden))) return;
      clearTimeout(next);
      if (poll) polling = true;
      else { acting = true; setSending(true); }
      try {
        const result = await api<Frame>('/catalog/verification', {
          body: { ...body, action, ...point }, signal: ctrl.signal, timeout: 8000,
        });
        if (ctrl.signal.aborted) return;
        if (result.busy && !poll) {
          setMessage('The check is updating. Tap again in a moment.');
        } else if (result.image) {
          setImage(result.image);
          setMessage('');
        } else if (action === 'retry') {
          setImage('');
          setMessage('Restarting verification…');
        }
      } catch (e) {
        if (ctrl.signal.aborted) return;
        if (e instanceof ApiStatusError && (e.status === 410 || e.status === 403)) {
          setEnded(e.status);
          setImage('');
          setMessage(e.message);
        } else {
          onAuthError(e);
          setMessage('Waiting for the verification page…');
        }
      } finally {
        if (poll) polling = false;
        else { acting = false; setSending(false); }
        clearTimeout(next);
        if (!ctrl.signal.aborted && !phone) next = setTimeout(refresh, 900);
      }
    }
    function refresh() { void update('frame'); }
    send.current = update;
    document.addEventListener('visibilitychange', refresh);
    refresh();
    return () => {
      document.removeEventListener('visibilitychange', refresh);
      send.current = undefined;
      ctrl.abort();
      clearTimeout(next);
    };
  }, [token, who.id, who.key, phone, ended, onAuthError]);

  if (ended === 410 && !companion) return null;
  return createPortal(<Dialog priority={210} size="lg" title="Source verification" icon={<ShieldCheck size={20} />}
    onClose={close} closeLabel={companion ? 'Close' : 'Cancel search'}
    bodyClassName="min-h-0 space-y-4 overflow-y-auto px-4 pb-5 sm:px-6">
    {!ended && (phone ? <PhoneCode token={token} /> : <>
      <p className="text-sm text-white/75">Complete the check below. Your {companion ? 'other device' : 'search'} will continue automatically.</p>
      <div ref={viewport} className="max-h-[52dvh] overflow-auto rounded-lg bg-black/40">
        {image ? <img alt="Interactive source verification" draggable={false}
          className={'mx-auto cursor-pointer select-none ' + (zoom ? 'w-[800px] max-w-none' : 'w-full max-w-[63dvh]')}
          src={'data:image/jpeg;base64,' + image} onClick={event => {
            if (sending) return;
            const rect = event.currentTarget.getBoundingClientRect();
            send.current?.('tap', { x: (event.clientX - rect.left) / rect.width, y: (event.clientY - rect.top) / rect.height });
          }} /> : <div className="grid h-44 place-items-center"><Loader2 className="animate-spin text-nf-red" /></div>}
      </div>
    </>)}
    {message && <p role="status" className="text-sm text-white/80">{message}</p>}
    <div data-nav-row="" className="flex flex-wrap items-center gap-2">
      {!ended && !companion && <>
        <button className={phone ? "nf-btn-info" : "nf-btn-info max-sm:hidden"} onClick={() => { setPhone(!phone); setZoom(false); setImage(''); }}>
          <Smartphone size={17} />{phone ? 'Verify here' : 'Use phone'}</button>
        <button className="nf-btn-ghost" disabled={sending} onClick={() => send.current?.('retry')}><RefreshCw size={16} />Retry verification</button>
      </>}
      {!phone && image && <button className="nf-btn-ghost" onClick={() => {
        setZoom(!zoom);
        requestAnimationFrame(() => {
          const view = viewport.current;
          if (view) view.scrollLeft = (view.scrollWidth - view.clientWidth) / 2;
        });
      }}>{zoom ? 'Fit' : 'Zoom in'}</button>}
      {ended === 403 && switchProfile && <button className="nf-btn-info" onClick={switchProfile}>Switch profile</button>}
      <button className="nf-btn-ghost" onClick={close}>{companion || ended ? 'Close' : 'Cancel search'}</button>
    </div>
  </Dialog>, document.body);
}
