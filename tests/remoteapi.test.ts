import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { webcrypto } from 'node:crypto';
import { movie } from './fixtures';
import { desktopHost, type TestApp, type TestDesktop } from './desktopHost';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => null) }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock('../src/services/enrich', () => ({ startBackgroundAnalysis: vi.fn(async () => {}) }));
vi.mock('../src/services/db', () => ({
  loadLibrary: vi.fn(),
  setSegments: vi.fn(async()=>{}),
  recommendationHistory: vi.fn(async () => []),
  recommendationFeedback: vi.fn(async () => []),
  listSavedBrowseTitles: vi.fn(async () => []),
  setSavedBrowseTitle: vi.fn(),
  setRecommendationFeedback: vi.fn(),
  logLiveViewing: vi.fn(async () => {}),
  listSubtitles: vi.fn(async () => []),
  addSubtitle: vi.fn(async () => 19),
  selectSubtitle: vi.fn(),
  getSelectedSubtitlePath: vi.fn(async () => null),
  getDb: vi.fn(),
  saveServerSettings: vi.fn(),
  recoveryGeneration: vi.fn(async () => 'library-current'),
  readLiveData: vi.fn(async (_key: string, fallback: unknown) => fallback),
  writeLiveData: vi.fn(async () => {}),
}));
let streamCount = 0;
vi.mock('../src/services/streaming', async (importOriginal) => {
  // Real host and Rust planner, mocked playback hardware.
  const real = await importOriginal<typeof import('../src/services/streaming')>();
  return {
    ...real,
    probeStream: vi.fn(async () => null),
    registerStream: vi.fn(async () => `tok${++streamCount}`),
    streamUrl: vi.fn(async (token: string) => ({ url: '', path: `/stream/${token}/file`, offset: 0 })),
    releaseStream: vi.fn(),
    durationOf: () => 100,
    downloadStatus: vi.fn(async () => ({ state: 'converting', progress: 0.25, size: 0, error: null })),
  };
});
vi.mock('../src/services/limits', () => ({ limitStatus: vi.fn(async () => ({ blocked: null, remaining: null })), blockedMessage: () => 'It’s bedtime' }));
vi.mock('../src/services/torrents', () => ({ torrentForFile: vi.fn(() => null), canStreamTorrent: () => true,
  resolvePlayablePathOrStream: async () => 'http://127.0.0.1:50000/torrent/private', downloadBlockingPlayback: () => null, stillDownloadingMessage: () => '' }));
vi.mock('../src/services/player', () => ({
  subtitleOptions: () => [],
  currentPlaybackIntent: vi.fn(() => 1),
  closeBuiltin: vi.fn(async () => {}),
  dismissPrompt: vi.fn(),
  exitMini: vi.fn(async () => {}),
  noteUserActivity: vi.fn(),
  play: vi.fn(async () => true),
  playBuiltin: vi.fn(async () => {}),
  playLive: vi.fn(async () => true),
  playerCommand: vi.fn(async () => {}),
  playerSet: vi.fn(async () => {}),
  seekLive: vi.fn(async () => {}),
  toggleFullscreen: vi.fn(async () => true),
}));
vi.mock('../src/services/cast', () => ({ castControl: vi.fn(), castSeek: vi.fn(async () => {}), stopCasting: vi.fn(async () => {}) }));
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => ({ isFullscreen: async () => false }) }));
vi.mock('../src/services/subtitles', async (original) => ({
  ...await original<typeof import('../src/services/subtitles')>(), languageName: (s: string) => s,
}));

let remote: TestApp;
let host: TestDesktop;
let db: typeof import('../src/services/db');
let streaming: typeof import('../src/services/streaming');
let limits: typeof import('../src/services/limits');
let core: typeof import('@tauri-apps/api/core');

const adult = { id: 1, name: 'Ian', color: '#E50914', maturity: 'all', pin: '', daily_limit: 0, bedtime: '', wake_time: '07:00' };
const kid = { id: 2, name: 'Kids', color: '#F5B70A', maturity: 'kids', pin: '', daily_limit: 0, bedtime: '', wake_time: '07:00' };
const locked = { id: 3, name: 'Locked', color: '#2E86DE', maturity: 'all', pin: '4321', daily_limit: 0, bedtime: '', wake_time: '07:00' };
const rated = { ...movie, id: 1, title: 'Grown-up film', certification: 'R' };
const family = { ...movie, id: 2, title: 'Family film', file_path: '/Movies/Family.mp4', certification: 'G',
  media_info: JSON.stringify({width:1920,height:1080,video_codec:'h264',audio:[{codec:'aac',default:true}],subs:[],chapters:[]}) };
let mediaRows: (typeof family)[];

const A = { session: 'sessA', device: 'iPhone · Safari' };
const B = { session: 'sessB', device: 'Windows PC · Edge' };
const generation = 'library-current';
const watchRow = (id = 2, profile = 1) => host.db.raw.prepare(
  "SELECT * FROM profile_state WHERE profile_id=? AND media_id=? AND media_type='movie'"
).get(profile, id);
const viewingSeconds = (id = 2) => host.db.raw.prepare(
  "SELECT SUM(seconds) AS n FROM watch_log WHERE profile_id=1 AND media_id=? AND media_type='movie'"
).get(id)?.n;
const savedPositions = () => host.db.raw.prepare(
  "SELECT COUNT(*) AS n FROM profile_state WHERE watch_changed_at IS NOT NULL"
).get()?.n;
const play = (caller = A, profile = 1, id = 2) => remote.route(caller, 'POST', '/play', {}, { profile, type: 'movie', id });

beforeEach(async () => {
  vi.resetModules();
  // Wrong-PIN lockouts are kept across restarts (in storage); each test starts without one.
  localStorage.removeItem('tf-pin-lockouts');
  vi.useRealTimers();
  if (!crypto.subtle) vi.stubGlobal('crypto', webcrypto);
  streamCount = 0;
  mediaRows = [rated, family];
  db = await import('../src/services/db');
  streaming = await import('../src/services/streaming');
  limits = await import('../src/services/limits');
  core = await import('@tauri-apps/api/core');
  const { useLibraryStore } = await import('../src/store/useLibraryStore');
  useLibraryStore.setState({ profiles: [adult, kid, locked] as never, torrents: [], blockedDownloads: new Set(), incompleteFiles: new Set() });
  vi.mocked(db.loadLibrary).mockResolvedValue({ movies: [rated, family], series: [], episodes: [] } as never);
  // One-row lookups used by /progress.
  vi.mocked(db.getDb).mockResolvedValue({
    select: vi.fn(async (sql: string, [id]: number[]) => {
      if (sql.includes('FROM movies')) return mediaRows.filter((m) => m.id === id);
      return [];
    }),
  } as never);
  vi.mocked(limits.limitStatus).mockResolvedValue({ blocked: null, remaining: null });
  host = await desktopHost();
  remote = await host.connect();
  host.videos([rated, family]);
  vi.mocked(core.invoke).mockImplementation(host.invoke as never);
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await host?.close();
});

describe('TV menus', () => {
  const menu = (profile: number, intent: unknown, caller = A, key?: string) =>
    remote.route(caller, 'POST', '/tv', {}, { profile, key, intent });

  it('requires the correct session and checks the profile again for every selection', async () => {
    await expect(menu(3, { view: 'queue.home' })).rejects.toMatchObject({ status: 403 });
    const { key } = await remote.route(A,'POST','/unlock',{},{profile:3,pin:'4321'}) as {key:string};
    await expect(menu(3, { view: 'queue.home' }, A, key)).resolves.toMatchObject({ title: expect.stringContaining('Queue') });
    await expect(menu(3, { view: 'queue.home' }, B, key)).rejects.toMatchObject({ status: 403 });
    await expect(menu(2, { view: 'catalog.home', profile: 1 })).rejects.toMatchObject({ status: 403 });
    await expect(menu(2, { view: 'music.store' })).rejects.toMatchObject({ status: 403 });
    await expect(menu(2, { view: 'library.meta.edit', item: 'movie-1', field: 'title', text: 'Changed', admin:true })).rejects.toMatchObject({ status: 403 });
  });

  it('only routes known intents and resolves movie and profile permissions through the existing API', async () => {
    await expect(menu(1, { view: 'catalog.home' })).resolves.toMatchObject({ title: 'Discover' });
    await expect(menu(1, { view: '/logout', path: '/logout' })).rejects.toMatchObject({ status: 404 });
    await expect(menu(1, null)).rejects.toMatchObject({ status: 400 });
    await expect(menu(2, { view: 'library.title', item: 'movie-1', profile: 1 })).rejects.toMatchObject({ status: 404 });
    await expect(menu(1, { view: 'library.title', item: 'movie-2' })).resolves.toMatchObject({ title: 'Family film' });
    await expect(menu(2, { view: 'pc.control', action: 'play', type: 'live', id: 3 })).rejects.toMatchObject({ status: 400 });
  });
});

describe('playback tools', () => {
  it('keeps preview positions, file paths and ownership bound to a running stream', async () => {
    const { token, previews } = await play() as {token:string;previews:boolean};
    expect(previews).toBe(true);
    const request = (time:unknown, caller=A, profile=1) =>
      remote.route(caller, 'POST', '/play/preview', {}, {token, time, profile, path: '/private'});
    await expect(request(3, B)).rejects.toMatchObject({ status: 403 });
    await expect(request(3, A, 2)).rejects.toMatchObject({ status: 403 });
    for (const time of [-1, Infinity, 101, '35']) await expect(request(time)).rejects.toMatchObject({ status: 400 });
    vi.mocked(core.invoke).mockResolvedValueOnce('jpeg');
    await expect(request(37)).resolves.toEqual({ time: 35, jpeg: 'jpeg' });
    expect(core.invoke).toHaveBeenCalledWith('remote_preview', { path: family.file_path, time: 35 });
    await remote.route(A, 'POST', '/stop', {}, { token });
    await expect(request(3)).rejects.toMatchObject({ status: 403 });
  });

  it('downloads only a current match, with permission, and leaves the desktop selection alone', async () => {
    const { useLibraryStore } = await import('../src/store/useLibraryStore');
    const settings = useLibraryStore.getState().settings;
    useLibraryStore.setState({ settings: {...settings, remote_downloads:true, opensubtitles_api_key:'server-key'} });
    const { token } = await play() as {token:string};
    const request = (fileId?:number, caller=A) => remote.route(caller, 'POST',
      '/play/subtitles' + (fileId ? '/select' : ''), {}, {profile:1, token, language:'es', fileId});
    vi.mocked(core.invoke).mockImplementation(async (cmd, args) => cmd === 'stream_video_plan' || cmd === 'library_request' ? host.invoke(cmd, args) : ({
      subtitle_hash:'hash', opensubtitles_search:{data:[{attributes:{release:'Film',files:[{file_id:32}]}}]},
      opensubtitles_download:{path:'/Movies/Test.es.srt'}, check_paths:[true],
    }[cmd]));
    await expect(request(32)).rejects.toMatchObject({status:409});
    await expect(request()).resolves.toMatchObject({results:[{fileId:32, language:'es', release:'Film'}]});
    await expect(request(32,B)).rejects.toMatchObject({status:403});
    await expect(request(45)).rejects.toMatchObject({status:409});
    await expect(request(32)).resolves.toEqual({subtitleId:19});
    await expect(request(32)).rejects.toMatchObject({status:409});
    expect(db.selectSubtitle).not.toHaveBeenCalled();
    expect(db.addSubtitle).toHaveBeenCalledWith('movie',2,expect.objectContaining({language:'es', opensubtitles_file_id:32}));
    vi.mocked(db.listSubtitles).mockResolvedValue([{id:19,file_path:'/Movies/Test.es.srt'}] as never);
    const result = await remote.route(A,'POST','/play',{}, {profile:1,type:'movie',id:2,subtitleId:19,prevToken:token});
    expect(result).toMatchObject({sid:2147483647});
    expect(JSON.stringify(result)).not.toContain('/Movies/');
    expect(streaming.registerStream).toHaveBeenCalledWith(family.file_path,expect.objectContaining({subtitle_file:'/Movies/Test.es.srt'}),A.session);
    await expect(remote.route(A,'POST','/play',{}, {profile:1,type:'movie',id:2,subtitleId:18})).rejects.toMatchObject({status:404});
    useLibraryStore.setState({settings});
    await expect(remote.route(A,'POST','/play/subtitles',{}, {profile:1,token:(result as {token:string}).token,language:'es'})).rejects.toMatchObject({status:403});
  });
});

describe('browser API rules', () => {
  it('limits watch toggles to the unlocked profile, its library and visible titles', async () => {
    const mark = (profile: number, id: number, library = generation) =>
      remote.route(A, 'POST', '/watched', {}, { profile, id, type: 'movie', generation: library, watched: true });
    await expect(mark(3, 2)).rejects.toMatchObject({ status: 403 });
    await expect(mark(2, 1)).rejects.toMatchObject({ status: 404 });
    await expect(mark(1, 2, 'old')).rejects.toMatchObject({ status: 403 });
    expect(savedPositions()).toBe(0);
    await mark(2, 2);
    expect(watchRow(2, 2)).toMatchObject({ watched: 1 });
    expect(watchRow(2, 1)?.watched).toBe(0);
  });

  it('resets all editions on one Mark as unwatched without resetting another profile or another movie', async () => {
    const watched = { ...family, tmdb_id: 42, watched: 1, last_watched_at: '2026-01-02' };
    host.videos([watched, { ...watched, id: 3, file_path: '/Movies/Alt.mp4' }, { ...rated, watched: 1 }]);
    host.db.raw.exec("INSERT INTO profile_state(profile_id,media_type,media_id,watched) VALUES(2,'movie',2,1)");
    await remote.route(A, 'POST', '/watched', {}, { profile: 1, id: 3, type: 'movie', generation, watched: false });
    for (const id of [2, 3]) expect(watchRow(id)).toMatchObject({ watched: 0, progress_seconds: 0, last_watched_at: null });
    expect(watchRow(1)?.watched).toBe(1);
    expect(watchRow(2, 2)?.watched).toBe(1);
  });

  it('serves concurrent Home reads in Rust, isolates profiles and refreshes after a library change', async () => {
    vi.mocked(db.loadLibrary).mockClear();
    const home = (caller: typeof A, profile: string) => remote.route(caller, 'GET', '/library', { profile }, {});
    const [one, two, child] = await Promise.all([home(A, '1'), home(B, '1'), home(B, '2')]);
    expect(one).toMatchObject({ all: expect.arrayContaining([expect.objectContaining({ title: rated.title })]) });
    expect(two).toMatchObject({ all: (one as { all: unknown[] }).all });
    expect(child).toMatchObject({ all: [{ title: family.title }] });
    host.videos([family]);
    expect(await home(A, '1')).toMatchObject({ all: [{ title: family.title }] });
    expect(db.loadLibrary).not.toHaveBeenCalled();
  });

  it('opens the complete movie even when a higher quality version is still arriving', async () => {
    const ready = { ...family, tmdb_id: 42, resolution: 'HD' };
    const incoming = { ...ready, id: 3, resolution: '4K', file_path: '/cache/incoming.mkv' };
    vi.mocked(db.loadLibrary).mockResolvedValue({ movies: [incoming, ready], series: [], episodes: [] } as never);
    const { useLibraryStore } = await import('../src/store/useLibraryStore');
    useLibraryStore.setState({ incompleteFiles: new Set([incoming.file_path]) });
    host.videos([incoming, ready]);
    const title = await remote.route(A, 'GET', '/title', { profile: '1', item: 'movie-3' }, {});
    expect(title).toMatchObject({ play: { type: 'movie', id: ready.id } });
    await expect(play(A, 1, incoming.id)).rejects.toMatchObject({ status: 409 });
    await expect(remote.route(A, 'POST', '/download', {}, {
      profile: 1, type: 'movie', id: incoming.id, generation,
    })).rejects.toMatchObject({ status: 409 });
    expect(streaming.registerStream).not.toHaveBeenCalled();
  });

  it('converts an active stream on the host without exposing the private source or letting another phone control it', async () => {
    const { useLibraryStore } = await import('../src/store/useLibraryStore');
    const { torrentForFile } = await import('../src/services/torrents');
    useLibraryStore.setState({incompleteFiles:new Set([family.file_path])});
    vi.mocked(torrentForFile).mockReturnValueOnce({files:[{included:true,full_path:family.file_path}]} as never);
    const result = await remote.route(A,'POST','/play',{}, {profile:1,type:'movie',id:family.id,formats:['mp4:h264:aac']});
    expect(result).toMatchObject({token:'tok1',mode:'hls'});
    expect(JSON.stringify(result)).not.toContain('127.0.0.1');
    expect(streaming.registerStream).toHaveBeenCalledWith('http://127.0.0.1:50000/torrent/private',
      expect.objectContaining({format:'hls'}),A.session);
    for (const path of ['/play/next','/play/keep'])
      await expect(remote.route(B,'POST',path,{}, {profile:1,token:'tok1'})).rejects.toMatchObject({status:403});
  });

  it('plans only adjacent episodes, selects a ready alternate and defers guided season boundaries', async () => {
    const { useLibraryStore } = await import('../src/store/useLibraryStore');
    const series = { ...family, tmdb_id: 10 };
    const rows = [[0, 1], [1, 1], [1, 3], [1, 4], [1, 4], [2, 1]].map(([season_number, episode_number], index) => ({
      ...family, id: index + 1, series_id: series.id, season_number, episode_number, file_path: '/TV/' + index + '.mp4',
    }));
    const library = { movies: [], series: [series], episodes: rows };
    vi.mocked(db.loadLibrary).mockResolvedValue(library as never);
    host.videos([], [series], rows);
    vi.mocked(db.getDb).mockResolvedValue(host.db as never);
    useLibraryStore.setState({ episodes: rows as never, series: [series] as never, episodesBySeries: new Map([[series.id, rows as never]]),
      incompleteFiles: new Set([rows[3].file_path]), blockedDownloads: new Set([rows[3].file_path]) });
    const open = (id: number) => remote.route(A, 'POST', '/play', {}, { profile: 1, id, type: 'episode', native: true });
    await expect(open(1)).resolves.toMatchObject({ next: null });
    await expect(open(2)).resolves.toMatchObject({ next: null });
    const stream = await open(3) as { token: string };
    expect(stream).toMatchObject({ next: { type: 'episode', id: 5 } });
    await expect(remote.route(B, 'POST', '/play/next', {}, { profile: 1, token: stream.token })).rejects.toMatchObject({ status: 403 });
    await expect(remote.route(A, 'POST', '/play/next', {}, { profile: 1, token: stream.token })).resolves.toMatchObject({ ready: { id: 5 } });
    await expect(open(5)).resolves.toMatchObject({ next: null });
    useLibraryStore.setState({ incompleteFiles: new Set([rows[3].file_path, rows[4].file_path]) });
    await expect(open(3)).resolves.toMatchObject({ next: null });
    expect(JSON.stringify(stream)).not.toContain('/TV/');
  });

  it('reserves episode preparation and keeping for the player, excluding bonus and renderer streams', async () => {
    const series = { ...family, tmdb_id: 10 };
    const ep = { ...family, series_id: series.id, season_number: 1, episode_number: 1 };
    vi.mocked(db.loadLibrary).mockResolvedValue({ movies: [], series: [series], episodes: [ep] } as never);
    host.videos([], [series], [ep]);
    vi.mocked(db.getDb).mockResolvedValue(host.db as never);
    vi.mocked(core.invoke).mockImplementation(async (cmd, args) => cmd === 'companions'
      ? [{ id: 'clip', label: 'Bonus', path: '/TV/bonus.mp4', optimized: false }] : host.invoke(cmd, args));
    const open = (options = {}) => remote.route(A, 'POST', '/play', {}, {
      profile: 1, id: ep.id, type: 'episode', native: true, ...options,
    }) as Promise<{ token: string; keepEpisodes: boolean }>;
    const parent = await open();
    for (const options of [{ casting: true, pairedToken: parent.token }, { alternate: 'clip' }]) {
      const { token, keepEpisodes } = await open(options);
      expect(keepEpisodes).toBe(false);
      for (const path of ['/play/next', '/play/keep'])
        await expect(remote.route(A, 'POST', path, {}, { profile: 1, token })).rejects.toMatchObject({ status: 403 });
    }
  });

  it('offers both versions in one episode and resumes the most recently watched copy', async () => {
    const series = { ...family, tmdb_id: 10, last_watched_at: '2026-01-02' };
    const first = { ...family, series_id: series.id, season_number: 3, episode_number: 7, watched: 1, last_watched_at: '2026-01-01' };
    const second = { ...first, id: 3, file_path: '/other.mkv', watched: 0, duration_seconds: 300, last_watched_at: '2026-01-02' };
    vi.mocked(db.loadLibrary).mockResolvedValue({ movies: [], series: [series], episodes: [first, second] } as never);
    host.videos([], [series], [first, second]);
    const title = await remote.route(A, 'GET', '/title', { profile: '1', item: 'tv-2' }, {});
    expect(title).toMatchObject({
      play: { id: 3, type: 'episode', resume: 60 },
      episodes: [{ id: 3, progress: 0.2, versions: [{ id: 2, watched: true }, { id: 3, progress: 0.2 }] }],
    });
    expect(JSON.stringify(title)).not.toContain('other.mkv');
    const { useLibraryStore } = await import('../src/store/useLibraryStore');
    useLibraryStore.setState({ incompleteFiles: new Set([second.file_path]) });
    const fallback = await remote.route(A, 'GET', '/title', { profile: '1', item: 'tv-2' }, {});
    expect(fallback).toMatchObject({ play: { id: first.id }, episodes: [{ id: first.id, versions: [{ id: first.id }, { id: second.id }] }] });
  });

  it('lets kids profiles play only titles their rating allows', async () => {
    await expect(play(A, 2, 1)).rejects.toMatchObject({ status: 404 });
    await expect(play(A, 2, 2)).resolves.toMatchObject({ token: 'tok1' });
    await expect(play(B, 1, 1)).resolves.toMatchObject({ token: 'tok2' });
  });

  it('only lets the browser that started playback seek or stop it', async () => {
    const { token } = (await play(A)) as { token: string };
    await expect(remote.route(B, 'POST', '/seek', {}, { token, time: 30 })).rejects.toMatchObject({ status: 404 });
    await remote.route(B, 'POST', '/stop', {}, { token });
    expect(streaming.releaseStream).not.toHaveBeenCalledWith(token);
    await expect(remote.route(A, 'POST', '/seek', {}, { token, time: 30 })).resolves.toMatchObject({ url: `/stream/${token}/file` });
    await remote.route(A, 'POST', '/stop', {}, { token });
    expect(streaming.releaseStream).toHaveBeenCalledWith(token);
  });

  it('credits watch time from the real time between reports, not what the browser claims', async () => {
    const { token } = (await play(A)) as { token: string };
    await remote.route(A, 'POST', '/progress', {}, { profile: 1, type: 'movie', id: 2, time: 10, duration: 100, watched: 600, token });
    const credited = viewingSeconds();
    expect(credited).toBeGreaterThan(0);
    expect(credited).toBeLessThanOrEqual(6);

    await expect(remote.route(B, 'POST', '/progress', {}, { profile: 1, type: 'movie', id: 2, time: 10, duration: 100, watched: 30, token })).rejects.toMatchObject({ status: 403 });
    expect(viewingSeconds()).toBe(credited);
  });

  it('doesn’t save a paused browser’s unchanged position over newer progress', async () => {
    const { token } = (await play(A)) as { token: string };
    const report = (time: number) => remote.route(A, 'POST', '/progress', {}, { profile: 1, type: 'movie', id: 2, time, duration: 100, watched: 0, token });
    await report(40);
    expect(watchRow()?.progress_seconds).toBe(40);
    // The PC finishes the movie while the browser is paused.
    host.db.raw.exec("UPDATE profile_state SET watched=1,progress_seconds=0 WHERE media_id=2");
    await report(40);
    await report(40.4);
    expect(watchRow()).toMatchObject({ watched: 1, progress_seconds: 0 });
    await report(55);
    expect(watchRow()).toMatchObject({ watched: 0, progress_seconds: 55 });
  });

  it('acknowledges cumulative viewing time only after the host saves it', async () => {
    const { token } = (await play(A)) as { token: string };
    const report = () => remote.route(A, 'POST', '/progress', {}, { profile: 1, type: 'movie', id: 2, time: 3, duration: 100, totalWatched: 3, token });
    host.db.raw.exec("CREATE TRIGGER interrupt BEFORE INSERT ON watch_log BEGIN SELECT RAISE(ABORT, 'database busy'); END");
    await expect(report()).rejects.toMatchObject({ status: 500 });
    expect(viewingSeconds()).toBeNull();
    host.db.raw.exec('DROP TRIGGER interrupt');
    await Promise.all([report(), report()]);
    expect(viewingSeconds()).toBe(3);
  });

  it('checks the rating of just the reported title and patches the desktop rows in place', async () => {
    const { useLibraryStore } = await import('../src/store/useLibraryStore');
    const patchProgress = vi.fn();
    const reload = vi.fn(async () => {});
    useLibraryStore.setState({ activeProfile: adult, patchProgress, reload } as never);
    const { token, mediaVersion } = (await play(A, 1, 1)) as import('../src/remote/types').RemoteStream;
    vi.mocked(db.loadLibrary).mockClear();
    await expect(remote.route(A, 'POST', '/progress', {}, { profile: 2, type: 'movie', id: 1, time: 10, duration: 100, generation })).rejects.toMatchObject({ status: 404 });
    await expect(remote.route(A, 'POST', '/progress', {}, { profile: 1, type: 'episode', id: 99, time: 10, duration: 100, generation })).rejects.toMatchObject({ status: 404 });
    expect(savedPositions()).toBe(0);
    await remote.route(A, 'POST', '/progress', {}, { profile: 1, type: 'movie', id: 1, time: 20, duration: 100, at: 1000, generation, mediaVersion });
    expect(savedPositions()).toBe(0);
    expect(patchProgress).not.toHaveBeenCalled();
    await remote.route(A, 'POST', '/progress', {}, { profile: 1, type: 'movie', id: 1, time: 40, duration: 100, token });
    const savedAt = Date.parse(String(watchRow(1)?.watch_changed_at).replace(' ', 'T') + 'Z');
    expect(savedAt).toEqual(expect.any(Number));
    expect(watchRow(1)).toMatchObject({ progress_seconds: 40, duration_seconds: 100 });
    expect(patchProgress).toHaveBeenCalledWith('movie', 1, 40, 100, undefined, savedAt);
    expect(db.loadLibrary).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
  });

  it('releases playback from tabs that stopped reporting so new devices can watch', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const tokens: string[] = [];
    for (let i = 0; i < remote.MAX_REMOTE_STREAMS; i++) tokens.push(((await play({ session: `s${i}`, device: 'x' })) as { token: string }).token);
    await expect(play({ session: 'late', device: 'x' })).rejects.toMatchObject({ status: 429 });
    // One tab keeps reporting; the others were abandoned.
    vi.setSystemTime(Date.now() + remote.STREAM_IDLE_MS - 10_000);
    await remote.route({ session: 's0', device: 'x' }, 'POST', '/progress', {}, { profile: 1, type: 'movie', id: 2, time: 10, duration: 100, token: tokens[0] });
    vi.setSystemTime(Date.now() + 20_000);
    await expect(play({ session: 'late', device: 'x' })).resolves.toMatchObject({ token: expect.any(String) });
    for (const t of tokens.slice(1)) expect(streaming.releaseStream).toHaveBeenCalledWith(t);
    expect(streaming.releaseStream).not.toHaveBeenCalledWith(tokens[0]);
    await expect(remote.route({ session: 's0', device: 'x' }, 'POST', '/seek', {}, { token: tokens[0], time: 5 })).resolves.toBeTruthy();
  });

  it('stops playback on the PC when a limit is reached', async () => {
    const { token } = (await play(A)) as { token: string };
    vi.mocked(limits.limitStatus).mockResolvedValue({ blocked: 'bedtime', remaining: null });
    const res = await remote.route(A, 'POST', '/progress', {}, { profile: 1, type: 'movie', id: 2, time: 10, duration: 100, watched: 5, token });
    expect(res).toMatchObject({ blocked: 'It’s bedtime' });
    expect(streaming.releaseStream).toHaveBeenCalledWith(token);
    await expect(remote.route(A, 'POST', '/seek', {}, { token, time: 5 })).rejects.toMatchObject({ status: 404 });
  });

  it('locks a profile after five wrong PINs and expires unlock keys when the PIN changes', async () => {
    for (let i = 0; i < 5; i++) {
      await expect(remote.route(A, 'POST', '/unlock', {}, { profile: 3, pin: '0000' })).rejects.toMatchObject({ status: 403 });
    }
    await expect(remote.route(A, 'POST', '/unlock', {}, { profile: 3, pin: '4321' })).rejects.toMatchObject({ status: 429 });
  }, 10_000);

  it('accepts the right PIN and rejects its key after the PIN changes', async () => {
    const { key } = (await remote.route(A, 'POST', '/unlock', {}, { profile: 3, pin: '4321' })) as { key: string };
    await expect(remote.route(A, 'GET', '/library', { profile: '3', key }, {})).resolves.toBeTruthy();
    const { useLibraryStore } = await import('../src/store/useLibraryStore');
    useLibraryStore.setState({ profiles: [adult, kid, { ...locked, pin: '9999' }] as never });
    await expect(remote.route(A, 'GET', '/library', { profile: '3', key }, {})).rejects.toMatchObject({ status: 403 });
  });

  it('keeps each profile unlock with its browser session and drops it on sign out', async () => {
    const { key } = (await remote.route(A, 'POST', '/unlock', {}, { profile: 3, pin: '4321' })) as { key: string };
    const query = { profile: '3', key };
    await expect(remote.route(A, 'GET', '/library', query, {})).resolves.toBeTruthy();
    await expect(remote.route(B, 'GET', '/library', query, {})).rejects.toMatchObject({ status: 403 });
    remote.endRemoteSession(A.session);
    await expect(remote.route(A, 'GET', '/library', query, {})).rejects.toMatchObject({ status: 403 });
  });

  it('allows one playback per browser and a few browsers at once', async () => {
    const first = (await play(A)) as { token: string };
    await play(A);
    expect(streaming.releaseStream).toHaveBeenCalledWith(first.token);
    for (let i = 1; i < remote.MAX_REMOTE_STREAMS; i++) await play({ session: `s${i}`, device: 'x' });
    await expect(play({ session: 'one-too-many', device: 'x' })).rejects.toMatchObject({ status: 429 });
  });

  it('ends playback when a browser is signed out', async () => {
    const { token } = (await play(A)) as { token: string };
    remote.endRemoteSession('sessA');
    expect(streaming.releaseStream).toHaveBeenCalledWith(token);
  });

  it('releases browser playback when the profile permissions change', async () => {
    const { useLibraryStore } = await import('../src/store/useLibraryStore');
    await remote.initRemoteApi();
    const { token } = (await play(A)) as { token: string };
    useLibraryStore.setState({ profiles: [{ ...adult, maturity: 'kids' }, kid, locked] as never });
    expect(streaming.releaseStream).toHaveBeenCalledWith(token);
    await expect(remote.route(A, 'POST', '/progress', {}, { profile: 1, type: 'movie', id: 2, time: 40, duration: 100, token })).rejects.toMatchObject({ status: 403 });
  });

  it('never sends internal error details to the browser', async () => {
    const event = await import('@tauri-apps/api/event');
    await remote.initRemoteApi();
    const handler = vi.mocked(event.listen).mock.calls.find(([name]) => name === 'desktop-action')![1] as (e: { payload: unknown }) => Promise<void>;
    vi.mocked(db.loadLibrary).mockRejectedValue(new Error('File not found: C:\\Users\\me\\secret.mkv'));
    await handler({ payload: { id: 7, method: 'POST', operation: 'Play', input: { type: 'movie', id: 2 }, viewer: 1, session: 'sessA', device: 'x' } });
    const reply = vi.mocked(core.invoke).mock.calls.find(([cmd]) => cmd === 'desktop_action_complete')![1] as { status: number; body: string };
    expect(reply.status).toBe(500);
    expect(JSON.stringify(reply.body)).not.toContain('secret');
  });
});

describe('phone as a remote for the PC', () => {
  const next = { type: 'episode', id: 9, filePath: '/TV/next.mkv', startTime: 0, label: 'Next' };
  const session = {
    target: { type: 'movie', id: 2, filePath: '/Movies/Family.mp4', startTime: 0, label: 'Family film' },
    itemKey: 'movie-2',
    title: 'Family film',
    subtitle: null,
    overview: null,
    logo: null,
    next,
    nextLabel: 'S1:E2 · Next',
  };
  const playerState = { time: 10, duration: 100, paused: false, eof: false, buffering: false, seeking: false, idle: false, volume: 80, muted: false, speed: 1, sub_delay: 0, audio_delay: 0, gamma: null, loaded: true };
  const tracks = [
    { id: 1, type: 'audio', lang: 'eng', selected: true },
    { id: 2, type: 'audio', lang: 'fra' },
    { id: 5, type: 'sub', lang: 'eng' },
  ];
  let player: typeof import('../src/services/player');
  let toast: ReturnType<typeof vi.fn>;
  const state = (caller = A, query: Record<string, string> = { profile: '1' }) => remote.route(caller, 'GET', '/remote/state', query, {});
  const cmd = (action: string, value?: unknown, profile = 1, caller = A) => remote.route(caller, 'POST', '/remote/command', {}, { profile, action, value });
  const playOnPc = (profile: number, id: number, caller = A) => remote.route(caller, 'POST', '/remote/play', {}, { profile, type: 'movie', id });

  beforeEach(async () => {
    player = await import('../src/services/player');
    toast = vi.fn();
    const { useLibraryStore } = await import('../src/store/useLibraryStore');
    useLibraryStore.setState({ activeProfile: adult, playerSession: session, playerState, playerTracks: tracks, playerPrompt: null, playerMini: false, cast: null, toast } as never);
  });

  it('moves playback only after the desktop reports the requested title playing', async () => {
    const { useLibraryStore: store } = await import('../src/store/useLibraryStore');
    const { setConnected } = await import('../src/services/screenPlayers');
    store.setState({settings:{...store.getState().settings,remote_access:true,server_name:'Den'},playerSession:null});
    const ask = (path:string, args = {}, profile=1) => remote.route(A,'POST','/players/'+path,{}, {profile,...args}) as Promise<any>;
    expect((await ask('list',{},2)).players).toEqual([]);
    const {players} = await ask('list');
    expect(players).toMatchObject([{name:'Den'}]);
    const {command} = await ask('send',{id:players[0].id,action:'play',type:'movie',mediaId:2,position:51});
    await vi.waitFor(()=>expect(player.play).toHaveBeenCalledWith(expect.objectContaining({id:2,startTime:51}),expect.any(Function)));
    expect(await ask('result',{command})).toEqual({status:'pending'});
    store.setState({playerSession:session,playerState:{...playerState,time:51,rendered:false}} as never);
    await new Promise(resolve=>setTimeout(resolve,420));
    expect(await ask('result',{command})).toEqual({status:'pending'});
    store.setState({playerSession:session,playerState:{...playerState,time:51,rendered:true}} as never);
    await vi.waitFor(async()=>expect(await ask('result',{command})).toEqual({status:'ok'}),{timeout:2000});
    setConnected(true);
    expect((await ask('list')).players).toEqual([]);
    await expect(playOnPc(1,2)).rejects.toMatchObject({status:409});
    setConnected(false);
  });

  async function localTransfer(remainingMs: number, accepted?: boolean) {
    const { desktopAction } = await import('../src/services/remoteapi');
    const { useLibraryStore: store } = await import('../src/store/useLibraryStore');
    store.setState({ settings: { ...store.getState().settings, remote_access: true }, playerSession: null });
    const command = { id: 'transfer', action: 'play', type: 'movie', mediaId: 2, position: 51 };
    const replies = vi.fn(async (input: { ack?: string }) => input.ack ? { accepted } : { command, remainingMs });
    vi.mocked(core.invoke).mockImplementation((async (name: string, args: { path: string; input: { ack?: string } }) =>
      name === 'library_request' && args.path === '/players/sync' ? replies(args.input) : host.invoke(name, args)) as never);
    await desktopAction({ ...A, operation: 'SyncPlayer', viewer: 1, method: 'POST', input: { send: true } });
    return replies;
  }

  it('refuses a play command whose time ran out before dispatch', async () => {
    const replies = await localTransfer(0);
    await vi.waitFor(() => expect(replies).toHaveBeenCalledWith(expect.objectContaining({ ack: 'transfer', failed: true })));
    expect(player.play).not.toHaveBeenCalled();
  });

  it('expires a slow desktop start even while the player is still waiting for its file', async () => {
    let resume!: () => void;
    let opened = false;
    vi.mocked(player.play).mockImplementationOnce(async (_, check) => {
      await new Promise<void>(resolve => { resume = resolve; });
      check?.();
      opened = true;
      return true;
    });
    vi.useFakeTimers();
    try {
      const replies = await localTransfer(2000);
      await vi.advanceTimersByTimeAsync(0);
      expect(player.play).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(2000);
      expect(replies).toHaveBeenCalledWith(expect.objectContaining({ ack: 'transfer', failed: true }));
      resume();
      await vi.advanceTimersByTimeAsync(0);
      expect(opened).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([false, undefined])('honors the host acknowledgement for a rendered desktop transfer (accepted=%s)', async accepted => {
    const { useLibraryStore: store } = await import('../src/store/useLibraryStore');
    let signal: AbortSignal | undefined;
    vi.mocked(player.play).mockImplementationOnce(async (_, check) => {
      signal = check?.() as AbortSignal;
      store.setState({ playerSession: session, playerState: { ...playerState, time: 51, rendered: true } } as never);
      return true;
    });
    const replies = await localTransfer(10000, accepted);
    await vi.waitFor(() => expect(replies).toHaveBeenCalledWith(expect.objectContaining({ ack: 'transfer', failed: undefined })));
    expect(signal?.aborted).toBe(accepted === false);
  });

  it.each(['opt out', 'switch profiles'])('cancels an unconfirmed transfer when viewers %s', async change => {
    const { useLibraryStore: store } = await import('../src/store/useLibraryStore');
    const { saveReceiver } = await import('../src/lib/receiver');
    let signal: AbortSignal | undefined;
    vi.mocked(player.play).mockImplementationOnce(async (_, check) => {
      signal = check?.() as AbortSignal;
      store.setState({ playerSession: session, playerState: { ...playerState, rendered: false } } as never);
      return true;
    });
    vi.useFakeTimers();
    try {
      await remote.initRemoteApi();
      const replies = await localTransfer(10000);
      await vi.advanceTimersByTimeAsync(0);
      expect(signal?.aborted).toBe(false);
      if (change === 'opt out') saveReceiver('', false);
      else store.setState({ activeProfile: kid } as never);
      expect(signal?.aborted).toBe(true);
      await vi.advanceTimersByTimeAsync(400);
      expect(replies).toHaveBeenCalledOnce();
    } finally {
      localStorage.removeItem('tf-player-control');
      localStorage.removeItem('tf-player-name');
      vi.useRealTimers();
    }
  });

  it('reports nothing playing without asking for a profile match', async () => {
    const { useLibraryStore } = await import('../src/store/useLibraryStore');
    useLibraryStore.setState({ playerSession: null, activeProfile: locked } as never);
    await expect(state({ ...A, pc: 'Living Room PC' })).resolves.toEqual({ active: false, pc: 'Living Room PC' });
  });

  it('shows what plays on the PC with its tracks', async () => {
    const s = (await state({ ...A, pc: 'Den' })) as Record<string, unknown>;
    expect(s).toMatchObject({ active: true, pc: 'Den', source: 'player', title: 'Family film', time: 10, duration: 100, volume: 80, next: 'S1:E2 · Next' });
    expect(s.audioTracks).toHaveLength(2);
    expect(s.subTracks).toEqual([expect.objectContaining({ id: 5, selected: false })]);
  });

  it('refuses browsers on another profile when the PC profile has a PIN', async () => {
    const { useLibraryStore } = await import('../src/store/useLibraryStore');
    useLibraryStore.setState({ activeProfile: locked } as never);
    await expect(state()).rejects.toMatchObject({ status: 403, message: 'Playing on another profile' });
    await expect(cmd('pause')).rejects.toMatchObject({ status: 403 });
    expect(player.playerSet).not.toHaveBeenCalled();
    // The locked profile itself needs its unlock key.
    await expect(state(A, { profile: '3' })).rejects.toMatchObject({ status: 403, message: 'This profile is locked' });
    const { key } = (await remote.route(A, 'POST', '/unlock', {}, { profile: 3, pin: '4321' })) as { key: string };
    await expect(state(A, { profile: '3', key })).resolves.toMatchObject({ active: true });
  });

  it('limits playback controls to the selected profile even on a PC without a PIN', async () => {
    const { useLibraryStore } = await import('../src/store/useLibraryStore');
    useLibraryStore.setState({ items: [{ key: 'movie-2', certification: 'R' }] } as never);
    await expect(state(A, { profile: '2' })).rejects.toMatchObject({ status: 403 });
    await expect(cmd('pause', undefined, 2)).rejects.toMatchObject({ status: 403 });
    useLibraryStore.setState({ items: [{ key: 'movie-2', certification: 'G' }] } as never);
    await expect(state(A, { profile: '2' })).rejects.toMatchObject({ status: 403 });
    await expect(cmd('pause', undefined, 2)).rejects.toMatchObject({ status: 403 });
  });

  it('respects the desktop control opt-out for older clients too', async () => {
    localStorage.setItem('tf-player-control','off');
    try {
      await expect(state()).rejects.toMatchObject({status:403});
      await expect(cmd('pause')).rejects.toMatchObject({status:403});
      await expect(playOnPc(1,2)).rejects.toMatchObject({status:409});
      expect(player.playerSet).not.toHaveBeenCalled();
    } finally {
      localStorage.removeItem('tf-player-control');
    }
  });

  it('ignores a command meant for a title that is no longer playing', async () => {
    await expect(remote.route(A, 'POST', '/remote/command', {}, { profile: 1, action: 'next', expect: { type: 'movie', id: 7 } })).rejects.toMatchObject({ status: 409 });
    expect(player.playBuiltin).not.toHaveBeenCalled();
    await expect(remote.route(A, 'POST', '/remote/command', {}, { profile: 1, action: 'pause', expect: { type: 'movie', id: 2 } })).resolves.toEqual({ ok: true });
  });

  it('routes commands to the desktop player actions', async () => {
    await cmd('toggle');
    expect(player.playerCommand).toHaveBeenLastCalledWith('cycle', 'pause');
    await cmd('seek', 30);
    expect(player.playerCommand).toHaveBeenLastCalledWith('seek', '30.00', 'absolute');
    await cmd('skip', -10);
    expect(player.playerCommand).toHaveBeenLastCalledWith('seek', -10, 'relative+exact');
    await cmd('volume', 150);
    expect(player.playerSet).toHaveBeenLastCalledWith('volume', 100);
    await cmd('mute', true);
    expect(player.playerSet).toHaveBeenLastCalledWith('mute', 'yes');
    await cmd('audio', 2);
    expect(player.playerSet).toHaveBeenLastCalledWith('aid', 2);
    await cmd('subtitle', 0);
    expect(player.playerSet).toHaveBeenLastCalledWith('sid', 'no');
    await expect(cmd('audio', 5)).rejects.toMatchObject({ status: 400 });
    await expect(cmd('seek', 'abc')).rejects.toMatchObject({ status: 400 });
    await cmd('next');
    expect(player.playBuiltin).toHaveBeenCalledWith(next);
    await cmd('fullscreen');
    expect(player.toggleFullscreen).toHaveBeenCalled();
    await cmd('stop');
    expect(player.closeBuiltin).toHaveBeenCalled();
    await expect(cmd('format-disk')).rejects.toMatchObject({ status: 400 });
    // One desktop toast per browser.
    expect(toast).toHaveBeenCalledTimes(1);
    expect(toast).toHaveBeenCalledWith('iPhone · Safari is controlling playback', 'info');
  });

  it('won’t resume past a viewing-limit prompt', async () => {
    const { useLibraryStore } = await import('../src/store/useLibraryStore');
    useLibraryStore.setState({ playerPrompt: 'bedtime' } as never);
    await expect(cmd('play')).rejects.toMatchObject({ status: 403 });
    expect(player.dismissPrompt).not.toHaveBeenCalled();
    useLibraryStore.setState({ playerPrompt: 'still-watching' } as never);
    await cmd('toggle');
    expect(player.dismissPrompt).toHaveBeenCalled();
  });

  it('rate-limits commands per browser', async () => {
    for (let i = 0; i < 40; i++) await cmd('volume', 50);
    await expect(cmd('volume', 50)).rejects.toMatchObject({ status: 429 });
    await expect(cmd('volume', 50, 1, B)).resolves.toEqual({ ok: true });
  });

  it('starts playback on the PC only for the profile open there and within its rating', async () => {
    const { useLibraryStore } = await import('../src/store/useLibraryStore');
    useLibraryStore.setState({ playerSession: null, activeProfile: kid } as never);
    await expect(playOnPc(2, 1)).rejects.toMatchObject({ status: 404 });
    await expect(playOnPc(1, 1)).rejects.toMatchObject({ status: 403 });
    expect(player.play).not.toHaveBeenCalled();
    await expect(playOnPc(2, 2)).resolves.toEqual({ ok: true });
    expect(player.play).toHaveBeenCalledWith(expect.objectContaining({ type: 'movie', id: 2, filePath: '/Movies/Family.mp4' }), expect.any(Function));
    vi.mocked(limits.limitStatus).mockResolvedValue({ blocked: 'bedtime', remaining: null });
    await expect(playOnPc(2, 2, B)).rejects.toMatchObject({ status: 403, message: 'It’s bedtime' });
    expect(player.play).toHaveBeenCalledTimes(1);
  });
});

describe('browser Live TV', () => {
  const sources = [{
    id: 'm3u', name: 'Local IPTV', input: '', updatedAt: 0, health: { 'offline': { state: 'unavailable' } },
    channels: [
      { id: 'abc', tvgId: '', name: 'ABC', logo: '', group: 'Sports', transport: { url: 'https://tv.example/abc.m3u8', referrer: '', userAgent: '' } },
      { id: 'offline', tvgId: '', name: 'Off air', logo: '', group: 'Sports', transport: { url: 'https://tv.example/off.m3u8', referrer: '', userAgent: '' } },
    ],
  }];
  const schedule = { events: [{ id: '9', name: 'Ducks at Huskies', date: new Date().toISOString(), competitions: [{
    status: { type: { state: 'in', shortDetail: 'Q3' } },
    competitors: [{ team: { id: '1', displayName: 'Huskies', abbreviation: 'UW' }, score: '7', curatedRank: { current: 8 } }, { team: { id: '2', displayName: 'Ducks', abbreviation: 'ORE' }, score: '3' }],
    broadcasts: [{ names: ['ABC'] }],
  }] }] };

  it('keeps Live TV from kids profiles', async () => {
    await expect(remote.route(A, 'GET', '/live', { profile: '2' }, {})).rejects.toMatchObject({ status: 403 });
  });

  it('counts all matching channels while only sending a page at a time', async () => {
    const channels = Array.from({ length: 101 }, (_, i) => ({ ...sources[0].channels[0], id: String(i) }));
    const playlists = [{ ...sources[0], channels: [...channels, sources[0].channels[1]] }];
    vi.mocked(db.readLiveData).mockImplementation(async (key, fallback) => (key === 'playlists' ? playlists : fallback) as never);
    const query = { profile: '1', view: 'channels', group: 'Sports' };
    const first = await remote.route(A, 'GET', '/live', query, {}) as import('../src/remote/types').RemoteLive;
    expect(first).toMatchObject({ channelCount: 101, moreChannels: true });
    expect(first.channels).toHaveLength(100);
    await expect(remote.route(A, 'GET', '/live', { ...query, offset: '100' }, {})).resolves.toMatchObject({
      channelCount: 101, moreChannels: false, channels: [{ id: '100' }],
    });
  });

  it('shares channel and team favorites with the profile and uses cached games for the chosen day', async () => {
    const saved = new Map<string, unknown>([['playlists', sources], ['profile:1', { matches: { abc: 'm3u/abc' } }]]);
    vi.mocked(db.readLiveData).mockImplementation(async (key, fallback) => (saved.get(key) ?? fallback) as never);
    vi.mocked(db.writeLiveData).mockImplementation(async (key, value) => { saved.set(key, value); });
    vi.mocked(core.invoke).mockImplementation(async (cmd: string, args?: { league?: string }) =>
      (cmd === 'live_sports' && args?.league === 'football/college-football' ? schedule : { events: [] }) as never);
    const query = { profile: '1', day: '20260921', view: 'games' };
    await expect(remote.route(A, 'GET', '/live', { ...query, day: '20260230' }, {})).rejects.toMatchObject({ status: 400 });
    const games = await remote.route(A, 'GET', '/live', query, {}) as import('../src/remote/types').RemoteLive;
    expect(core.invoke).toHaveBeenCalledWith('live_sports', expect.objectContaining({ date: query.day }));
    const reads = vi.mocked(core.invoke).mock.calls.length;
    const channel = { profile: 1, playlistId: 'm3u', id: 'abc', value: true };
    await expect(remote.route(A, 'POST', '/live/favorite', {}, { ...channel, profile: 2 })).rejects.toMatchObject({ status: 403 });
    await expect(remote.route(A, 'POST', '/live/favorite', {}, { ...channel, id: 'wrong' })).rejects.toMatchObject({ status: 404 });
    await Promise.all([
      remote.route(A, 'POST', '/live/favorite', {}, channel),
      remote.route(B, 'POST', '/live/favorite', {}, { ...query, eventId: games.events[0].id, value: true }),
    ]);
    expect(saved.get('profile:1')).toMatchObject({ matches: { abc: 'm3u/abc' }, favourites: ['m3u/abc'], teams: expect.any(Array) });
    await expect(remote.route(A, 'GET', '/live', query, {})).resolves.toMatchObject({ events: [{ favorite: true }] });
    const filtered = { profile: '1', view: 'channels', favorites: '1' };
    await expect(remote.route(B, 'GET', '/live', filtered, {})).resolves.toMatchObject({ groups: ['Sports'], channels: [{ name: 'ABC', favorite: true }] });
    await expect(remote.route(B, 'GET', '/live', { ...filtered, group: 'News' }, {})).resolves.toMatchObject({ channels: [] });
    await remote.route(A, 'POST', '/live/favorite', {}, { ...channel, value: false });
    await expect(remote.route(B, 'GET', '/live', filtered, {})).resolves.toMatchObject({ channels: [] });
    expect(core.invoke).toHaveBeenCalledTimes(reads);
  });

  it('streams only saved channels to the signed-in device and revokes them on stop', async () => {
    vi.mocked(db.readLiveData).mockImplementation(async (key, fallback) => (key === 'playlists' ? sources : fallback) as never);
    vi.mocked(core.invoke).mockImplementation(async cmd => (cmd === 'stream_live' ? 'feed' : null) as never);
    const channel = { profile: 1, playlistId: 'm3u', id: 'abc', url: 'https://ignored.example' };
    for (const [change, status] of [[{ profile: 2 }, 403], [{ id: 'missing' }, 404], [{ id: 'offline' }, 404]] as const) {
      await expect(remote.route(A, 'POST', '/live/watch', {}, { ...channel, ...change })).rejects.toMatchObject({ status });
    }
    expect(core.invoke).not.toHaveBeenCalledWith('stream_live', expect.anything());
    await expect(remote.route(A, 'POST', '/live/watch', {}, channel)).resolves.toEqual({ token: 'feed', url: '/stream/feed/index.m3u8' });
    expect(core.invoke).toHaveBeenCalledWith('stream_live', { source: sources[0].channels[0].transport, owner: A.session });
    const end = { profile: 1, token: 'feed', stop: true };
    await expect(remote.route(B, 'POST', '/live/progress', {}, end)).rejects.toMatchObject({ status: 404 });
    await remote.route(A, 'POST', '/live/progress', {}, end);
    expect(streaming.releaseStream).toHaveBeenCalledWith('feed');
    await expect(remote.route(A, 'POST', '/live/progress', {}, end)).rejects.toMatchObject({ status: 404 });
  });

  it('lists today’s games and opens the matching IPTV channel on the PC', async () => {
    vi.mocked(db.readLiveData).mockImplementation(async (key: string, fallback: unknown) => (key === 'playlists' ? sources : fallback) as never);
    vi.mocked(core.invoke).mockImplementation(async (cmd: string, args?: { league?: string }) =>
      (cmd === 'live_sports' ? (args?.league === 'football/college-football' ? schedule : { events: [] }) : null) as never);
    const live = (await remote.route(A, 'GET', '/live', { profile: '1' }, {})) as import('../src/remote/types').RemoteLive;
    expect(live.events).toHaveLength(1);
    expect(live.events[0]).toMatchObject({ status: 'live', leagueLabel: 'College football' });
    expect(live.events[0].teams[0]).toMatchObject({ abbreviation: 'UW', rank: 8 });
    expect(live.events[0].channels.map((c) => c.name)).toEqual(['ABC']);
    const selection = { profile: 1, playlistId: 'm3u', id: 'abc' };
    await expect(remote.route(A, 'POST', '/live/pc', {}, selection)).rejects.toMatchObject({ status: 403 });
    const { useLibraryStore } = await import('../src/store/useLibraryStore');
    useLibraryStore.setState({ activeProfile: adult as never });
    await expect(remote.route(A, 'POST', '/live/pc', {}, selection)).resolves.toEqual({ ok: true });
    const { playLive } = await import('../src/services/player');
    expect(playLive).toHaveBeenCalledWith(expect.objectContaining({ channel: sources[0].channels[0] }), undefined, undefined, undefined, expect.any(Function));
    vi.mocked(playLive).mockResolvedValueOnce(false);
    await expect(remote.route(A, 'POST', '/live/pc', {}, selection)).rejects.toMatchObject({ status: 409 });
    expect(live.channels.map((c) => c.name)).toEqual(['ABC']);
  });
});

describe('browser quality and downloads', () => {
  const direct = (caller:typeof A) => remote.route(caller, 'POST', '/play', {}, {profile:1,type:'movie',id:2,formats:['mkv:hevc']});
  const info1080 = JSON.stringify({ duration: 100, width: 1920, height: 1080, video_codec: 'hevc', gamma: null, audio: [], subs: [], chapters: [] });
  const download = (caller = A, profile = 1, id = 2, quality?: unknown) => remote.route(caller, 'POST', '/download', {}, { profile, type: 'movie', id, quality, generation });
  const status = (caller: typeof A, token: string) => remote.route(caller, 'GET', '/download/status', { token }, {});

  beforeEach(() => {
    mediaRows = [rated, { ...family, media_info: info1080, file_path: '/Movies/Family.mkv' }];
    vi.mocked(db.loadLibrary).mockResolvedValue({ movies: mediaRows, series: [], episodes: [] } as never);
  });

  it('forces a server conversion on a decoder retry and when the first frame reveals HDR', async () => {
    const opts = { profile: 1, type: 'movie', id: 2, formats: ['mp4:h264:aac', 'mkv:hevc'] };
    await expect(remote.route(A, 'POST', '/play', {}, opts)).resolves.toMatchObject({ mode: 'direct' });
    await remote.route(A, 'POST', '/play', {}, { ...opts, forceConversion: true });
    expect(vi.mocked(streaming.registerStream).mock.calls.at(-1)?.[1]).toMatchObject({ format: 'hls' });
    vi.mocked(streaming.probeStream).mockResolvedValueOnce({ duration: 100, fps: 24, colour: 'hdr', audio: [], subs: [], chapters: [] });
    await remote.route(B, 'POST', '/play', {}, opts);
    expect(vi.mocked(streaming.registerStream).mock.calls.at(-1)?.[1]).toMatchObject({ format: 'hls', tone_map: true });
  });

  it('requests HLS without B-frames only for players that require it', async () => {
    const opts = { profile: 1, type: 'movie', id: 2, formats: ['mp4:h264:aac'] };
    for (const noBFrames of [false, true]) {
      await remote.route(A, 'POST', '/play', {}, { ...opts, noBFrames });
      expect(vi.mocked(streaming.registerStream).mock.calls.at(-1)?.[1].no_b_frames).toBe(noBFrames || undefined);
    }
  });

  it('only retimes a stream when a native client requests a supported speed', async () => {
    for (const serverSpeed of [1.5, -1, '9', undefined]) {
      const result = await remote.route(A, 'POST', '/play', {}, {
        profile: 1, type: 'movie', id: 2, formats: ['mp4:h264:aac'], start: 23, startAtFrame: true, serverSpeed,
      });
      const plan = vi.mocked(streaming.registerStream).mock.calls.at(-1)?.[1];
      if (serverSpeed === 1.5) {
        expect(plan).toMatchObject({ format: 'hls', hls_speed: 1.5, hls_origin: 23 });
        expect(result).toMatchObject({ start: 23, renderedSpeed: 1.5 });
      } else expect(plan?.hls_speed).toBeUndefined();
    }
  });

  it('only shifts the HLS timeline for a TV that requests a precise first frame', async () => {
    for (const startAtFrame of [false, true]) {
      await remote.route(A, 'POST', '/play', {}, {
        profile: 1, type: 'movie', id: 2, formats: ['mp4:h264:aac'], start: 75.375, startAtFrame,
      });
      expect(vi.mocked(streaming.registerStream).mock.calls.at(-1)?.[1].hls_origin).toBe(startAtFrame ? 75.375 : undefined);
    }
  });

  it('reports missing Dolby Vision conversion without leaving an occupied slot', async () => {
    vi.mocked(streaming.registerStream).mockRejectedValueOnce('Dolby Vision reshaping unavailable');
    await expect(play()).rejects.toMatchObject({ status: 409, message: expect.stringContaining('Profile 5') });
    await expect(remote.route(A, 'POST', '/play', {}, {profile:1,type:'movie',id:2,formats:['mkv:hevc']})).resolves.toMatchObject({ mode: 'direct' });
  });

  it('only accepts known quality values', async () => {
    for (const quality of [{ res: '1440' }, { res: '1080', level: 'max' }, 'high', { res: ['1080'] }]) {
      await expect(remote.route(A, 'POST', '/play', {}, { profile: 1, type: 'movie', id: 2, quality })).rejects.toMatchObject({ status: 400 });
      await expect(download(A, 1, 2, quality)).rejects.toMatchObject({ status: 400 });
    }
    await expect(remote.route(A, 'POST', '/download', {}, { profile: 1, type: 'show', id: 2, generation })).rejects.toMatchObject({ status: 400 });
    await expect(remote.route(A, 'GET', '/qualities', { profile: '1', type: 'x', id: '2' }, {})).rejects.toMatchObject({ status: 400 });
    expect(streaming.registerStream).not.toHaveBeenCalled();
  });

  it('plays the asked quality, stepped down to the source, and lists only what the source has', async () => {
    const s = (await remote.route(A, 'POST', '/play', {}, { profile: 1, type: 'movie', id: 2, quality: { res: '2160', level: 'low' } })) as import('../src/remote/types').RemoteStream;
    expect(s.quality).toEqual({ res: '1080', level: 'low' });
    expect(vi.mocked(streaming.registerStream).mock.calls[0][1]).toMatchObject({ height: 1080, bitrate: 4000 });
    expect(s.qualities.map((q) => q.label)).toEqual(['Original', '1080p', '720p', '480p']);
    expect(s.qualities[0]).toMatchObject({ res: 'original', asIs: false });
    expect(s.qualities[1].sizes).toEqual({ low: expect.any(Number), medium: expect.any(Number), high: expect.any(Number) });
    const q = (await remote.route(A, 'GET', '/qualities', { profile: '1', type: 'movie', id: '2' }, {})) as import('../src/remote/types').RemoteQualities;
    expect(q.default).toEqual({ res: '1080', level: 'high' });
    await expect(remote.route(A, 'GET', '/qualities', { profile: '2', type: 'movie', id: '1' }, {})).rejects.toMatchObject({ status: 404 });
  });

  it('prepares downloads with the same rating and limit rules as playback', async () => {
    await expect(download(A, 2, 1)).rejects.toMatchObject({ status: 404 });
    vi.mocked(limits.limitStatus).mockResolvedValueOnce({ blocked: 'bedtime', remaining: null });
    await expect(download(A, 1, 2)).rejects.toMatchObject({ status: 403, message: 'It’s bedtime' });
    expect(streaming.registerStream).not.toHaveBeenCalled();

    const d = (await download(A, 1, 2, { res: '720', level: 'medium' })) as import('../src/remote/types').RemoteDownload;
    expect(d).toMatchObject({ mode: 'convert', mime: 'video/mp4', quality: { res: '720', level: 'medium' }, title: 'Family film' });
    expect(vi.mocked(streaming.registerStream).mock.calls[0]).toEqual(['/Movies/Family.mkv', expect.objectContaining({ format: 'mp4', width: 1280, height: 720, bitrate: 3000 }), A.session]);
    await expect(status(A, d.token)).resolves.toEqual({ state: 'converting', progress: 0.25, error: null });
    await expect(status(B, d.token)).rejects.toMatchObject({ status: 404 });
    vi.mocked(streaming.downloadStatus).mockResolvedValueOnce({ state: 'failed', progress: 0, size: 0, error: 'C:\\Users\\me\\Family.mkv: decoder error' });
    const failed = (await status(A, d.token)) as { error: string };
    expect(failed.error).not.toContain('Users');
    // Seeking is for playback only.
    await expect(remote.route(A, 'POST', '/seek', {}, { token: d.token, time: 5 })).rejects.toMatchObject({ status: 404 });
  });

  it('sends files browsers can play as they are', async () => {
    mediaRows = [{ ...family, file_size: 5000, media_info: JSON.stringify({ duration: 100, width: 1280, height: 720, video_codec: 'h264', gamma: null, audio: [], subs: [], chapters: [] }) }];
    vi.mocked(db.loadLibrary).mockResolvedValue({
      movies: mediaRows,
      series: [],
      episodes: [],
    } as never);
    const d = (await download(A, 1, 2)) as import('../src/remote/types').RemoteDownload;
    expect(d).toMatchObject({ mode: 'file', mime: 'video/mp4', estimate: 5000, quality: { res: 'original' } });
    expect(vi.mocked(streaming.registerStream).mock.calls[0][1]).toMatchObject({ format: 'direct' });
    await expect(status(A, d.token)).resolves.toEqual({ state: 'ready', progress: 1, error: null });
    expect(streaming.downloadStatus).not.toHaveBeenCalled();
  });

  it('retains a paused conversion when another queued title starts', async () => {
    const first = (await download(A)) as { token: string };
    const hold = () => remote.route(A, 'POST', '/download/hold', {}, { token: first.token });
    await expect(hold()).resolves.toEqual({ ok: true });
    await download(A);
    expect(streaming.releaseStream).not.toHaveBeenCalledWith(first.token);
    await expect(status(A, first.token)).resolves.toMatchObject({ state: 'converting' });
  });

  it('frees the encoder when a converted file is ready even while its download stays open', async () => {
    const d = (await download(A)) as { token: string };
    for (let i = 1; i < remote.MAX_REMOTE_CONVERSIONS; i++) await download({ session: `other${i}`, device: 'x' });
    await expect(download(B)).rejects.toMatchObject({ status: 429 });
    vi.mocked(streaming.downloadStatus).mockResolvedValueOnce({ state: 'ready', progress: 1, size: 1234, error: null });
    await status(A, d.token);
    await expect(download(B)).resolves.toBeTruthy();
    expect(streaming.releaseStream).not.toHaveBeenCalledWith(d.token);
  });

  it('reclaims a finished conversion without waiting for the paused browser to poll again', async () => {
    const paused = await download(A) as { token: string };
    await remote.route(A, 'POST', '/download/hold', {}, { token: paused.token });
    for (let i = 1; i < remote.MAX_REMOTE_CONVERSIONS; i++) await download({ session: 'active' + i, device: 'x' });
    vi.mocked(streaming.downloadStatus).mockImplementation(async token => token === paused.token
      ? { state: 'ready', progress: 1, size: 1000, error: null }
      : { state: 'converting', progress: 0.25, size: 0, error: null });
    const results = await Promise.allSettled([download(B), download({ session: 'race', device: 'x' })]);
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter(r => r.status === 'rejected')).toMatchObject([{ reason: { status: 429 } }]);
    expect(streaming.releaseStream).not.toHaveBeenCalledWith(paused.token);
    await expect(status(A, paused.token)).resolves.toMatchObject({ state: 'ready' });
  });

  it('shares conversion slots across downloads and HLS while allowing direct playback', async () => {
    const playing = (await direct(A)) as { token: string };
    const first = (await download(A)) as { token: string };
    const second = (await download(A)) as { token: string };
    expect(streaming.releaseStream).toHaveBeenCalledWith(first.token);
    expect(streaming.releaseStream).not.toHaveBeenCalledWith(playing.token);
    await remote.route(A, 'POST', '/stop', {}, { token: second.token });
    expect(streaming.releaseStream).toHaveBeenCalledWith(second.token);
    await play(B);
    const starts = await Promise.allSettled(Array.from({ length: remote.MAX_REMOTE_CONVERSIONS },
      (_, i) => download({ session: `d${i}`, device: 'x' })));
    expect(starts.filter((r) => r.status === 'rejected')).toEqual([expect.objectContaining({ reason: expect.objectContaining({ status: 429 }) })]);
    await expect(direct({ session: 'late', device: 'x' })).resolves.toMatchObject({ mode: 'direct' });
    remote.endRemoteSession(B.session);
    await expect(download({ session: 'retry', device: 'x' })).resolves.toBeTruthy();
  });

  it('checks limits before offline viewing and credits its watch time', async () => {
    const { mediaVersion } = (await download()) as import('../src/remote/types').RemoteDownload;
    vi.mocked(limits.limitStatus).mockResolvedValueOnce({ blocked: 'bedtime', remaining: null });
    await expect(remote.route(A, 'POST', '/offline/start', {}, { profile: 1, type: 'movie', id: 2, generation })).rejects.toMatchObject({ status: 403 });
    await expect(remote.route(A, 'POST', '/offline/start', {}, { profile: 2, type: 'movie', id: 1, generation })).rejects.toMatchObject({ status: 403 });
    await expect(remote.route(A, 'POST', '/offline/start', {}, { profile: 2, type: 'episode', id: 99, generation })).rejects.toMatchObject({ status: 404 });
    const { token } = (await remote.route(A, 'POST', '/offline/start', {}, { profile: 1, type: 'movie', id: 2, generation, mediaVersion })) as { token: string };
    await remote.route(A, 'POST', '/progress', {}, { profile: 1, type: 'movie', id: 2, time: 10, duration: 100, watched: 5, token });
    expect(viewingSeconds()).toBeGreaterThan(0);
    // Saved copies don't use the PC, so they don't take a device slot.
    remote.endRemoteSession(A.session);
    for (let i = 0; i < remote.MAX_REMOTE_STREAMS; i++) await direct({ session: `p${i}`, device: 'x' });
    await expect(remote.route(B, 'POST', '/offline/start', {}, { profile: 1, type: 'movie', id: 2, generation, mediaVersion })).resolves.toMatchObject({ token: expect.any(String) });
  });

  it('requires the current library generation for downloads and delayed viewing reports', async () => {
    const stale = { profile: 1, type: 'movie', id: 2, generation: 'library-previous' };
    await expect(remote.route(A, 'GET', '/profiles', {}, {})).resolves.toContainEqual(expect.objectContaining({ id: 1, generation }));
    await expect(remote.route(A, 'POST', '/download', {}, stale)).rejects.toMatchObject({ status: 403 });
    await expect(remote.route(A, 'POST', '/offline/start', {}, stale)).rejects.toMatchObject({ status: 403 });
    await expect(remote.route(A, 'POST', '/offline/start', {}, { ...stale, generation: undefined })).rejects.toMatchObject({ status: 403 });
    await expect(remote.route(A, 'POST', '/progress', {}, { ...stale, time: 70, duration: 100, at: 1000 })).rejects.toMatchObject({ status: 403 });
    await expect(remote.route(A, 'POST', '/progress', {}, { ...stale, generation: undefined, time: 70, duration: 100 })).rejects.toMatchObject({ status: 403 });
    expect(savedPositions()).toBe(0);
  });

  it('renews an idle saved-video session without reloading it', async () => {
    const { mediaVersion } = (await download()) as import('../src/remote/types').RemoteDownload;
    const saved = { profile: 1, type: 'movie', id: 2, generation, mediaVersion };
    const { token } = (await remote.route(A, 'POST', '/offline/start', {}, saved)) as { token: string };
    remote.sweepIdleStreams(Date.now() + remote.STREAM_IDLE_MS + 1);
    const response = await remote.route(A, 'POST', '/progress', {}, { ...saved, token, offline: true, time: 40, duration: 100 });
    expect(response).toMatchObject({ ok: true, blocked: null, token: expect.any(String) });
    expect(response).not.toMatchObject({ token });
    expect(watchRow()).toMatchObject({ progress_seconds: 40, duration_seconds: 100 });
    const previous = watchRow();
    remote.sweepIdleStreams(Date.now() + remote.STREAM_IDLE_MS + 1);
    await expect(remote.route(A, 'POST', '/progress', {}, { ...saved, token, offline: true, unchanged: true, time: 40, duration: 100 })).resolves.toMatchObject({ token: expect.any(String) });
    expect(watchRow()).toEqual(previous);
    const { useLibraryStore } = await import('../src/store/useLibraryStore');
    useLibraryStore.setState({ profiles: [kid, locked] as never });
    await expect(remote.route(A, 'POST', '/offline/start', {}, saved)).rejects.toMatchObject({ status: 403 });
    await expect(remote.route(A, 'POST', '/progress', {}, { ...saved, token, offline: true, time: 50, duration: 100 })).rejects.toMatchObject({ status: 403 });
  });

  it('does not apply a saved copy or delayed report after its title is rematched', async () => {
    const { mediaVersion } = (await download()) as import('../src/remote/types').RemoteDownload;
    const saved = { profile: 1, type: 'movie', id: 2, generation, mediaVersion };
    mediaRows = mediaRows.map((row) => row.id === 2 ? { ...row, tmdb_id: 12345 } : row);
    await expect(remote.route(A, 'POST', '/offline/start', {}, saved)).rejects.toMatchObject({ status: 403 });
    await expect(remote.route(A, 'POST', '/progress', {}, { ...saved, time: 75, duration: 100, at: 1000 })).rejects.toMatchObject({ status: 403 });
    expect(savedPositions()).toBe(0);
  });

  it('rejects replaced source bytes even before the library scan changes its row', async () => {
    const row = mediaRows[1];
    const file = { size: row.file_size, mtime: row.file_mtime, fingerprint: 'original' };
    vi.mocked(core.invoke).mockResolvedValueOnce([file]);
    const { mediaVersion, sourceVersion } = (await download()) as import('../src/remote/types').RemoteDownload;
    expect(sourceVersion).toBe(`${file.size}:original`);
    vi.mocked(core.invoke).mockResolvedValueOnce([{ ...file, fingerprint: 'replacement' }]);
    const saved = { profile: 1, type: 'movie', id: 2, generation, mediaVersion, sourceVersion };
    await expect(remote.route(A, 'POST', '/offline/start', {}, saved)).rejects.toMatchObject({ status: 403 });
  });

  it('frees a cancelled preparation without releasing a later download', async () => {
    let finish!: (token: string) => void;
    vi.mocked(streaming.registerStream).mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    const operation = 'a'.repeat(32);
    const starting = remote.route(A, 'POST', '/download', {}, { profile: 1, type: 'movie', id: 2, generation, operation });
    const cancelled = expect(starting).rejects.toMatchObject({ status: 409 });
    await vi.waitFor(() => expect(streaming.registerStream).toHaveBeenCalledTimes(1));
    await remote.route(A, 'POST', '/download/cancel', {}, { operation });
    const current = (await download(A)) as { token: string };
    finish('cancelled');
    await cancelled;
    expect(streaming.releaseStream).toHaveBeenCalledWith('cancelled');
    await expect(status(A, current.token)).resolves.toBeTruthy();
  });
});

describe('phone catalog', () => {
  it('keeps paired recommendations, saved titles and ratings profile scoped', async () => {
    for (const path of ['/catalog/discover', '/catalog/ratings', '/catalog/saved']) {
      for (const profile of ['2', '3']) {
        await expect(remote.route(A, 'GET', path, { profile, kind: 'movie' }, {})).rejects.toMatchObject({ status: 403 });
      }
    }
    const tmdb = await import('../src/services/tmdb');
    const title = { kind: 'movie', id: 12, title: 'Verified title', poster: '/image', year: 2020, voteAverage: 8 };
    const lookup = vi.spyOn(tmdb, 'getCatalogDetail').mockResolvedValue(title as never);
    const input = { kind: 'movie', profile: 1, id: 12, title: 'Client title' };
    try {
      await expect(remote.route(A, 'POST', '/catalog/ratings', {}, { ...input, value: 'invalid' })).rejects.toMatchObject({ status: 400 });
      await expect(remote.route(A, 'POST', '/catalog/saved', {}, { ...input, value: 'false' })).rejects.toMatchObject({ status: 400 });
      expect(lookup).not.toHaveBeenCalled();
      await remote.route(A, 'POST', '/catalog/ratings', {}, { ...input, value: 'love' });
      await remote.route(A, 'POST', '/catalog/saved', {}, { ...input, value: true });
      expect(db.setRecommendationFeedback).toHaveBeenCalledWith(1, title, 'love');
      expect(db.setSavedBrowseTitle).toHaveBeenCalledWith(1, title, true);
      await remote.route(A, 'POST', '/catalog/saved', {}, { ...input, value: false });
      expect(lookup).toHaveBeenCalledTimes(2);
      expect(db.setSavedBrowseTitle).toHaveBeenLastCalledWith(1, expect.objectContaining({ id: 12, kind: 'movie' }), false);
    } finally { lookup.mockRestore(); }
  });

  it('uses desktop discovery for the paired profile without exposing history or files', async () => {
    const feed = await import('../src/services/discovery/feed');
    const items = Array.from({ length: 32 }, (_, n) => ({ id: n + 101, kind: 'movie' as const, title: 'Movie ' + n,
      poster: '/art', backdrop: '/art', year: 2020, voteAverage: 8, overview: 'Story', private: 'secret' }));
    const spy = vi.spyOn(feed, 'discover').mockImplementation(async (_profile, _kind, _training, _valid, publish) => {
      publish([{ title: 'Trending', source: 'trending', items }], false);
    });
    try {
      const rows = await remote.route(A, 'GET', '/catalog/discover', { profile: '1', kind: 'movie' }, {});
      expect(db.recommendationHistory).toHaveBeenCalledWith(1);
      expect(JSON.stringify(rows)).toContain('Movie ');
      expect(JSON.stringify(rows)).not.toMatch(/secret|file_path|history|profile_id/);
    } finally { spy.mockRestore(); }
  });

  it('opens local libraries without disclosing the discovery key or treating a provider error as a sign-out', async () => {
    const { useLibraryStore } = await import('../src/store/useLibraryStore');
    const setup = (tmdb_api_key: string) => useLibraryStore.setState(s => ({ settings: { ...s.settings, tmdb_api_key } }));
    setup('');
    const profiles = () => remote.route(A, 'GET', '/profiles', {}, {});
    expect(await profiles()).toContainEqual(expect.objectContaining({ id: 1, catalogConfigured: false }));
    setup('private-provider-setting');
    const configured = await profiles();
    expect(configured).toContainEqual(expect.objectContaining({ id: 1, catalogConfigured: true }));
    expect(JSON.stringify(configured)).not.toContain('private-provider-setting');
    const tmdb = await import('../src/services/tmdb');
    const page = vi.spyOn(tmdb, 'getCatalog').mockRejectedValue(new tmdb.TmdbError('provider only', 401));
    try {
      await expect(remote.route(A, 'GET', '/catalog', { profile: '1', kind: 'movie' }, {}))
        .rejects.toMatchObject({ status: 503, message: expect.stringContaining('Connect TMDB') });
    } finally {
      page.mockRestore();
    }
  });

  it('checks Explore filters before requesting a page', async () => {
    const tmdb = await import('../src/services/tmdb');
    const page = vi.spyOn(tmdb, 'getCatalog').mockResolvedValue({ items: [], pages: 0 });
    const query = { profile: '1', kind: 'tv', genre: 'Drama', list: 'discover', year: '2020', rating: '7', limited: '1' };
    try {
      for (const invalid of [{ genre: 'invalid' }, { year: '234' }, { rating: '11' }, { language: '../' }]) {
        await expect(remote.route(A, 'GET', '/catalog', { ...query, ...invalid }, {})).rejects.toMatchObject({ status: 400 });
      }
      expect(page).not.toHaveBeenCalled();
      await remote.route(A, 'GET', '/catalog', query, {});
      expect(page).toHaveBeenCalledWith('tv', 'discover', 1, '', expect.objectContaining({ genre: 'Drama', year: 2020, rating: 7, limited: true }));
    } finally { page.mockRestore(); }
  });

  it('shares public score lookups across clients and checks access before contacting providers', async () => {
    const { useLibraryStore } = await import('../src/store/useLibraryStore');
    useLibraryStore.setState({ settings: { ...useLibraryStore.getState().settings, public_scores: true } });
    const tmdb = await import('../src/services/tmdb');
    const lookup = vi.spyOn(tmdb, 'getWikidataId').mockResolvedValue('Q123');
    const query = { profile: '1', id: '8172123', kind: 'movie' };
    try {
      for (const [profile, status] of [['2', 404], ['3', 403]] as const) {
        await expect(remote.route(A, 'GET', '/scores', { ...query, profile }, {})).rejects.toMatchObject({ status });
        await expect(remote.route(A, 'GET', '/catalog/people', { profile, q: 'Actor' }, {})).rejects.toMatchObject({ status: 403 });
      }
      await expect(remote.route(A, 'GET', '/catalog/credits', { profile: '1', id: '../' }, {})).rejects.toMatchObject({ status: 400 });
      await expect(remote.route(A, 'GET', '/scores', { ...query, id: '-1' }, {})).rejects.toMatchObject({ status: 400 });
      expect(lookup).not.toHaveBeenCalled();
      vi.mocked(core.invoke).mockResolvedValueOnce({ letterboxd: 4.12, rt: 93, metacritic: 82 });
      const scores = await Promise.all([A, B].map(caller => remote.route(caller, 'GET', '/scores', query, {})));
      for (const score of scores) expect(score).toMatchObject({ letterboxd: 4.12 });
      expect(lookup).toHaveBeenCalledTimes(1);
    } finally { lookup.mockRestore(); }
  });

  it('checks profile access before looking up a title and enforces per-kind permissions', async () => {
    const { useLibraryStore } = await import('../src/store/useLibraryStore');
    await expect(remote.route(A, 'POST', '/catalog/request', {}, { profile: 1, kind: 'movie', id: 1 })).rejects.toMatchObject({ status: 403 });
    useLibraryStore.setState({ settings: { ...useLibraryStore.getState().settings, remote_downloads: true }, profiles: [{ ...adult, role: 'user', download_mask: 1 }, kid, locked] as never });
    for (const profile of ['2', '3']) {
      await expect(remote.route(A, 'GET', '/catalog', { profile, kind: 'movie' }, {})).rejects.toMatchObject({ status: 403 });
    }
    await expect(remote.route(A, 'POST', '/catalog/request', {}, { profile: 1, kind: 'tv', id: 1 })).rejects.toMatchObject({ status: 403 });
    await expect(remote.route(A, 'GET', '/catalog/title', { profile: '1', kind: 'movie', id: '../' }, {})).rejects.toMatchObject({ status: 400 });
  });

  it('uses the configured source and canonical title, and binds confirmation to the initiating browser', async () => {
    const { useLibraryStore } = await import('../src/store/useLibraryStore');
    const store = useLibraryStore.getState();
    useLibraryStore.setState({ settings: { ...store.settings, remote_downloads: true, browse_source_url: 'https://source.example' } });
    const tmdb = await import('../src/services/tmdb');
    const fetch = vi.spyOn(tmdb, 'getCatalogDetail').mockResolvedValue({ id: 123, title: 'Server title', kind: 'movie', year: 2021,
      releaseDate: '2021-01-01', imdbId: 'tt1234567', seasons: [] } as never);
    const browser = await import('../src/services/browse');
    const begin = vi.spyOn(browser, 'quickTorrent').mockImplementation(async opts => {
      expect(opts.remote?.authorize()).toBe(1);
      await opts.remote!.confirm('4K', 1024);
      opts.remote!.authorize();
    });
    try {
      await remote.route(A, 'POST', '/catalog/request', {}, { profile: 1, kind: 'movie', id: 123, quality: '4K', sourceUrl: 'https://other.example', release: 'manual' });
      await vi.waitFor(() => expect(begin).toHaveBeenCalledWith(expect.objectContaining({ sourceUrl: 'https://source.example',
        target: expect.objectContaining({ imdbId: 'tt1234567', title: 'Server title' }), mode: 'download' })));
      expect(begin.mock.calls[0][0].release).toBeUndefined();
      const view = await remote.route(A, 'GET', '/catalog/status', { profile: '1' }, {}) as { job: { id: string; confirm: boolean } };
      expect(view.job).toMatchObject({
        confirm: true, selection: { kind: 'movie', tmdbId: 123, title: 'Server title', quality: '4K' },
        copy: { resolution: '4K', bytes: 1024 },
      });
      const body = { profile: 1, request: view.job.id, accept: true };
      await expect(remote.route(B, 'POST', '/catalog/decision', {}, body)).rejects.toMatchObject({ status: 409 });
      await expect(remote.route(A, 'POST', '/catalog/decision', {}, body)).resolves.toEqual({ ok: true });
      await expect(remote.route(A, 'POST', '/catalog/decision', {}, body)).rejects.toMatchObject({ status: 409 });
    } finally {
      remote.endRemoteSession(A.session);
      fetch.mockRestore();
      begin.mockRestore();
    }
  });
});

it('requires a dedicated admin PIN unlock to manage viewers and never returns stored PINs', async () => {
  const { useLibraryStore } = await import('../src/store/useLibraryStore');
  const admin = { ...locked, role: 'admin' };
  useLibraryStore.setState({ profiles: [admin, kid] as never });
  const read = (key: string) => remote.route(A, 'GET', '/profiles/manage', { profile: '3', key }, {});
  const unlock = (manage: boolean) => remote.route(A, 'POST', '/unlock', {}, { profile: 3, pin: '4321', manage }) as Promise<{ key: string }>;
  const viewing = await unlock(false);
  await expect(read(viewing.key)).rejects.toMatchObject({ status: 403 });
  await expect(remote.route(A, 'GET', '/profiles/devices', { profile:'3', key:viewing.key }, {})).rejects.toMatchObject({ status: 403 });
  const { key } = await unlock(true);
  await expect(remote.route(A, 'GET', '/library', { profile: '3', key }, {})).rejects.toMatchObject({ status: 403 });
  const result = await read(key);
  expect(JSON.stringify(result)).not.toContain('4321');
  expect(result).toContainEqual(expect.objectContaining({ id: 3, pin: 'keep' }));
  await expect(remote.route(B, 'GET', '/profiles/manage', { profile: '3', key }, {})).rejects.toMatchObject({ status: 403 });
  const core = await import('@tauri-apps/api/core');
  vi.mocked(core.invoke).mockResolvedValueOnce([{ id: A.session, ip:'192.0.2.2', lastSeenMs:123, device:'TV' }]);
  await expect(remote.route(A,'GET','/profiles/devices',{ profile:'3',key },{}))
    .resolves.toEqual([{ id: A.session, current: true, device:'TV', lastSeenMs:123 }]);
  for (const device of [A.session, null, undefined, '']) {
    await expect(remote.route(A,'POST','/profiles/revoke',{},{ profile:3,key,device })).rejects.toMatchObject({ status:400 });
  }
  expect(core.invoke).not.toHaveBeenCalledWith('remote_session_revoke',expect.anything());
  await remote.route(A,'POST','/profiles/revoke',{},{ profile:3,key,device:B.session });
  expect(core.invoke).toHaveBeenCalledWith('remote_session_revoke',{ id:B.session });
  for (const path of ['/profiles/create','/profiles/update']) {
    await expect(remote.route(A, 'POST', path, {}, { profile: 3, key, target: 3, input: kid })).rejects.toBeTruthy();
  }
});

it('does not expose trailer media to restricted profiles or return native loopback URLs', async () => {
  const resolver = await import('../src/services/trailers');
  const lookup = vi.spyOn(resolver, 'resolveTrailer').mockResolvedValue({
    videoUrl: 'http://127.0.0.1:1234/media/private/video', audioUrl: 'http://127.0.0.1:1234/media/private/audio',
    videoCodec: 'avc1', audioCodec: 'aac', width: 1280, height: 720,
  });
  const get = (profile: number) => remote.route(A, 'POST', '/catalog/trailer', {}, { profile, kind: 'movie', id: 10 });
  await expect(get(2)).rejects.toMatchObject({ status: 403 });
  expect(lookup).not.toHaveBeenCalled();
  vi.mocked(core.invoke).mockResolvedValueOnce('grant');
  const source = await get(1);
  expect(source).toMatchObject({ videoUrl: '/trailer/grant/video', audioUrl: '/trailer/grant/audio' });
  expect(JSON.stringify(source)).not.toContain('127.0.0.1');
  lookup.mockRestore();
});

describe('catalog verification and queuing', () => {
  const request = (caller = A) => remote.route(caller, 'POST', '/catalog/request', {},
    { profile: 1, kind: 'movie', id: 123, quality: '4K' });
  const status = async (caller = A) => (await remote.route(caller, 'GET', '/catalog/status', { profile: '1' }, {}) as {
    job: { id: string; verification?: string; done: boolean; message: string; started?: boolean } | null;
  }).job;
  const check = (caller: typeof A, token: unknown, body: object) =>
    remote.route(caller, 'POST', '/catalog/verification', {}, { profile: 1, token, ...body });
  beforeEach(async () => {
    const { useLibraryStore } = await import('../src/store/useLibraryStore');
    useLibraryStore.setState(s => ({ settings: { ...s.settings, remote_downloads: true, browse_source_url: 'https://source.example' } }));
    vi.spyOn(await import('../src/services/tmdb'), 'getCatalogDetail').mockResolvedValue({
      id: 123, title: 'Movie', kind: 'movie', year: 2021, releaseDate: '2021-01-01', imdbId: 'tt1234567', seasons: [],
    } as never);
  });
  afterEach(() => {
    remote.endRemoteSession(A.session);
    remote.endRemoteSession(B.session);
    vi.restoreAllMocks();
  });

  it('shares one background check, keeps the source private and rechecks access before resuming', async () => {
    const { useLibraryStore } = await import('../src/store/useLibraryStore');
    const { automation } = await import('../src/services/automation');
    const { localCheck } = await import('../src/services/autoCheck');
    const browse = await import('../src/services/browse');
    const state = automation();
    for (const id of [21, 22]) {
      state.rules.push({ id, kind: 'movie', mode: 'download', owner: 1, revision: String(id), upcoming: [], check: Date.now() + 100000 } as never);
      state.history['1/movie:' + id + '/0:0'] = { state: 'waiting', retry: Date.now() + 100000,
        verification: { origin: 'https://source.example', imdbId: 'tt12345' + id } };
    }
    useLibraryStore.setState(s => ({ activeProfile: s.profiles[0], settings: { ...s.settings, automation: JSON.stringify(state) },
      updateSettings: async patch => useLibraryStore.setState(prev => ({ settings: { ...prev.settings, ...patch } })) }));
    const run = (action: string, caller = A, id = 'tab1') => remote.route(caller, 'POST', '/catalog/auto-check', {},
      { profile: 1, request: id, action, imdbId: 'tt0000000', sourceUrl: 'https://different.example' }) as Promise<{ count: number; token?: string }>;
    let complete!: () => void;
    const probe = vi.spyOn(browse, 'checkSourceAccess').mockImplementation(async (_url, _imdb, signal, authorize, show) => {
      authorize();
      show('native-only');
      await new Promise<void>((resolve, reject) => {
        complete = resolve;
        signal.addEventListener('abort', () => reject(browse.canceled()));
      });
    });
    await expect(run('start')).resolves.toMatchObject({ count: 2, running: true });
    await vi.waitFor(async () => expect((await run('status')).token).toBeTruthy());
    expect(probe.mock.calls[0].slice(0, 2)).toEqual(['https://source.example', 'tt1234521']);
    await expect(run('start', B)).resolves.toEqual({ count: 2, busy: true });
    await expect(run('start', A, 'tab2')).resolves.toEqual({ count: 2, busy: true });
    await expect(localCheck('start', 'desktop')).resolves.toEqual({ count: 2, busy: true });
    expect(probe).toHaveBeenCalledTimes(1);
    const status = await run('status');
    expect(Object.keys(status).sort()).toEqual(['count', 'running', 'token']);
    await run('cancel', B);
    await check(B, status.token, { action: 'frame' });
    expect(core.invoke).toHaveBeenLastCalledWith('source_verification', { requestId: 'native-only', tap: null });
    await run('cancel');
    await expect(check(B, status.token, { action: 'frame' })).rejects.toMatchObject({ status: 410 });
    await run('start');
    await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(2));
    useLibraryStore.setState(s => ({ settings: { ...s.settings, remote_downloads: false } }));
    complete();
    await vi.waitFor(async () => expect(await run('status')).toEqual({ count: 0 }));
    expect(automation().history['1/movie:21/0:0'].verification).toBeDefined();
    await localCheck('start', 'desktop');
    await vi.waitFor(async () => expect(await localCheck('status', 'desktop')).toMatchObject({ count: 2, native: 'native-only' }));
    complete();
    await vi.waitFor(() => expect(automation().rules.map(r => r.check)).toEqual([0, 0]));
    expect(Object.values(automation().history).every(h => !h.verification && h.retry === 0)).toBe(true);
  });

  it('queues viewers, binds a short-lived handoff to one phone, and invalidates it on retry', async () => {
    const browse = await import('../src/services/browse');
    const begin = vi.spyOn(browse, 'quickTorrent').mockImplementationOnce(async opts => {
      opts.verification?.('native-request');
      await new Promise<void>((_, reject) => opts.signal.addEventListener('abort', () => reject(browse.canceled())));
    }).mockResolvedValue(undefined);
    const phone = { session: 'phone', device: 'phone' };
    await request();
    await vi.waitFor(async () => expect((await status())?.verification).toBeTruthy());
    const token = (await status())!.verification;
    expect(token).not.toBe('native-request');
    expect(await status(B)).toBeNull();
    await request(B);
    expect((await status(B))?.message).toMatch(/previous search/);
    expect(begin).toHaveBeenCalledTimes(1);
    await expect(check(phone, 'bogus', { action: 'frame' })).rejects.toMatchObject({ status: 410 });
    await expect(check(phone, token, { profile: 2, action: 'frame' })).rejects.toMatchObject({ status: 403 });
    vi.mocked(core.invoke).mockResolvedValueOnce('jpeg');
    await expect(check(phone, token, { action: 'frame' })).resolves.toMatchObject({ image: 'jpeg' });
    await expect(check(B, token, { action: 'frame' })).rejects.toMatchObject({ status: 403 });
    await expect(check(phone, token, { action: 'tap', x: -1, y: 0 })).rejects.toMatchObject({ status: 400 });
    await check(phone, token, { action: 'tap', x: 0.2, y: 0.7, requestId: 'other' });
    expect(core.invoke).toHaveBeenLastCalledWith('source_verification', { requestId: 'native-request', tap: [0.2, 0.7] });
    await expect(check(phone, token, { action: 'retry' })).rejects.toBeTruthy();
    await check(A, token, { action: 'retry' });
    await vi.waitFor(async () => expect((await status(B))?.started).toBe(true));
    expect(begin).toHaveBeenCalledTimes(3);
    expect(begin.mock.calls[1][0].target).toEqual(begin.mock.calls[0][0].target);
    await expect(check(phone, token, { action: 'frame' })).rejects.toMatchObject({ status: 410 });
  });

  it('drops an in-flight frame on sign-out and cancels a queued request without opening it', async () => {
    const browse = await import('../src/services/browse');
    const begin = vi.spyOn(browse, 'quickTorrent').mockImplementation(async opts => {
      opts.verification?.('test');
      await new Promise<void>((_, reject) => opts.signal.addEventListener('abort', () => reject(browse.canceled())));
    });
    await request();
    await vi.waitFor(async () => expect((await status())?.verification).toBeTruthy());
    await request(B);
    remote.endRemoteSession(B.session);
    let finish!: (frame: string) => void;
    vi.mocked(core.invoke).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const frame = check(A, (await status())!.verification, { action: 'frame' });
    await vi.waitFor(() => expect(finish).toBeDefined());
    remote.endRemoteSession(A.session);
    finish('stale frame');
    await expect(frame).rejects.toMatchObject({ status: 410 });
    expect(begin).toHaveBeenCalledOnce();
    expect(await status()).toBeNull();
  });

  it('keeps the stream request open until the check is completed', async () => {
    const automation = await import('../src/services/automation');
    let ready = false;
    vi.spyOn(automation, 'copies').mockImplementation(() => ready ? [{ id: 5, file_path: '/private/movie' }] as never : []);
    let complete!: () => void;
    vi.spyOn(automation, 'acquire').mockImplementation(async (_, __, ___, ____, _____, opts) => {
      opts!.verification!('stream-check');
      await new Promise<void>(resolve => { complete = resolve; });
      opts!.verification!(null);
      ready = true;
      return 'hash';
    });
    const body = { profile: 1, request: 'stream', id: 123, kind: 'movie', quality: '1080p' };
    const play = remote.route(A, 'POST', '/catalog/stream', {}, body);
    const poll = (caller: typeof A) => remote.route(caller, 'POST', '/catalog/stream/status', {}, body);
    await vi.waitFor(async () => expect(await poll(A)).toMatchObject({ verification: expect.any(String) }));
    expect(await poll(B)).not.toHaveProperty('verification');
    complete();
    await expect(play).resolves.toMatchObject({ id: 5, type: 'movie' });
    expect(await poll(A)).not.toHaveProperty('verification');
  });

  it.each(['2099-12-01', null])('accepts only an explicit listed episode with date %s', async air_date => {
    const tmdb = await import('../src/services/tmdb');
    vi.mocked(tmdb.getCatalogDetail).mockResolvedValue({ id: 123, title: 'Show', kind: 'tv', imdbId: 'tt1234567', seasons: [{ number: 2 }] } as never);
    vi.spyOn(tmdb, 'getCatalogSeason').mockResolvedValue({ complete: true, episodes: [
      { episode_number: 9, season_number: 2, title: 'Early', air_date },
    ] } as never);
    const begin = vi.spyOn(await import('../src/services/browse'), 'quickTorrent').mockResolvedValue(undefined);
    const query = { profile: 1, id: 123, kind: 'tv', season: 2 };
    const get = await remote.route(A, 'GET', '/catalog/title', query, {});
    expect(get).toMatchObject({ complete: false, episodes: [{ episode_number: 9, air_date }] });
    const request = (extra: object) => remote.route(A, 'POST', '/catalog/request', {}, { ...query, quality: '1080p', ...extra });
    await expect(request({ fullSeason: true })).rejects.toMatchObject({ status: 409 });
    await expect(request({ episode: 10 })).rejects.toMatchObject({ status: 409 });
    expect(begin).not.toHaveBeenCalled();
    await request({ episode: 9 });
    await vi.waitFor(() => expect(begin).toHaveBeenCalledWith(expect.objectContaining({
      target: expect.objectContaining({ kind: 'episode', episode: 9, season: 2 }),
    })));
  });

  it('refuses an unaired pack and derives full-season expectations from server metadata', async () => {
    const tmdb = await import('../src/services/tmdb');
    vi.mocked(tmdb.getCatalogDetail).mockResolvedValue({ id: 123, title: 'Show', kind: 'tv', imdbId: 'tt1234567', seasons: [{ number: 2 }] } as never);
    const episodes = [1,2].map(episode_number => ({ episode_number, air_date: '2020-01-01' }));
    const season = vi.spyOn(tmdb, 'getCatalogSeason').mockResolvedValue({ complete: false, episodes } as never);
    const begin = vi.spyOn(await import('../src/services/browse'), 'quickTorrent').mockResolvedValue(undefined);
    const pack = () => remote.route(A, 'POST', '/catalog/request', {}, { profile: 1, id: 123, kind: 'tv', quality: '1080p',
      season: 2, fullSeason: true, expected: [7], complete: true });
    await expect(pack()).rejects.toMatchObject({ status: 409 });
    expect(begin).not.toHaveBeenCalled();
    season.mockResolvedValue({ complete: true, episodes } as never);
    await pack();
    await vi.waitFor(() => expect(begin).toHaveBeenCalledWith(expect.objectContaining({
      target: expect.objectContaining({ kind: 'season', expected: [1,2], complete: true, season: 2 }),
    })));
  });
});

it('checks folder permissions for library reads, title URLs, playback and progress', async () => {
 const {useLibraryStore}=await import('../src/store/useLibraryStore');
 const restricted={...adult,role:'user',video_access:JSON.stringify(['/Movies/Sintel'])};
 useLibraryStore.setState({profiles:[restricted] as never});
 const library=await remote.route(A,'GET','/library',{profile:'1'},{});
 expect(library).toMatchObject({all:[{title:rated.title}]});
 await expect(remote.route(A,'GET','/title',{profile:'1',item:'movie-2'},{})).rejects.toMatchObject({status:404});
 await expect(play(A,1,2)).rejects.toMatchObject({status:404});
 await expect(play(A,1,1)).resolves.toMatchObject({token:'tok1'});
 await expect(remote.route(A,'POST','/progress',{},{profile:1,id:2,type:'movie',time:100,duration:1000,token:'tok1'})).rejects.toThrow();
 expect(savedPositions()).toBe(0);
});

it('requires an unlocked owner before asking the host to inspect or approve a link',async()=>{
  const {useLibraryStore}=await import('../src/store/useLibraryStore');
  for(const path of ['/pair/inspect','/pair/approve']) {
    useLibraryStore.setState({profiles:[adult,kid,{...locked,role:'admin'}] as never});
    for (const profile of [2,3]) await expect(remote.route(A,'POST',path,{},{profile,code:'123456'})).rejects.toMatchObject({status:403});
    useLibraryStore.setState({profiles:[{...adult,role:'admin'},kid,locked] as never});
    await expect(remote.route(A,'POST',path,{},{profile:1,code:'123456'})).resolves.toMatchObject({ok:true,profile:1,expires:expect.any(Number)});
    await expect(remote.route(A,'POST',path,{},{profile:1,code:'12'})).rejects.toMatchObject({status:400});
  }
});

it('shows active streams to the owner without leaking playback tokens or signing the viewer out',async()=>{
  const {useLibraryStore}=await import('../src/store/useLibraryStore');
  useLibraryStore.setState({profiles:[{...adult,role:'admin'},kid] as never});
  const session=await play(A,2,2) as {token:string};
  const admin=(path:string,profile:number,id?:string)=>remote.route(B,'POST','/admin/'+path,{},{profile,id});
  await expect(admin('status',2)).rejects.toMatchObject({status:403});
  const result=await admin('status',1) as {streams:Array<{id:string;title:string}>};
  expect(result.streams).toHaveLength(1);
  expect(result.streams[0].title).toBe(family.title);
  expect(JSON.stringify(result)).not.toContain(session.token);
  const id=result.streams[0].id;
  await expect(admin('stop',2,id)).rejects.toMatchObject({status:403});
  await expect(admin('stop',1,session.token)).rejects.toMatchObject({status:404});
  await expect(admin('stop',1,id)).resolves.toEqual({ok:true});
  expect(streaming.releaseStream).toHaveBeenCalledWith(session.token);
  await expect(admin('status',1)).resolves.toMatchObject({streams:[]});
});

it('edits markers only within an authorized video, validating time and ownership before saving',async()=>{
  const {useLibraryStore}=await import('../src/store/useLibraryStore');
  useLibraryStore.setState({profiles:[{...adult,role:'admin'},kid] as never,reload:vi.fn(async()=>{})});
  const submit=(profile:number,segments:unknown)=>remote.route(A,'POST','/admin/markers',{},{profile,id:2,type:'movie',segments});
  const intro={kind:'intro',start:2,end:12};
  await expect(submit(2,[intro])).rejects.toMatchObject({status:403});
  await expect(submit(1,[intro,{kind:'credits',start:11,end:120}])).rejects.toMatchObject({status:400});
  expect(db.setSegments).not.toHaveBeenCalled();
  await expect(submit(1,[intro])).resolves.toEqual({segments:[{...intro,source:'manual'}]});
  expect(db.setSegments).toHaveBeenCalledWith('movies',2,[{...intro,source:'manual'}]);
  await submit(1,[]);
  expect(db.setSegments).toHaveBeenLastCalledWith('movies',2,[]);
});

it('serves the original with token-scoped sidecars for the desktop player even for unsupported browser formats',async()=>{
  vi.mocked(streaming.probeStream).mockResolvedValueOnce({subs:[{id:1,external_filename:'/test/en.srt',selected:true}],audio:[],colour:'hdr'} as never);
  const stream=await remote.route(A,'POST','/play',{},{type:'movie',profile:1,id:2,native:true,formats:[]}) as any;
  expect(stream.native).toBe(true);
  expect(stream.mode).toBe('direct');
  expect(stream.subTracks[0].url).toBe('/stream/'+stream.token+'/sub-1.srt');
  expect(JSON.stringify(stream)).not.toContain('/test/');
  await expect(remote.route(B,'POST','/play',{},{type:'movie',profile:2,id:1,native:true})).rejects.toMatchObject({status:404});
});

it('prioritizes the chosen text sidecar on both sides of the bounded desktop grant', async () => {
  const { playRequest } = await import('../src/remote/DesktopViewer');
  const subs = Array.from({ length: 24 }, (_, i) => ({
    id: i+1, external: true, external_filename: '/private/' + (i+1) + '.srt',
  }));
  vi.mocked(streaming.probeStream).mockResolvedValueOnce({subs, audio:[]} as never);
  const subStyle = { size:'large', background:'translucent' };
  const stream = await remote.route(A, 'POST', '/play', {}, {
    type:'movie',profile:1,id:2,native:true,sid:23,subStyle,
  }) as import('../src/remote/types').RemoteStream;
  expect(stream.subTracks.filter(t => t.url)).toHaveLength(16);
  expect(stream.subTracks[22]).toMatchObject({ id:23, selected:true, url:'/stream/'+stream.token+'/sub-23.srt' });
  expect(JSON.stringify(stream)).not.toContain('/private/');
  // An older server can expose all links. The client still has to prioritize.
  const all = stream.subTracks.map(t => ({...t, url: '/stream/' + stream.token + '/sub-' + t.id + '.srt'}));
  const request = playRequest({...stream, subTracks:all}, 'client');
  expect(request.subStyle).toEqual(subStyle);
  expect(request.sidecars).toHaveLength(16);
  expect(request.sidecars[0]).toBe('sub-23.srt');
  expect(stream.subTracks[0].id).toBe(1);
});

it('uses the decoder for unsupported sidecars and rejects invalid style and track IDs before opening', async () => {
  vi.mocked(streaming.probeStream).mockResolvedValueOnce({
    subs:[{id:1,external:true,external_filename:'/private/video.sub',forced:true}],audio:[],
  } as never);
  const open = (opts: object) => remote.route(A, 'POST', '/play', {}, {type:'movie',profile:1,id:2,native:true,...opts});
  await expect(open({})).resolves.toMatchObject({sid:1,mode:'hls'});
  await expect(open({sid:7})).rejects.toMatchObject({status:404});
  await expect(open({aid:7})).rejects.toMatchObject({status:404});
  await expect(open({subStyle:{size:'huge',background:'none'}})).rejects.toMatchObject({status:400});
  expect(streaming.registerStream).toHaveBeenCalledTimes(1);
});

it('limits the player list to the signed-in profile and drops a receiver when signed out',async()=>{
  const request = (caller:typeof A, profile:number, action:string, args={}) =>
    remote.route(caller,'POST','/players/'+action,{}, {profile,...args}) as Promise<any>;
  await request(A,1,'sync',{name:'Den',receive:true});
  expect((await request(B,2,'list')).players).toEqual([]);
  await expect(request(B,3,'list')).rejects.toMatchObject({status:403});
  const {players}=await request(B,1,'list');
  expect(players).toMatchObject([{name:'Den'}]);
  expect(JSON.stringify(players)).not.toContain(A.session);
  remote.endRemoteSession(A.session);
  await expect(request(B,1,'send',{id:players[0].id,action:'play',type:'movie',mediaId:2})).rejects.toMatchObject({status:404});
});

it.each([false,true])('preserves compatible video and retries once if the remux helper fails (%s)',async failed=>{
  const row={...family,file_path:'/Movies/Family.mkv',media_info:JSON.stringify({
    video_codec:'h264',video_profile:'High',height:1080,width:1920,duration:1700,chapters:[],audio:[{codec:'aac',default:true,channels:2}]
  })};
  mediaRows=[row];
  vi.mocked(db.loadLibrary).mockResolvedValue({movies:mediaRows,episodes:[],series:[]} as never);
  if(failed)vi.mocked(streaming.streamUrl).mockRejectedValueOnce(new Error('Helper unavailable'));
  const stream=await remote.route(A,'POST','/play',{},{
    type:'movie',id:2,profile:1,start:65,formats:['mp4:h264:aac'],
  }) as any;
  expect(streaming.registerStream).toHaveBeenNthCalledWith(1,row.file_path,expect.objectContaining({format:'hls',remux:'copy'}),A.session);
  if(failed){
    expect(streaming.releaseStream).toHaveBeenCalledWith('tok1');
    expect(streaming.registerStream).toHaveBeenCalledTimes(2);
    expect(vi.mocked(streaming.registerStream).mock.calls[1][1].remux).toBeUndefined();
    expect(stream.remux).toBeUndefined();
  }else expect(stream).toMatchObject({remux:'copy',mode:'hls',growing:true,start:65,quality:{res:'original'}});
});

it('keeps one original open for a same-title desktop quality change and revokes its cast with it', async () => {
  const target = { type: 'movie', id: 2, profile: 1, native: true };
  const current = await remote.route(A, 'POST', '/play', {}, target) as { token: string };
  const pair = { ...target, native: false, pairedToken: current.token, forceConversion: true,
    desktopVod: true, formats:['mp4:h264:aac'], quality:{ res:'720', level:'medium' } };
  await expect(remote.route(B, 'POST', '/play', {}, pair)).rejects.toMatchObject({ status:403 });
  await expect(remote.route(A, 'POST', '/play', {}, { ...pair, id:1 })).rejects.toMatchObject({ status:403 });
  await expect(remote.route(A, 'POST', '/play', {}, { ...pair, profile:2 })).rejects.toMatchObject({ status:403 });
  const child = await remote.route(A, 'POST', '/play', {}, pair) as { token:string; mode:string };
  expect(child.mode).toBe('hls');
  expect(streaming.releaseStream).not.toHaveBeenCalledWith(current.token);
  const cast = await remote.route(A, 'POST', '/play', {}, { ...pair, casting:true }) as { token:string };
  expect(streaming.releaseStream).toHaveBeenCalledWith(child.token);
  expect(streaming.releaseStream).not.toHaveBeenCalledWith(current.token);
  expect(vi.mocked(streaming.registerStream).mock.calls.at(-1)?.[1]).toMatchObject({
    paired_token:current.token, playback:{profile:1,kind:'movie',id:2,casting:true},
  });
  for (const malformed of [{pairedToken:cast.token},{pairedToken:''},{pairedToken:[]},{prevToken:current.token}]) {
    await expect(remote.route(A,'POST','/play',{},{...pair,...malformed})).rejects.toMatchObject({status:403});
  }
  await expect(remote.route(A,'POST','/play',{},{...target,casting:true})).rejects.toMatchObject({status:403});
  expect(streaming.releaseStream).not.toHaveBeenCalledWith(cast.token);
  await remote.route(A, 'POST', '/stop', {}, { token:current.token });
  expect(streaming.releaseStream).toHaveBeenCalledWith(cast.token);
  expect(streaming.releaseStream).toHaveBeenCalledWith(current.token);
  await expect(remote.route(A,'POST','/play',{},pair)).rejects.toMatchObject({status:403});
});

it('manages only allowed desktop settings with a short-lived owner grant and persists one atomic edit', async () => {
  const { useLibraryStore } = await import('../src/store/useLibraryStore');
  const real = await vi.importActual<typeof import('../src/services/db')>('../src/services/db');
  vi.mocked(db.saveServerSettings).mockImplementation(real.saveServerSettings);
  useLibraryStore.setState({ profiles:[adult,kid,{...locked,role:'admin'}] as never });
  const unlock = (manage:boolean) => remote.route(A,'POST','/unlock',{},{ profile:3, pin:'4321', manage }) as Promise<{key:string}>;
  const normal = await unlock(false);
  const owner = await unlock(true);
  const request = (data:Record<string,unknown> = {}, caller=A) =>
    remote.route(caller,'POST','/admin/settings',{},{profile:3,...owner,...data}) as Promise<import('../src/lib/serverTypes').ServerConfiguration>;
  await expect(request(normal)).rejects.toMatchObject({status:403});
  await expect(request({},B)).rejects.toMatchObject({status:403});
  await expect(request({profile:kid.id})).rejects.toMatchObject({status:403});
  const { settings: expected, locked: protectedKeys }=await request();
  expect(expected).toMatchObject({name:'',discovery:true,downloads:false,skipIntro:false,askAfter:3});
  expect(protectedKeys).toEqual([]);
  expect(JSON.stringify(expected)).not.toMatch(/4321|api_key|remote_code|browse_source|folder|password/);
  const settings = {...expected,name:' Living    Room ',autoScan:false,detectIntros:false,skipIntro:true,askAfter:4,
    downloads:true,approvals:true,paused:true,prepareNext:false,discovery:false};
  for(const patch of [{remote_code:'012345'},{media_directories:['/']},{askAfter:12},{watchFolders:false}]) {
    await expect(request({expected,settings:{...settings,...patch}})).rejects.toMatchObject({status:400});
  }
  const saved = await request({expected,settings});
  expect(saved.settings).toEqual({...settings,name:'Living Room'});
  expect(useLibraryStore.getState().settings).toMatchObject({
    server_name:'Living Room',server_discovery:false,watch_folders:false,
    remote_downloads:true,intro_detection:false,still_watching_after:4,skip_intro_auto:true,
  });
  const rows = Object.fromEntries(host.db.raw.prepare('SELECT key,value FROM settings').all().map(r=>[r.key,r.value]));
  expect(rows.server_name).toBe('Living Room');
  expect(JSON.parse(rows.automation)).toMatchObject({prefs:{paused:true,approvals:true,prepare:false}});
  await expect(request({expected,settings})).rejects.toMatchObject({status:409});
  expect(db.saveServerSettings).toHaveBeenCalledTimes(1);
  host.db.raw.exec("CREATE TRIGGER fail_preference BEFORE INSERT ON settings WHEN new.key='server_discovery' BEGIN SELECT RAISE(ABORT, 'fixture'); END;");
  await expect(request({ expected:saved.settings,settings:expected })).rejects.toMatchObject({status:500});
  expect((await request()).settings).toEqual(saved.settings);
  expect(host.db.raw.prepare("SELECT value FROM settings WHERE key='server_name'").get()?.value).toBe('Living Room');
  const { startBackgroundAnalysis } = await import('../src/services/enrich');
  expect(startBackgroundAnalysis).not.toHaveBeenCalled();
  let finish!: () => void;
  vi.mocked(startBackgroundAnalysis).mockImplementationOnce(() => new Promise<void>(done => { finish = done; }));
  const enabled = { ...saved.settings, detectIntros:true };
  const accepted = await request({ expected:saved.settings, settings:enabled });
  expect(accepted.settings.detectIntros).toBe(true);
  await vi.waitFor(() => expect(startBackgroundAnalysis).toHaveBeenCalledTimes(1));
  await request({ expected:enabled, settings:{ ...enabled, askAfter:2 } });
  expect(startBackgroundAnalysis).toHaveBeenCalledTimes(1);
  finish();
});
