import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { RefreshCw, Square } from 'lucide-react';
import Dialog from '../components/common/Dialog';
import { formatBytes } from '../lib/format';
import { errorMessage } from '../lib/errors';
import { api } from './api';
import { useBackToClose } from './backStack';
import { scanWarning } from './scanStatus';
import type { ServerStream as Stream, ServerStatus as Status } from '../lib/serverTypes';

const releases = 'https://github.com/iant4093/TruongFlix/releases';
export function ServerUpdate({ update }: { update?: Status['serverUpdate'] }) {
  if (!update || !/^\d+\.\d+\.\d+$/.test(update[0])) return null;
  const [version, os] = update;
  const file = os === 'windows' ? 'TruongFlix-Server-Windows-x64.zip' : os === 'macos' ? 'TruongFlix-Server-macOS-arm64.zip' : 'TruongFlix-Server.tar.gz';
  return (
    <p className="text-sm text-nf-secondary" role="status">
      Server v{version} available ·{' '}
      <a className="underline" target="_blank" rel="noreferrer" href={`${releases}/download/v${version}/${file}`}>Download</a>
      {' · '}<a className="underline" target="_blank" rel="noreferrer" href={`${releases}/tag/v${version}`}>Release notes</a>
    </p>
  );
}

export default function ServerActivity({
  profile,
  access,
  close,
}: {
  profile: number;
  access?: string;
  close: () => void;
}) {
  const [status, show] = useState<Status>();
  const [confirm, ask] = useState<Stream>();
  const [busy, wait] = useState(false);
  const [notice, tell] = useState('');
  const [error, fail] = useState('');
  const [attempt, refresh] = useState(0);
  const last = useRef<{ sent: number; at: number }>();
  const [rate, setRate] = useState<number>();
  const leave = () => (confirm ? ask(undefined) : close());
  useBackToClose(true, close);
  useBackToClose(!!confirm, () => ask(undefined));
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number | undefined;
    async function update() {
      if (signal.aborted) return;
      if (!document.hidden) {
        try {
          const info = await api<Status>('/admin/status', { body: { profile, key: access }, signal });
          if (signal.aborted) return;
          const now = performance.now();
          if (typeof info.sent === 'number') {
            const prev = last.current;
            if (prev && now - prev.at > 200) setRate(Math.max(0, ((info.sent - prev.sent) * 0.008) / (now - prev.at)));
            last.current = { sent: info.sent, at: now };
          }
          show(info);
          tell((message) => message === 'Scan requested.' ? '' : message);
          fail('');
        } catch (e) {
          if (!signal.aborted) {
            show(undefined);
            fail(errorMessage(e));
          }
          return;
        }
      }
      timer = window.setTimeout(update, 5000);
    }
    void update();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [profile, access, attempt]);
  async function act(stream?: Stream) {
    if (busy) return;
    wait(true);
    tell('');
    try {
      await api(stream ? '/admin/stop' : '/admin/scan', {
        body: { profile, key: access, id: stream?.id },
        timeout: 90000,
      });
      tell(stream ? 'Stream stopped.' : 'Scan requested.');
      refresh((n) => n + 1);
    } catch (e) {
      tell(errorMessage(e));
    } finally {
      wait(false);
      ask(undefined);
    }
  }
  const metrics =
    status &&
    [
      scanWarning(status),
      !status.scanning && status.analyzing && 'Analyzing media…',
      status.videoCount != null && status.videoCount + (status.videoCount === 1 ? ' video' : ' videos'),
      status.cpu != null && 'CPU ' + status.cpu.toFixed(0) + '%',
      status.used != null &&
        status.total != null &&
        formatBytes(status.used) + ' / ' + formatBytes(status.total) + ' RAM',
      rate != null && rate.toFixed(1) + ' Mbps out',
      status.buildVersion && 'v' + status.buildVersion,
    ]
      .filter(Boolean)
      .join(' · ');
  return createPortal(
    <Dialog priority={151} title="Server activity" onClose={leave} focusKey={confirm?.id || !!status}>
      {confirm ? (
        <div className="space-y-5">
          <p>
            Stop {confirm.title} on {confirm.device}? {confirm.profile} will stay signed in.
          </p>
          <div className="flex gap-3">
            <button className="nf-btn-ghost" disabled={busy} onClick={leave}>
              Cancel
            </button>
            <button className="nf-btn-red" disabled={busy} onClick={() => void act(confirm)}>
              Stop stream
            </button>
          </div>
        </div>
      ) : (
        <div className="space-y-4">
          {error ? (
            <p role="alert" className="text-red-300">
              {error}
            </p>
          ) : !status ? (
            <p role="status">Checking server…</p>
          ) : (
            <>
              {metrics && <p className="text-sm text-nf-secondary">{metrics}</p>}
              <ServerUpdate update={status.serverUpdate} />
              {!status.streams.length && <p>No active streams.</p>}
              {status.streams.map((row) => (
                <div key={row.id} className="flex items-center gap-3 rounded-lg bg-white/5 p-3">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="truncate font-medium">{row.title}</div>
                    <div className="text-sm text-nf-secondary">
                      {[
                        row.profile,
                        row.device,
                        row.kind === 'download'
                          ? 'Download'
                          : row.method || (row.converted ? 'Converted' : 'Direct play'),
                        row.reason,
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </div>
                    <div className="h-1 overflow-hidden rounded bg-white/15">
                      <div
                        className="h-full bg-nf-red"
                        style={{ width: Math.min(1, Math.max(0, row.progress)) * 100 + '%' }}
                      />
                    </div>
                  </div>
                  <button
                    className="nf-btn-ghost"
                    aria-label={'Stop ' + row.title + ' on ' + row.device}
                    onClick={() => ask(row)}
                  >
                    <Square size={15} />
                    Stop
                  </button>
                </div>
              ))}
            </>
          )}
          <div className="flex flex-wrap gap-3">
            {status && (
              <button className="nf-btn-info" disabled={busy || status.scanning} onClick={() => void act()}>
                {busy || status.scanning ? 'Scanning…' : 'Scan library'}
              </button>
            )}
            <button className="nf-btn-ghost" onClick={() => refresh((n) => n + 1)}>
              <RefreshCw size={16} />
              Refresh
            </button>
          </div>
          {notice && (
            <p role="status" className="text-sm text-nf-secondary">
              {notice}
            </p>
          )}
        </div>
      )}
    </Dialog>,
    document.body,
  );
}
