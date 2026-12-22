import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, realpath, rename, rm, stat, statfs } from 'node:fs/promises';
import { extname, join, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { canDownload } from '../src/lib/downloadAccess.ts';
import { ApiError } from '../src/lib/apiError.ts';
import { currentFile, fingerprint, probe } from './indexer.mjs';
import { random, requireValue } from './state.mjs';

// A mounted archive or a private HTTP origin with the same layout. Clients
// request catalog IDs. They never specify a path, URL, header or destination.
export async function openSource({ options, root, storage }) {
  if (!options.source) return null;
  const remote = /^https?:\/\//i.test(options.source);
  const base = remote ? new URL(options.source) : await realpath(options.source);
  if (!remote) {
    for (const other of [root, storage]) {
      requireValue(
        other !== base && !base.startsWith(other + sep) && !other.startsWith(base + sep),
        400,
        'Keep TF_SOURCE separate from media and data.'
      );
    }
  } else {
    requireValue(
      !base.username && !base.password && !base.search && !base.hash,
      400,
      'Set TF_SOURCE to a directory URL without credentials or query parameters.'
    );
    requireValue(
      !options.sourceToken || base.protocol === 'https:' || ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname),
      400,
      'Use HTTPS for a source with a token.'
    );
    if (!base.pathname.endsWith('/')) base.pathname += '/';
  }
  const headers = options.sourceToken ? { Authorization: 'Bearer ' + options.sourceToken } : {};
  const request = (url, method, signal) =>
    (options.fetcher ?? fetch)(url, { method, headers, redirect: 'error', signal });
  return async (paths, signal) => {
    for (const path of paths) {
      signal.throwIfAborted();
      requireValue(/^(movie|tv|music)\/[a-zA-Z0-9/-]+\.(mp4|mkv|webm|m4a|mp3|flac|opus)$/.test(path));
      let size, open;
      if (remote) {
        const url = new URL(path, base);
        const response = await request(url, 'HEAD', AbortSignal.any([signal, AbortSignal.timeout(10000)]));
        if (response.status === 404) continue;
        requireValue(response.ok, 503, 'The server could not reach the configured source.');
        size = Number(response.headers.get('content-length'));
        open = async (signal) => {
          const result = await request(url, 'GET', signal);
          requireValue(
            result.ok && result.body && Number(result.headers.get('content-length')) === size,
            409,
            'Source changed. Try again.'
          );
          return result.body;
        };
      } else {
        const full = join(base, path);
        if (!(await currentFile(full))) continue;
        const info = await stat(full);
        size = info.size;
        open = async (signal) => {
          requireValue(await currentFile(full, fingerprint(info)), 409, 'Source changed. Try again.');
          return createReadStream(full, { signal });
        };
      }
      requireValue(Number.isSafeInteger(size) && size > 0, 409, 'No file size was provided by the source.');
      return { key: path.slice(0, -extname(path).length), ext: extname(path), size, open };
    }
    throw new ApiError(404, 'No matching copy was found at the configured source.');
  };
}

export function createImports({ store, index, storage, work, signal, source, options, auth, changed }) {
  const folder = join(storage, 'downloads');
  const inflight = new Map(),
    locks = new Set(),
    entries = new Map();
  const enabled = !!source;
  let reserved = 0;
  const minimum = options.reserveBytes ?? 512 * 1024 * 1024;
  function allowed(p, kind) {
    return canDownload(p, kind) && (!p.folders || p.folders.includes('Downloads'));
  }
  function authorize(p, kind, approved = false) {
    requireValue(enabled, 409, 'No source is configured on this server.');
    const grant =
      approved && options.approvals === true && p.maturity === 'all' && (!p.folders || p.folders.includes('Downloads'));
    requireValue(
      auth.find(p.id) === p && (grant || allowed(p, kind)),
      403,
      'Server downloads are off for this profile.'
    );
  }
  function revoke({ user, profile }) {
    for (const job of inflight.values()) if ((user && job.user === user) || job.p.id === profile) job.abort.abort();
  }
  function register(record) {
    const f = { ...record.file, full: join(folder, record.name), importKey: record.key };
    entries.set(record.key, f);
    index.files.set(f.id, f);
    return f;
  }
  async function restore() {
    if (entries.size) return;
    for (const [, row] of store.rows('imports')) {
      if (signal.aborted) return;
      if (await currentFile(join(folder, row.name), row.file.fingerprint)) register(row);
    }
  }
  index.supplement = (files) => {
    for (const f of entries.values()) files.set(f.id, f);
  };
  const stored = (key) => entries.get(key);
  function touch(file, keep = false) {
    const entry = entries.get(file?.importKey);
    if (entry?.fingerprint !== file?.fingerprint) return;
    if (!entry?.expires || (!keep && entry.expires > Date.now() + 42 * 3600000)) return;
    const record = store.read('imports', 0, file.importKey);
    if (!record) return;
    entry.expires = record.file.expires = keep ? null : Date.now() + 48 * 3600000;
    store.put('imports', 0, file.importKey, record);
  }
  async function sweep() {
    for (const [key, file] of entries) {
      if (signal.aborted) return;
      if (!file.expires || file.expires > Date.now()) continue;
      const owned = await currentFile(file.full, file.fingerprint);
      if (signal.aborted || entries.get(key) !== file || !file.expires || file.expires > Date.now()) continue;
      entries.delete(key);
      index.files.delete(file.id);
      store.put('imports', 0, key, null);
      if (owned) await rm(file.full, { force: true }).catch(() => {});
      changed();
    }
  }
  async function prepare(job, selection) {
    const { asset, fields } = selection;
    const tmp = (selection.tmp = join(work, random() + asset.ext));
    const src = await asset.open(job.signal);
    await pipeline(
      src,
      async function* (reader) {
        let received = 0;
        for await (const chunk of reader) {
          received += chunk.length;
          requireValue(received <= asset.size, 409, 'Source changed. Try again.');
          job.bytes += chunk.length;
          yield chunk;
        }
        requireValue(received === asset.size, 409, 'The connection ended before the file was complete.');
      },
      createWriteStream(tmp, { flags: 'wx' }),
      { signal: job.signal }
    );
    job.check();
    const info = await probe({ full: tmp, type: fields.type, importing: true }, job.signal).catch(() => null);
    requireValue(info && info.duration > 0, 422, 'This copy could not be played. Try another quality.');
    if (fields.trackTags) info.tags = { ...fields.trackTags, ...info.tags };
    const name = random() + asset.ext;
    const id = index.fileId('/import/' + asset.key);
    const key =
      fields.type === 'track'
        ? undefined
        : fields.type === 'movie'
          ? 'movie-' + id
          : 'tv-' + index.fileId('/import/tv/' + fields.local.tmdbId);
    const file = {
      id,
      key,
      added: new Date().toISOString(),
      bytes: asset.size,
      relative: join('Downloads', ...asset.key.split('/')) + asset.ext,
      ...fields,
      info,
      subs: [],
      expires: job.temporary ? Date.now() + 48 * 3600000 : null,
    };
    return { key: asset.key, name, file };
  }
  async function run(job) {
    const staged = [];
    try {
      const space = await statfs(storage);
      job.check();
      requireValue(
        space.bavail * space.bsize > minimum + reserved + job.total,
        409,
        'Not enough free space on the server.'
      );
      job.reserved = job.total;
      reserved += job.total;
      await mkdir(folder, { recursive: true });
      for (const unit of job.files) {
        job.check();
        const record = await prepare(job, unit);
        const dest = join(folder, record.name);
        await rename(unit.tmp, dest);
        staged.push(record);
        record.file.fingerprint = fingerprint(await stat(dest));
        job.filesDone++;
      }
      job.check();
      store.transaction(() => {
        for (const record of staged) store.put('imports', 0, record.key, record);
      });
      // Keep earlier streamed episodes only once the approved season is complete.
      for (const copy of job.retain ?? []) touch(copy, true);
      const result = staged.map(register);
      staged.length = 0;
      changed();
      return result;
    } finally {
      reserved -= job.reserved;
      for (const row of staged) void rm(join(folder, row.name), { force: true }).catch(() => {});
      for (const unit of job.files) {
        locks.delete(unit.asset.key);
        if (unit.tmp) void rm(unit.tmp, { force: true }).catch(() => {});
      }
      inflight.delete(job.id);
    }
  }
  function start(job) {
    const { files, p, kind } = job;
    authorize(p, kind, job.approved);
    requireValue(inflight.size < 3, 429, 'The server is busy. Try again when a transfer finishes.');
    requireValue(files.length > 0 && files.length <= 200);
    const keys = new Set(files.map((x) => x.asset.key));
    requireValue(
      keys.size === files.length && ![...keys].some((key) => locks.has(key) || entries.has(key)),
      409,
      'A copy is already in the library or downloading.'
    );
    for (const key of keys) locks.add(key);
    job.abort = new AbortController();
    job.signal = AbortSignal.any([signal, job.abort.signal, AbortSignal.timeout(2 * 3600000)]);
    job.startedAt = Date.now();
    job.bytes = job.filesDone = job.reserved = 0;
    job.total = files.reduce((n, v) => n + v.asset.size, 0);
    job.check = () => {
      job.signal.throwIfAborted();
      authorize(p, kind, job.approved);
      job.authorize?.();
    };
    inflight.set(job.id, job);
    return run(job);
  }
  return { enabled, allowed, authorize, source, stored, restore, start, revoke, sweep, touch };
}
