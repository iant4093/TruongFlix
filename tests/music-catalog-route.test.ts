import { beforeEach, expect, it, vi } from 'vitest';
import type { Caller } from '../src/services/remotecontrol';
import type { Profile } from '../src/types/media';
import { musicCatalogRoute, revokeMusicStarts } from '../src/services/musicCatalogRoute';

const { settings, release, job, album, song, cancel, lookup } = vi.hoisted(() => {
  const job = { id: 'abc', requestedBy: 7, state: 'downloading', album: 'Record', total: 100, bytes: 42,
    path: '/private', peer: 'secret', message: 'private' };
  const release = { id: 'itunes:11', tracks: [{ id: '22', title: 'Song' }] };
  return {
    settings: { remote_downloads: true, soulseek_quality: 'any' }, release, job,
    album: vi.fn(async () => job), song: vi.fn(async () => job), cancel: vi.fn(), lookup: vi.fn(async () => release),
  };
});
vi.mock('../src/services/musicCatalog', async importOriginal => ({
  ...await importOriginal<typeof import('../src/services/musicCatalog')>(),
  albumDetail: lookup, chartCountry: () => 'US', moreMusic: vi.fn(async source => [source]),
  searchMusic: vi.fn(async (query, expanded) => [query, expanded]),
}));
vi.mock('../src/services/musicDownloads', () => ({
  downloadFolder: () => '/music', downloadAlbum: album, downloadTrack: song, cancelAlbumJob: cancel,
  isActive: () => true, useMusicDownloads: { getState: () => ({ jobs: {
    abc: job, other: { ...job, id: 'other', requestedBy: 8 }, local: { ...job, id: 'local', requestedBy: undefined },
  } }) },
}));
vi.mock('../src/store/useLibraryStore', () => ({ useLibraryStore: { getState: () => ({ settings }) } }));
vi.mock('../src/services/remotecontrol', () => ({
  rateLimit: vi.fn(), ApiError: class extends Error { constructor(public status: number, message: string) { super(message); } },
}));

const viewer = { id: 7, role: 'user', maturity: 'all', download_mask: 4 } as Profile;
const caller = { session: 'phone' } as Caller;
const start = (body: Record<string, unknown>, profile: Profile = viewer) =>
  musicCatalogRoute(caller, () => profile, 'POST', '/music/download', body);

beforeEach(() => { vi.clearAllMocks(); settings.remote_downloads = true; });

it('requires server downloads and full access with music permission before looking up a release', async () => {
  for (const p of [{ ...viewer, download_mask: 3 }, { ...viewer, maturity: 'kids' as const }])
    await expect(start({ id: '11' }, p)).rejects.toMatchObject({ status: 403 });
  settings.remote_downloads = false;
  await expect(start({ id: '11' }, { ...viewer, role: 'admin' })).rejects.toMatchObject({ status: 403 });
  expect(lookup).not.toHaveBeenCalled();
});

it('uses the server track list and lets admins download albums', async () => {
  await expect(start({ id: '11', track: '44' })).rejects.toMatchObject({ status: 404 });
  expect(song).not.toHaveBeenCalled();
  await start({ id: '11', track: '22', title: 'untrusted', quality: 'mp3' });
  expect(song).toHaveBeenCalledWith(release, release.tracks[0], 'mp3', expect.any(Function));
  await start({ id: '11' }, { ...viewer, role: 'admin', download_mask: 0 });
  expect(album).toHaveBeenCalledWith(release, 'any', undefined, expect.any(Function));
});

it('stops pending starts on sign out and prevents duplicate requests', async () => {
  const first = start({ id: '11' });
  const second = start({ id: '11' });
  revokeMusicStarts({ session: caller.session });
  await expect(first).rejects.toMatchObject({ status: 403 });
  await expect(second).rejects.toMatchObject({ status: 409 });
  expect(album).not.toHaveBeenCalled();
});

it('only lists and cancels the viewer’s transfers, without peer or path details', async () => {
  const result = await musicCatalogRoute(caller, () => viewer, 'GET', '/music/downloads', {});
  expect(result).toMatchObject({ jobs: [{ id: 'abc', bytes: 42 }] });
  expect(JSON.stringify(result)).not.toMatch(/private|secret/);
  const stop = (id: string) => musicCatalogRoute(caller, () => viewer, 'POST', '/music/cancel', { id });
  await expect(stop('other')).rejects.toMatchObject({ status: 404 });
  await stop('abc');
  expect(cancel).toHaveBeenCalledExactlyOnceWith('abc');
});

it('allows only bounded public music pages and full-access profiles to continue browsing remotely', async () => {
  const read = (view: string, q: string, profile: Profile = viewer) =>
    musicCatalogRoute(caller, () => profile, 'GET', '/music/catalog', { view, q });
  await expect(read('more', 'songs:jp')).resolves.toEqual(['songs:jp']);
  await expect(read('more', 'artists:12,34')).resolves.toEqual(['artists:12,34']);
  await expect(read('search-more', ' sample ')).resolves.toEqual(['sample', true]);
  await expect(read('more', 'artists:12,34&entity=song')).rejects.toMatchObject({ status: 400 });
  await expect(read('more', 'albums:fr', { ...viewer, maturity: 'kids' })).rejects.toMatchObject({ status: 403 });
});
