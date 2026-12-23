import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { mkdir, realpath, stat, readFile, rm } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createStore, createActivity, profileState, requireValue, random } from './state.mjs';
import { createProfiles } from './profiles.mjs';
import { startDiscovery } from './discovery.mjs';
import { createAdmin } from './admin.mjs';
import { createMetadata, publicError } from './metadata.mjs';
import { createIndex, currentFile } from './indexer.mjs';
import { libraryFor } from './library.mjs';
import { createShelves } from './shelves.mjs';
import { createPlayback } from './playback.mjs';
import { createMusic } from './music.mjs';
import { createIntros } from './intros.mjs';
import { openSource, createImports } from './source.mjs';
import { createCatalog } from './catalog.mjs';
import { ApiError } from '../src/lib/apiError.ts';
import { createPlayers } from '../src/lib/players.ts';
import { WatchParties, partyRoutes } from '../src/lib/watchParties.ts';
import { tvMenu, stringParams } from '../src/lib/tv/index.ts';

const dist = fileURLToPath(new URL('../dist/', import.meta.url));
const formats = {
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.jpg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.jpeg': 'image/jpeg',
  '.mkv': 'video/x-matroska',
  '.mp3': 'audio/mpeg',
  '.flac': 'audio/flac',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.aac': 'audio/aac',
  '.m4a': 'audio/mp4',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.ts': 'video/mp2t',
  '.m3u8': 'application/vnd.apple.mpegurl',
  '.srt': 'application/x-subrip',
  '.vtt': 'text/vtt',
  '.ass': 'text/plain',
  '.ssa': 'text/plain',
};
function send(res, value, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(value));
}
async function file(req, res, path, content) {
  // Each converted playlist already begins at the requested timestamp. While
  // FFmpeg is appending segments, players can otherwise jump to the live edge.
  if (extname(path) === '.m3u8')
    content = Buffer.from(
      (await readFile(path, 'utf8')).replace('#EXTM3U', '#EXTM3U\n#EXT-X-START:TIME-OFFSET=0,PRECISE=YES')
    );
  const size = content?.length ?? (await stat(path)).size;
  if (res.destroyed) return;
  const range = req.headers.range;
  let start = 0,
    end = size - 1;
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (m) {
      start = m[1] ? Number(m[1]) : Math.max(size - Number(m[2]), 0);
      end = m[1] && m[2] ? Math.min(end, Number(m[2])) : end;
    }
    if (!m || (!m[1] && !m[2]) || start > end) {
      res.writeHead(416, { 'Content-Range': 'bytes */' + size });
      res.end();
      return;
    }
    res.setHeader('Content-Range', 'bytes ' + start + '-' + end + '/' + size);
  }
  res.writeHead(range ? 206 : 200, {
    'Accept-Ranges': 'bytes',
    'Content-Length': end - start + 1,
    'Content-Type': formats[extname(path).toLowerCase()] ?? 'application/octet-stream',
  });
  if (req.method === 'HEAD' || !size) return res.end();
  if (content) return res.end(content.subarray(start, end + 1));
  const reader = createReadStream(path, { start, end });
  res.on('close', () => reader.destroy());
  reader.on('error', () => res.destroy()).pipe(res);
}
async function bodyOf(req) {
  if (req.method !== 'POST') return {};
  requireValue(req.headers['content-type']?.startsWith('application/json'));
  const chunks = [];
  let n = 0;
  for await (const chunk of req) {
    n += chunk.length;
    requireValue(n <= (req.url.startsWith('/api/music/playlists/cover') ? 3000000 : 1024000), 413);
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks));
    requireValue(body && typeof body === 'object' && !Array.isArray(body));
    return body;
  } catch {
    requireValue(false);
  }
}

const reads = new Set([
  '/profiles',
  '/profiles/manage',
  '/profiles/devices',
  '/profile/access',
  '/library',
  '/title',
  '/activity',
  '/wrapped',
  '/sync',
  '/shelves',
  '/shelves/index',
  '/shelves/collections',
  '/shelves/artwork',
  '/remote/state',
  '/qualities',
  '/download/status',
  '/together/rooms',
  '/scores',
  '/music/library',
  '/music/lyrics',
  '/music/catalog',
  '/music/downloads',
  '/catalog',
  '/catalog/discover',
  '/catalog/discover/more',
  '/catalog/title',
  '/catalog/person',
  '/catalog/people',
  '/catalog/credits',
  '/catalog/logo',
  '/catalog/saved',
  '/catalog/ratings',
  '/catalog/following',
  '/catalog/status',
]);
const sessionOnly = new Set([
  '/stop',
  '/play/cancel',
  '/download/cancel',
  '/download/status',
  '/download/hold',
  '/seek',
]);
export async function startServer(options) {
  const {
    media,
    data,
    code,
    host = '127.0.0.1',
    port = 8732,
    profiles = [{ name: 'Home' }],
    scanMinutes = 30,
  } = options;
  requireValue(typeof code === 'string' && /^\d{6}$/.test(code), 400, 'Set TF_CODE to six digits.');
  const root = await realpath(media);
  await mkdir(data, { recursive: true });
  const storage = await realpath(data);
  requireValue(storage !== root && !storage.startsWith(root + sep), 400, 'Keep the data directory outside media.');
  const source = await openSource({ options, root, storage });
  const instance = random();
  const work = join(storage, 'playback-' + instance);
  const db = new DatabaseSync(join(storage, 'server.sqlite'));
  const stop = new AbortController();
  const signal = stop.signal;
  const store = createStore(db);
  // A public identifier survives name, address and access-code changes. Never
  // expose a device token, the signing key or the library generation here.
  const id = store.transaction(() => {
    const saved = store.read('serverId');
    if (typeof saved === 'string' && /^[0-9a-f]{32}$/.test(saved)) return saved;
    return store.put('serverId', 0, '', random().slice(0, 32));
  });
  const name = Array.from((options.name ?? '').replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim())
    .slice(0, 64)
    .join('')
    .trim() || 'TruongFlix Server';
  const info = { type: 'truongflix', version: 1, id, name, port };
  const state = profileState(store);
  const activity = createActivity(store);
  const players = createPlayers();
  const auth = createProfiles(store, profiles, code, (change) => {
    imports.revoke(change);
    playback.revoke(change);
    music.revoke(change);
    catalog.revoke(change);
    if (change.user) {
      party.endPartySession(change.user.session);
      players.drop(change.user.session);
    } else {
      party.revokePartyProfile(change.profile);
      players.dropProfile(change.profile);
    }
  });
  const metadata = createMetadata(store, options, signal, () => shelves.changed());
  const intros = createIntros(store, signal, options.detectIntros !== false);
  const index = createIndex(store, root, signal, metadata, intros);
  const shelves = createShelves(store, index, metadata, state);
  const shared = {
    store,
    storage,
    work,
    index,
    state,
    activity,
    auth,
    signal,
    options,
    metadata,
    source,
    changed: () => shelves.changed(),
  };
  const imports = (shared.imports = createImports(shared));
  const playback = createPlayback(shared);
  const admin = createAdmin({ index, auth, playback, scan });
  const music = createMusic(shared);
  const catalog = createCatalog(shared);
  const rooms = new WatchParties({
    lookup: async (title) => {
      const f = index.get(title.id);
      if (!f || f.type !== title.type || f.type === 'track') return null;
      return {
        label: f.label,
        certification: f.local.certification ?? metadata.get(f)?.certification ?? null,
        visibleTo: (id) => index.allowed(f, auth.find(id)),
      };
    },
  });
  const party = partyRoutes(rooms, auth.rateLimit);
  let scanner, watch, maintenance;
  async function cleanTemporaryFiles() {
    // Keep a lease for each server, including when periodic library rescans are
    // disabled. Only reclaim scratch directories created by this database.
    store.put('workspace', 0, instance, Date.now());
    for (const [key, seen] of store.rows('workspace')) {
      if (signal.aborted) return;
      if (key === instance || !/^[a-f0-9]{40}$/.test(key) || !Number.isFinite(seen) || Date.now() - seen < 48 * 3600000)
        continue;
      try {
        await rm(join(storage, 'playback-' + key), { recursive: true, force: true, maxRetries: 3 });
        if (!signal.aborted) store.put('workspace', 0, key, null);
      } catch {
        /* A file can still be in use. Retry on the next cleanup. */
      }
    }
    if (!signal.aborted) await imports.sweep();
  }
  async function scan() {
    await index.scan();
    if (signal.aborted) return;
    shelves.changed();
    await imports.sweep();
    music.refresh();
    catalog.refresh();
  }
  function shutdown() {
    if (signal.aborted) return;
    stop.abort();
    clearInterval(watch);
    clearInterval(scanner);
    clearInterval(maintenance);
    playback.close();
    music.close();
    catalog.close();
    store.put('workspace', 0, instance, null);
    db.close();
    void rm(work, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }
  async function route(user, method, path, query, body) {
    const input = method === 'GET' ? query : body;
    if (method === 'GET') requireValue(reads.has(path), 404, 'Unknown endpoint');
    else
      requireValue(
        method === 'POST' &&
          (!reads.has(path) || ['/sync', '/catalog/ratings', '/catalog/saved', '/catalog/following'].includes(path)),
        405
      );
    auth.rateLimit(user, 'all', 1800, 60000);
    if (path === '/profiles') return auth.list(metadata.enabled);
    if (path === '/unlock') return auth.unlock(user, body);
    if (path === '/pair/inspect' || path === '/pair/approve') return auth.pairApproval(user, body, path === '/pair/approve');
    if (path.startsWith('/profiles/')) return auth.manage(user, path, method, input, scan);
    if (sessionOnly.has(path)) return playback.sessionAction(path, { user, query, body });
    let p;
    const authorize = () => {
      const viewer = auth.authorize(user, input);
      requireValue(!p || viewer === p, 403, 'This profile is locked');
      return viewer;
    };
    if (path.startsWith('/together/')) {
      const result = await party.togetherRoute(user, method, path, query, body, authorize);
      requireValue(result !== undefined, 404);
      if (path === '/together/create' || path === '/together/join') players.drop(user.session);
      return result;
    }
    p = authorize();
    if (path.startsWith('/players/')) {
      const busy = path === '/players/sync' && rooms.current('b:' + user.session);
      return players.route(user.session, user.device, p.id, path, busy ? { receive: false } : body);
    }
    if (path === '/profile/access') return { maturity: p.maturity, offlineAllowed: auth.offlineAllowed(p) };
    if (path === '/remote/state') return { active: false, pc: info.name };
    let snapshot;
    const library = (reload = false) => {
      if (reload || !snapshot) snapshot = libraryFor(store, index, metadata, p);
      return snapshot;
    };
    const ctx = { user, p, method, query, body, authorize, library, playback, music, catalog };
    if (path.startsWith('/admin/')) return admin.route(path, ctx);
    if (path === '/sync') return state.sync(ctx);
    if (path === '/tv') {
      const access = { profile: p.id, key: input.key };
      const result = await tvMenu(
        {
          profile: p.id,
          adult: p.maturity === 'all',
          admin: p.role === 'admin',
          standalone: true,
          get: (target, q = {}) => route(user, 'GET', target, { ...stringParams(q), ...access }, {}),
          post: (target, b) => route(user, 'POST', target, {}, { ...b, ...access }),
          fail: (message, status = 400) => {
            throw new ApiError(status, message);
          },
        },
        body.intent
      );
      authorize();
      return result;
    }
    if (path === '/activity' || path === '/wrapped' || path === '/activity/hide') return activity.route(path, ctx);
    if (['/library', '/title', '/shelves', '/mylist', '/watched'].includes(path) || path.startsWith('/shelves/'))
      return shelves.route(path, ctx);
    if (path.startsWith('/music/')) return music.route(path, ctx);
    if (path === '/scores' || path === '/catalog' || path.startsWith('/catalog/')) return catalog.route(path, ctx);
    if (
      path === '/play' ||
      path.startsWith('/play/') ||
      ['/progress', '/qualities', '/offline/start', '/download'].includes(path)
    )
      return playback.route(path, ctx);
    throw new ApiError(404, 'Unknown endpoint');
  }

  async function handle(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    const url = new URL(req.url, 'http://localhost');
    const path = url.pathname;
    if (!path.startsWith('/api/')) {
      requireValue(req.method === 'GET' || req.method === 'HEAD', 405);
      if (['/', '/offline', '/remote.html'].includes(path)) {
        const html = await readFile(join(dist, 'remote.html'), 'utf8');
        res.writeHead(200, { 'Content-Type': 'text/html;charset=utf-8' });
        return res.end(html.replace('<html ', '<html data-standalone="true" '));
      }
      if (
        /^\/assets\/[\w.-]+\.(js|css|woff2|png|webp|svg|jpg)$/.test(path) ||
        path === '/favicon.svg' ||
        path === '/offline-worker.js'
      )
        return file(req, res, join(dist, path));
      const mediaUrl =
        /^\/stream\/([a-f0-9]+)\/(?:([a-f0-9]+)\/)?(file|index\.m3u8|\d+\.ts|sub-\d+\.(?:srt|vtt|ass|ssa))$/.exec(path);
      if (mediaUrl) {
        const resource = await playback.resource(mediaUrl[1], mediaUrl[3], mediaUrl[2], res);
        return Buffer.isBuffer(resource) ? file(req, res, mediaUrl[3], resource) : file(req, res, resource);
      }
      if (path.startsWith('/art/')) {
        const source = index.images.get(path.slice(5));
        requireValue(source && (await currentFile(source)), 404);
        return file(req, res, source);
      }
      if (path.startsWith('/audio/') || path.startsWith('/music-art/')) return music.resource(path, req, res, file);
      if (path.startsWith('/trailer/')) return catalog.trailer(path, req, res, file);
      requireValue(false, 404);
    }
    requireValue(!req.headers.origin || new URL(req.headers.origin).host === req.headers.host, 403);
    requireValue(req.method === 'GET' || req.method === 'POST', 405);
    if (path === '/api/server/info') {
      requireValue(req.method === 'GET', 405);
      return send(res, info);
    }
    const body = await bodyOf(req);
    if (path === '/api/login' && req.method === 'POST')
      return send(res, auth.login(req.socket.remoteAddress, body, req.headers['user-agent']));
    if (req.method === 'POST' && ['/api/pair/start', '/api/pair/status', '/api/pair/cancel'].includes(path))
      return send(res, auth.pairDevice(path, req.socket.remoteAddress, body, req.headers['user-agent']));
    const token = req.headers['x-tf-token'];
    const user = auth.session(token);
    if (path === '/api/logout' && req.method === 'POST') {
      auth.logout(token);
      return send(res, { ok: true });
    }
    const value = await route(user, req.method, path.slice(4), Object.fromEntries(url.searchParams), body).catch(
      publicError
    );
    auth.assertActive(user);
    return send(res, value);
  }
  const server = createServer((req, res) =>
    handle(req, res).catch((e) => {
      if (res.headersSent) return res.destroy();
      const status = e instanceof ApiError ? e.status : e.code === 'ENOENT' ? 404 : 500;
      if (status === 500 && options.onError) options.onError(e);
      send(res, { error: e instanceof ApiError ? e.message : 'Request failed' }, status);
    })
  );
  server.on('close', shutdown);
  server.on('connection', admin.connected);
  try {
    await mkdir(work);
    await cleanTemporaryFiles();
    await imports.restore();
    await scan();
    maintenance = setInterval(
      () =>
        void cleanTemporaryFiles().catch(() => console.warn('Temporary file cleanup failed. Check the data mount.')),
      3600000
    );
    watch = setInterval(() => {
      auth.sweep();
      rooms.sweep();
      playback.sweep();
      music.sweep();
      catalog.sweep();
    }, 30000);
    if (scanMinutes > 0)
      scanner = setInterval(
        () => void scan().catch(() => console.warn('Scan failed. Check the media mount.')),
        scanMinutes * 60000
      );
    await new Promise((yes, no) => server.once('error', no).listen(port, host, yes));
    info.port = server.address().port;
    if (options.discovery !== false) await startDiscovery(server.address().address, info, signal);
    return server;
  } catch (e) {
    shutdown();
    throw e;
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const env = process.env;
  const running = await startServer({
    code: env.TF_CODE,
    name: env.TF_NAME,
    discovery: !['false', '0', 'off', 'no'].includes(env.TF_DISCOVERY?.trim().toLowerCase()),
    host: env.TF_HOST,
    port: Number(env.TF_PORT || 8732),
    media: env.TF_MEDIA || '/media',
    data: env.TF_DATA || '/data',
    profiles: env.TF_PROFILES ? JSON.parse(env.TF_PROFILES) : [{ name: 'Home', pin: env.TF_ADMIN_PIN }],
    tmdbKey: env.TF_TMDB_KEY,
    omdbKey: env.TF_OMDB_KEY,
    detectIntros: env.TF_DETECT_INTROS !== 'false',
    source: env.TF_SOURCE,
    sourceToken: env.TF_SOURCE_TOKEN,
    approvals: env.TF_APPROVALS === 'true',
    subtitleKey: env.TF_OPENSUBTITLES_KEY,
    subtitleUser: env.TF_OPENSUBTITLES_USER,
    subtitlePassword: env.TF_OPENSUBTITLES_PASSWORD,
  });
  console.log('TruongFlix listening on port ' + running.address().port);
  for (const signal of ['SIGINT', 'SIGTERM'])
    process.on(signal, () => {
      running.close();
      running.closeAllConnections();
    });
}
