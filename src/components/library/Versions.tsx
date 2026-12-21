import { useState, useEffect } from 'react';
import { Play, Smartphone } from 'lucide-react';
import { identity, type Entry, type QueueItem } from '../../lib/library';
import { Panel, useLibrary, usePanelBack, useTask } from './Provider';
import { titleMenuItem } from '../common/TitleMenu';
export default function Versions({ item, close }: { item: Entry; close: () => void }) {
  const lib = useLibrary()!;
  const [versions, list] = useState<QueueItem[]>([]);
  const { run, busy, issue } = useTask();
  const [status, message] = useState('');
  const dismiss = usePanelBack(close);
  const load = (height?: 480 | 720) =>
    run(async () => {
      list(await lib.client.files!(identity(item), height));
      if (height) message('Conversion started on the server. Reopen this menu when it finishes.');
    });
  useEffect(() => {
    void load();
  }, []);
  return (
    <Panel title="Extras and versions" close={close} managed>
      <h3 className="mb-3 font-semibold">{item.title}</h3>
      {versions.map((t) => (
        <button key={t.alternate} className={titleMenuItem} onClick={() => dismiss(() => lib.play([t]))}>
          <Play size={15} />
          {t.label}
        </button>
      ))}
      {busy ? (
        <p role="status">Checking files…</p>
      ) : (
        !versions.length &&
        !issue && <p className="text-sm text-white/60">No extras or optimized copies for this video.</p>
      )}
      {lib.admin && (
        <div className="mt-5 border-t border-white/10 pt-4">
          <p className="mb-2 text-sm text-white/70">
            Save a smaller copy in the server cache for low bandwidth. The original stays intact.
            {item.kind === 'tv' ? ' Uses your next playable episode.' : ''}
          </p>
          {([480, 720] as const).map((h) => (
            <button key={h} disabled={busy || !!status} className={titleMenuItem} onClick={() => load(h)}>
              <Smartphone size={16} />
              Optimize for {h}p
            </button>
          ))}
          <p role="status" className="text-sm">
            {status}
          </p>
          <button
            className="nf-btn-ghost mt-3"
            disabled={busy}
            onClick={() =>
              run(async () => {
                await lib.save({ action: 'local', key: identity(item) });
                close();
              })
            }
          >
            Import local artwork and NFO
          </button>
          <p className="mt-2 text-xs text-white/60">
            Imports poster, fanart and title fields from the media folder for all profiles. Existing locked edits take
            priority.
          </p>
        </div>
      )}
      {issue}
    </Panel>
  );
}
