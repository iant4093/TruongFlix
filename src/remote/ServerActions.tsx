import { useEffect, useState } from 'react';
import { ArrowLeft, LogOut, Server } from 'lucide-react';
import { useTvMode, isTvActive } from '../lib/tvMode';
import { api, getToken, setToken, SIGNED_OUT } from './api';
import { nativeTv } from './nativeTv';

export function desktopClient() {
  return !!(window as Window & { __TRUONGFLIX_CLIENT__?: boolean }).__TRUONGFLIX_CLIENT__;
}

export function useNumberPad() {
  const remote = useTvMode((state) => state.controller || isTvActive(state));
  return nativeTv || remote;
}

export function hasDesktopPlayer() {
  return desktopClient() && !!(window as Window & {__TRUONGFLIX_NATIVE__?:boolean}).__TRUONGFLIX_NATIVE__;
}
export function desktopPlayback() {
  return hasDesktopPlayer() && localStorage.getItem('tf-server-player') !== 'web';
}

function returnToLibrary() {
  window.location.assign('/_truongflix/return');
}

export default function ServerActions({ signedIn = false, root = false }: { signedIn?: boolean; root?: boolean }) {
  const [busy, wait] = useState(false);
  const desktop = desktopClient();
  const [builtin, setBuiltin] = useState(desktopPlayback);
  useEffect(() => {
    if (!desktop || !root) return;
    const back = (event: KeyboardEvent) => {
      if (
        event.key !== 'Escape' ||
        event.defaultPrevented ||
        document.querySelector('dialog[open], [role="dialog"], [data-tv-test]')
      )
        return;
      event.preventDefault();
      returnToLibrary();
    };
    window.addEventListener('keydown', back);
    return () => window.removeEventListener('keydown', back);
  }, [desktop, root]);
  if (!desktop && !signedIn) return null;
  async function signOut() {
    const current = getToken();
    wait(true);
    try {
      await api('/logout', { body: {}, timeout: 4000 });
    } catch {
      /* The device can always clear its local session, even if the server went offline. */
    }
    if (getToken() === current) {
      setToken('');
      window.dispatchEvent(new Event(SIGNED_OUT));
    }
    wait(false);
  }
  return (
    <div className={'flex flex-wrap items-center justify-center gap-3' + (!signedIn ? ' mt-5' : '')}>
      {desktop && (
        <button className="nf-btn-ghost" onClick={() => location.assign('/_truongflix/switch')}>
          <Server size={16} />
          Switch server
        </button>
      )}
      {desktop && (
        <button className="nf-btn-ghost" onClick={returnToLibrary} title="Return to the local library">
          <ArrowLeft size={16} />
          This computer
        </button>
      )}
      {signedIn && hasDesktopPlayer() && (
        <button className="nf-btn-ghost" role="switch" aria-checked={builtin} aria-label="Desktop player" onClick={()=>{
          localStorage.setItem('tf-server-player', builtin ? 'web' : 'desktop');
          setBuiltin(!builtin);
        }}>{builtin ? 'Desktop player' : 'Compatibility player'}</button>
      )}
      {signedIn && (
        <button className="nf-btn-ghost" disabled={busy} onClick={() => void signOut()}>
          <LogOut size={16} />
          {busy ? 'Signing out…' : 'Sign out'}
        </button>
      )}
    </div>
  );
}
