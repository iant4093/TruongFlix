import { random, requireValue } from './state.mjs';

const valid = (id) => typeof id === 'string' && /^[1-9]\d{0,15}$/.test(id);
function summary(job) {
  const { id, releaseId, album, artist, track, state, bytes, total, filesDone, filesTotal } = job;
  return { id, releaseId, kind: track ? 'song' : 'album', album, artist, state, bytes, total, filesDone, filesTotal };
}

export function createMusicTransfers({ imports, signal, auth, store }, catalog) {
  const active = new Map();
  function cancel(job) {
    job.lookup.abort();
    job.abort?.abort();
  }
  function revoke({ user, profile }) {
    for (const job of active.values()) if (job.user === user || job.p.id === profile) cancel(job);
  }
  async function collect(job, release, tracks, quality) {
    const extensions = quality === 'lossless' ? ['flac'] : quality === 'mp3' ? ['mp3'] : ['flac', 'mp3', 'm4a', 'opus'];
    const check = AbortSignal.any([signal, job.lookup.signal]);
    const id = release.id.slice('itunes:'.length);
    try {
      for (const song of tracks) {
        check.throwIfAborted();
        job.authorize();
        requireValue(valid(song.id));
        const stem = 'music/' + id + '/' + song.id;
        if (imports.stored(stem)) continue;
        const asset = await imports.source(
          extensions.map((ext) => stem + '.' + ext),
          check
        );
        const fields = {
          type: 'track',
          trackTags: {
            title: song.title,
            artist: song.artist,
            album_artist: release.artist,
            album: release.title,
            track: song.position,
            disc: song.disc,
            genre: release.genres[0],
            year: release.year,
          },
        };
        job.files.push({ asset, fields });
      }
      check.throwIfAborted();
      job.filesTotal = job.files.length;
      if (job.files.length) {
        job.state = 'downloading';
        await imports.start(job);
      }
      job.state = 'done';
    } catch {
      job.state = check.aborted ? 'cancelled' : 'failed';
    } finally {
      active.delete(job.id);
      if (!signal.aborted) store.put('musicJobs', job.p.id, job.id, summary(job), 40);
    }
  }
  async function route(path, { p, user, body, authorize }) {
    if (path === '/music/downloads') {
      const jobs = [...active.values()].filter((j) => j.p === p).map(summary);
      return {
        allowed: imports.allowed(p, 'music'),
        enabled: true,
        configured: imports.enabled,
        quality: 'any',
        country: catalog.chartCountry(),
        jobs: [...jobs, ...store.rows('musicJobs', p.id).map(([, dto]) => dto)],
      };
    }
    if (path === '/music/cancel') {
      const job = active.get(body.id);
      requireValue(job && job.p === p, 404, 'Download not found.');
      cancel(job);
      return { ok: true };
    }
    requireValue(path === '/music/download', 404);
    imports.authorize(p, 'music');
    auth.rateLimit(user, 'music-downloads', 20, 60000);
    const { id, track, quality = 'any' } = body;
    requireValue(valid(id) && (track == null || valid(track)) && ['mp3', 'lossless', 'any'].includes(quality));
    const release = await catalog.albumDetail(id).catch(() => null);
    authorize();
    requireValue(release?.id === 'itunes:' + id, 404, 'This album is no longer available.');
    const tracks = release.tracks.filter((t) => !track || track === t.id);
    requireValue(tracks.length && tracks.length <= 200, 404, 'No matching songs.');
    requireValue(
      active.size < 8 && !Array.from(active.values()).some((j) => j.p === p && j.releaseId === release.id),
      409,
      'An album is already downloading. Check the transfer list.'
    );
    const job = {
      id: random(),
      user,
      p,
      authorize,
      track,
      kind: 'music',
      files: [],
      lookup: new AbortController(),
      state: 'searching',
      album: track ? tracks[0].title : release.title,
      artist: release.artist,
      releaseId: release.id,
      bytes: 0,
      total: 0,
      filesDone: 0,
      filesTotal: tracks.length,
    };
    active.set(job.id, job);
    void collect(job, release, tracks, quality);
    return summary(job);
  }
  return { route, revoke };
}
