import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { Keyboard, Loader2, Monitor, RefreshCw, X } from 'lucide-react';
import {
  connectServer,
  forgetServer,
  savedServer,
  savedServers,
  setServerLaunch,
  type ServerEntry,
} from '../../services/serverClient';
import { errorMessage } from '../../lib/errors';
import Dialog from '../common/Dialog';
import { TextKeyboard } from '../common/ControllerKeyboard';
import { BTN, BTN_PRIMARY, INPUT, Switch } from './ui';

export function Reconnect({ error, close }: { error: string; close: () => void }) {
  return (
    <Dialog
      priority={152}
      title={error ? 'Reconnect to a server' : 'Switch server'}
      onClose={close}
      footer={
        <button className={BTN} onClick={close}>
          Use this computer
        </button>
      }
    >
      <ServerConnection initialError={error} onConnected={close} />
    </Dialog>
  );
}

export default function ServerConnection({
  initialError = '',
  onConnected,
}: {
  initialError?: string;
  onConnected?: () => void;
}) {
  const [saved, remember] = useState(savedServer);
  const [address, setAddress] = useState(saved.address);
  const [launch, setLaunch] = useState(saved.launch);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(initialError);
  const [keyboard, showKeys] = useState(false);
  const connect = useRef<HTMLButtonElement>(null);
  const manual = useRef<HTMLInputElement>(null);
  const [nearby, setNearby] = useState<ServerEntry[]>([]);
  const [searching, setSearching] = useState(true);
  const [scan, rescan] = useState(0);
  const [entries, setEntries] = useState(savedServers);
  useEffect(() => {
    let active = true;
    setSearching(true);
    void invoke<ServerEntry[]>('nearby_servers')
      .then((list) => {
        if (active) setNearby(Array.isArray(list) ? list : []);
      })
      .catch(() => {
        if (active) setNearby([]);
      })
      .finally(() => {
        if (active) setSearching(false);
      });
    return () => {
      active = false;
    };
  }, [scan]);
  const other = nearby.filter((host) => !entries.some((entry) => entry.address === host.address));
  function forget(host: string) {
    forgetServer(host);
    setEntries(savedServers());
    remember(savedServer());
    if (saved.address === host) setLaunch(false);
    if (address === host) setAddress('');
    manual.current?.focus();
    setError('');
  }
  async function submit(address: string, id?: string) {
    if (busy || !address.trim()) return;
    setAddress(address);
    setError('');
    setBusy(true);
    try {
      const origin = await connectServer(address, launch, id);
      setEntries(savedServers());
      setAddress(origin);
      remember({ address: origin, launch });
      onConnected?.();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <div className="space-y-3 text-left">
        <div className="flex items-center justify-between">
          <span className="text-sm font-semibold">{entries.length ? 'Saved servers' : 'Nearby servers'}</span>
          <button
            type="button"
            className="flex items-center gap-2 py-1 text-sm text-nf-secondary hover:text-white"
            disabled={busy || searching}
            onClick={() => rescan(scan + 1)}
          >
            <RefreshCw size={14} className={searching ? 'animate-spin' : ''} />
            {searching ? 'Searching…' : 'Refresh'}
          </button>
        </div>
        {entries.length + other.length > 0 ? (
          <div className="max-h-64 space-y-1 overflow-y-auto p-1">
            {[...entries, ...other].map((entry, i) => {
              const found = nearby.find((s) => s.address === entry.address);
              const savedEntry = i < entries.length;
              const changed = savedEntry && found && entry.id && found.id !== entry.id;
              const title = (changed ? entry.name : found?.name || entry.name) || new URL(entry.address).host;
              return (
                <div key={entry.address} className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void submit(entry.address, entry.id)}
                    className="flex min-w-0 flex-1 items-center gap-3 rounded-md bg-white/5 px-3 py-2 text-left hover:bg-white/10"
                  >
                    <Monitor size={18} className="shrink-0 text-nf-secondary" />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-medium">{title}</span>
                      <span className="block truncate text-xs text-nf-secondary">{entry.address}</span>
                    </span>
                    <span className={found && !changed ? 'text-xs text-green-400' : 'text-xs text-nf-secondary'}>
                      {changed ? 'Changed' : found ? (savedEntry ? 'Online' : 'Nearby') : 'Saved'}
                    </span>
                  </button>
                  {savedEntry && entries.length > 1 && (
                    <button
                      type="button"
                      disabled={busy}
                      aria-label={'Forget ' + entry.address}
                      className="rounded-md p-2 text-nf-secondary hover:bg-white/10 hover:text-white"
                      onClick={() => forget(entry.address)}
                    >
                      <X size={16} />
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        ) : (
          !searching && (
            <p className="text-sm text-nf-secondary" role="status">
              No servers found. Turn on Browser access on your computer or enter an address below.
            </p>
          )
        )}
        <p className="text-sm text-nf-secondary">
          Enter a hostname or IP address. Include the port if it differs from 8732.
        </p>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void submit(address);
          }}
          className="flex items-center gap-2"
        >
          <input
            ref={manual}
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
            {busy ? 'Connecting…' : initialError && address === saved.address ? 'Retry' : 'Connect'}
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
          {entries.length === 1 && (
            <button
              type="button"
              className="ml-auto px-2 py-1 hover:text-white"
              disabled={busy}
              onClick={() => forget(entries[0].address)}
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
