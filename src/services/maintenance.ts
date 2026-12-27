import { invoke } from '@tauri-apps/api/core';
import { join } from '@tauri-apps/api/path';
import { getDb } from './db';
import { useLibraryStore } from '../store/useLibraryStore';
import { isAdmin } from './profilelock';
import { trimActivity } from './historyRetention';

export const tasks = {
  scan: 'Scan folders',
  refresh: 'Refresh matched metadata',
  backup: 'Back up without secrets',
  cleanup: 'Clean up old conversions',
};
export type Task = keyof typeof tasks;
export type Schedule = { every: Partial<Record<Task, number>>; folder: string; url: string; alerts: boolean };
const defaults: Schedule = { every: {}, folder: '', url: '', alerts: false };
let config = defaults;
let running = false;
export const maintenanceRunning = () => running;
const store = useLibraryStore.getState;
export async function schedule() {
  const db = await getDb();
  const [r] = await db.select<{ data: string }[]>("SELECT data FROM server_tasks WHERE task='config'");
  return r ? (JSON.parse(r.data) as Schedule) : defaults;
}
export async function saveSchedule(data: Schedule) {
  if (!isAdmin(store().activeProfile) || store().profileGate) throw Error('Administrator required');
  if (data.url && new URL(data.url).protocol !== 'https:') throw Error('Enter an HTTPS webhook address.');
  if (data.every.backup && !data.folder) throw Error('Choose a backup folder.');
  const db = await getDb();
  await db.execute("INSERT OR REPLACE INTO server_tasks(task,data) VALUES('config',$1)", [JSON.stringify(data)]);
  config = data;
}
export function announce(event: 'download' | 'episode' | 'release' | 'error' | 'maintenance', message: string) {
  if (config.alerts && isAdmin(store().activeProfile) && !store().profileGate)
    store().toast(message, event === 'error' ? 'error' : 'info');
  if (config.url)
    void invoke('notify_hook', {
      url: config.url,
      payload: JSON.stringify({ event, message, time: new Date().toISOString() }),
    }).catch(() => {
      if (isAdmin(store().activeProfile) && !store().profileGate)
        store().toast('Webhook delivery failed. Check Server tasks.', 'error');
    });
}
export async function lastRuns() {
  const db = await getDb();
  return db.select<{ task: Task; stamp: number; data: string }[]>(
    "SELECT task,stamp,data FROM server_tasks WHERE task!='config'"
  );
}
export const due = (hours: number, stamp: number, now = Date.now()) => hours > 0 && now - stamp >= hours * 3600000;
export function taskDue(hours: number, last?: { stamp: number; data: string }, now = Date.now()) {
  if (!hours) return false;
  return due(last?.data === 'Failed' ? Math.min(hours, 0.25) : hours, last?.stamp ?? 0, now);
}

export async function runTasks(one?: Task) {
  if (running) return one ? 'Another task is running. Try again when it finishes.' : undefined;
  running = true;
  try {
    const db = await getDb();
    const rows = await lastRuns();
    for (const task of Object.keys(tasks) as Task[]) {
      if (one ? one !== task : !taskDue(config.every[task] ?? 0, rows.find((r) => r.task === task))) continue;
      if (store().scan.running) {
        if (one) return 'A scan is running. Try again when it finishes.';
        continue;
      }
      let data = 'Completed';
      try {
        if (task === 'backup') {
          if (!config.folder) throw Error('Choose a backup folder');
          const path = await join(
            config.folder,
            (one ? 'TruongFlix ' : 'TruongFlix Auto ') + new Date().toISOString().replace(/:/g, '-') + '.truongflix-backup'
          );
          const { subtitleFiles, playlistCovers } = await (await import('./backup')).exportBackup(path, false, !one);
          if (subtitleFiles || playlistCovers) {
            const missing = [subtitleFiles && `${subtitleFiles} subtitle file(s)`, playlistCovers && `${playlistCovers} playlist cover(s)`];
            data = 'Backup saved without ' + missing.filter(Boolean).join(' and ');
          }
        } else if (task === 'cleanup') {
          const count = await invoke<number>('clean_optimized');
          data = count + ' expired copies removed';
        } else if (task === 'refresh') {
          const tmdb = await import('./tmdb');
          const library = await import('./db');
          const titles = await db.select<{ id: number; kind: string; tmdb_id: number }[]>(
            "SELECT id,'movie' kind,tmdb_id FROM movies WHERE tmdb_id>0 AND awaiting_download=0 UNION ALL SELECT id,'tv',tmdb_id FROM tv_series WHERE tmdb_id>0"
          );
          for (const t of titles) {
            if (t.kind === 'movie') await library.updateMovieMetadata(t.id, await tmdb.getMovieDetails(t.tmdb_id));
            else await library.upsertSeries(await tmdb.getSeriesDetails(t.tmdb_id), null);
          }
          await store().reload();
        } else {
          await (await import('./scanner')).runScan({ quiet: true });
          if (store().scan.phase === 'error') throw Error();
        }
        announce(data.startsWith('Backup saved without') ? 'error' : 'maintenance', tasks[task] + ' · ' + data);
      } catch {
        data = 'Failed';
        announce('error', tasks[task] + ' failed');
      }
      await db.execute('INSERT OR REPLACE INTO server_tasks(task,stamp,data) VALUES($1,$2,$3)', [
        task,
        Date.now(),
        data,
      ]);
      if (one) return tasks[task] + ' · ' + data;
    }
  } finally {
    running = false;
  }
}
let started = false;
export async function startMaintenance() {
  if (started) return;
  config = await schedule();
  started = true;
  let nextTrim = 0;
  const tick = () => {
    if (Date.now() >= nextTrim) {
      nextTrim = Date.now() + 24 * 60 * 60_000;
      void getDb().then(trimActivity).catch(e => console.warn('Could not trim activity', e));
    }
    if (Object.values(config.every).some(hours => hours && hours > 0)) {
      void runTasks().catch(() => announce('error', 'Could not check server tasks'));
    }
  };
  setTimeout(tick, 60000);
  setInterval(tick, 300000);
  useLibraryStore.subscribe((s, prev) => {
    if (!config.alerts && !config.url) return;
    if (s.scan.phase === 'error' && prev.scan.phase !== 'error') announce('error', 'Library scan failed');
    if (s.torrents !== prev.torrents)
      for (const t of s.torrents) {
        const old = prev.torrents.find((r) => r.infoHash === t.infoHash);
        if (!old) continue;
        if (t.finished && !old.finished) announce('download', 'Download completed · ' + t.name);
        if (t.state === 'error' && old.state !== 'error') announce('error', 'Download failed · ' + t.name);
      }
  });
}
