import { beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import * as db from '../src/services/db';
import { initiateTorrent, keepStreamPermanently, recoverTorrentSession } from '../src/services/torrents';
import { play } from '../src/services/player';
import { canStreamTorrent, isMusicFolder, isMusicTorrent, pauseAllTorrents, playTorrentByHash, pollTorrents, reapExpiredStreams, removeTorrent, resolvePlayablePathOrStream, resumeAllTorrents } from '../src/services/torrents';
import { useLibraryStore } from '../src/store/useLibraryStore';
import type { PlayerSession, Profile, TorrentRecord, TorrentStatus } from '../src/types/media';
import { movie, torrentRecord, torrentStatus } from './fixtures';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/path', () => ({ appDataDir: async () => '/app' }));
vi.mock('../src/services/db');
vi.mock('../src/services/enrich', () => ({ startBackgroundAnalysis: vi.fn() }));
vi.mock('../src/services/player', () => ({ deferPlayback: () => () => true, play: vi.fn() }));

let record: TorrentRecord;
let live: TorrentStatus[];
const session = { target: { type: 'movie', id: 1, filePath: movie.file_path, startTime: 60, label: 'Sintel' } } as PlayerSession;

beforeEach(() => {
  useLibraryStore.setState(useLibraryStore.getInitialState(), true);
  useLibraryStore.setState({ movies: [movie] });
  record = torrentRecord();
  live = [torrentStatus()];
  vi.mocked(db.listTorrentRecords).mockImplementation(async () => [record]);
  vi.mocked(db.loadLibrary).mockResolvedValue({ movies: [movie], series: [], episodes: [] });
  vi.mocked(db.listCollections).mockResolvedValue([]);
  vi.mocked(db.updateTorrentRecord).mockImplementation(async (_hash, patch, expectedMode) => {
    if (expectedMode && record.mode !== expectedMode) return;
    for (const [key, value] of Object.entries(patch)) {
      Object.assign(record, { [key]: key === 'file_paths' || key === 'pending_add' ? JSON.stringify(value) : typeof value === 'boolean' ? Number(value) : value });
    }
  });
  vi.mocked(invoke).mockImplementation(async (cmd) => cmd === 'torrent_list' ? live : undefined as never);
});

describe('torrent playback and completion', () => {
  it('shows saving immediately and only promotes once during a slow move', async () => {
    record = torrentRecord({ mode: 'stream', completed_at: new Date().toISOString(), expires_at: '2030-01-01' });
    useLibraryStore.setState({ activeProfile: { id: 1, role: 'admin', maturity: 'all' } as Profile });
    await pollTorrents();
    let finish!: () => void;
    const disk = new Promise<void>(resolve => { finish = resolve; });
    vi.mocked(invoke).mockImplementation(async (cmd, args) => {
      if (cmd === 'torrent_list') return live as never;
      if (cmd === 'apply_moves') {
        await disk;
        return { applied: (args as { moves: unknown[] }).moves, errors: [] } as never;
      }
      return undefined as never;
    });
    const saving = keepStreamPermanently('ABC123', '/Permanent');
    try {
      expect(useLibraryStore.getState().savingStreams.has('abc123')).toBe(true);
      await keepStreamPermanently('abc123', '/Permanent');
      await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith('apply_moves', expect.anything()));
      expect(useLibraryStore.getState().torrents[0]).toMatchObject({ mode: 'download', expiresAt: null });
      await keepStreamPermanently('abc123', '/Permanent');
      expect(useLibraryStore.getState().toasts.filter(t => t.kind === 'success')).toHaveLength(1);
    } finally {
      finish();
      await saving;
    }
    expect(useLibraryStore.getState().savingStreams.size).toBe(0);
    expect(useLibraryStore.getState().toasts.filter(t => t.kind === 'success')).toHaveLength(1);
    expect(db.updateFilePaths).toHaveBeenCalledOnce();
  });

  it('clears the saving state and leaves the stream intact if the write fails', async () => {
    record = torrentRecord({ mode: 'stream', completed_at: new Date().toISOString() });
    useLibraryStore.setState({ activeProfile: { id: 1, role: 'admin', maturity: 'all' } as Profile });
    await pollTorrents();
    vi.mocked(db.updateTorrentRecord).mockRejectedValueOnce(new Error('Write failed'));
    await keepStreamPermanently('abc123', '/Permanent');
    expect(useLibraryStore.getState().savingStreams.size).toBe(0);
    expect(useLibraryStore.getState().torrents[0].mode).toBe('stream');
    expect(useLibraryStore.getState().toasts).toMatchObject([{ kind: 'error', message: 'Write failed' }]);
  });

  it('persists a new transfer before attempting library writes that could be interrupted', async () => {
    vi.mocked(invoke).mockImplementation(async (cmd) => {
      if (cmd === 'torrent_inspect') return { info_hash: record.info_hash } as never;
      if (cmd === 'torrent_add') return live[0] as never;
      return undefined as never;
    });
    vi.mocked(db.upsertMovie).mockRejectedValueOnce(new Error('Interrupted'));
    await expect(initiateTorrent({
      name: 'Sintel', source: record.source, destinationRoot: '/Movies', mode: 'download', cacheHours: 0,
      match: null, fallbackKind: 'movie', fallbackTitle: 'Sintel', fallbackYear: null, deleteOnComplete: true,
    })).rejects.toThrow('Interrupted');
    expect(db.upsertTorrentRecord).toHaveBeenCalledWith(expect.objectContaining({
      info_hash: record.info_hash, delete_on_complete: true, file_paths: [movie.file_path], pending_ingest: true,
    }), true);
  });

  it('recovers untracked native downloads and streams even when no transfer rows survived', async () => {
    vi.mocked(db.listTorrentRecords).mockResolvedValueOnce([]);
    live.push(torrentStatus({ info_hash: 'abc456', output_folder: '/app/stream-cache/abc456' }));
    await recoverTorrentSession();
    expect(invoke).toHaveBeenCalledWith('torrent_start', { onlyIfSaved: true });
    expect(db.upsertTorrentRecord).toHaveBeenCalledWith(expect.objectContaining({
      info_hash: 'abc123', mode: 'download', media_kind: null, expires_at: null,
    }), true);
    expect(db.upsertTorrentRecord).toHaveBeenCalledWith(expect.objectContaining({
      info_hash: 'abc456', mode: 'stream', expires_at: expect.any(String),
    }), true);
  });

  it('finishes interrupted ingestion even when the transfer already protects those exact paths', async () => {
    record.pending_ingest = 1;
    await pollTorrents();
    expect(db.upsertMovie).toHaveBeenCalledTimes(1);
    expect(record.pending_ingest).toBe(0);
  });
  it('pauses resolving magnets durably and resumes them without a native handle', async () => {
    record.file_paths = '[]';
    live = [torrentStatus({ state: 'resolving', finished: false, files: [] })];
    vi.mocked(invoke).mockImplementation(async (cmd, args) => {
      if (cmd === 'torrent_list') return live as never;
      if (cmd === 'torrent_action' && (args as { action: string }).action === 'pause_pending') live = [];
      if (cmd === 'torrent_add') return torrentStatus({ state: 'resolving', finished: false, files: [] }) as never;
      return undefined as never;
    });
    vi.mocked(db.updateTorrentRecord).mockImplementation(async (_hash, patch) => {
      if (patch.pending_add) record.pending_add = JSON.stringify(patch.pending_add);
    });
    await pauseAllTorrents();
    expect(invoke).toHaveBeenCalledWith('torrent_action', { infoHash: record.info_hash, action: 'pause_pending' });
    expect(JSON.parse(record.pending_add!)).toMatchObject({ paused: true });
    expect(useLibraryStore.getState().torrents[0]).toMatchObject({ inSession: false, pendingPaused: true });
    await resumeAllTorrents();
    expect(invoke).toHaveBeenCalledWith('torrent_add', { req: expect.objectContaining({ paused: false }) });
  });
  it('keeps the permanent destination when resuming a promoted magnet', async () => {
    record.mode = 'download';
    record.save_path = '/Permanent/Sintel';
    record.file_paths = '[]';
    record.pending_add = JSON.stringify({ source: record.source, is_stream: true, paused: true });
    live = [];
    vi.mocked(invoke).mockImplementation(async (cmd) => {
      if (cmd === 'torrent_list') return live as never;
      if (cmd === 'torrent_add') return torrentStatus({ state: 'resolving', finished: false, files: [], output_folder: '/cache/abc123' }) as never;
      return undefined as never;
    });
    await resumeAllTorrents();
    expect(invoke).toHaveBeenCalledWith('torrent_add', { req: expect.objectContaining({ is_stream: true, paused: false }) });
    expect(record.save_path).toBe('/Permanent/Sintel');
  });
  it.each(['stop on complete', 'ratio limit', 'time limit'])('keeps range streaming alive at the %s boundary', async (policy) => {
    useLibraryStore.setState({ playerSession: session });
    if (policy === 'stop on complete') record.delete_on_complete = 1;
    if (policy === 'ratio limit') {
      useLibraryStore.setState((s) => ({ settings: { ...s.settings, torrent_seed_ratio_limit: 1 } }));
      live[0].uploaded_bytes = live[0].total_bytes;
    }
    if (policy === 'time limit') {
      record.completed_at = new Date(Date.now() - 120_000).toISOString();
      useLibraryStore.setState((s) => ({ settings: { ...s.settings, torrent_seed_time_mins: 1 } }));
    }
    await pollTorrents();
    expect(invoke).toHaveBeenCalledWith('torrent_action', { infoHash: 'abc123', action: 'pause' });
    expect(invoke).not.toHaveBeenCalledWith('torrent_action', { infoHash: 'abc123', action: 'delete_keep_files' });
    expect(useLibraryStore.getState().playerSession).toBe(session);

    useLibraryStore.setState({ playerSession: null });
    await pollTorrents();
    expect(invoke).toHaveBeenCalledWith('torrent_action', { infoHash: 'abc123', action: 'delete_keep_files' });
  });

  it('does not recreate a movie or erase progress when its torrent also includes extras', async () => {
    live[0].files.push({ ...live[0].files[0], index: 1, name: 'Extra.mp4', full_path: '/Movies/Sintel/Extra.mp4', size: 100 });
    await pollTorrents();
    await pollTorrents();
    expect(db.deleteMediaPaths).not.toHaveBeenCalled();
    expect(db.upsertMovie).not.toHaveBeenCalled();
    expect(useLibraryStore.getState().torrents[0].movieId).toBe(1);
  });

  it('defers moving a promoted stream until playback ends', async () => {
    record.save_path = '/Permanent/Sintel';
    record.pending_move = 1;
    useLibraryStore.setState({ playerSession: session });
    await pollTorrents();
    expect(invoke).not.toHaveBeenCalledWith('apply_moves', expect.anything());
    useLibraryStore.setState({ playerSession: null });
    await pollTorrents();
    expect(invoke).toHaveBeenCalledWith('apply_moves', { moves: [{ from: movie.file_path, to: '/Permanent/Sintel/Sintel.mp4' }], recoverable: true });
  });

  it('keeps persisted paths and retries a failed promotion after the torrent handle is gone', async () => {
    record.save_path = '/Permanent/Sintel';
    record.pending_move = 1;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(invoke).mockImplementation(async (cmd) => {
      if (cmd === 'torrent_list') return live as never;
      if (cmd === 'apply_moves') throw new Error('Drive offline');
      return undefined as never;
    });
    await pollTorrents();
    expect(db.updateFilePaths).not.toHaveBeenCalled();
    expect(record.file_paths).toBe(JSON.stringify([movie.file_path]));
    live = [];
    // Like the real command: it reports the moves it made.
    vi.mocked(invoke).mockImplementation(async (cmd, args) =>
      cmd === 'torrent_list' ? live : cmd === 'apply_moves' ? ({ applied: (args as { moves: unknown[] }).moves, errors: [] } as never) : (undefined as never),
    );
    await pollTorrents();
    expect(db.updateFilePaths).toHaveBeenCalledWith([{ from: movie.file_path, to: '/Permanent/Sintel/Sintel.mp4' }]);
    warn.mockRestore();
  });
});

describe('torrent history retention', () => {
  beforeEach(() => {
    record.completed_at = new Date(Date.now() - 31 * 864e5).toISOString();
    live = [];
  });

  it('keeps history by default', async () => {
    await pollTorrents();
    expect(db.deleteTorrentRecord).not.toHaveBeenCalled();
  });

  it('clears only history after the configured age, preserving media and files', async () => {
    useLibraryStore.setState((s) => ({ settings: { ...s.settings, torrent_history_days: 30 } }));
    await pollTorrents();
    expect(db.deleteTorrentRecord).toHaveBeenCalledWith('abc123');
    expect(db.deleteMediaPaths).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalledWith('torrent_action', expect.anything());
    expect(useLibraryStore.getState().torrents).toEqual([]);
  });

  it.each(['seeding', 'watching', 'stream', 'recent', 'incomplete'])('keeps %s tasks', async (state) => {
    useLibraryStore.setState((s) => ({ settings: { ...s.settings, torrent_history_days: 30 } }));
    if (state === 'seeding') live = [torrentStatus()];
    if (state === 'watching') useLibraryStore.setState({ playerSession: session });
    if (state === 'stream') record.mode = 'stream';
    if (state === 'recent') record.completed_at = new Date().toISOString();
    if (state === 'incomplete') record.completed_at = null;
    await pollTorrents();
    expect(db.deleteTorrentRecord).not.toHaveBeenCalled();
  });

  it('does not expire a cached stream being watched in VLC', async () => {
    record.mode = 'stream';
    record.expires_at = new Date(Date.now() - 60_000).toISOString();
    useLibraryStore.setState({ playback: { active: true, type: 'movie', id: 1, time: 60, length: 600 } });
    await reapExpiredStreams();
    expect(db.deleteTorrentRecord).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
  });
});

describe('deleting a torrent with its files', () => {
  it('keeps the library and transfer record after a native failure, then removes both on retry', async () => {
    vi.mocked(invoke).mockImplementationOnce(async () => { throw new Error('Disk is read only'); });

    await expect(removeTorrent(record.info_hash, true)).rejects.toThrow('Disk is read only');
    expect(db.deleteMediaPaths).not.toHaveBeenCalled();
    expect(db.deleteTorrentRecord).not.toHaveBeenCalled();

    await removeTorrent(record.info_hash, true);
    expect(db.deleteMediaPaths).toHaveBeenCalledWith([movie.file_path], [movie.file_path]);
    expect(db.deleteTorrentRecord).toHaveBeenCalledWith(record.info_hash);
  });
});

describe('streaming only user-chosen streams', () => {
  const downloading = () => torrentStatus({ finished: false, state: 'downloading', progress_pct: 42, progress_bytes: 110000,
    files: [{ ...torrentStatus().files[0], downloaded_bytes: 110000 }] });

  it.each([
    ['an unfinished download', () => { live = [downloading()]; }, false],
    ['an unfinished stream', () => { live = [downloading()]; record.mode = 'stream'; }, true],
    ['a promoted stream still in the stream cache', () => { live = [downloading()]; record.save_path = '/Permanent/Sintel'; }, true],
    ['a finished stream', () => { record.mode = 'stream'; }, false],
    ['a finished download', () => {}, false],
  ])('canStreamTorrent is correct for %s', async (_label, setup, expected) => {
    setup();
    const [item] = await pollTorrents();
    expect(canStreamTorrent(item)).toBe(expected);
    const { incompleteFiles, blockedDownloads } = useLibraryStore.getState();
    expect(incompleteFiles.has(movie.file_path)).toBe(!item.finished);
    expect(blockedDownloads.has(movie.file_path)).toBe(!item.finished && !expected);
  });

  it('refuses to stream an unfinished download from its transfer', async () => {
    live = [downloading()];
    await pollTorrents();
    await playTorrentByHash('abc123');
    expect(play).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalledWith('torrent_stream_url', expect.anything());
    expect(useLibraryStore.getState().toasts.at(-1)?.message).toBe('“Sintel” is still downloading — it will be playable when the download finishes.');
  });

  it('refuses to resolve a stream URL for an unfinished download but still streams a promoted stream', async () => {
    live = [downloading()];
    await pollTorrents();
    await expect(resolvePlayablePathOrStream(movie.file_path)).rejects.toThrow('still downloading');
    expect(invoke).not.toHaveBeenCalledWith('torrent_stream_url', expect.anything());

    record.save_path = '/Permanent/Sintel';
    await pollTorrents();
    await resolvePlayablePathOrStream(movie.file_path);
    expect(invoke).toHaveBeenCalledWith('torrent_stream_url', { infoHash: 'abc123', fileIndex: 0 });
  });

  it('plays a file the download already completed directly from disk', async () => {
    live = [downloading()];
    live[0].files.push({ ...live[0].files[0], index: 1, name: 'Extra.mp4', full_path: '/Movies/Sintel/Extra.mp4', size: 100, downloaded_bytes: 0 });
    await pollTorrents();
    await expect(resolvePlayablePathOrStream(movie.file_path)).rejects.toThrow();
    live[0].files[0].downloaded_bytes = live[0].files[0].size;
    await pollTorrents();
    await expect(resolvePlayablePathOrStream(movie.file_path)).resolves.toBe(movie.file_path);
    expect(invoke).not.toHaveBeenCalledWith('torrent_stream_url', expect.anything());
  });

  it('uses the playable copy for Play, Next and Continue Watching until the upgrade finishes', async () => {
    const { continueWatching, episodeChoices, followingEpisode, playTargetFor } = await import('../src/store/selectors');
    const previous = { id: 10, series_id: 9, season_number: 1, episode_number: 1, file_path: '/Shows/1.mp4', watched: 1, last_watched_at: '2026-01-01' };
    const ready = { ...previous, id: 11, episode_number: 2, file_path: '/Shows/2.mp4', watched: 0, last_watched_at: null, resolution: 'HD' };
    const upgrade = { ...ready, id: 12, file_path: movie.file_path, resolution: '4K' };
    const rows = [previous, ready, upgrade] as import('../src/types/media').EpisodeRow[];
    const grouped = new Map([[9, rows]]);
    const series = { kind: 'tv', id: 9, lastWatchedAt: previous.last_watched_at } as import('../src/types/media').MediaItem;
    live = [downloading()];
    await pollTorrents();
    const { blockedDownloads } = useLibraryStore.getState();
    expect(playTargetFor(series, grouped, blockedDownloads)?.id).toBe(ready.id);
    expect(followingEpisode(rows[0], rows, blockedDownloads)?.id).toBe(ready.id);
    expect(continueWatching([series], grouped, blockedDownloads)[0].episode?.id).toBe(ready.id);
    expect(episodeChoices(rows, blockedDownloads).versions.get(ready.id)).toEqual([ready, upgrade]);
    live = [{ ...live[0], files: live[0].files.map((file) => ({ ...file, downloaded_bytes: file.size })) }];
    await pollTorrents();
    expect(playTargetFor(series, grouped, useLibraryStore.getState().blockedDownloads)?.id).toBe(upgrade.id);
  });
});

describe('playing a selected season transfer', () => {
  it('starts an episode from that transfer rather than another season in the library', async () => {
    const { playTorrentByHash } = await import('../src/services/torrents');
    const { play } = await import('../src/services/player');
    const earlier = { id: 10, series_id: 9, season_number: 1, episode_number: 1, file_path: '/Shows/S01E01.mp4', watched: 0, progress_seconds: 0 };
    const selected = { id: 20, series_id: 9, season_number: 2, episode_number: 1, file_path: '/Shows/S02E01.mp4', watched: 0, progress_seconds: 0 };
    useLibraryStore.setState({ torrents: [{ infoHash: 'season-pack', seriesId: 9, movieId: null, filePaths: [selected.file_path], finished: true }] as never,
      episodes: [earlier, selected] as never, episodesBySeries: new Map([[9, [earlier, selected]]]) as never,
      items: [{ kind: 'tv', id: 9, title: 'Example', key: 'tv-9' }] as never });
    await playTorrentByHash('season-pack');
    expect(play).toHaveBeenCalledWith(expect.objectContaining({ type: 'episode', id: 20, filePath: selected.file_path }));
  });
});

describe('music torrents', () => {
  const f = (relative_path: string, is_video = false) => ({ relative_path, is_video });

  it('spots albums: audio files and no videos', () => {
    expect(isMusicTorrent([f('Album/01 Song.flac'), f('Album/cover.jpg'), f('Album/album.cue')])).toBe(true);
    expect(isMusicTorrent([f('Movie.mkv', true), f('Soundtrack/01.mp3')])).toBe(false);
    expect(isMusicTorrent([f('readme.txt')])).toBe(false);
    expect(isMusicTorrent([])).toBe(false);
  });

  it('knows which folders are music folders', () => {
    const settings = { ...useLibraryStore.getState().settings, music_directories: ['D:\\Music'] };
    expect(isMusicFolder('d:/music/Some Album', settings)).toBe(true);
    expect(isMusicFolder('D:\\Music', settings)).toBe(true);
    expect(isMusicFolder('D:\\Musicals', settings)).toBe(false);
  });
});

it('keeps partial downloads protected when asked to remove the transfer without its files', async () => {
  live[0] = { ...live[0], state: 'downloading', finished: false, progress_pct: 42, progress_bytes: 110100,
    files: [{ ...live[0].files[0], downloaded_bytes: 110100 }] };
  await pollTorrents();
  await expect(removeTorrent(record.info_hash, false)).rejects.toThrow('Pause this download');
  expect(db.deleteTorrentRecord).not.toHaveBeenCalled();
  expect(useLibraryStore.getState().incompleteFiles.has(movie.file_path)).toBe(true);
  expect(invoke).not.toHaveBeenCalledWith('torrent_action', expect.objectContaining({ action: 'remove_transfer' }));
});

it('clears a stale placeholder without requesting file deletion', async () => {
  live = [];
  await pollTorrents();
  await removeTorrent(record.info_hash, false);
  expect(db.deleteMediaPaths).toHaveBeenCalledWith([movie.file_path], [movie.file_path]);
  expect(invoke).toHaveBeenCalledWith('torrent_action', { infoHash: record.info_hash, action: 'remove_transfer' });
});
