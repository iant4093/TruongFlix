import { useEffect, useState } from 'react';
import { open } from '@tauri-apps/plugin-dialog';
import { useLibraryStore } from '../../store/useLibraryStore';
import { isAdmin } from '../../services/profilelock';
import {
  tasks,
  runTasks,
  schedule,
  saveSchedule,
  lastRuns,
  type Schedule,
  type Task,
} from '../../services/maintenance';
import { Advanced, Group, Row, ToggleRow, INPUT, BTN } from './ui';
import Dropdown from '../common/Dropdown';
import Field from '../library/Field';

export default function Tasks() {
  const admin = useLibraryStore((s) => !s.profileGate && isAdmin(s.activeProfile));
  const [draft, set] = useState<Schedule>();
  const [rows, show] = useState<Awaited<ReturnType<typeof lastRuns>>>([]);
  const [status, message] = useState('');
  const [busy, wait] = useState(false);
  useEffect(() => {
    if (admin)
      void Promise.all([schedule(), lastRuns()])
        .then(([v, r]) => {
          set(v);
          show(r);
        })
        .catch(() => message('Cannot load tasks.'));
  }, [admin]);
  if (!admin || !draft) return null;
  async function save(one?: Task) {
    if (!draft) return;
    wait(true);
    try {
      await saveSchedule(draft);
      if (one) {
        message('Running…');
        const result = await runTasks(one);
        show(await lastRuns());
        message(result ?? 'Task could not start.');
        return;
      }
      message('Settings saved.');
    } catch (e) {
      message(e instanceof Error ? e.message : 'Cannot save tasks.');
    } finally {
      wait(false);
    }
  }
  return (
    <Advanced label="Server tasks and notifications">
      <Group
        title="Scheduled tasks"
        description="Runs while TruongFlix is open. Cleanup removes optimized copies older than 30 days. Keeps seven complete scheduled backups and the latest incomplete one. Manual backups stay until you delete them."
      >
        {(Object.keys(tasks) as Task[]).map((task) => {
          const last = rows.find((r) => r.task === task);
          return (
            <Row
              key={task}
              label={tasks[task]}
              description={last && last.data + ' · ' + new Date(last.stamp).toLocaleString()}
            >
              <Dropdown
                ariaLabel={tasks[task]}
                value={String(draft.every[task] ?? 0)}
                options={['Off', 'Hourly', 'Daily', 'Weekly'].map((label, i) => ({
                  label,
                  value: String([0, 1, 24, 168][i]),
                }))}
                onChange={(v) => set({ ...draft, every: { ...draft.every, [task]: Number(v) } })}
                align="right"
              />
              <button
                className={BTN}
                disabled={busy || (task === 'backup' && !draft.folder)}
                onClick={() => save(task)}
              >
                Save and run
              </button>
            </Row>
          );
        })}
        <Row label="Backup folder" description={draft.folder}>
          <button
            className={BTN}
            onClick={async () => {
              const folder = await open({ directory: true });
              if (folder) set({ ...draft, folder });
            }}
          >
            Choose
          </button>
        </Row>
      </Group>
      <Group
        title="Notifications"
        description="Followed releases, new episodes, downloads, tasks and errors. An optional webhook sends event names, titles and timestamps to the HTTPS address you choose."
      >
        <ToggleRow
          label="Show alerts to the active admin"
          checked={draft.alerts}
          onChange={(alerts) => set({ ...draft, alerts })}
        />
        <Row label="Webhook" stacked>
          <Field
            aria-label="Webhook"
            type="password"
            autoComplete="off"
            maxLength={2048}
            value={draft.url}
            placeholder="https://"
            className={INPUT + ' w-full'}
            change={(url) => set({ ...draft, url })}
          />
        </Row>
        <Row label="Server tasks" description={status}>
          <button disabled={busy} className={BTN} onClick={() => save()}>
            Save tasks
          </button>
        </Row>
      </Group>
    </Advanced>
  );
}
