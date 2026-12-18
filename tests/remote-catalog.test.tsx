import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import RemoteCatalog from '../src/remote/RemoteCatalog';
import { api } from '../src/remote/api';

vi.mock('../src/remote/api', async importOriginal => ({
  ...await importOriginal<typeof import('../src/remote/api')>(),
  api: vi.fn(),
}));
vi.mock('../src/remote/RemoteScores', () => ({ RemoteScores: () => null }));
vi.mock('../src/remote/backStack', () => ({ useBackToClose: vi.fn() }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('keeps a server download in the same title through quality selection, confirmation and transfer progress', async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
  const item = { id: 9, title: 'Hidden Seas', kind: 'movie', year: 2024, poster: '/poster.jpg', genres: [] };
  const job = { id: 'pending', selection: { ...item, tmdbId: item.id }, copy: { resolution: '4K', bytes: 1000 } };
  let stage = 'idle';
  vi.mocked(api).mockImplementation(async (path, opts) => {
    switch (path.split('?')[0]) {
      case '/catalog': return { items: [item], pages: 1 };
      case '/catalog/title': return { detail: item, allowed: true, enabled: true, configured: true };
      case '/catalog/request':
        expect(opts?.body).toMatchObject({ quality: '4K', id: 9 });
        stage = 'review';
        return { job: { ...job, confirm: true } };
      case '/catalog/decision':
        expect(opts?.body).toMatchObject({ request: job.id, accept: true });
        stage = 'started';
        return { ok: true };
      case '/catalog/status':
        return {
          job: stage === 'idle' ? null : { ...job, confirm: stage === 'review', done: stage === 'started', started: stage === 'started' },
          transfers: stage === 'started' ? [{ title: item.title, tmdbId: 9, kind: 'movie', percent: 25, status: 'Downloading' }] : [],
        };
    }
  });
  render(<RemoteCatalog who={{ id: 1 }} library={[]} open={vi.fn()} play={vi.fn()} onAuthError={vi.fn()} />);
  fireEvent.click(await screen.findByRole('button', { name: item.title }));
  const title = await screen.findByRole('dialog', { name: item.title });
  for (const name of ['4K', 'Find a copy for Library', 'Download to Library']) {
    fireEvent.click(await within(title).findByRole('button', { name }));
  }
  expect(await within(title).findByText('25%')).toBeTruthy();
  expect(screen.getByRole('dialog', { name: item.title })).toBe(title);
  expect(stage).toBe('started');
});
