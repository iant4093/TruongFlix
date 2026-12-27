import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { desktopHost, type TestDesktop } from './desktopHost';
import { defaults, hour, prepareAt, readAutomation, retryAt, schedule, withinHours } from '../src/lib/following';
import { episodeInput } from '../src/lib/streamPlan';
import { following, copies, automation, preferences, checkFollowing } from '../src/services/automation';
import { prepareEpisode, rememberEpisode, streamedEpisodes } from '../src/services/nextEpisode';
import { useLibraryStore } from '../src/store/useLibraryStore';
import { followingEpisode } from '../src/store/selectors';
import type { CatalogDetail, CatalogSeason } from '../src/types/browse';
import type { EpisodeRow, Profile } from '../src/types/media';
import { getCatalogDetail, getCatalogSeason } from '../src/services/tmdb';
import { quickTorrent } from '../src/services/browse';
import { movie, torrentItem } from './fixtures';

vi.mock('../src/services/tmdb', () => ({ getCatalogDetail: vi.fn(), getCatalogSeason: vi.fn() }));
vi.mock('@tauri-apps/api/core', async (original) => ({
  ...await original<typeof import('@tauri-apps/api/core')>(), invoke: vi.fn(),
}));
vi.mock('../src/services/browse', () => ({ quickTorrent: vi.fn() }));

const detail = {
  kind: 'tv',
  id: 100,
  title: 'Example',
  seasons: [
    { number: 1, count: 3 },
    { number: 2, count: 2 },
  ],
  lastSeason: 1,
} as CatalogDetail;
const rule = { since: '2026-01-02', season: 1, backfill: false, future: true };
const guide = {
  episodes: [
    { season_number: 0, episode_number: 1, air_date: '2026-01-03' },
    { season_number: 1, episode_number: 1, air_date: '2026-01-01' },
    { season_number: 1, episode_number: 2, air_date: '2026-01-03', airTime: Date.UTC(2026, 0, 3, 20) },
    { season_number: 1, episode_number: 3, air_date: null },
    { season_number: 2, episode_number: 1, air_date: '2026-02-01' },
  ],
} as CatalogSeason;
const admin = { id: 1, maturity: 'all', role: 'admin' } as Profile;
const user = { id: 2, maturity: 'all', download_mask: 0 } as Profile;
let host: TestDesktop;
beforeAll(async () => {
  host = await desktopHost();
  host.setProfiles([admin, user]);
  vi.mocked(invoke).mockImplementation(host.invoke as never);
});
afterAll(async () => { await host?.close(); });
function episode(n: number, season = 1) {
  return {
    ...movie,
    series_id: 50,
    id: n,
    file_path: '/stream/' + n,
    episode_number: n,
    season_number: season,
  } as unknown as EpisodeRow;
}
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getCatalogDetail).mockResolvedValue(detail);
  vi.mocked(getCatalogSeason).mockResolvedValue(guide);
  useLibraryStore.setState(useLibraryStore.getInitialState(), true);
  useLibraryStore.setState({
    activeProfile: admin,
    profiles: [],
    series: [{ id: 50, tmdb_id: 100 }] as never,
    episodes: [episode(1)],
    updateSettings: async (patch) => useLibraryStore.setState((s) => ({ settings: { ...s.settings, ...patch } })),
  });
});
afterEach(() => vi.useRealTimers());

it('limits catch-up to known regular episodes, preserves airing instants and respects season scope', () => {
  expect(schedule(detail, [guide], rule).map((s) => [s.season, s.episode])).toEqual([
    [1, 2],
    [2, 1],
  ]);
  expect(schedule(detail, [guide], rule)[0].at).toBe(Date.UTC(2026, 0, 3, 20));
  expect(schedule(detail, [guide], { ...rule, backfill: true, future: false }).map((s) => s.episode)).toEqual([1, 2]);
  const film = { ...detail, kind: 'movie' as const, releaseDate: '2026-01-01' };
  expect(schedule(film, [], rule)).toEqual([]);
  expect(schedule({ ...film, homeRelease: '2026-05-01' }, [], rule)[0].date).toBe('2026-05-01');
});

it('counts both halves of a combined episode for Following, local autoplay and the shared player', async () => {
  const pair = { ...episode(4), file_path: 'D:\\Shows\\Example.S01E04E05.mkv' };
  const episodes = [pair, episode(6)];
  useLibraryStore.setState({ episodes, episodesBySeries: new Map([[50, episodes]]) });
  expect(copies(detail, { season: 1, episode: 5 })).toEqual([pair]);
  expect(copies(detail, { season: 2, episode: 5 })).toEqual([]);
  expect(followingEpisode(pair, [pair, episode(5), episode(6)])?.id).toEqual(6);
  expect(followingEpisode(pair, episodes, new Set(['/stream/6']))).toBeUndefined();
  expect(episodeInput(pair, episodes, new Set(), true)).toMatchObject({ episode: 5, candidate: { id: 6 } });
  await preferences({ library: true });
  expect(await prepareEpisode(4, () => admin, false, new AbortController().signal)).toMatchObject({ ready: { id: 6 } });
  expect(quickTorrent).not.toHaveBeenCalled();
});

it('distinguishes ranges, gaps and manually corrected episode numbers', () => {
  const pair = { ...episode(4), file_path: '/TV/Example.S01E04E06.mkv' };
  expect(followingEpisode(pair, [pair, episode(6)])).toBeUndefined();
  const range = { ...episode(4), file_path: '/TV/Example.S01E04-E06.mkv' };
  expect(followingEpisode(range, [range, episode(7)])?.id).toEqual(7);
  const corrected = { ...range, episode_number: 5 };
  expect(followingEpisode(corrected, [corrected, episode(6)])?.id).toEqual(6);
});

it('never jumps over missing, special or blocked episodes', () => {
  expect(followingEpisode(episode(1), [episode(1), episode(3)])).toBeUndefined();
  expect(followingEpisode(episode(1, 0), [episode(1, 0), episode(1)])).toBeUndefined();
  expect(followingEpisode(episode(1), [episode(1), episode(2), episode(3)], new Set(['/stream/2']))).toBeUndefined();
});

it('uses the guide before rolling into a saved season and never acquires over a blocked copy', async () => {
  const next = { ...episode(1, 2), id: 4, file_path: '/stream/4' };
  const episodes = [episode(1), episode(2), episode(3), next];
  const signal = new AbortController().signal;
  useLibraryStore.setState({ episodes, episodesBySeries: new Map([[50, episodes]]), blockedDownloads: new Set(['/stream/2']) });
  vi.useFakeTimers();
  vi.setSystemTime(Date.UTC(2026, 0, 4));
  await preferences({ library: true });
  expect(await prepareEpisode(1, () => admin, false, signal)).toMatchObject({ retry: true, message: 'S1 E2 is downloading' });
  expect(await prepareEpisode(3, () => admin, false, signal)).toMatchObject({ ready: { id: 4 } });
  expect(getCatalogSeason).toHaveBeenCalledTimes(1);
  expect(quickTorrent).not.toHaveBeenCalled();
});

it('backs off after release, supports overnight hours and leaves cleanup off by default', () => {
  expect(retryAt(0, 0)).toBe(hour / 4);
  expect(retryAt(0, hour / 4)).toBe(hour / 2);
  expect(retryAt(0, 24 * hour)).toBe(30 * hour);
  expect(retryAt(0, 400 * hour)).toBe(568 * hour);
  expect(prepareAt(1200)).toBe(840);
  const prefs = { ...defaults, start: 22, end: 5 };
  expect([21, 22, 0, 4, 5].map((h) => withinHours(prefs, h))).toEqual([false, true, true, true, false]);
  expect(readAutomation('bad json')).toMatchObject({ rules: [], prefs: { library: false, upgrades: false, retention: 0 } });
});

it('separates notification follows by profile and requires explicit approval for restricted downloads', async () => {
  const follow = { action: 'follow', kind: 'tv', id: 100 } as const;
  const request = { ...follow, download: true };
  expect((await following(() => user, follow)).rules[0].mode).toBe('notify');
  expect((await following(() => admin)).rules).toHaveLength(0);
  await expect(following(() => user, request)).rejects.toThrow('disabled');
  await preferences({ approvals: true });
  expect((await following(() => user, request, true)).rules[0].mode).toBe('request');
  const approve = { ...follow, action: 'approve', owner: 2, revision: automation().rules[0].revision } as const;
  await expect(following(() => user, approve)).rejects.toThrow('approval');
  expect((await following(() => admin)).requests).toHaveLength(1);
  await expect(following(() => admin, { ...approve, revision: 'stale' })).rejects.toThrow('expired');
  await following(() => admin, approve);
  expect(automation().rules[0]).toMatchObject({ owner: 2, approved: true, mode: 'download' });
  await following(() => user, { ...follow, action: 'pin' });
  expect(automation().rules[0].pin).toBe(true);
  await following(() => user, { ...follow, action: 'unfollow' });
  expect(automation().rules).toHaveLength(0);
  await expect(following(() => ({ ...user, maturity: 'kids' }), follow)).rejects.toThrow();
});

it('waits until airtime and does not use a source for an unconfirmed or unauthorized episode', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.UTC(2026, 0, 3, 19));
  const signal = new AbortController().signal;
  await preferences({ library: true });
  expect(await prepareEpisode(1, () => admin, false, signal)).toMatchObject({ upcoming: true });
  vi.setSystemTime(Date.UTC(2026, 0, 3, 21));
  expect((await prepareEpisode(1, () => user, true, signal)).message).toContain('library');
  useLibraryStore.setState({ episodes: [episode(2)] });
  expect((await prepareEpisode(2, () => admin, false, signal)).message).toContain('unconfirmed');
  expect(quickTorrent).not.toHaveBeenCalled();
});

it('uses an adjacent saved copy offline and isolates each browser’s keep list', async () => {
  const episodes = [episode(1), episode(2)];
  useLibraryStore.setState({ episodes, episodesBySeries: new Map([[50, episodes]]) });
  expect((await prepareEpisode(1, () => admin, true, new AbortController().signal)).ready?.id).toBe(2);
  expect(getCatalogDetail).not.toHaveBeenCalled();
  useLibraryStore.setState({
    torrents: episodes.map((e) =>
      torrentItem({ infoHash: String(e.id), mode: 'stream', seriesId: 50, filePaths: [e.file_path], files: [] })
    ),
  });
  rememberEpisode(1, 1, 'phone');
  rememberEpisode(1, 2, 'tv');
  expect(streamedEpisodes(1, 1, 'phone').map((t) => t.infoHash)).toEqual(['1']);
  expect(streamedEpisodes(1, 2, 'tv').map((t) => t.infoHash)).toEqual(['2']);
  expect(streamedEpisodes(2, 1, 'phone')).toEqual([]);
});

it('delays the first search, backs off on a late release and rechecks profile permissions', async () => {
  vi.useFakeTimers();
  const at = Date.UTC(2026, 0, 3, 20);
  vi.setSystemTime(at);
  vi.mocked(getCatalogDetail).mockResolvedValue({ ...detail, imdbId: 'tt0012345' });
  await following(() => admin, { action: 'follow', kind: 'tv', id: 100, download: true, quality: '1080p' });
  const state = useLibraryStore.getState();
  useLibraryStore.setState({
    profiles: [admin],
    settings: { ...state.settings, browse_source_url: 'https://example.org', media_directories: ['/TV'] },
  });
  await checkFollowing();
  expect(quickTorrent).not.toHaveBeenCalled();
  expect(automation().rules[0].check).toBe(at + 15 * 60000);
  vi.setSystemTime(at + 15 * 60000);
  vi.mocked(quickTorrent).mockRejectedValueOnce(new Error('No releases'));
  await checkFollowing();
  expect(quickTorrent).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      mode: 'download',
      target: expect.objectContaining({ season: 1, episode: 2, quality: '1080p' }),
    })
  );
  expect(automation().rules[0].upcoming).toHaveLength(1);
  expect(automation().rules[0].check).toBe(at + 30 * 60000);
  await checkFollowing();
  vi.setSystemTime(at + 30 * 60000);
  useLibraryStore.setState({ profiles: [{ ...user, id: admin.id }] });
  await checkFollowing();
  expect(quickTorrent).toHaveBeenCalledTimes(1);
  expect(automation().rules[0].status).toBe('Downloads paused');
});

it('reports current progress for the signed-in profile without scheduling or disclosing transfers', async () => {
  await following(() => admin, { action: 'follow', kind: 'tv', id: 100, download: true });
  const a = automation();
  a.history = {
    '1/tv:100/1:2': { state: 'fetching', hash: 'private-hash', retry: 0 },
    '1/tv:100/1:1': { state: 'skipped', retry: 0 },
    '2/tv:100/1:3': { state: 'skipped', retry: 0 },
  };
  const transfer = torrentItem({ tmdbId: 100, mode: 'download', mediaKind: 'tv', requestedBy: 1,
    infoHash: 'private-hash', progressPct: 23.4, finished: false, paused: false });
  useLibraryStore.setState(s => ({
    settings: { ...s.settings, automation: JSON.stringify(a) },
    torrents: [transfer, { ...transfer, infoHash: 'other', requestedBy: 2 }],
  }));
  const first = await following(() => admin, undefined, true);
  expect(first.rules[0].skipped).toBe(1);
  expect(first.rules[0].transfers).toEqual([{ name: 'S1 E2', state: 'Downloading', percent: 23 }]);
  expect(JSON.stringify(first)).not.toContain('private-hash');
  useLibraryStore.setState({ torrents: [{ ...transfer, progressPct: 84, paused: true }] });
  expect((await following(() => admin)).rules[0].transfers).toEqual([{ name: 'S1 E2', state: 'Paused', percent: 84 }]);
  expect(automation()).toEqual(a);
  expect(quickTorrent).not.toHaveBeenCalled();
});

it('persists source blocks per episode and wakes only blocked searches when the shared check succeeds', async () => {
  const { pendingChecks, resumeVerified } = await import('../src/services/automation');
  vi.useFakeTimers();
  vi.setSystemTime(Date.UTC(2026, 2, 3, 20));
  vi.mocked(getCatalogDetail).mockResolvedValue({ ...detail, imdbId: 'tt0012345' });
  await following(() => admin, { action: 'follow', kind: 'tv', id: 100, download: true, backfill: true });
  useLibraryStore.setState(s => ({ profiles: [admin], settings: {
    ...s.settings, browse_source_url: 'https://example.org', media_directories: ['/TV'], remote_downloads: true,
  }}));
  vi.mocked(quickTorrent).mockImplementation(async opts => {
    opts.verification?.('challenge');
    expect(opts.signal.aborted).toBe(true);
    throw Error('Cancelled');
  });
  await checkFollowing();
  expect(pendingChecks(admin, true)).toMatchObject({ count: 1, imdbId: 'tt0012345' });
  vi.advanceTimersByTime(61000);
  await checkFollowing();
  expect(pendingChecks(admin, true).count).toBe(2);
  expect(pendingChecks(user, true).count).toBe(0);
  const state = automation();
  const unrelated = { state: 'waiting' as const, retry: Date.now() + hour };
  state.history['1/tv:100/2:1'] = unrelated;
  useLibraryStore.setState(s => ({ settings: { ...s.settings, automation: JSON.stringify(state) } }));
  await resumeVerified('https://other.example.org');
  expect(pendingChecks(admin, false).count).toBe(2);
  await resumeVerified('https://example.org');
  expect(pendingChecks(admin, false).count).toBe(0);
  expect(automation().rules[0].check).toBe(0);
  expect(automation().history['1/tv:100/2:1']).toEqual(unrelated);
  const downloads: string[] = [];
  vi.mocked(quickTorrent).mockImplementation(async opts => {
    const id = opts.target.kind === 'episode' ? String(opts.target.episode) : 'unexpected';
    downloads.push(id);
    opts.background!.added(id);
  });
  await checkFollowing();
  await checkFollowing();
  expect(downloads).toEqual(['1','2']);
  expect(automation().history['1/tv:100/2:1']).toEqual(unrelated);
  expect(automation().history['1/tv:100/1:2'].state).toBe('fetching');
});
