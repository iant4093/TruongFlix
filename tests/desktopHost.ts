import { vi } from 'vitest';
import { invoke as invokeTauri } from '@tauri-apps/api/core';
import type { Caller } from '../src/lib/apiError';
import type { DesktopAction } from '../src/services/remoteapi';
import type { Profile } from '../src/types/media';
import { memoryDb } from './sqlite';

const { spawn } = process.getBuiltinModule('node:child_process') as typeof import('node:child_process');
const { mkdtempSync, rmSync } = process.getBuiltinModule('node:fs') as typeof import('node:fs');
const { tmpdir } = process.getBuiltinModule('node:os') as typeof import('node:os');
const { join, resolve } = process.getBuiltinModule('node:path') as typeof import('node:path');
const { createInterface } = process.getBuiltinModule('node:readline') as typeof import('node:readline');

type Args = Record<string, unknown>;
type Pending = { resolve: (v: unknown) => void; reject: (e: unknown) => void };
type Command = DesktopAction & { ticket: number };
type Response = { seq: number; status?: number; error?: string; value: unknown };

/** In CI the Tauri window is replaced with this transport. Rust still opens
 * a file created by the real desktop migrations and handles each request. */
export async function desktopHost() {
  const dir = mkdtempSync(join(tmpdir(), 'truongflix-host-'));
  const file = join(dir, 'truongflix.db');
  const db = memoryDb([], file);
  const { default: Database } = await import('@tauri-apps/plugin-sql');
  const load = vi.spyOn(Database, 'load').mockResolvedValue(db as never);
  try {
    const real = await vi.importActual<typeof import('../src/services/db')>('../src/services/db');
    await real.getDb();
  } finally {
    load.mockRestore();
  }
  db.raw.exec("INSERT OR REPLACE INTO local_recovery_generation(slot,generation) VALUES(1,'library-current')");
  const { ApiError } = await import('../src/lib/apiError');
  const executable = resolve(process.env.CARGO_TARGET_DIR || 'server/target', 'debug',
    'desktop-fixture' + (process.platform === 'win32' ? '.exe' : ''));
  const child = spawn(executable, [file], { stdio: ['pipe','pipe','inherit'] });
  let seq = 0;
  const pending = new Map<number, Pending>();
  let action: typeof import('../src/services/remoteapi').desktopAction | undefined;
  const send = (msg: unknown) => child.stdin.write(JSON.stringify(msg) + '\n');
  const fail = (e: Error) => {
    for (const call of pending.values()) call.reject(e);
    pending.clear();
  };
  child.on('error', fail);
  child.stdin.on('error', fail);
  child.on('exit', () => fail(new Error('Desktop fixture exited')));
  createInterface({ input: child.stdout }).on('line', async line => {
    const msg = JSON.parse(line) as Command | Response | { ticket: number; probe: string[] };
    if ('ticket' in msg) {
      const { ticket } = msg;
      try {
        if ('probe' in msg) {
          // Concurrent file probes must use the test's mock. Racing dynamic
          // imports can load the native IPC bridge outside a Tauri window.
          send({ ticket, value: await invokeTauri('check_paths', { paths: msg.probe }) });
          return;
        }
        if (!action) throw Error('Unexpected desktop action');
        send({ ticket, value: await action(msg) });
      } catch (err) {
        send({ ticket, status: err instanceof ApiError ? err.status : 500,
          error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }
    const call = pending.get(msg.seq);
    pending.delete(msg.seq);
    if (msg.status) call?.reject(new ApiError(msg.status, msg.error || 'Request failed'));
    else call?.resolve(msg.value);
  });
  const request = (params: Args) => new Promise<unknown>((resolve, reject) => {
    pending.set(++seq, { resolve, reject });
    send({ ...params, seq });
  });
  const invoke = (name: string, args: Args = {}) => {
    if (name === 'stream_video_plan') return request({ videoPlan: args.input });
    if (name === 'disconnect_local_player') send({ disconnect: !!args.receiverOnly });
    if (name !== 'library_request') return Promise.resolve(null);
    return request({ method: args.method, path: args.path,
      query: args.method === 'GET' ? args.input : {}, body: args.method === 'POST' ? args.input : {} });
  };

  let last: Profile[] | undefined;
  function setProfiles(profiles: Profile[]) {
    if (last === profiles) return;
    last = profiles;
    db.raw.exec("UPDATE profiles SET role='user' WHERE role='admin'");
    const upsert = db.raw.prepare(`INSERT INTO profiles(id,name,color,role,pin,maturity,daily_limit,bedtime,wake_time,video_access,download_mask)
      VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
        name=excluded.name,color=excluded.color,role=excluded.role,pin=excluded.pin,maturity=excluded.maturity,
        daily_limit=excluded.daily_limit,bedtime=excluded.bedtime,wake_time=excluded.wake_time,
        video_access=excluded.video_access,download_mask=excluded.download_mask`);
    for (const p of profiles)
      upsert.run(p.id,p.name ?? 'Viewer',p.color ?? 'red',p.role ?? 'user',p.pin || '',p.maturity,
        p.daily_limit || 0,p.bedtime || '',p.wake_time || '07:00',p.video_access ?? null,p.download_mask ?? 7);
    const keep = profiles.map(p => p.id);
    db.raw.prepare('DELETE FROM profiles WHERE id NOT IN (' + keep.map(() => '?').join(',') + ')').run(...keep);
  }
  function videos(movies: Args[], series: Args[] = [], episodes: Args[] = [], profile = 1) {
    db.raw.exec('DELETE FROM profile_state; DELETE FROM movies; DELETE FROM episodes; DELETE FROM tv_series');
    for (const [table, kind, rows] of [['movies','movie',movies],['episodes','episode',episodes],['tv_series','tv',series]].reverse() as [string,string,Args[]][]) {
      const columns = db.raw.prepare('PRAGMA table_info(' + table + ')').all().map(c => String(c.name));
      for (const row of rows) {
        const names = columns.filter(name => row[name] !== undefined);
        db.raw.prepare('INSERT INTO ' + table + '(' + names.join(',') + ') VALUES(' + names.map(() => '?').join(',') + ')')
          .run(...names.map(n => row[n] as string | number | null));
        db.raw.prepare(`INSERT INTO profile_state(profile_id,media_type,media_id,progress_seconds,duration_seconds,watched,my_list,last_watched_at)
          VALUES(?,?,?,?,?,?,?,?)`).run(profile, kind, Number(row.id), Number(row.progress_seconds || 0),
          Number(row.duration_seconds || 0), Number(row.watched || 0), Number(row.my_list || 0), row.last_watched_at as string ?? null);
      }
    }
  }

  async function connect() {
    const app = await import('../src/services/remoteapi');
    const { useLibraryStore } = await import('../src/store/useLibraryStore');
    action = app.desktopAction;
    setProfiles(useLibraryStore.getState().profiles);
    const route = (caller: Caller, method: string, path: string, query: Args, body: Args) => {
      setProfiles(useLibraryStore.getState().profiles);
      return request({ ...caller, method, path, query, body, settings: app.libraryHostSettings() });
    };
    return { ...app, route, endRemoteSession(session: string) {
      send({ end: session });
      app.endRemoteSession(session);
    }};
  }
  return {
    db, connect, setProfiles, videos, invoke,
    async close() {
      child.stdin.end();
      if (child.exitCode === null && !child.signalCode)
        await new Promise(resolve => child.once('exit', resolve));
      db.raw.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
export type TestDesktop = Awaited<ReturnType<typeof desktopHost>>;
export type TestApp = Awaited<ReturnType<TestDesktop['connect']>>;
