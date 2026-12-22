import { mkdir, rm, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { assembleLibrary, PLAYLIST_DESCRIPTION_MAX } from '../src/music/library.ts';
import { resolveTags, albumKey, albumFolder, nameKey, primaryArtist, settleAlbumArtist } from '../src/music/match.ts';
import { createMusicTransfers } from './musicTransfers.mjs';
import { createMusicCatalog } from '../src/lib/musicCatalog.ts';
import { random, digest, requireValue, validId } from './state.mjs';
import { currentFile, runFile, localText } from './indexer.mjs';

const number = (v) => parseInt(v, 10) || null;
const hour = 3600000;
const picture = (bytes) => {
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return '.jpg';
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return '.png';
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return '.webp';
};
function tag(f) {
  const tags = f.info?.tags ?? {};
  return resolveTags({
    file_path: f.relative,
    title: tags.title,
    artist: tags.artist,
    album_artist: tags.album_artist,
    album: tags.album,
    track_no: number(tags.track),
    disc_no: number(tags.disc),
    year: number(tags.date || tags.year),
  });
}

export function createMusic(shared) {
  const { store, storage, work, index, auth, options, signal } = shared;
  const audio = new Map(),
    covers = new Map(),
    cache = new Map(),
    requests = new Map();
  const grants = new Map();
  const expirePlays = store.db.prepare(
    "DELETE FROM state WHERE area='musicPending' AND json_extract(value, '$.expires') <= ?"
  );
  const artDir = join(storage, 'covers');
  function privateCover(user, p, list) {
    const key = user.session + ':' + p.id;
    let grant = grants.get(key);
    if (!grant || grant.expires <= Date.now()) {
      grant = { user, p, token: random(), expires: Date.now() + 2 * hour, files: new Map() };
      grants.set(key, grant);
    }
    grant.files.set(list.cover, list.id);
    return 'private/' + grant.token + '/' + list.cover;
  }
  const fetcher = options.fetcher ?? fetch;
  const identityKey = store.read('key');
  let converting = 0;
  function refresh() {
    covers.clear();
  }
  function stop(key) {
    const s = audio.get(key);
    if (!s) return;
    audio.delete(key);
    s.abort.abort();
    if (s.transcoded) void rm(s.file, { force: true }).catch(() => {});
  }
  function revoke({ user, profile }) {
    transfers.revoke({ user, profile });
    for (const [key, s] of audio) if (s.user === user || s.p.id === profile) stop(key);
    for (const [key, g] of grants) if (g.user === user || g.p.id === profile) grants.delete(key);
  }
  function sweep() {
    expirePlays.run(Date.now());
    for (const [key, g] of grants) if (g.expires <= Date.now() || g.user.expires <= Date.now()) grants.delete(key);
    for (const [key, s] of audio)
      if (s.expires < Date.now() || s.user.expires < Date.now() || index.get(s.f.id)?.fingerprint !== s.f.fingerprint)
        stop(key);
  }
  const close = () => {
    for (const key of audio.keys()) stop(key);
  };
  const allowed = (f, p) => f?.type === 'track' && index.allowed(f, p);
  function track(p, id) {
    const f = index.get(id);
    requireValue(allowed(f, p), 404, 'Track unavailable.');
    return f;
  }
  function artwork(f) {
    if (f.cover) return f.cover.slice(5);
    if (!f.info?.cover) return null;
    const name = digest(identityKey + f.id + ':' + f.fingerprint) + '.jpg';
    if (!covers.has(name)) covers.set(name, { f });
    return name;
  }
  function makeTrack(f, t, artist, stats = {}) {
    const albumArtist = t.albumArtist || artist || primaryArtist(t.artist);
    const albumArtistId = index.fileId('/artist/' + nameKey(albumArtist));
    const info = f.info;
    return {
      ...t,
      id: f.id,
      artistId: index.fileId('/artist/' + nameKey(t.artist)),
      albumArtist,
      albumArtistId,
      albumId: index.fileId('/album/' + albumArtistId + '/' + albumKey(t.album)),
      genre: info?.tags?.genre ?? null,
      duration: info?.duration ?? 0,
      codec: info?.codec?.startsWith('pcm_') ? 'wav' : (info?.codec ?? extname(f.full).slice(1).toLowerCase()),
      sampleRate: info?.rate || null,
      bitDepth: info?.depth || null,
      bitrate: info?.bitrate ? Math.round(info.bitrate / 1000) : null,
      art: artwork(f),
      hasLyrics: !!(f.lyrics || info?.tags?.lyrics || info?.tags?.syncedlyrics),
      addedAt: Date.parse(f.added),
      favourite: !!stats.favourite,
      plays: stats.plays ?? 0,
      lastPlayed: stats.lastPlayed ?? null,
    };
  }
  function library(p, user) {
    const entries = [],
      groups = new Map();
    for (const f of index.files.values()) {
      if (!allowed(f, p)) continue;
      const t = tag(f);
      const key = albumFolder(f.relative) + '\0' + albumKey(t.album);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(t.albumArtist || t.artist);
      entries.push({ f, t, key });
    }
    const artists = new Map([...groups].map(([k, v]) => [k, settleAlbumArtist(v)]));
    const stats = new Map(store.rows('song', p.id));
    const tracks = entries.map(({ f, t, key }) => makeTrack(f, t, artists.get(key), stats.get(String(f.id))));
    const ids = new Set(tracks.map((t) => t.id));
    const lists = store.rows('playlist', p.id).map(([, list]) => {
      if (list.cover && user) list.cover = privateCover(user, p, list);
      return { ...list, trackIds: list.trackIds.filter((id) => ids.has(id)) };
    });
    return assembleLibrary(
      tracks,
      lists,
      store.rows('pins', p.id).map(([, v]) => v)
    );
  }
  function plays(p) {
    return store
      .rows('musicHistory', p.id)
      .map(([, v]) => v)
      .filter((r) => allowed(index.get(r.trackId), p));
  }
  function record(path, { user, p, body }) {
    const { id } = body;
    const f = track(p, id);
    // Clients report only the track ID on exit. Keep one unfinished play per
    // device and track, separate from the profile's shared song statistics.
    const key = digest(user.session + ':' + id);
    if (path === '/music/listened') {
      requireValue(Number.isFinite(body.seconds) && body.seconds >= 0);
      const pending = store.read('musicPending', p.id, key);
      if (!pending || !body.seconds) return { ok: true };
      const now = Date.now();
      const event = pending.expires > now && store.read('musicHistory', p.id, pending.event);
      if (event && event.trackId === id && event.seconds == null) {
        const seconds = Math.round(Math.min(body.seconds, event.duration > 0 ? event.duration : 6 * 3600) * 10) / 10;
        if (now - event.playedAt <= (seconds + 600) * 1000)
          store.put('musicHistory', p.id, pending.event, { ...event, seconds });
      }
      store.put('musicPending', p.id, key, null);
      return { ok: true };
    }
    const stats = store.read('song', p.id, id) ?? {};
    if (path === '/music/favourite') {
      requireValue(typeof body.value === 'boolean');
      stats.favourite = body.value;
    } else if (path === '/music/played') {
      const t = makeTrack(f, tag(f));
      stats.plays = (stats.plays ?? 0) + 1;
      stats.lastPlayed = Date.now();
      delete stats.event;
      const event = random();
      const { title, artist, artistId, album, albumId, albumArtist, genre, art, duration } = t;
      store.put(
        'musicHistory',
        p.id,
        event,
        {
          trackId: id,
          title,
          artist,
          artistId,
          album,
          albumId,
          albumArtist,
          genre,
          art,
          duration,
          playedAt: stats.lastPlayed,
        },
        50000
      );
      store.put('musicPending', p.id, key, { event, expires: stats.lastPlayed + 6 * hour }, 128);
    }
    store.put('song', p.id, id, stats);
    return { ok: true };
  }
  async function stream(ctx) {
    const { user, p, body } = ctx;
    const f = track(p, body.id);
    await index.loadInfo(f);
    requireValue(await currentFile(f.full, f.fingerprint), 404);
    ctx.authorize();
    const t = makeTrack(f, tag(f));
    const codecs = Array.isArray(body.codecs) ? body.codecs : [];
    const transcoded =
      !codecs.includes(t.codec) || !['mp3', 'aac', 'alac', 'flac', 'opus', 'vorbis', 'wav'].includes(t.codec);
    const keep = new Set(
      (Array.isArray(body.keep) ? body.keep.slice(0, 4) : []).map((url) => String(url).split('/')[2])
    );
    const owned = [...audio].filter(([, s]) => s.user === user && s.p === p);
    const retain = new Set(owned.filter(([token]) => keep.has(token)).map(([token]) => token));
    for (const [key] of owned.slice().reverse()) if (retain.size < 4) retain.add(key);
    for (const [key] of owned) if (!retain.has(key)) stop(key);
    requireValue(audio.size < 96 && (!transcoded || converting < 3), 429, 'Too many audio streams.');
    const token = random();
    const file = transcoded ? join(work, token + '.m4a') : f.full;
    const s = { user, p, f, file, transcoded, expires: Date.now() + 2 * hour, abort: new AbortController() };
    audio.set(token, s);
    if (transcoded) {
      converting++;
      try {
        const codec =
          codecs.includes('alac') && ['flac', 'wav', 'alac'].includes(t.codec)
            ? ['-c:a', 'alac']
            : ['-c:a', 'aac', '-b:a', '256k'];
        await runFile(
          'ffmpeg',
          [
            '-nostdin',
            '-v',
            'error',
            '-protocol_whitelist',
            'file',
            '-i',
            f.full,
            '-map',
            '0:a:0',
            '-vn',
            '-sn',
            '-map_metadata',
            '-1',
            ...codec,
            '-movflags',
            '+faststart',
            file,
          ],
          { timeout: 120000, signal: s.abort.signal }
        );
        ctx.authorize();
        requireValue(audio.get(token) === s, 409);
      } catch (e) {
        stop(token);
        requireValue(false, 503, 'Could not convert the track on the server.');
      } finally {
        converting--;
      }
    }
    return { url: '/audio/' + token + '/song' + extname(file).toLowerCase(), token, transcoded };
  }

  async function resource(path, req, res, file) {
    if (path.startsWith('/audio/')) {
      const token = path.split('/')[2];
      const s = audio.get(token);
      requireValue(
        s &&
          s.expires > Date.now() &&
          s.user.expires > Date.now() &&
          index.get(s.f.id)?.fingerprint === s.f.fingerprint,
        404
      );
      requireValue(await currentFile(s.file, s.transcoded ? null : s.f.fingerprint), 404);
      s.expires = Date.now() + 2 * hour;
      return file(req, res, s.file);
    }
    const name = path.slice(11);
    if (name.startsWith('private/')) {
      const [, token, art] = name.split('/');
      const g = [...grants.values()].find((v) => v.token === token);
      const id = g?.files.get(art);
      requireValue(
        id &&
          g.expires > Date.now() &&
          g.user.expires > Date.now() &&
          store.read('playlist', g.p.id, id)?.cover === art,
        404
      );
      const cover = join(artDir, art);
      requireValue(await currentFile(cover), 404);
      return file(req, res, cover);
    }
    const local = index.images.get(name);
    if (local && (await currentFile(local))) return file(req, res, local);
    const ref = covers.get(name);
    requireValue(ref, 404);
    const f = ref.f;
    requireValue(await currentFile(f.full, f.fingerprint), 404);
    if (!ref.jpeg) {
      requireValue(converting < 4, 429);
      converting++;
      try {
        const { stdout } = await runFile(
          'ffmpeg',
          [
            '-v',
            'error',
            '-nostdin',
            '-protocol_whitelist',
            'file',
            '-i',
            f.full,
            '-an',
            '-map',
            '0:v:0',
            '-vf',
            'scale=500:500:force_original_aspect_ratio=decrease',
            '-frames:v',
            '1',
            '-threads',
            '1',
            '-f',
            'image2pipe',
            '-c:v',
            'mjpeg',
            'pipe:1',
          ],
          { timeout: 10000, signal, maxBuffer: 1000000, encoding: 'buffer' }
        );
        ref.jpeg = stdout;
        if (covers.size > 100) {
          const loaded = [...covers.values()].filter((r) => r.jpeg);
          if (loaded.length > 100) delete loaded[0].jpeg;
        }
      } finally {
        converting--;
      }
    }
    res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': ref.jpeg.length });
    res.end(ref.jpeg);
  }
  async function playlist(path, ctx) {
    const { p, body, authorize } = ctx;
    const action = path.slice('/music/playlists/'.length);
    const create = action === 'create';
    const id = create ? (store.read('lastPlaylist') ?? 0) + 1 : body.id;
    requireValue(validId(id));
    const list = create ? { id, trackIds: [], description: '', cover: null } : store.read('playlist', p.id, id);
    requireValue(list, 404, 'Playlist not found');
    const tracks = (ids) => {
      requireValue(
        Array.isArray(ids) && ids.length <= 10000 && ids.every((v) => validId(v) && allowed(index.get(v), p)),
        400,
        'Check the selected tracks.'
      );
      return ids;
    };
    let reply = { ok: true };
    let remove;
    if (create || action === 'rename') {
      requireValue(
        typeof body.name === 'string' && body.name.trim().length && body.name.length <= 120,
        400,
        'Enter a playlist name.'
      );
      list.name = body.name.trim();
      if (create) {
        list.trackIds = tracks(body.trackIds ?? []);
        store.put('lastPlaylist', 0, '', id);
        reply = list;
      }
    } else if (action === 'description') {
      requireValue(typeof body.description === 'string' && body.description.length <= PLAYLIST_DESCRIPTION_MAX);
      list.description = body.description.trim();
      reply = { description: list.description };
    } else if (action === 'tracks' || action === 'add') {
      const visible = list.trackIds.filter((v) => allowed(index.get(v), p));
      if (action === 'tracks' && body.expected != null)
        requireValue(
          JSON.stringify(body.expected) === JSON.stringify(visible),
          409,
          'This playlist changed. Open it again.'
        );
      let ids = tracks(body.trackIds);
      if (action === 'add') ids = [...visible, ...ids];
      requireValue(ids.length <= 10000, 400, 'This playlist is full.');
      list.trackIds = ids;
      reply = { trackIds: ids };
    } else if (action === 'cover') {
      remove = list.cover;
      list.cover = null;
      if (body.image != null) {
        requireValue(typeof body.image === 'string' && body.image.length <= 2800000);
        const bytes = Buffer.from(body.image, 'base64');
        const ext = picture(bytes);
        requireValue(ext, 400, 'Choose a JPEG, PNG or WebP image.');
        await mkdir(artDir, { recursive: true });
        const name = random() + ext;
        const path = join(artDir, name);
        await writeFile(path, bytes, { flag: 'wx' });
        try {
          authorize();
          requireValue(store.read('playlist', p.id, id)?.updatedAt === list.updatedAt, 409, 'Playlist changed.');
        } catch (e) {
          await rm(path, { force: true });
          throw e;
        }
        list.cover = name;
      }
      list.customCover = !!list.cover;
      reply = { cover: list.cover ? privateCover(ctx.user, p, list) : null, customCover: list.customCover };
    } else if (action === 'delete') {
      remove = list.cover;
      store.put('pins', p.id, 'playlist:' + id, null);
    } else requireValue(false, 404);
    list.updatedAt = Math.max(Date.now(), (list.updatedAt ?? 0) + 1);
    store.put('playlist', p.id, id, action === 'delete' ? null : list);
    if (remove) {
      for (const g of grants.values()) g.files.delete(remove);
      void rm(join(artDir, remove), { force: true }).catch(() => {});
    }
    return reply;
  }
  async function lyrics(p, query) {
    const f = track(p, Number(query.id));
    await index.loadInfo(f);
    const local = await localText(f.lyrics, 256000);
    const text = local || f.info?.tags?.syncedlyrics || f.info?.tags?.lyrics;
    if (text) return { text, synced: /\[\d+:\d+/.test(text), source: local ? 'sidecar' : 'embedded' };
    if (options.lyrics === false) return null;
    const t = tag(f);
    const params = new URLSearchParams({
      artist_name: t.artist,
      track_name: t.title,
      album_name: t.album,
      duration: String(Math.round(f.info?.duration || 0)),
    });
    if (query.refresh === '1') cache.delete('https://lrclib.net/api/get?' + params);
    const lookup = await browse('https://lrclib.net/api/get?' + params).catch(() => null);
    if (!lookup) return null;
    return {
      text: lookup.syncedLyrics || lookup.plainLyrics || '',
      instrumental: !!lookup.instrumental,
      synced: !!lookup.syncedLyrics,
      source: 'lrclib',
    };
  }

  async function browse(input) {
    const url = new URL(input);
    requireValue(
      url.protocol === 'https:' &&
        !url.port &&
        ((url.hostname === 'itunes.apple.com' && ['/lookup', '/search'].includes(url.pathname)) ||
          (url.hostname === 'rss.marketingtools.apple.com' && url.pathname.startsWith('/api/v2/')) ||
          (url.hostname === 'music.apple.com' && /^\/[a-z]{2}\/artist\/\d+$/.test(url.pathname)) ||
          (url.hostname === 'lrclib.net' && url.pathname === '/api/get'))
    );
    const cached = cache.get(input);
    if (cached?.until > Date.now()) return cached.value;
    if (requests.has(input)) return requests.get(input);
    requireValue(requests.size < 16, 429, 'Too many requests. Try again in a moment.');
    const task = (async () => {
      const response = await fetcher(url, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]),
        redirect: 'follow',
        headers: { 'User-Agent': 'TruongFlix/3.0' },
      });
      requireValue(response.ok, 503, 'Could not reach the music catalog.');
      if (url.hostname === 'music.apple.com') {
        const html = await response.text();
        return (
          html.match(/<meta\s+property="og:image"\s+content="(https:\/\/[\w.-]+\.mzstatic\.com\/[^"]+)"/i)?.[1] ?? null
        );
      }
      const value = await response.json();
      if (cache.size >= 100) cache.delete(cache.keys().next().value);
      cache.set(input, { value, until: Date.now() + 1800000 });
      return value;
    })().finally(() => requests.delete(input));
    requests.set(input, task);
    return task;
  }
  const catalog = createMusicCatalog(browse, (id, country) =>
    browse('https://music.apple.com/' + country + '/artist/' + id)
  );
  const transfers = createMusicTransfers(shared, catalog);
  function discovery(input) {
    const term = () => {
      requireValue(typeof input.q === 'string' && input.q.trim() && input.q.length <= 150);
      return input.q.trim();
    };
    const id = () => {
      requireValue(/^[1-9]\d{0,15}$/.test(input.id));
      return input.id;
    };
    switch (input.view) {
      case 'songs':
        return catalog.topSongs();
      case 'albums':
        return catalog.topAlbums();
      case 'pool':
        return catalog.chartPool();
      case 'more':
        requireValue(catalog.validMusicSource(term()));
        return catalog.moreMusic(term());
      case 'search-more':
      case 'search':
        return catalog.searchMusic(term(), input.view === 'search-more');
      case 'artist':
        return catalog.artistDetail({ id: id(), name: term() });
      case 'photo':
        return catalog.artistPhoto(id());
      case 'artist-albums':
        return catalog.albumsByName(term());
      case 'album':
        return catalog.albumDetail(id());
      default:
        requireValue(false, 400, 'Unknown music page');
    }
  }
  async function route(path, ctx) {
    const { p, body, query, authorize, user } = ctx;
    auth.rateLimit(user, 'music', 180, 60000);
    if (path === '/music/library') {
      const first = [...index.files.values()].filter((f) => allowed(f, p) && !f.info).slice(0, 4);
      if (first.length) await Promise.all(first.map((f) => index.loadInfo(f)));
      authorize();
      return library(p, user);
    }
    if (path === '/music/stream') return stream(ctx);
    if (path === '/music/lyrics') {
      const result = await lyrics(p, query);
      authorize();
      return result;
    }
    if (['/music/favourite', '/music/played', '/music/listened'].includes(path))
      return store.transaction(() => record(path, ctx));
    if (path.startsWith('/music/playlists/')) return playlist(path, ctx);
    if (path === '/music/pin') {
      const { id, kind, value } = body;
      requireValue(validId(id) && ['album', 'playlist'].includes(kind) && typeof value === 'boolean');
      requireValue(
        kind === 'album' ? library(p).albums.some((a) => a.id === id) : store.read('playlist', p.id, id),
        404
      );
      store.put('pins', p.id, kind + ':' + id, value ? { kind, id } : null, 100);
      return { ok: true };
    }
    requireValue(p.maturity === 'all', 403, 'Music discovery is unavailable for this profile.');
    if (path === '/music/catalog') {
      const result = await discovery(query);
      authorize();
      return result;
    }
    return transfers.route(path, ctx);
  }
  return { route, plays, resource, refresh, revoke, sweep, close };
}
