import { useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Delete, Keyboard, Loader2, Monitor } from 'lucide-react';
import { connectServer, forgetServer, savedServer, setServerLaunch } from '../../services/serverClient';
import { errorMessage } from '../../lib/errors';
import Dialog from '../common/Dialog';
import { BTN, BTN_PRIMARY, INPUT, Switch } from './ui';

function AddressKeys({ address, set, close }: { address: string; set: (value: string) => void; close: () => void }) {
  const first = useRef<HTMLButtonElement>(null);
  const [value, type] = useState(address);
  // Both setup and Settings have scrolling panels that can clip a fixed dialog.
  return createPortal(
    <Dialog title="Server address" priority={165} onClose={close} initialFocus={first}>
      <output aria-live="polite" className="mb-4 block truncate rounded-md bg-black/40 p-3 font-mono text-lg">
        {value || 'Enter an address'}
      </output>
      <div className="grid grid-cols-10 gap-1.5">
        {Array.from('1234567890qwertyuiopasdfghjkl.zxcvbnm-:/').map((key, i) => (
          <button
            type="button"
            ref={i === 0 ? first : undefined}
            key={key}
            className="h-10 rounded-md bg-white/10 text-lg hover:bg-white/20 focus:bg-white focus:text-black"
            onClick={() => type((v) => (v + key).slice(0, 255))}
          >
            {key}
          </button>
        ))}
      </div>
      <div className="mt-3 flex items-center gap-2">
        <button type="button" className={BTN} onClick={() => type('')}>
          Clear
        </button>
        <button type="button" aria-label="Backspace" className={BTN} onClick={() => type((v) => v.slice(0, -1))}>
          <Delete size={17} />
        </button>
        <button type="button" className={BTN} onClick={() => type((v) => 'https://' + v.replace(/^https?:\/\//, ''))}>
          https://
        </button>
        <button
          type="button"
          className={BTN_PRIMARY + ' ml-auto'}
          onClick={() => {
            set(value);
            close();
          }}
        >
          Done
        </button>
      </div>
    </Dialog>,
    document.body
  );
}

export default function ServerConnection() {
  const [saved, remember] = useState(savedServer);
  const [address, setAddress] = useState(saved.address);
  const [launch, setLaunch] = useState(saved.launch);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [keyboard, showKeys] = useState(false);
  const connect = useRef<HTMLButtonElement>(null);
  async function submit() {
    if (busy || !address.trim()) return;
    setError('');
    setBusy(true);
    try {
      const origin = await connectServer(address, launch);
      setAddress(origin);
      remember({ address: origin, launch });
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <div className="space-y-3 text-left">
        <p className="text-sm text-nf-secondary">
          Enter the address from Settings → Devices on the other computer, or use a standalone server. Close the server
          window to return here.
        </p>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
          className="flex items-center gap-2"
        >
          <input
            spellCheck={false}
            autoCapitalize="off"
            autoComplete="off"
            inputMode="url"
            disabled={busy}
            aria-label="Server address"
            maxLength={1024}
            value={address}
            placeholder="media.local:8732"
            className={INPUT + ' flex-1'}
            onChange={(e) => {
              setAddress(e.target.value);
              setError('');
            }}
          />
          <button
            type="button"
            disabled={busy}
            className={BTN}
            aria-label="On-screen keyboard"
            onClick={() => showKeys(true)}
          >
            <Keyboard size={18} />
          </button>
          <button ref={connect} type="submit" className={BTN_PRIMARY} disabled={busy || !address.trim()}>
            {busy ? <Loader2 size={16} className="animate-spin" /> : <Monitor size={16} />}{' '}
            {busy ? 'Connecting…' : 'Connect'}
          </button>
        </form>
        {error && (
          <p role="alert" className="text-sm text-red-300">
            {error}
          </p>
        )}
        <div className="flex flex-wrap items-center gap-2 text-sm text-nf-secondary">
          <Switch
            label="Connect on startup"
            checked={launch}
            onChange={(next) => {
              if (busy) return;
              setLaunch(next);
              if (saved.address && saved.address === address.trim()) setServerLaunch(next);
            }}
          />
          <span>Connect on startup</span>
          {saved.address && (
            <button
              type="button"
              className="ml-auto px-2 py-1 hover:text-white"
              disabled={busy}
              onClick={() => {
                forgetServer();
                remember(savedServer());
                setLaunch(false);
                setAddress('');
                setError('');
              }}
            >
              Forget address
            </button>
          )}
        </div>
      </div>
      {keyboard && (
        <AddressKeys
          address={address}
          set={(value) => {
            setAddress(value);
            setError('');
            requestAnimationFrame(() => connect.current?.focus());
          }}
          close={() => showKeys(false)}
        />
      )}
    </>
  );
}
