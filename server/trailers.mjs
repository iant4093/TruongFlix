import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { dirname, basename } from 'node:path';
import { currentFile, runFile } from './indexer.mjs';
import { random, requireValue } from './state.mjs';

// Match the desktop player and its fallback for devices without MediaSource.
const combined = 'b[ext=mp4][vcodec^=avc1.][acodec=mp4a.40.2][height<=1080][protocol=https]';
const split = 'bv[ext=mp4][vcodec^=avc1.][height<=1080][protocol=https]+ba[ext=m4a][acodec=mp4a.40.2][protocol=https]';
async function resolve(key, progressive, signal) {
  const { stdout } = await runFile(
    'yt-dlp',
    [
      '--ignore-config',
      '--no-plugin-dirs',
      '--no-playlist',
      '--no-warnings',
      '--no-progress',
      '--no-cache-dir',
      '--socket-timeout',
      '6',
      '--retries',
      '1',
      '--extractor-retries',
      '1',
      '--skip-download',
      '--check-formats',
      '--dump-single-json',
      '--no-js-runtimes',
      '--js-runtimes',
      'node:' + process.execPath,
      '--format',
      progressive ? combined : split + '/' + combined,
      'https://www.youtube.com/watch?v=' + key,
    ],
    { maxBuffer: 8 * 1024 * 1024, timeout: 15000, signal, windowsHide: true }
  );
  return JSON.parse(stdout);
}
function safe(value) {
  if (typeof value !== 'string' || !URL.canParse(value)) return false;
  const url = new URL(value);
  return (
    url.protocol === 'https:' &&
    !url.port &&
    !url.username &&
    !url.password &&
    url.hostname.endsWith('.googlevideo.com')
  );
}
function tracks(data, progressive) {
  const list = data?.requested_formats ?? [data];
  const video = list.find(
    (v) => safe(v?.url) && v.ext === 'mp4' && v.height <= 1080 && /^avc1\.[0-9a-f]{6}$/i.test(v.vcodec)
  );
  if (!video) return;
  if (video.acodec === 'mp4a.40.2') return { video: video.url };
  if (progressive || video.acodec !== 'none') return;
  const audio = list.find((v) => safe(v?.url) && v.ext === 'm4a' && v.acodec === 'mp4a.40.2');
  if (audio) return { video: video.url, audio: audio.url, videoCodec: video.vcodec, audioCodec: audio.acodec };
}

export function createTrailers({ metadata, index, auth, signal, options }) {
  const lookup = options.trailerResolver ?? resolve;
  const fetcher = options.fetcher ?? fetch;
  const sessions = new Map(),
    pending = new Map(),
    cache = new Map();
  const discard = (token) => {
    sessions.get(token)?.controller.abort();
    sessions.delete(token);
  };
  function revoke({ user, profile }) {
    for (const [token, s] of sessions) if (s.user === user || s.p.id === profile) discard(token);
  }
  function sweep() {
    for (const [token, s] of sessions) if (s.until < Date.now()) discard(token);
    for (const [key, v] of cache) if (v.until < Date.now()) cache.delete(key);
  }
  function close() {
    for (const token of sessions.keys()) discard(token);
    cache.clear();
  }
  async function online(kind, id, progressive, refresh) {
    const key = [kind, id, progressive].join('/');
    if (!refresh && cache.get(key)?.until > Date.now()) return cache.get(key).tracks;
    if (pending.has(key)) return pending.get(key);
    requireValue(pending.size < 2, 429, 'Another trailer is loading. Try again in a moment.');
    const load = async () => {
      const candidates = await metadata.tmdb.getTrailerCandidates(kind, id);
      const stop = AbortSignal.any([signal, AbortSignal.timeout(22500)]);
      let found;
      for (const candidate of candidates.slice(0, 2)) {
        if (stop.aborted) break;
        try {
          found = tracks(await lookup(candidate, progressive, stop), progressive);
          if (found) break;
        } catch (e) {
          if (e.code === 'ENOENT') break;
        }
      }
      if (cache.size >= 32) cache.delete(cache.keys().next().value);
      if (!signal.aborted) cache.set(key, { tracks: found, until: Date.now() + (found ? 900000 : 60000) });
      return found;
    };
    const task = load().finally(() => pending.delete(key));
    pending.set(key, task);
    return task;
  }
  async function grant(ctx, kind, id, local) {
    const { p, user, body } = ctx;
    auth.rateLimit(user, 'catalog-trailer', 18, 60000);
    const extras = local && index.extras.get(dirname(local.current.full));
    const clip = extras?.find(
      (f) => /trailer/i.test(basename(f.full) + ' ' + basename(dirname(f.full))) && /\.mp4$/i.test(f.full)
    );
    const source = clip
      ? { full: clip.full }
      : metadata.enabled && (await online(kind, id, body.progressive === true, body.refresh === true));
    ctx.authorize();
    requireValue(source, 404, 'Trailer unavailable.');
    const token = random();
    if (sessions.size >= 32) discard(sessions.keys().next().value);
    sessions.set(token, { p, user, source, until: Date.now() + 1800000, controller: new AbortController() });
    return {
      videoUrl: '/trailer/' + token + '/video',
      audioUrl: source.audio ? '/trailer/' + token + '/audio' : null,
      videoCodec: source.videoCodec,
      audioCodec: source.audioCodec,
    };
  }
  async function resource(path, req, res, file) {
    const [, token, part] = /^\/trailer\/([a-f0-9]+)\/(video|audio)$/.exec(path) ?? [];
    const s = sessions.get(token);
    requireValue(s && s.until > Date.now() && s.user.expires > Date.now(), 404);
    if (s.source.full) {
      requireValue(part === 'video' && (await currentFile(s.source.full)), 404);
      return file(req, res, s.source.full);
    }
    const url = s.source[part];
    requireValue(url, 404);
    const range = req.headers.range;
    requireValue(!range || /^bytes=(\d+-\d*|-\d+)$/.test(range), 416);
    const controller = new AbortController();
    res.on('close', () => controller.abort());
    const stop = AbortSignal.any([controller.signal, s.controller.signal, signal, AbortSignal.timeout(300000)]);
    // Only pass the requested byte range to the provider. The signed media URL
    // and the viewer's credentials both stay on their own side of the relay.
    const response = await fetcher(url, {
      method: req.method,
      headers: range ? { Range: range } : {},
      redirect: 'error',
      signal: stop,
    }).catch(() => null);
    if (stop.aborted) return res.destroy();
    if (!response || ![200, 206].includes(response.status)) {
      await response?.body?.cancel();
      requireValue(false, response?.status === 416 ? 416 : 502, 'Trailer unavailable.');
    }
    for (const key of ['content-length', 'content-range', 'accept-ranges']) {
      const value = response.headers.get(key);
      if (value) res.setHeader(key, value);
    }
    res.writeHead(response.status, { 'Content-Type': part === 'video' ? 'video/mp4' : 'audio/mp4' });
    if (req.method === 'HEAD' || !response.body) return res.end();
    await pipeline(Readable.fromWeb(response.body), res, { signal: stop }).catch(() => res.destroy());
  }
  return { grant, resource, sweep, revoke, close };
}
