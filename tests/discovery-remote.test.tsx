import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import RemoteCatalog from '../src/remote/RemoteCatalog';
import { api } from '../src/remote/api';
import { serverDiscovery, moreDiscovery } from '../src/services/discovery/server';
import { discover } from '../src/services/discovery/feed';
import { getCatalog } from '../src/services/tmdb';
import { recommendationHistory } from '../src/services/db';
import type { Profile } from '../src/types/media';

vi.mock('../src/services/db', () => ({
  recommendationHistory: vi.fn(async () => []), recommendationFeedback: vi.fn(async () => []), listSavedBrowseTitles: vi.fn(async () => []),
}));
vi.mock('../src/services/discovery/feed', () => ({ discover: vi.fn() }));
vi.mock('../src/services/tmdb', async original => ({ ...await original<typeof import('../src/services/tmdb')>(), getCatalog: vi.fn() }));
vi.mock('../src/remote/api', async original => ({ ...await original<typeof import('../src/remote/api')>(), api: vi.fn() }));
vi.mock('../src/remote/backStack', () => ({ useBackToClose: vi.fn() }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const film = { kind: 'movie' as const, id: 1, title: 'Start', year: 2020, voteAverage: 7, poster: '/poster', backdrop: null, overview: '' };
it('keeps the ranking on the host, checks the paired viewer and replays only the last batch on retry', async () => {
  const profile = { id: 4, name: 'Viewer', created_at: '2020', maturity: 'all' } as Profile;
  vi.mocked(discover).mockImplementation(async (_, _kind, _seeds, _valid, publish) =>
    publish([{ source: 'popular', title: 'Popular', items: [film] }], false));
  vi.mocked(getCatalog).mockImplementation(async (_kind, _list, _page, _query, filters) => ({
    items: Array.from({ length: 20 }, (_, i) => ({ ...film, id: 100 + i, title: 'Film ' + i, genres: [filters!.genre!], file_path: 'private' })),
    pages: 4,
  }));
  const [row] = await serverDiscovery(profile, 'movie', () => profile, async () => ({ items: [] }));
  expect(getCatalog).not.toHaveBeenCalled();
  const params = { cursor: 'cursor' in row && row.cursor, step: '1', kind: 'movie' };
  await expect(moreDiscovery(() => ({ ...profile, id: 5 }), params)).rejects.toMatchObject({ status: 403 });
  await expect(moreDiscovery(() => profile, { ...params, step: '4' })).rejects.toMatchObject({ status: 400 });
  expect(getCatalog).not.toHaveBeenCalled();
  const batch = await moreDiscovery(() => profile, params);
  expect(batch.rows[0].items.length).toBeGreaterThan(0);
  expect(JSON.stringify(batch)).not.toMatch(/file_path|private|profile_id|history/);
  expect(await moreDiscovery(() => profile, params)).toEqual(batch);
  expect(recommendationHistory).toHaveBeenCalledTimes(1);
  expect(getCatalog).toHaveBeenCalledTimes(2);
  await expect(moreDiscovery(() => ({ ...profile, maturity: 'kids' } as Profile), params)).rejects.toMatchObject({ status: 403 });
});

it('appends remote rows without restarting the billboard or sending viewed titles', async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  const requests: string[] = [];
  vi.mocked(api).mockImplementation(async path => {
    if (path.startsWith('/catalog/discover/more?')) {
      requests.push(path);
      return { rows: [{ key: 'theme:genre:Drama', title: 'Dramas', items: [{ ...film, id: 2, title: 'Next' }] }], more: false };
    }
    if (path.startsWith('/catalog/discover?')) return [{ key: 'popular', title: 'Popular', cursor: 'local', items: [film] }];
    return { job: null, transfers: [] };
  });
  render(<RemoteCatalog who={{ id: 4 }} library={[]} open={vi.fn()} play={vi.fn()} onAuthError={vi.fn()}
    saved={{ items: [], toggle: vi.fn(), error: false, changed: vi.fn(), retry: vi.fn() }} />);
  const more = await screen.findByRole('button', { name: 'More recommendations' });
  const first = screen.getByRole('button', { name: 'Start' });
  expect(requests).toHaveLength(0);
  fireEvent.click(more);
  await screen.findByRole('button', { name: 'Next' });
  expect(requests).toEqual(['/catalog/discover/more?profile=4&kind=movie&cursor=local&step=1']);
  expect(screen.getByRole('button', { name: 'Start' })).toBe(first);
  expect(screen.queryByRole('button', { name: 'More recommendations' })).toBeNull();
});
