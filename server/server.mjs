import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { mkdir, readdir, realpath, stat, readFile, rm, mkdtemp } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve, sep } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { previewTime } from '../src/lib/clientVideo.ts';
import { techFromInfo } from '../src/lib/mediaTech.ts';

const random = () => randomBytes(20).toString('hex');
const dist = fileURLToPath(new URL('../dist/', import.meta.url));
const formats = {
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.jpg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.ts': 'video/mp2t',
  '.m3u8': 'application/vnd.apple.mpegurl',
};
function requireValue(value, status = 400, message = 'Invalid request') {
  if (!value) throw Object.assign(Error(message), { status });
}
function send(res, value, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(value));
}
async function file(req, res, path) {
  // Each converted playlist already begins at the requested timestamp. While
  // FFmpeg is appending segments, players can otherwise jump to the live edge.
  const playlist = extname(path) === '.m3u8'
    ? Buffer.from((await readFile(path, 'utf8')).replace('#EXTM3U', '#EXTM3U\n#EXT-X-START:TIME-OFFSET=0,PRECISE=YES'))
    : null;
  const size = playlist?.length ?? (await stat(path)).size;
  const range = req.headers.range;
  let start = 0,
    end = size - 1;
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (m) {
      start = m[1] ? Number(m[1]) : Math.max(size - Number(m[2]), 0);
      end = m[1] && m[2] ? Math.min(end, Number(m[2])) : end;
    }
    if (!m || start > end) {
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
  if (playlist) return res.end(playlist.subarray(start, end + 1));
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
    requireValue(n <= 512000, 413);
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks));
  } catch {
    requireValue(false);
  }
}

const unique = (values) => [...new Set(values.filter(Boolean))];
const runFile = promisify(execFile);
async function probe(path, signal) {
  if ((await realpath(path)) !== path || signal.aborted) return;
  const fields = [
    'format=duration',
    'stream=codec_type,codec_name,width,height,color_transfer,channels,profile',
    'stream_disposition=attached_pic,default,forced',
    'stream_tags=language,title',
    'stream_side_data=dv_profile',
  ].join(':');
  const { stdout } = await runFile(
    'ffprobe',
    ['-v', 'error', '-protocol_whitelist', 'file', '-show_entries', fields, '-of', 'json', path],
    { timeout: 5000, signal }
  );
  const { streams = [], format } = JSON.parse(stdout);
  const video = streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic);
  if (!video) return;
  const audio = streams.filter((s) => s.codec_type === 'audio');
  const subs = streams.filter((s) => s.codec_type === 'subtitle' && !s.disposition?.forced);
  const tech = techFromInfo(
    {
      width: video.width,
      height: video.height,
      video_codec: video.codec_name,
      gamma: { smpte2084: 'pq', 'arib-std-b67': 'hlg' }[video.color_transfer],
      dv_profile: video.side_data_list?.find((s) => s.dv_profile != null)?.dv_profile,
      audio: audio.map((s) => ({
        default: s.disposition?.default,
        codec: s.codec_name,
        profile: s.profile,
        title: s.tags?.title,
        channels: s.channels,
      })),
    },
    {}
  );
  return {
    duration: Number(format?.duration) || 0,
    width: video.width,
    resolution: tech.resolution,
    video: tech.video_codec,
    hdr: tech.hdr_format,
    sound: unique([...(tech.audio_codec?.split(', ') ?? []), ...audio.map((s) => s.codec_name?.toUpperCase())]),
    audio: unique(audio.map((s) => s.tags?.language)),
    subtitles: unique(subs.map((s) => s.tags?.language || 'und')),
  };
}

export async function startServer({
  media,
  data,
  code,
  host = '127.0.0.1',
  port = 8732,
  profiles = [{ name: 'Home' }],
  scanMinutes = 30,
}) {
  requireValue(typeof code === 'string' && /^\d{6}$/.test(code), 400, 'Set TF_CODE to six digits.');
  const root = await realpath(media);
  await mkdir(data, { recursive: true });
  const storage = await realpath(data);
  requireValue(storage !== root && !storage.startsWith(root + sep), 400, 'Keep the data directory outside media.');
  const db = new DatabaseSync(join(storage, 'server.sqlite'));
  db.exec(
    'CREATE TABLE IF NOT EXISTS files(id INTEGER PRIMARY KEY,path TEXT UNIQUE); CREATE TABLE IF NOT EXISTS progress(profile INTEGER,id INTEGER,seconds REAL,duration REAL,stamp INTEGER,PRIMARY KEY(profile,id)); CREATE TABLE IF NOT EXISTS preferences(profile INTEGER PRIMARY KEY,value TEXT)'
  );
  const insert = db.prepare('INSERT OR IGNORE INTO files(path) VALUES(?)');
  const getId = db.prepare('SELECT id FROM files WHERE path=?');
  let entries = new Map(),
    scanning = false;
  // Index one video at a time without holding up startup or re-reading the
  // whole library on a network drive. A play request can join an in-flight probe.
  db.exec('CREATE TABLE IF NOT EXISTS media_info(id INTEGER PRIMARY KEY, fingerprint TEXT, value TEXT)');
  const readInfo = db.prepare('SELECT value FROM media_info WHERE id=? AND fingerprint=?');
  const saveInfo = db.prepare('INSERT OR REPLACE INTO media_info VALUES(?,?,?)');
  const dropInfo = db.prepare('DELETE FROM media_info WHERE id=?');
  const stopping = new AbortController();
  let unavailable = false;
  function loadInfo(f) {
    if (f.info || unavailable || stopping.signal.aborted) return f.info;
    return (f.pending ??= probe(f.full, stopping.signal)
      .then((info) => {
        if (!info || stopping.signal.aborted || entries.get(f.id) !== f) return;
        saveInfo.run(f.id, f.fingerprint, JSON.stringify(info));
        f.info = info;
        return info;
      })
      .catch((e) => {
        // Keep direct playback available without ffprobe or with damaged files.
        if (e.code === 'ENOENT' && e.syscall === 'spawn ffprobe') unavailable = true;
      })
      .finally(() => {
        f.pending = undefined;
      }));
  }
  async function indexMedia(batch) {
    for (const f of batch.values()) {
      if (unavailable || stopping.signal.aborted || batch !== entries) break;
      if (!f.info) await loadInfo(f);
    }
  }
  async function scan() {
    if (scanning) return;
    scanning = true;
    const next = new Map();
    async function walk(path) {
      for (const e of await readdir(path, { withFileTypes: true })) {
        if (e.name.startsWith('.') || e.isSymbolicLink()) continue;
        const full = join(path, e.name);
        if (e.isDirectory()) {
          if (!/^(extras|featurettes|deleted scenes|bonus|trailers)$/i.test(e.name)) await walk(full);
          continue;
        }
        if (!e.isFile() || !/\.(mp4|m4v|mkv|avi|mov|webm|ts|mpg)$/i.test(e.name)) continue;
        const info = await stat(full).catch(() => null);
        if (!info?.size) continue;
        const stem = basename(full, extname(full));
        const episode = /^(.*?)[ ._-]*s(\d{1,3})e(\d{1,4})(.*)$/i.exec(stem);
        const name = episode?.[1] || (episode ? basename(path) : stem);
        const year = name.match(/(?:^|[ (._])((?:19|20)\d\d)\b/);
        const title = name.slice(0, year?.index).replace(/[._]/g, ' ').trim() || stem;
        const relative = full.slice(root.length + 1);
        insert.run(relative);
        const { id } = getId.get(relative);
        const group = episode
          ? 'tv:' + relative.split(sep)[0].replace(e.name, '') + ':' + title.toLowerCase()
          : 'movie:' + id;
        insert.run('/' + group);
        const key = episode ? 'tv-' + getId.get('/' + group).id : 'movie-' + id;
        const fingerprint = [info.size, info.mtimeMs, info.ctimeMs].join(':');
        const cached = readInfo.get(id, fingerprint);
        next.set(id, {
          id,
          fingerprint,
          info: cached && JSON.parse(cached.value),
          key,
          relative,
          full,
          title,
          year: year ? Number(year[1]) : null,
          type: episode ? 'episode' : 'movie',
          season: Number(episode?.[2]),
          episode: Number(episode?.[3]),
          label: episode ? title + ' · S' + episode[2] + ' E' + episode[3] + episode[4].replace(/[._]/g, ' ') : title,
          bytes: info.size,
          added: info.mtime.toISOString(),
        });
      }
    }
    try {
      await walk(root);
      if (stopping.signal.aborted) return;
      entries = next;
      for (const { id } of db.prepare('SELECT id FROM media_info').all()) {
        if (!entries.has(id)) dropInfo.run(id);
      }
      unavailable = false;
      void indexMedia(next);
    } finally {
      scanning = false;
    }
  }
  await scan();
  const clients = new Map(),
    streams = new Map(),
    attempts = new Map();
  let previewsInProgress = 0;
  async function getPreview(client, profile, token, position) {
    const s = streams.get(token);
    requireValue(s && s.client === client && s.profile === profile && s.expires > Date.now(), 403);
    const time = previewTime(position, s.duration);
    requireValue(time != null, 400);
    s.frames ??= new Map();
    if (s.frames.has(time)) return { time, jpeg: s.frames.get(time) };
    requireValue((await realpath(s.f.full)) === s.f.full && entries.get(s.f.id)?.fingerprint === s.f.fingerprint, 404);
    requireValue(previewsInProgress < 2 && !(Date.now() - s.lastPreview < 150), 429);
    s.lastPreview = Date.now();
    previewsInProgress++;
    try {
      const { stdout } = await runFile('ffmpeg', [
        '-nostdin', '-loglevel', 'error', '-protocol_whitelist', 'file', '-ss', String(time), '-i', s.f.full,
        '-an', '-sn', '-frames:v', '1', '-vf', 'scale=240:-2', '-threads', '1', '-c:v', 'mjpeg', '-f', 'image2pipe', 'pipe:1',
      ], { timeout: 8000, signal: stopping.signal, maxBuffer: 160000, encoding: 'buffer' });
      requireValue(streams.get(token) === s && stdout[0] === 255 && stdout[1] === 216, 404);
      const jpeg = stdout.toString('base64');
      if (s.frames.size >= 12) s.frames.delete(s.frames.keys().next().value);
      s.frames.set(time, jpeg);
      return { time, jpeg };
    } finally {
      previewsInProgress--;
    }
  }

  function end(token) {
    const s = streams.get(token);
    if (!s) return;
    streams.delete(token);
    s.process?.kill();
    if (s.dir) void rm(s.dir, { recursive: true, force: true }).catch(() => {});
  }
  const watch = setInterval(() => {
    const now = Date.now();
    for (const [k, s] of streams) if (s.expires < now) end(k);
    for (const [k, c] of clients) if (c.expires < now) clients.delete(k);
    for (const [k, a] of attempts) if (a.until < now) attempts.delete(k);
  }, 60000);
  const scanner =
    scanMinutes > 0
      ? setInterval(
          () => void scan().catch(() => console.warn('Scan failed. Check the media mount.')),
          scanMinutes * 60000
        )
      : null;
  const allowed = (f, p) =>
    f && (!profiles[p - 1]?.folders || profiles[p - 1].folders.some((name) => f.relative.startsWith(name + sep)));
  function catalog(p) {
    const items = new Map();
    const states = new Map(
      db
        .prepare('SELECT * FROM progress WHERE profile=?')
        .all(p)
        .map((r) => [r.id, r])
    );
    for (const f of entries.values()) {
      if (!allowed(f, p)) continue;
      if (!items.has(f.key))
        items.set(f.key, {
          key: f.key,
          kind: f.type === 'movie' ? 'movie' : 'tv',
          title: f.title,
          year: f.year,
          poster: null,
          backdrop: null,
          overview: '',
          runtime: null,
          seasonCount: 0,
          certification: null,
          imdbRating: null,
          logo: null,
          genres: [],
          files: [],
        });
      const state = states.get(f.id);
      items.get(f.key).files.push({
        ...f,
        resume: state?.seconds ?? 0,
        stamp: state?.stamp ?? 0,
        watched: !!state && state.seconds >= state.duration * 0.9,
        duration: f.info?.duration || state?.duration || 0,
      });
    }
    for (const item of items.values()) {
      item.files.sort((a, b) => a.season - b.season || a.episode - b.episode);
      item.seasonCount = item.kind === 'tv' ? new Set(item.files.map((f) => f.season)).size : 0;
      const last = item.files.reduce((a, b) => (a.stamp > b.stamp ? a : b));
      item.watched = item.files.every((f) => f.watched);
      item.current = last.stamp && !last.watched ? last : item.files.find((f) => !f.watched) || item.files[0];
      if (item.kind === 'movie') item.runtime = Math.round(item.current.duration / 60) || null;
      item.progress =
        item.current.duration && !item.current.watched ? Math.min(1, item.current.resume / item.current.duration) : 0;
      item.lastWatchedAt = last.stamp ? new Date(last.stamp).toISOString() : null;
    }
    return items;
  }
  const lite = ({ files, current, ...item }) => item;
  const target = (f) => ({ key: f.key, label: f.label, id: f.id, type: f.type, resume: f.watched ? 0 : f.resume });
  const readPrefs = (p) =>
    JSON.parse(db.prepare('SELECT value FROM preferences WHERE profile=?').get(p)?.value ?? 'null') ?? {
      revision: '1',
      settings: { order: [], hidden: [], pins: [], portrait: true },
      lists: [],
      people: [],
      art: {},
    };
  async function handle(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    const url = new URL(req.url, 'http://localhost');
    const path = url.pathname;
    if (path === '/') {
      const html = await readFile(join(dist, 'remote.html'), 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html;charset=utf-8' });
      return res.end(html.replace('<html ', '<html data-standalone="true" '));
    }
    if (/^\/assets\/[\w.-]+\.(js|css|woff2|png|webp|svg|jpg)$/.test(path) || path === '/favicon.svg')
      return file(req, res, join(dist, path));
    const mediaUrl = /^\/stream\/([a-f0-9]+)\/(file|index\.m3u8|\d+\.ts)$/.exec(path);
    if (mediaUrl) {
      const [, token, name] = mediaUrl;
      const s = streams.get(token);
      requireValue(s && s.expires > Date.now() && clients.has(s.client), 404);
      s.expires = Date.now() + 3600000;
      if (name === 'file') {
        requireValue(!s.dir && (await realpath(s.f.full)) === s.f.full, 404);
        return file(req, res, s.f.full);
      }
      requireValue(s.dir, 404);
      return file(req, res, join(s.dir, name));
    }
    requireValue(path.startsWith('/api/'), 404);
    requireValue(!req.headers.origin || new URL(req.headers.origin).host === req.headers.host, 403);
    const body = await bodyOf(req);
    const q = { ...Object.fromEntries(url.searchParams), ...body };
    const ip = req.socket.remoteAddress;
    if (path === '/api/login' || path === '/api/unlock') {
      const limit = attempts.get(ip);
      requireValue(!limit || limit.count < 8 || limit.until < Date.now(), 429, 'Try again in a minute.');
      attempts.set(ip, {
        count: limit && limit.until > Date.now() ? limit.count + 1 : 1,
        until: limit?.until > Date.now() ? limit.until : Date.now() + 60000,
      });
    }
    if (path === '/api/login') {
      requireValue(body.code === code, 401, 'Incorrect access code.');
      const token = random();
      clients.set(token, { expires: Date.now() + 86400000, keys: new Map() });
      return send(res, { token });
    }
    const client = req.headers['x-tf-token'];
    const user = clients.get(client);
    requireValue(user && user.expires > Date.now(), 401, 'Sign in again.');
    if (path === '/api/logout' && req.method === 'POST') {
      clients.delete(client);
      for (const [token,stream] of streams) if (stream.client === client) end(token);
      return send(res, {ok:true});
    }
    if (path === '/api/profiles')
      return send(
        res,
        profiles.map((p, i) => ({ id: i + 1, name: p.name, locked: !!p.pin, color: '#b91c1c', maturity: 'all' }))
      );
    if (path === '/api/stop') {
      if (streams.get(body.token)?.client === client) end(body.token);
      return send(res, { ok: true });
    }
    const profile = Number(q.profile);
    const viewer = profiles[profile - 1];
    requireValue(!!viewer, 403);
    if (path === '/api/unlock') {
      requireValue(!viewer.pin || String(viewer.pin) === body.pin, 403, 'Incorrect PIN');
      const key = random();
      user.keys.set(profile, key);
      return send(res, { key });
    }
    requireValue(!viewer.pin || (user.keys.get(profile) && q.key === user.keys.get(profile)), 403, 'Profile locked');
    if (path === '/api/play/preview') return send(res, await getPreview(client, profile, body.token, body.time));
    if (path === '/api/progress') {
      const s = streams.get(body.token);
      requireValue(s && s.client === client && s.profile === profile && s.f.id === body.id, 403);
      if (Number.isFinite(body.time) && Number.isFinite(body.duration) && body.duration > 0 && body.time >= 0) {
        db.prepare('INSERT OR REPLACE INTO progress VALUES(?,?,?,?,?)').run(
          profile,
          s.f.id,
          Math.min(body.time, body.duration),
          body.duration,
          Date.now()
        );
      }
      s.expires = Date.now() + 3600000;
      return send(res, { ok: true });
    }
    const index = catalog(profile);
    const titles = [...index.values()];
    if (path === '/api/title') {
      const t = index.get(q.item);
      requireValue(t, 404);
      return send(res, {
        item: lite(t),
        play: target(t.current),
        cast: [],
        episodes:
          t.kind === 'movie'
            ? []
            : t.files.map((f) => ({
                ...target(f),
                title: f.label,
                season: f.season,
                episode: f.episode,
                runtime: Math.round(f.duration / 60) || null,
                progress: f.duration ? Math.min(1, f.resume / f.duration) : 0,
                watched: f.watched,
              })),
      });
    }
    const libraryIndex = () => ({
      facts: Object.fromEntries(
        titles.map((t) => {
          // These are the profile's visible files only. Progress and remaining
          // time belong to that profile, never to the shared media cache.
          const best = t.files.reduce((a, b) => ((b.info?.width ?? 0) > (a.info?.width ?? 0) ? b : a)).info;
          const tracks = (key) => unique(t.files.flatMap((f) => f.info?.[key] ?? []));
          const seconds = t.files.reduce((n, f) => n + f.duration, 0);
          const left = t.files.reduce((n, f) => n + (f.watched ? 0 : Math.max(0, f.duration - f.resume)), 0);
          return [
            t.key,
            {
              added: t.files.reduce((a, b) => (a.added > b.added ? a : b)).added,
              last: t.lastWatchedAt,
              partial: t.files.some((f) => !f.watched && f.resume > 0),
              // Round once when displaying the total, not once per title.
              minutes: seconds / 60,
              left: left / 60,
              episodes: t.kind === 'tv' ? t.files.length : undefined,
              bytes: t.files.reduce((n, f) => n + f.bytes, 0),
              library: [t.current.relative.includes(sep) ? t.current.relative.split(sep)[0] : 'Media'],
              resolution: best?.resolution,
              video: best?.video,
              hdr: best?.hdr,
              audio: tracks('audio'),
              sound: tracks('sound'),
              subtitles: tracks('subtitles'),
              missingSubs: t.files.some((f) => f.info && !f.info.subtitles.length),
            },
          ];
        })
      ),
      franchises: [],
    });
    if (path === '/api/library') {
      const all = titles.map(lite);
      const continuing = all.filter(t=>t.lastWatchedAt && !t.watched).sort((a,b)=>b.lastWatchedAt.localeCompare(a.lastWatchedAt));
      if (q.tv === '1') {
        const { tvHome } = await import('../src/lib/shelfPlan.ts');
        return send(res,tvHome(all,continuing,libraryIndex(),readPrefs(profile)));
      }
      return send(res,{featured:null,all,rows:[{title:'Continue Watching',items:continuing}]});
    }
    if (path === '/api/shelves/index') return send(res, libraryIndex());
    const episodeKeys = new Map(
      titles.filter((t) => t.kind === 'tv').flatMap((t) => t.files.map((f) => ['episode-' + f.id, { t, f }]))
    );
    const buildQueue = (r) => {
      const tracks = r.keys.flatMap((k) => {
        if (episodeKeys.has(k)) return [target(episodeKeys.get(k).f)];
        const t = index.get(k);
        if (!t) return [];
        if (!r.episodes || t.kind === 'movie') return [target(t.current)];
        return t.files
          .filter(
            (f) =>
              (r.season == null || r.season === f.season) &&
              (r.episodes !== 'watched' || f.watched) &&
              (r.episodes !== 'unwatched' || !f.watched)
          )
          .map(target);
      });
      if (r.episodes)
        for (let i = tracks.length - 1; i > 0; i--) {
          const j = Math.floor(Math.random() * (i + 1));
          [tracks[i], tracks[j]] = [tracks[j], tracks[i]];
        }
      return r.first || r.episodes === 'one' ? tracks.slice(0, 1) : tracks;
    };
    if (path === '/api/shelves/queue') return send(res, buildQueue(body.query));
    if (path === '/api/shelves/browse') {
      const { tvBrowse } = await import('../src/lib/library.ts');
      return send(res, await tvBrowse(titles.map(lite),libraryIndex(),body,buildQueue));
    }
    if (path === '/api/shelves' || path === '/api/shelves/change' || path === '/api/shelves/collections') {
      const prefs = readPrefs(profile);
      const c = path === '/api/shelves/collections' ? undefined : body.change;
      if (c) {
        if (c.action === 'save') {
          const l = c.list;
          requireValue(l.name && Array.isArray(l.members) && l.members.length <= 3000);
          const old = prefs.lists.find((v) => v.id === l.id);
          requireValue(!l.id || old?.version === l.version, 409);
          prefs.lists = [
            { ...l, owner: profile, id: l.id || Date.now(), shared: false, version: l.version + 1 },
            ...prefs.lists.filter((v) => v.id !== l.id),
          ];
        } else if (c.action === 'delete') prefs.lists = prefs.lists.filter((v) => v.id !== c.id);
        else if (c.action === 'settings') prefs.settings = c.settings;
        else if (c.action === 'reset') {
          const t = index.get(c.key);
          requireValue(t, 404);
          for (const f of t.files)
            if (!f.watched) db.prepare('DELETE FROM progress WHERE profile=? AND id=?').run(profile, f.id);
        } else requireValue(false);
        prefs.revision = random();
        prefs.artVersion = prefs.revision;
        db.prepare('INSERT OR REPLACE INTO preferences VALUES(?,?)').run(profile, JSON.stringify(prefs));
      }
      const members = new Set(prefs.lists.flatMap((l) => l.members));
      prefs.clips = [...episodeKeys]
        .filter(([k]) => members.has(k))
        .map(([key, { t, f }]) => ({ ...lite(t), key, episodeRef: f.id, title: f.label }));
      if (path === '/api/shelves/collections') {
        const { collectionRows } = await import('../src/lib/library.ts');
        return send(res, collectionRows(titles.map(lite), prefs, libraryIndex()));
      }
      return send(res, prefs.revision === q.since ? null : prefs);
    }
    if (path === '/api/play/next') return send(res, {});
    if (path === '/api/play') {
      const f = entries.get(body.id);
      requireValue(
        allowed(f, profile) && body.type === f.type && (await realpath(f.full)) === f.full,
        404,
        'File unavailable.'
      );
      const t = index.get(f.key);
      const pos = t.files.findIndex((v) => v.id === f.id);
      const token = random();
      const s = { client, profile, f, expires: Date.now() + 3600000 };
      const direct = !body.forceConversion && /\.(mp4|m4v|webm)$/i.test(f.full);
      const start = Math.max(0, Number(body.start ?? target(t.files[pos]).resume) || 0);
      const duration = (await loadInfo(f))?.duration || t.files[pos].duration;
      s.duration = duration;
      if (body.prevToken && streams.get(body.prevToken)?.client === client) end(body.prevToken);
      for (const [key, old] of streams) if (old.client === client && old.profile === profile) end(key);
      if (!direct) {
        requireValue([...streams.values()].filter((v) => v.dir).length < 3, 429, 'All conversion slots are busy.');
        s.dir = await mkdtemp(join(storage, 'hls-'));
        const args = [
          '-nostdin',
          '-loglevel',
          'error',
          '-ss',
          String(start),
          '-i',
          f.full,
          '-map',
          '0:v:0',
          '-map',
          '0:a:0?',
          '-c:v',
          'libx264',
          '-preset',
          'veryfast',
          ...(body.noBFrames === true ? ['-bf', '0'] : []),
          '-pix_fmt',
          'yuv420p',
          '-force_key_frames',
          'expr:gte(t,n_forced*4)',
          '-c:a',
          'aac',
          '-ac',
          '2',
          '-f',
          'hls',
          '-hls_time',
          '4',
          '-hls_playlist_type',
          'event',
          '-hls_flags',
          'temp_file',
          '-hls_segment_filename',
          '%06d.ts',
          'index.m3u8',
        ];
        s.process = spawn('ffmpeg', args, { cwd: s.dir, stdio: 'ignore' });
        s.process.on('error', () => {
          s.failed = true;
        });
        s.process.on('exit', (v) => {
          if (v) s.failed = true;
        });
      }
      streams.set(token, s);
      if (!direct) {
        let ready = false;
        for (let i = 0; i < 150 && !s.failed && streams.has(token); i++) {
          if (await stat(join(s.dir, 'index.m3u8')).catch(() => null)) {
            ready = true;
            break;
          }
          await delay(100);
        }
        if (!ready) {
          end(token);
          requireValue(false, 503, 'Could not convert this video. Check FFmpeg on the server.');
        }
      }
      return send(res, {
        token,
        previews: duration > 0,
        url: '/stream/' + token + '/' + (direct ? 'file' : 'index.m3u8'),
        start,
        offset: direct ? 0 : start,
        growing: !direct,
        duration,
        mode: direct ? 'direct' : 'hls',
        title: f.label,
        subtitle: null,
        aid: null,
        sid: 0,
        chapters: [],
        audioTracks: [],
        subTracks: [],
        segments: [],
        subStyle: { size: 'medium', background: 'none' },
        quality: { res: 'original', level: 'high' },
        qualities: [],
        next: t.files[pos + 1] ? target(t.files[pos + 1]) : null,
        details: { Playback: direct ? 'Direct play' : 'HLS · FFmpeg', Source: extname(f.full).slice(1).toUpperCase() },
      });
    }
    requireValue(false, 404, 'Unavailable on this server.');
  }
  const server = createServer((req, res) =>
    handle(req, res).catch((e) =>
      res.headersSent ? res.destroy() : send(res, { error: e.status ? e.message : 'Request failed' }, e.status || 500)
    )
  );
  server.on('close', () => {
    stopping.abort();
    clearInterval(watch);
    if (scanner) clearInterval(scanner);
    for (const k of streams.keys()) end(k);
    db.close();
  });
  await new Promise((yes, no) => server.once('error', no).listen(port, host, yes));
  return server;
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const env = process.env;
  const running = await startServer({
    code: env.TF_CODE,
    host: env.TF_HOST,
    port: Number(env.TF_PORT || 8732),
    media: env.TF_MEDIA || '/media',
    data: env.TF_DATA || '/data',
    profiles: env.TF_PROFILES ? JSON.parse(env.TF_PROFILES) : undefined,
  });
  console.log('TruongFlix listening on port ' + running.address().port);
  for (const signal of ['SIGINT', 'SIGTERM'])
    process.on(signal, () => {
      running.close();
      running.closeAllConnections();
    });
}
