import { ApiError } from '../src/lib/apiError.ts';
import { random, requireValue } from './state.mjs';

const qualities = ['1080p', '4K'];
const started = new Set(['Downloading', 'Complete']);
const unavailable = 'This title is unavailable from the configured source.';
const jobKey = ({ p, user }) => user.session + ':' + p.id;
function view(job) {
  const { id, message, selection, copy, confirm, done } = job;
  return { id, message, selection, copy, confirm, done, started: started.has(job.status) };
}
function progress(job) {
  const { title, kind, tmdbId } = job.selection;
  const { bytes = 0, total = 0, status } = job;
  const speed = status === 'Downloading' ? Math.floor(bytes / Math.max(1, (Date.now() - job.startedAt) / 1000)) : 0;
  return {
    title,
    kind,
    tmdbId,
    status,
    bytes,
    total,
    speed,
    eta: speed ? Math.round((total - bytes) / speed) : undefined,
    percent: total ? Math.floor((100 * bytes) / total) : 0,
  };
}

export function createVideoTransfers({ imports, signal, store }) {
  const pending = new Map(),
    opening = new Map(),
    active = new Map();
  const lists = [pending, opening];
  function revoke({ user, profile }) {
    for (const list of lists)
      for (const [key, j] of list)
        if ((user && j.user === user) || j.p.id === profile) {
          j.lookup.abort();
          j.abort?.abort();
          list.delete(key);
        }
  }
  function sweep() {
    for (const list of lists)
      for (const [key, j] of list)
        if (j.expires <= Date.now() && j.status !== 'Downloading') {
          j.lookup.abort();
          list.delete(key);
        }
  }
  function status(ctx) {
    const job = pending.get(jobKey(ctx));
    const own = [...active.values()].filter((j) => j.p.id === ctx.p.id).map(progress);
    const history = store.rows('transfers', ctx.p.id).map(([, dto]) => dto);
    return { job: job ? view(job) : null, transfers: [...own, ...history].slice(0, 30) };
  }
  function finish(job, message, status) {
    job.status = status;
    job.confirm = false;
    job.done = true;
    job.expires = Date.now() + 600000;
    job.message = message;
    if (!active.has(job.id)) {
      delete job.retain;
      delete job.files;
      delete job.authorize;
    }
  }
  async function run(job) {
    job.status = 'Downloading';
    job.confirm = false;
    job.message = 'Adding to Library…';
    active.set(job.id, job);
    try {
      const files = await imports.start(job);
      finish(job, 'Added to Library', 'Complete');
      return files;
    } catch (e) {
      const cancelled = job.abort?.signal.aborted || job.lookup.signal.aborted;
      finish(
        job,
        cancelled ? 'Cancelled' : e instanceof ApiError ? e.message : 'Could not finish downloading. Try again.',
        cancelled ? 'Cancelled' : 'Needs attention'
      );
      throw new ApiError(e instanceof ApiError ? e.status : 409, job.message);
    } finally {
      active.delete(job.id);
      delete job.retain;
      delete job.files;
      delete job.authorize;
      if (!signal.aborted && !job.temporary && job.status !== 'Cancelled')
        store.put('transfers', job.p.id, job.id, progress(job), 30);
    }
  }
  function action(path, ctx) {
    const { body } = ctx;
    const key = jobKey(ctx);
    if (path === '/catalog/status') return status(ctx);
    if (path === '/catalog/decision') {
      const job = pending.get(key);
      requireValue(
        job && job.id === body.request && !job.done && (job.status === 'Downloading' || job.expires > Date.now()),
        409,
        'Request expired.'
      );
      if (body.accept === false) {
        job.lookup.abort();
        job.abort?.abort();
        finish(job, 'Cancelled', 'Cancelled');
      } else {
        requireValue(body.accept === true && job.confirm, 409, 'Check the current download request.');
        imports.authorize(ctx.p, job.kind);
        void run(job).catch(() => {});
      }
      return { ok: true };
    }
    const job = opening.get(key);
    if (job?.request !== body.request || !job) return {};
    if (path === '/catalog/stream/status')
      return { message: job.total ? 'Preparing to play · ' + progress(job).percent + '%' : job.message };
    job.lookup.abort();
    job.abort?.abort();
    return { ok: true };
  }

  async function match(job, d, episode) {
    const tv = d.kind === 'tv';
    const season = episode?.season_number;
    const number = episode?.episode_number;
    const root = tv ? 'tv/' + d.id + '/' + season + '/' + number : 'movie/' + d.id;
    const quality = job.selection.quality;
    const levels = quality === 'Auto' ? qualities : [quality];
    const paths = levels.flatMap((q) => ['mp4', 'mkv', 'webm'].map((ext) => root + '/' + q + '.' + ext));
    const asset = await imports.source(paths, AbortSignal.any([signal, job.lookup.signal]));
    const people = (d.cast ?? []).map((c) => ({
      name: c.name,
      id: c.id,
      photo: c.profile_path ?? null,
      role: c.job || c.character,
    }));
    const local = {
      tmdbId: d.id,
      title: d.title,
      year: d.year,
      imdbId: d.imdbId,
      genres: d.genres,
      poster: d.poster,
      logo: d.logo,
      backdrop: d.backdrop,
      overview: d.overview,
      voteAverage: d.voteAverage,
      certification: d.certification,
      people,
      runtime: d.runtime,
    };
    const fields = {
      type: tv ? 'episode' : 'movie',
      title: d.title,
      year: d.year,
      season,
      episode: number,
      label: tv ? d.title + ' · S' + season + ' E' + number : d.title,
      episodeName: episode?.title,
      episodeData: episode,
      local,
    };
    return { asset, fields };
  }

  async function acquire(ctx, d, { episodes = [], quality, stream = false, pack = false, automatic = false } = {}) {
    const { p, user, authorize, body } = ctx;
    imports.authorize(p, d.kind, automatic && ctx.approved);
    requireValue(qualities.includes(quality) || (automatic && quality === 'Auto'), 400, 'Choose a quality.');
    const key = automatic ? random() : jobKey(ctx);
    const list = stream ? opening : pending;
    requireValue(automatic || !list.has(key) || list.get(key).done, 409, 'Finish your current request first.');
    const tv = d.kind === 'tv';
    const first = episodes[0];
    requireValue(!tv || (episodes.length > 0 && episodes.length <= 200), 409, 'Choose an aired episode.');
    const selection = {
      kind: d.kind,
      tmdbId: d.id,
      title: d.title,
      season: first?.season_number || 0,
      episode: pack ? 0 : first?.episode_number || 0,
      quality,
    };
    const job = {
      id: random(),
      selection,
      p,
      user,
      authorize,
      approved: automatic && ctx.approved,
      kind: d.kind,
      request: body.request,
      lookup: new AbortController(),
      message: 'Finding a copy…',
      expires: Date.now() + 600000,
      confirm: false,
      done: false,
      temporary: stream,
    };
    if (!automatic) list.set(key, job);
    try {
      const local = ctx.library().titles.get(d.kind + ':' + d.id);
      const files = [];
      let existing;
      for (const ep of tv ? episodes : [null]) {
        const copies =
          local?.files.filter((f) => !ep || (f.season === ep.season_number && f.episode === ep.episode_number)) ?? [];
        const copy = copies.find((f) => f.importKey?.endsWith('/' + quality)) ?? copies[0];
        if (copy && (stream || pack || automatic || copy.importKey?.endsWith('/' + quality))) {
          existing = copy;
          if (!stream && copy.expires) (job.retain ??= []).push(copy);
          continue;
        }
        files.push(await match(job, d, ep));
        authorize();
        job.lookup.signal.throwIfAborted();
      }
      requireValue(!signal.aborted, 409);
      authorize();
      if (!files.length) {
        // No downloads to approve. A request to save an existing stream keeps it.
        for (const copy of job.retain ?? []) imports.touch(copy, true);
        finish(job, 'Already in Library', 'Complete');
        return stream ? existing : { job: view(job) };
      }
      job.files = files;
      if (stream || automatic) {
        const imported = await run(job);
        return imported[0];
      }
      const bytes = files.reduce((n, f) => n + f.asset.size, 0);
      job.copy = {
        resolution: quality,
        bytes,
        ...(pack && { episodes: files.length, skipped: episodes.length - files.length }),
      };
      job.confirm = true;
      job.message = 'Confirm download';
      return { job: view(job) };
    } catch (e) {
      if (!automatic && list.get(key) === job) list.delete(key);
      if (e instanceof ApiError) throw e;
      throw new ApiError(409, job.lookup.signal.aborted ? 'Cancelled' : unavailable);
    } finally {
      if (stream && list.get(key) === job) list.delete(key);
    }
  }
  return { action, acquire, sweep, revoke, status };
}
