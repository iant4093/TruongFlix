import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { getDb } from '../../services/db';
import { currentOptimization } from '../../services/companions';
import { serverActivity } from '../../services/remoteapi';
import { isAdmin } from '../../services/profilelock';
import { useLibraryStore } from '../../store/useLibraryStore';
import { formatBytes, formatDuration } from '../../lib/format';
import { Advanced, Group, Row, ToggleRow, INPUT, BTN } from './ui';
import Field from '../library/Field';

function admin() {
  const state = useLibraryStore.getState();
  return !state.profileGate && isAdmin(state.activeProfile);
}
export function Libraries() {
  const roots = useLibraryStore((s) => s.settings.media_directories);
  const profiles = useLibraryStore((s) => s.profiles);
  const owner = useLibraryStore((s) => s.activeProfile);
  const [names, setNames] = useState<Record<string, string>>({});
  const [access, setAccess] = useState<Record<number, string[] | null>>({});
  const [status, message] = useState('');
  useEffect(() => {
    const values: typeof access = {};
    for (const p of profiles) {
      try {
        values[p.id] = p.video_access ? JSON.parse(p.video_access) : null;
      } catch {
        values[p.id] = [];
      }
    }
    setAccess(values);
    void getDb()
      .then((db) => db.select<{ name: string; root: string }[]>('SELECT root,name FROM video_libraries'))
      .then((data) => setNames(Object.fromEntries(data.map((i) => [i.root, i.name]))))
      .catch(() => message('Could not load library names.'));
  }, [profiles, roots]);
  if (!isAdmin(owner) || !roots.length) return null;
  const name = (r: string) => names[r]?.trim() || r.split(/[/\\]/).filter(Boolean).at(-1) || r;
  const save = async () => {
    message('Saving…');
    try {
      const db = await getDb();
      if (!admin()) throw Error();
      await db.execute('DELETE FROM video_libraries');
      for (const r of roots)
        await db.execute('INSERT OR REPLACE INTO video_libraries(root,name) VALUES($1,$2)', [r, name(r)]);
      for (const p of profiles)
        if (p.role !== 'admin' && p.id in access) {
          if (!admin()) throw Error();
          await db.execute("UPDATE profiles SET video_access=$1 WHERE id=$2 AND role!='admin'", [
            access[p.id] ? JSON.stringify(access[p.id]!.filter((r) => roots.includes(r))) : null,
            p.id,
          ]);
        }
      await useLibraryStore.getState().loadProfiles();
      await useLibraryStore.getState().reload();
      message('Changes saved.');
    } catch {
      message('Could not save all changes. Check permissions and try again.');
    }
  };
  return (
    <Advanced label="Library names and profile access">
      <Group title="Libraries" description="Use the same name to group folders in Library filters.">
        {roots.map((r) => (
          <Row key={r} label={r} stacked>
            <Field
              aria-label={'Library name for ' + r}
              value={names[r] ?? ''}
              maxLength={80}
              change={(v) => setNames({ ...names, [r]: v })}
              placeholder={name(r)}
              className={INPUT + ' w-full'}
            />
          </Row>
        ))}
      </Group>
      {profiles
        .filter((p) => p.role !== 'admin')
        .map((p) => (
          <Group
            key={p.id}
            title={p.name}
            description="Age ratings still apply. Restrictions cannot recall files already downloaded."
          >
            <ToggleRow
              label="All folders, including new folders"
              checked={!access[p.id]}
              onChange={(on) => setAccess({ ...access, [p.id]: on ? null : [...roots] })}
            />
            {access[p.id] &&
              roots.map((r) => (
                <ToggleRow
                  key={r}
                  label={name(r)}
                  description={r}
                  checked={access[p.id]!.includes(r)}
                  onChange={(on) =>
                    setAccess({ ...access, [p.id]: on ? [...access[p.id]!, r] : access[p.id]!.filter((k) => k !== r) })
                  }
                />
              ))}
          </Group>
        ))}
      <div className="flex items-center gap-3">
        <button className={BTN} onClick={save}>
          Save libraries
        </button>
        <span role="status" className="text-sm">
          {status}
        </span>
      </div>
    </Advanced>
  );
}

type History = { name: string; title: string; day: string; seconds: number };
export function Dashboard() {
  const owner = useLibraryStore((s) => s.activeProfile);
  const [rows, update] = useState(serverActivity);
  const [history, log] = useState<History[]>([]);
  const [usage, stats] = useState('');
  const player = useLibraryStore((s) => s.playerSession);
  useEffect(() => {
    if (!admin()) return;
    let live = true,
      last = 0,
      time = 0,
      tick = 0;
    const poll = async () => {
      if (!admin() || !live) return;
      update(serverActivity());
      if (tick++ % 10 === 0)
        void getDb()
          .then((db) =>
            db.select<History[]>(
              "SELECT p.name,COALESCE(w.series_title || ' · ','') || w.title title,w.day,w.seconds FROM watch_log w JOIN profiles p ON p.id=w.profile_id WHERE w.hidden=0 ORDER BY w.day DESC,w.rowid DESC LIMIT 20"
            )
          )
          .then((data) => {
            if (live) log(data);
          })
          .catch(() => {});
      const [cpu, used, total, sent] = await invoke<number[]>('server_usage');
      const now = performance.now();
      if (live)
        stats(
          [
            time ? 'CPU ' + cpu.toFixed(0) + '%' : '',
            formatBytes(used) + ' / ' + formatBytes(total) + ' RAM',
            time ? (((sent - last) * 0.008) / (now - time)).toFixed(2) + ' Mbps out' : '',
          ]
            .filter(Boolean)
            .join(' · ')
        );
      last = sent;
      time = now;
    };
    const refresh = () => void poll().catch(() => {});
    refresh();
    const timer = setInterval(refresh, 3000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [owner]);
  if (!isAdmin(owner)) return null;
  return (
    <Group title="Server activity" description={usage}>
      {player && player.target.type !== 'live' && (
        <Row label={player.title} description={owner?.name + ' · This computer · Direct'} />
      )}
      {currentOptimization() && <Row label={currentOptimization()} description="Optimizing video" />}
      {!rows.length && !player && !currentOptimization() && <Row label="No active video streams" />}
      {rows.map((r, i) => (
        <Row
          key={i}
          label={r.title}
          description={[
            r.profile,
            r.device,
            r.kind === 'download' ? 'Download' : 'Playing',
            r.method || (r.converted ? 'Converted' : 'Direct'),
            r.reason,
            Math.round(100 * r.progress) + '%',
          ].filter(Boolean).join(' · ')}
        >
          <button
            className={BTN}
            onClick={() => {
              r.stop();
              update(serverActivity());
            }}
          >
            Stop
          </button>
        </Row>
      ))}
      {!!history.length && (
        <details>
          <summary className="cursor-pointer p-4 text-sm font-semibold">Recent viewing</summary>
          {history.map((r, i) => (
            <Row key={i} label={r.title} description={[r.name, r.day, formatDuration(r.seconds)].join(' · ')} />
          ))}
        </details>
      )}
    </Group>
  );
}
