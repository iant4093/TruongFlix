import { expect, it, vi } from 'vitest';
import { runTasks, saveSchedule, taskDue } from '../src/services/maintenance';

const mock = vi.hoisted(() => ({
  execute: vi.fn(), export: vi.fn(), scan: { running: false },
}));
vi.mock('../src/services/db', () => ({ getDb: async () => ({ execute: mock.execute, select: async () => [] }) }));
vi.mock('../src/store/useLibraryStore', () => ({ useLibraryStore: { getState: () => ({ scan: mock.scan }) } }));
vi.mock('../src/services/profilelock', () => ({ isAdmin: () => true }));
vi.mock('../src/services/backup', () => ({ exportBackup: mock.export }));
vi.mock('@tauri-apps/api/path', () => ({ join: async (...parts: string[]) => parts.join('/') }));

it('retries failed weekly tasks after fifteen minutes without waking disabled tasks', () => {
  const failure = { stamp: 1000, data: 'Failed' };
  expect(taskDue(168, failure, 900999)).toBe(false);
  expect(taskDue(168, failure, 901000)).toBe(true);
  expect(taskDue(0, failure, 901000)).toBe(false);
  expect(taskDue(168, { ...failure, data: 'Completed' }, 901000)).toBe(false);
});

it('reports deferred, failed and incomplete manual runs instead of claiming success', async () => {
  await saveSchedule({ every: { backup: 168 }, alerts: false, folder: 'backups', url: '' });
  mock.scan.running = true;
  expect(await runTasks('backup')).toMatch(/scan is running/);
  expect(mock.export).not.toHaveBeenCalled();
  mock.scan.running = false;
  mock.export.mockRejectedValueOnce(new Error('offline'));
  expect(await runTasks('backup')).toContain('Failed');
  mock.export.mockResolvedValueOnce({ subtitleFiles: 2, playlistCovers: 1 });
  const result = await runTasks('backup');
  expect(mock.export).toHaveBeenLastCalledWith(expect.any(String), false, false);
  expect(result).toMatch(/without 2 subtitle.*1 playlist/);
  expect(mock.execute).toHaveBeenLastCalledWith(expect.any(String), ['backup', expect.any(Number), expect.stringContaining('without')]);
});
