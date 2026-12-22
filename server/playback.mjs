import { dirname, extname, join } from 'node:path';
import { stat, mkdir, rename } from 'node:fs/promises';
import { parseFormats, previewTime } from '../src/lib/clientVideo.ts';
import { estimateBytes } from '../src/lib/quality.ts';
import { playbackSpeeds, checkChanges } from '../src/lib/profileSync.ts';
import { languageName, normalizeLang, SUBTITLE_LANGUAGES } from '../src/lib/subtitleLanguages.ts';
import {
  planDownload,
  planStream,
  qualityChoices,
  qualityOptions,
  resolveQuality,
  videoFormat,
} from '../src/lib/streamPlan.ts';
import { playbackDetails } from '../src/services/mediainfo.ts';
import { createSubtitles } from './subtitles.mjs';
import { digest, random, requireValue, checked } from './state.mjs';
import { currentFile, runFile, probe } from './indexer.mjs';
import { encode, stopEncoder, demand, toneMap } from './encoder.mjs';
import { target, watchDetails } from './library.mjs';

const hour = 3600000;
const mediaVersion = (f) => digest([f.id, f.relative, f.fingerprint].join('\0'));
const sourceVersion = (f) => digest(f.fingerprint);
const formatOf = (f, row) =>
  videoFormat(f.full, f.info?.info) ?? (!row.media_info && /\.(mp4|m4v)$/i.test(f.full) ? 'mp4:h264:aac' : null);
const mimeFor = (f) =>
  /\.mkv$/i.test(f.full) ? 'video/x-matroska' : /\.webm$/i.test(f.full) ? 'video/webm' : 'video/mp4';
const trackLabel = (t) => (t.lang && t.lang !== 'und' ? languageName(t.lang) : t.title || 'Track ' + t.id);
const languages = (tracks, selected) =>
  tracks.map((t) => ({
    id: t.id,
    label: trackLabel(t),
    lang: t.lang,
    detail: [
      t.title && t.title !== trackLabel(t) && t.title,
      t.forced && 'Forced',
      t.note && 'SDH',
      t.download ? 'Downloaded' : t.codec?.toUpperCase(),
      t.channels && t.channels + ' ch',
    ]
      .filter(Boolean)
      .join(' · '),
    selected: selected?.id === t.id,
  }));
const rowFor = (f) => ({
  file_size: f.bytes,
  file_path: f.full,
  media_info: f.info?.info ? JSON.stringify(f.info.info) : null,
  ...f.info?.tech,
  duration_seconds: f.info?.duration || f.duration,
});
function nextFor(t, f) {
  if (f.type !== 'episode') return null;
  const pos = t.ordered.findIndex((v) => v.signature === f.signature);
  return pos >= 0 && t.ordered[pos + 1] ? target(t.ordered[pos + 1]) : null;
}

export function createPlayback({ store, storage, work, index, state, activity, auth, signal, options, imports }) {
  const subtitles = createSubtitles(store, storage, options, signal);
  const streams = new Map();
  const pending = new Map();
  const cancelled = new Map();
  const optimized = join(storage, 'optimized');
  let optimization;
  let previews = 0;

  function stop(token) {
    const s = streams.get(token);
    if (!s) return;
    streams.delete(token);
    s.cancelled = true;
    if (s.encoder) stopEncoder(s.encoder);
  }
  function revoke({ user, profile }) {
    for (const [k, s] of streams) if (s.user === user || s.p.id === profile) stop(k);
    for (const [k, s] of pending) if (s.user === user || s.p.id === profile) pending.delete(k);
  }
  function available(s) {
    if (!s || s.cancelled || s.expires <= Date.now() || s.user.expires <= Date.now() || signal.aborted) return false;
    const current = index.get(s.f.id);
    return current && current.fingerprint === s.f.fingerprint && index.allowed(current, s.p) && !activity.blocked(s.p);
  }
  function sweep() {
    for (const [k, s] of streams) if (!available(s)) stop(k);
    for (const [k, time] of cancelled) if (time < Date.now()) cancelled.delete(k);
  }
  function close() {
    for (const k of streams.keys()) stop(k);
    if (optimization) stopEncoder(optimization);
    pending.clear();
  }
  function slots(except) {
    return (
      [...streams.values()].filter((s) => s !== except && s.encoder && !['ready', 'failed'].includes(s.encoder.status))
        .length + (optimization ? 1 : 0)
    );
  }
  function owned(user, token, p, kind) {
    const s = streams.get(token);
    requireValue(
      s?.user === user && (!p || s.p === p) && (!kind || s.kind === kind) && available(s),
      403,
      'Playback ended. Open this title again.'
    );
    s.expires = Date.now() + hour;
    imports.touch(s.f);
    return s;
  }

  /** Tokens confer access only to one file or its own generated segments. */
  async function resource(token, name, revision) {
    const s = streams.get(token);
    requireValue(available(s) && s.kind !== 'offline' && s.revision === revision, 404);
    const encoder = s.encoder;
    s.expires = Date.now() + hour;
    if (name === 'file') {
      if (encoder) {
        requireValue(s.kind === 'download' && encoder.status === 'ready', 404);
        return join(encoder.dir, 'video.mp4');
      }
      requireValue(await currentFile(s.source.full, s.source.fingerprint), 404);
      return s.source.full;
    }
    requireValue(encoder?.dir && s.kind === 'play' && /^(index\.m3u8|\d+\.ts)$/.test(name), 404);
    if (name.endsWith('.ts')) demand(encoder, Number.parseInt(name, 10));
    return join(encoder.dir, name);
  }

  async function preview(s, body) {
    const time = previewTime(body.time, s.duration);
    requireValue(time != null && !s.extra);
    s.frames ??= new Map();
    if (s.frames.has(time)) return { time, jpeg: s.frames.get(time) };
    requireValue(await currentFile(s.source.full, s.source.fingerprint), 404);
    requireValue(previews < 2 && !(Date.now() - s.lastPreview < 150), 429);
    s.lastPreview = Date.now();
    previews++;
    try {
      const { stdout } = await runFile(
        'ffmpeg',
        [
          '-nostdin',
          '-v',
          'error',
          '-protocol_whitelist',
          'file',
          '-ss',
          String(time),
          '-i',
          s.source.full,
          '-map',
          '0:V:0',
          '-an',
          '-sn',
          '-frames:v',
          '1',
          '-vf',
          (s.conversion?.plan.tone_map ? toneMap + ',' : '') + 'scale=240:-2',
          '-threads',
          '1',
          '-c:v',
          'mjpeg',
          '-f',
          'image2pipe',
          'pipe:1',
        ],
        { timeout: 8000, signal, maxBuffer: 160000, encoding: 'buffer' }
      );
      requireValue(available(s) && stdout[0] === 255 && stdout[1] === 216, 404);
      const jpeg = stdout.toString('base64');
      if (s.frames.size >= 12) s.frames.delete(s.frames.keys().next().value);
      s.frames.set(time, jpeg);
      return { time, jpeg };
    } finally {
      previews--;
    }
  }

  async function variants(p, f) {
    const extras = p.maturity === 'all' ? [...(index.extras.get(dirname(f.full)) ?? [])] : [];
    for (const height of [480, 720]) {
      const id = digest('optimized:' + f.id + ':' + f.fingerprint + ':' + height);
      const path = join(optimized, id + '.mp4');
      if (await currentFile(path))
        extras.unshift({ full: path, id, label: 'Optimized · ' + height + 'p', optimized: true });
    }
    return extras;
  }
  async function companions(ctx, f, height) {
    const { p } = ctx;
    if (height != null) {
      requireValue(p.role === 'admin' && (height === 480 || height === 720), 403);
      requireValue(await currentFile(f.full, f.fingerprint), 404);
      const id = digest('optimized:' + f.id + ':' + f.fingerprint + ':' + height);
      await mkdir(optimized, { recursive: true });
      const destination = join(optimized, id + '.mp4');
      if (!(await currentFile(destination))) {
        f.info = await index.loadInfo(f);
        requireValue(f.info, 422, 'Could not read this video.');
        const { options: plan } = planDownload(rowFor(f), { res: String(height), level: 'high' }, []);
        requireValue(!optimization && slots() < 3, 409, 'An encoder is busy. Try again shortly.');
        const s = (optimization = { source: f });
        const check = () => {
          ctx.authorize();
          requireValue(!s.cancelled && !signal.aborted, 409);
        };
        const job = async () => {
          try {
            await encode(s, work, { plan }, check);
            requireValue((await s.done) === 'ready', 503);
            check();
            await rename(join(s.dir, 'video.mp4'), destination);
          } finally {
            stopEncoder(s);
            if (optimization === s) optimization = null;
          }
        };
        void job().catch(() => {});
      }
    }
    return (await variants(p, f)).map((v) => ({
      ...target(f),
      key: ctx.body.item,
      label: v.label,
      alternate: v.id,
      extra: !v.optimized,
      resume: v.optimized ? target(f).resume : 0,
    }));
  }

  async function sourceFor(f, p, alternate) {
    requireValue(await currentFile(f.full, f.fingerprint), 404, 'File unavailable.');
    if (!alternate) {
      f.info = await index.loadInfo(index.get(f.id));
      return f;
    }
    const v = (await variants(p, f)).find((v) => v.id === alternate);
    requireValue(v && (await currentFile(v.full)), 404, 'Video unavailable.');
    const source = { full: v.full, bytes: (await stat(v.full)).size, subs: [], label: v.label, extra: !v.optimized };
    source.info = await probe(source, signal);
    requireValue(source.info, 422, 'Could not read this video.');
    return source;
  }

  function tracksFor(f, source, prefs, input, download) {
    const info = source.info?.info;
    const audio = info?.audio ?? [];
    const def = audio.find((a) => a.default) ?? audio[0];
    const trackScope = f.type === 'movie' ? 'movies' : f.key;
    const pref = source.extra ? undefined : prefs.languages?.[trackScope];
    const external = [...source.subs, ...(source === f ? subtitles.tracks(f) : [])];
    const embedded = info?.subs ?? [];
    const subs = [...embedded, ...external.map((s, i) => ({ ...s, id: embedded.length + i + 1 }))];
    const languagesMatch = (a, b) => a && b && normalizeLang(a) === normalizeLang(b);
    const chosenAudio =
      input.aid > 0
        ? audio.find((a) => a.id === input.aid)
        : (!download && audio.find((a) => languagesMatch(a.lang, pref?.audio))) || def;
    requireValue(!(input.aid > 0) || chosenAudio, 404, 'Audio track unavailable.');
    const requested = input.subtitleId ? subs.find((s) => s.download === input.subtitleId) : null;
    requireValue(!input.subtitleId || requested, 404, 'Subtitle unavailable.');
    const chosenSub = download
      ? subs.find((s) => s.forced)
      : input.sid != null
        ? subs.find((s) => s.id === input.sid)
        : (requested ??
          (pref?.sub === 'off' && trackScope !== 'movies'
            ? null
            : (subs.find((s) => languagesMatch(s.lang, pref?.sub)) ?? subs.find((s) => s.forced || s.default))));
    requireValue(!(input.sid > 0) || chosenSub, 404, 'Subtitle unavailable.');
    if (input.subStyle) checked(() => checkChanges({ subStyle: input.subStyle }, false));
    const style = input.subStyle ?? prefs.subStyle ?? { size: 'medium', background: 'none' };
    return { audio, subs, def, chosenAudio, chosenSub, style, trackScope: source.extra ? undefined : trackScope };
  }

  function replacement(user, p, kind, body) {
    if (kind === 'play' && body.prevToken && streams.get(body.prevToken)?.user === user) stop(body.prevToken);
    for (const [key, s] of streams) {
      if (s.user !== user || s.p !== p || s.kind !== kind) continue;
      if (kind === 'download' && s.held) continue;
      stop(key);
    }
  }

  async function prepare(ctx, kind) {
    const { user, p, body, query, library, authorize } = ctx;
    const download = kind !== 'play';
    const input = kind === 'qualities' ? query : body;
    const lib = library();
    const f = lib.file(Number(input.id), input.type);
    const t = lib.title(f.key);
    store.assertGeneration(input.generation);
    const operation = typeof body.operation === 'string' && body.operation.length <= 100 ? body.operation : null;
    const key = user.session + ':' + kind + ':' + p.id;
    const request = { user, p, operation };
    const cancelledKey = key + ':' + operation;
    if (operation) requireValue(!cancelled.has(cancelledKey), 409, 'Request cancelled.');
    const blocked = activity.blocked(p);
    requireValue(!blocked, 403, blocked);
    if (kind === 'download') requireValue(!p.daily_limit && !p.bedtime, 403, 'This profile has viewing limits.');
    if (kind !== 'qualities') pending.set(key, request);
    const check = () => {
      authorize();
      requireValue(!signal.aborted && (kind === 'qualities' || pending.get(key) === request), 409, 'Playback changed.');
      requireValue(
        index.get(f.id)?.fingerprint === f.fingerprint && index.allowed(index.get(f.id), p),
        404,
        'File unavailable.'
      );
    };
    let token;
    try {
      const source = await sourceFor(f, p, !download && body.alternate);
      check();
      const prefs = state.read(p).choices;
      const { audio, subs, def, chosenAudio, chosenSub, style, trackScope } = tracksFor(
        f,
        source,
        prefs,
        input,
        download
      );
      const row = rowFor(source);
      const formats = parseFormats(input.formats);
      const rate = download
        ? 1
        : body.serverSpeed === 'profile'
          ? (prefs.speed ?? 1)
          : playbackSpeeds.includes(body.serverSpeed)
            ? body.serverSpeed
            : 1;
      const force = rate !== 1 || !!input.forceConversion;
      const choices = qualityChoices(row, force || !!chosenSub || chosenAudio !== def, formats);
      // Existing direct-only configurations may lack ffprobe. Preserve the original
      // MP4/WebM attempt with the client's normal conversion retry on decoder error.
      const fallback = !row.media_info && !force && !chosenSub && /\.(mp4|m4v|webm)$/i.test(source.full);
      if (fallback) {
        choices.asIs = true;
        choices.default = { res: 'original', level: 'high' };
      }
      const qualities = qualityOptions(row, choices);
      if (kind === 'qualities') return { options: qualities, default: choices.default };
      const quality = resolveQuality(body.quality ?? (download ? prefs.downloadQuality : prefs.playQuality), choices);
      const aid = chosenAudio?.id ?? null,
        sid = chosenSub?.id ?? 0;
      const plan =
        fallback && quality.res === 'original'
          ? { format: 'direct' }
          : download
            ? planDownload(row, quality, formats, { sid: sid || null, path: chosenSub?.file ?? null, style: [] })
                .options
            : planStream(row, 'browser', { quality, formats, forceConvert: force, aid, defaultAid: def?.id, sid });
      if (body.noBFrames === true) plan.no_b_frames = true;
      const direct = plan.format === 'direct';
      const duration = source.info?.duration || f.duration;
      const raw = body.start ?? (source.extra ? 0 : target(f).resume);
      const start = download
        ? 0
        : Math.max(0, Math.min(Number.isFinite(raw) ? raw : 0, duration || Number.MAX_SAFE_INTEGER));
      const next = source.extra ? null : nextFor(t, f);
      requireValue(direct || formats.includes('mp4:h264:aac'), 409, 'This device does not support converted playback.');
      imports.touch(f);
      replacement(user, p, kind, body);
      requireValue(streams.size < 32, 429, 'Too many streams are active.');
      requireValue(direct || slots() < 3, 429, 'All conversion slots are busy.');
      token = random();
      const now = Date.now();
      const s = {
        token,
        user,
        p,
        kind,
        f,
        source,
        operation,
        duration,
        next,
        offset: direct ? 0 : start,
        extra: source.extra,
        meta: watchDetails(f, t),
        lastProgress: now,
        expires: now + hour,
      };
      streams.set(token, s);
      const checkStream = () => {
        check();
        requireValue(streams.get(token) === s, 409, 'Playback changed.');
      };
      if (!direct) {
        s.conversion = { plan, audio: chosenAudio, sub: chosenSub, style, speed: rate, start };
        s.encoder = { source };
        await encode(s.encoder, work, s.conversion, checkStream);
      }
      checkStream();
      s.lastProgress = Date.now();
      const media = {
        token,
        mediaVersion: mediaVersion(f),
        title: source.extra ? source.label : t.item.title,
        subtitle: f.type === 'episode' && !source.extra ? f.label : null,
        duration,
        quality,
        chapters: source.info?.info?.chapters ?? [],
        segments: source.info?.segments ?? [],
        stinger: t.item.stinger ?? null,
      };
      if (download)
        return {
          ...media,
          url: '/stream/' + token + '/file',
          mode: direct ? 'file' : 'convert',
          itemKey: f.key,
          sourceVersion: sourceVersion(f),
          videoFormat: direct ? formatOf(f, row) : 'mp4:h264:aac',
          mime: direct ? mimeFor(f) : 'video/mp4',
          estimate: direct ? f.bytes : duration > 0 ? estimateBytes(plan.bitrate ?? 0, duration) : null,
        };
      const reason =
        rate !== 1
          ? 'Playback speed'
          : chosenSub
            ? 'Rendered subtitles'
            : def !== chosenAudio
              ? 'Alternate audio'
              : plan.tone_map
                ? 'HDR conversion'
                : force
                  ? 'Device requested conversion'
                  : !choices.asIs
                    ? 'Unsupported source format'
                    : 'Selected quality';
      const audioTracks = languages(audio, chosenAudio),
        subTracks = languages(subs, chosenSub);
      return {
        ...media,
        previews: !s.extra && duration > 0,
        ...(!s.extra && subtitles.available(p, f) && { subtitleLanguages: SUBTITLE_LANGUAGES, subtitleLanguage: 'en' }),
        container: direct ? formatOf(source, row)?.split(':')[0] : undefined,
        trackScope,
        skipIntro: prefs.skipIntro ?? false,
        speed: prefs.speed,
        renderedSpeed: body.serverSpeed != null ? rate : undefined,
        askAfter: options.askAfter ?? 3,
        url: '/stream/' + token + '/' + (direct ? 'file' : 'index.m3u8'),
        mode: direct ? 'direct' : 'hls',
        start,
        offset: direct ? 0 : start,
        growing: !direct,
        aid,
        sid,
        audioTracks,
        subTracks,
        subStyle: style,
        qualities,
        next,
        keepEpisodes: !!(f.type === 'episode' && f.expires && imports.enabled && imports.allowed(p, 'tv')),
        details: {
          ...playbackDetails(row, direct ? 'Direct play' : 'Converted · HLS', direct ? '' : reason),
          'Selected audio': audioTracks.find((a) => a.selected)?.label ?? 'Default',
          'Selected subtitles': subTracks.find((a) => a.selected)?.label ?? 'Off',
        },
      };
    } catch (e) {
      if (token) stop(token);
      throw e;
    } finally {
      if (pending.get(key) === request) pending.delete(key);
    }
  }

  // Older clients seek within a session. A fresh path prevents stale HLS
  // segments from the previous position being reused by a device cache.
  async function seek(s, time) {
    if (!s.encoder) return { url: '/stream/' + s.token + '/file', offset: 0 };
    auth.rateLimit(s.user, 'seek', 45, 60000);
    requireValue(Number.isFinite(time));
    const start = Math.max(0, Math.min(time, s.duration > 0 ? s.duration - 0.25 : time));
    requireValue(await currentFile(s.source.full, s.source.fingerprint), 404);
    requireValue(available(s), 409, 'Playback changed.');
    requireValue(slots(s) < 3, 429, 'All conversion slots are busy.');
    stopEncoder(s.encoder);
    const encoder = (s.encoder = { source: s.source });
    s.revision = random();
    const check = () => requireValue(available(s) && s.encoder === encoder, 409, 'Playback changed.');
    try {
      await encode(encoder, work, { ...s.conversion, start }, check);
      check();
      s.offset = start;
      return { url: '/stream/' + s.token + '/' + s.revision + '/index.m3u8', offset: start };
    } catch (e) {
      if (s.encoder === encoder) stop(s.token);
      throw e;
    }
  }

  function sessionAction(path, { user, body, query }) {
    if (path === '/stop') {
      if (streams.get(body.token)?.user === user) stop(body.token);
      return { ok: true };
    }
    if (path.endsWith('/cancel')) {
      const kind = path === '/play/cancel' ? 'play' : 'download';
      const op = body.operation;
      requireValue(typeof op === 'string' && op.length <= 100);
      for (const [key, job] of pending)
        if (job.user === user && job.operation === op && key.startsWith(user.session + ':' + kind + ':'))
          pending.delete(key);
      for (const [token, s] of streams) if (s.user === user && s.kind === kind && s.operation === op) stop(token);
      for (const p of auth.profiles.keys())
        cancelled.set(user.session + ':' + kind + ':' + p + ':' + op, Date.now() + 60000);
      return { ok: true };
    }
    const s = owned(user, query.token ?? body.token, null, path === '/seek' ? 'play' : 'download');
    if (path === '/seek') return seek(s, body.time);
    const status = s.encoder?.status ?? 'ready';
    if (path === '/download/hold') {
      if (
        !s.encoder?.dir ||
        status === 'failed' ||
        [...streams.values()].filter((v) => v.user === user && v.held).length >= 3
      )
        return { ok: false };
      s.held = true;
      return { ok: true };
    }
    s.expires = Date.now() + 1800000;
    return {
      state: status,
      progress: status === 'ready' ? 1 : Math.min(0.99, (s.encoder.encoded || 0) / (s.duration || 1)),
      error: status === 'failed' ? 'Conversion failed. Check FFmpeg and free disk space on the server.' : null,
    };
  }
  function offline(ctx, disconnected = false) {
    const { body, p, user, library } = ctx;
    store.assertGeneration(body.generation);
    const blocked = activity.blocked(p);
    requireValue(!blocked && !p.daily_limit && !p.bedtime, 403, blocked || 'Viewing limits are active.');
    const lib = library();
    const f = lib.file(body.id, body.type);
    requireValue(
      body.mediaVersion === mediaVersion(f) && (!body.sourceVersion || body.sourceVersion === sourceVersion(f)),
      409,
      'The saved copy no longer matches this file.'
    );
    const s = {
      token: random(),
      user,
      p,
      kind: 'offline',
      f,
      lastProgress: Date.now(),
      meta: watchDetails(f, lib.title(f.key)),
      disconnected,
      expires: Date.now() + hour,
    };
    if (disconnected) return s;
    replacement(user, p, 'offline', body);
    streams.set(s.token, s);
    return s;
  }
  async function route(path, ctx) {
    const { user, p, body, authorize } = ctx;
    if (['/play', '/download', '/qualities'].includes(path)) return prepare(ctx, path.slice(1));
    if (path === '/offline/start') return { token: offline(ctx).token };
    if (path === '/progress') {
      store.assertGeneration(body.generation);
      const disconnected = body.at != null && !body.token;
      const renew = !disconnected && body.offline === true && !streams.has(body.token);
      const s =
        renew || disconnected
          ? offline(ctx, disconnected)
          : owned(user, body.token, p, body.offline ? 'offline' : 'play');
      requireValue(s.f.id === body.id && s.f.type === body.type, 403, 'Playback changed.');
      if (renew) s.watched = Math.max(0, (Number(body.totalWatched) || 0) - (Number(body.watched) || 0));
      activity.record(p, s, body);
      const blocked = activity.blocked(p);
      if (blocked) revoke({ profile: p.id });
      return { ok: true, blocked, ...(renew && { token: s.token }) };
    }
    const s = owned(user, body.token, p, 'play');
    if (path === '/play/preview') return preview(s, body);
    if (path === '/play/subtitles' || path === '/play/subtitles/select') {
      return subtitles.route(path, ctx, s, () => {
        authorize();
        owned(user, body.token, p, 'play');
      });
    }
    if (path === '/play/keep') {
      imports.authorize(p, 'tv');
      requireValue(s.f.type === 'episode' && s.f.importKey, 403);
      for (const f of ctx.library().title(s.f.key).files) if (f.type === 'episode' && f.expires) imports.touch(f, true);
      return { ok: true };
    }
    if (path === '/play/next') {
      requireValue(s.f.type === 'episode' && !s.extra, 403, 'Playback changed.');
      if (s.next) return { ready: { id: s.next.id, label: s.next.label } };
      auth.rateLimit(user, 'next-episode', 10, 60000);
      const check = () => {
        authorize();
        owned(user, s.token, p, 'play');
        return p;
      };
      const answer = await ctx.catalog.next({ ...ctx, authorize: check }, s);
      check();
      if (answer.ready) s.next = { type: 'episode', ...answer.ready, resume: -1 };
      return answer;
    }
    requireValue(false, 404, 'Unknown playback action.');
  }
  return { route, sessionAction, resource, revoke, sweep, close, companions };
}
