import { useEffect, useState } from 'react';
import { Monitor, RefreshCw } from 'lucide-react';
import { errorMessage } from '../lib/errors';
import { api, qs } from './api';
import { scanWarning } from './scanStatus';

export interface Device {
  id: string;
  device: string;
  current: boolean;
  lastSeenMs: number;
}

export default function ProfileDevices({
  profile,
  adminKey,
  standalone,
  confirm,
  setConfirm,
  close,
}: {
  confirm?: Device;
  setConfirm: (value?: Device) => void;
  profile: number;
  adminKey?: string;
  standalone?: boolean;
  close: () => void;
}) {
  const [devices, setDevices] = useState<Device[]>();
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [retry, refresh] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    api<Device[]>('/profiles/devices' + qs({ profile, key: adminKey }), { signal: controller.signal })
      .then(setDevices)
      .catch((e) => {
        if (!controller.signal.aborted) setNotice(errorMessage(e));
      });
    return () => controller.abort();
  }, [profile, adminKey, retry]);
  const submit = async (device?: Device) => {
    setNotice('');
    setBusy(true);
    try {
      const result = await api<{ scanWarnings?: number }>(device ? '/profiles/revoke' : '/profiles/scan', {
        body: { profile, key: adminKey, device: device?.id },
        timeout: device ? 12000 : 90000,
      });
      setNotice(device ? device.device + ' signed out.' : scanWarning(result) || 'Library scan complete.');
      setConfirm(undefined);
      refresh((n) => n + 1);
    } catch (e) {
      setNotice(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <h1 className="text-center text-2xl font-semibold sm:text-4xl">Signed-in devices</h1>
      {confirm ? (
        <>
          <p className="text-center">Sign out {confirm.device}? This will stop playback on that device.</p>
          <div className="flex flex-wrap justify-center gap-3">
            <button className="nf-btn-ghost" onClick={close}>
              Cancel
            </button>
            <button className="nf-btn-play" disabled={busy} onClick={() => void submit(confirm)}>
              Sign out
            </button>
          </div>
        </>
      ) : (
        <>
          <div className="w-full max-w-lg divide-y divide-white/10">
            {devices?.map((d) => (
              <div key={d.id} className="flex items-center gap-4 py-3">
                <Monitor size={22} className="shrink-0 text-white/65" />
                <div className="min-w-0 flex-1">
                  <div className="truncate font-semibold">{d.device}</div>
                  <div className="text-sm text-white/65">
                    {d.current ? 'This device' : 'Last used ' + new Date(d.lastSeenMs).toLocaleString()}
                  </div>
                </div>
                {!d.current && (
                  <button
                    className="nf-btn-ghost"
                    disabled={busy}
                    onClick={() => {
                      setNotice('');
                      setConfirm(d);
                    }}
                  >
                    Sign out
                  </button>
                )}
              </div>
            ))}
            {!devices && !notice && <p className="text-center text-white/65">Loading devices…</p>}
          </div>
          <div className="flex flex-wrap justify-center gap-3">
            {standalone && (
              <button className="nf-btn-ghost" disabled={busy} onClick={() => void submit()}>
                <RefreshCw size={16} />
                {busy ? 'Scanning…' : 'Scan library'}
              </button>
            )}
            <button className="nf-btn-play" onClick={close}>
              Back
            </button>
          </div>
        </>
      )}
      {notice && (
        <p role="status" className="text-center text-sm text-white/75">
          {notice}
        </p>
      )}
    </>
  );
}
