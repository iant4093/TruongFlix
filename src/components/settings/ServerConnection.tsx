import { useRef, useState } from 'react';
import { Keyboard, Loader2, Monitor } from 'lucide-react';
import { connectServer, forgetServer, savedServer, setServerLaunch } from '../../services/serverClient';
import { errorMessage } from '../../lib/errors';
import { TextKeyboard } from '../common/ControllerKeyboard';
import { BTN, BTN_PRIMARY, INPUT, Switch } from './ui';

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
        <TextKeyboard
          title="Server address"
          address
          limit={1024}
          initial={address}
          done={(value) => {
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
