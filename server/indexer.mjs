import { parseVideoFile, toRawFile, cleanTitle } from '../src/services/parser.ts';
import { SaxesParser } from 'saxes';
import { readdir, realpath, stat, readFile } from 'node:fs/promises';
import { basename, extname, join, relative, sep } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { techFromInfo } from '../src/lib/mediaTech.ts';
import { segmentsFromChapters } from '../src/services/mediainfo.ts';
import { allowedForMaturity } from '../src/store/selectors.ts';
import { digest, unique } from './state.mjs';

export const runFile = promisify(execFile);
export const fingerprint = (stat) => [stat.size, stat.mtimeMs, stat.ctimeMs].join(':');
export async function currentFile(path, expected) {
  const full = await realpath(path).catch(() => null);
  if (!full || full !== path) return false;
  const info = await stat(path).catch(() => null);
  return !!info?.isFile() && (!expected || fingerprint(info) === expected);
}
export async function localText(path, max = 1024 * 1024) {
  if (!path || !(await currentFile(path))) return;
  if ((await stat(path)).size > max) return;
  return readFile(path, 'utf8');
}
const image = /\.(jpe?g|png|webp)$/i;
const bonus = /^(extras|featurettes|deleted scenes|bonus|trailers|shorts|behind the scenes|interviews)$/i;
const video = /\.(mp4|m4v|mkv|avi|mov|webm|ts|mpg|mpeg|m2ts|wmv|flv|ogv)$/i;
const music = /\.(mp3|flac|aac|m4a|m4b|alac|wav|ogg|opus|aiff?|wma|oga)$/i;
const subtitle = /\.(srt|ass|ssa|vtt|sub)$/i;

export function nfoFields(xml) {
  if (!xml || /<!DOCTYPE/i.test(xml)) return {};
  const parser = new SaxesParser();
  const stack = [];
  const tags = new Map();
  const actors = [];
  const ratings = {};
  let current = null;
  parser.on('opentag', (node) => {
    const tag = node.name.toLowerCase();
    stack.push({ tag, attrs: node.attributes, text: '' });
    if (stack.length === 1 && !['movie', 'tvshow', 'episodedetails'].includes(tag)) throw Error('Unsupported metadata');
    if (stack.length === 2 && tag === 'actor') current = {};
  });
  function append(t) {
    if (stack.length) stack.at(-1).text += t;
  }
  parser.on('text', append);
  parser.on('cdata', append);
  parser.on('closetag', () => {
    const node = stack.pop();
    const v = node.text.trim();
    if (stack.length === 2 && current && ['name', 'role'].includes(node.tag)) current[node.tag] = v.slice(0, 200);
    if (stack.length === 3 && stack[1].tag === 'ratings' && stack[2].tag === 'rating' && node.tag === 'value' && v) {
      const name = stack[2].attrs.name?.toLowerCase();
      const value = Number(v),
        scale = Number(stack[2].attrs.max ?? 10);
      if (value >= 0 && value <= scale && scale > 0) {
        if (name === 'imdb') ratings.imdbRating = Math.round((100 * value) / scale) / 10;
        if (name === 'tomatometerallcritics' || name === 'rottentomatoes')
          ratings.rtScore = Math.round((100 * value) / scale);
        if (name === 'metacritic') ratings.metacritic = Math.round((100 * value) / scale);
      }
    }
    if (stack.length !== 1) return;
    if (node.tag === 'actor') {
      if (current?.name && actors.length < 100) actors.push(current);
      current = null;
    }
    if (!v) return;
    const key =
      node.tag === 'uniqueid' && ['tmdb', 'imdb'].includes(node.attrs.type) ? node.attrs.type + 'id' : node.tag;
    const values = tags.get(key) ?? [];
    if (values.length < 100) values.push(v.slice(0, key === 'plot' ? 12000 : 300));
    tags.set(key, values);
  });
  try {
    parser.write(xml).close();
  } catch {
    return {};
  }
  const one = (k) => tags.get(k)?.[0];
  const year = Number(one('year'));
  const tmdbId = Number(one('tmdbid'));
  const cert = one('mpaa')?.replace(/^(rated |us:)/i, '');
  return Object.fromEntries(
    Object.entries({
      ...ratings,
      title: one('title'),
      sortTitle: one('sorttitle'),
      edition: one('edition'),
      overview: one('plot'),
      tagline: one('tagline'),
      genres: tags.get('genre'),
      tags: tags.get('tag'),
      year: Number.isInteger(year) && year >= 1800 && year < 3000 ? year : null,
      certification: cert,
      tmdbId: Number.isSafeInteger(tmdbId) && tmdbId > 0 && tmdbId < 2147483648 ? tmdbId : null,
      people: actors.length ? actors : null,
      crew: tags.get('director')?.map((name) => ({ name, role: 'Director' })),
      studios: tags.get('studio'),
      imdbId: /^tt\d+$/.test(one('imdbid')) ? one('imdbid') : null,
    }).filter(([, v]) => v != null)
  );
}

export async function probe(f, signal) {
  if (!(await currentFile(f.full, f.fingerprint)) || signal.aborted) return;
  const fields = [
    'format=duration,bit_rate',
    'stream=codec_type,codec_name,width,height,avg_frame_rate,color_transfer,channels,profile,sample_rate,bits_per_raw_sample,bit_rate',
    'stream_disposition=attached_pic,default,forced,hearing_impaired',
    'stream_tags=language,title',
    'stream_side_data=dv_profile',
    'chapter=start_time',
    'chapter_tags=title',
    ...(f.type === 'track'
      ? ['format_tags=title,artist,album_artist,album,track,disc,genre,date,year,lyrics,syncedlyrics']
      : []),
  ].join(':');
  const { stdout } = await runFile(
    'ffprobe',
    [
      '-v',
      'error',
      '-protocol_whitelist',
      'file',
      ...(f.importing ? ['-format_whitelist', 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,mp3,flac,ogg'] : []),
      '-show_entries',
      fields,
      '-of',
      'json',
      f.full,
    ],
    { timeout: 12000, signal }
  );
  const { streams = [], format, chapters = [] } = JSON.parse(stdout);
  const duration = Number(format?.duration) || 0;
  const audio = streams.filter((s) => s.codec_type === 'audio');
  if (f.type === 'track') {
    const a = audio[0];
    if (!a) return;
    const tags = Object.fromEntries(
      Object.entries(format?.tags ?? {}).map(([k, v]) => [
        k.toLowerCase(),
        String(v).slice(0, /lyrics/i.test(k) ? 128000 : 500),
      ])
    );
    return {
      duration,
      codec: a.codec_name,
      rate: Number(a.sample_rate),
      depth: Number(a.bits_per_raw_sample),
      bitrate: Number(a.bit_rate ?? format?.bit_rate),
      tags,
      cover: streams.some((s) => s.disposition?.attached_pic),
    };
  }
  const main = streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic);
  if (!main) return;
  const track = (s, i) => ({
    id: i + 1,
    default: !!s.disposition?.default,
    forced: !!s.disposition?.forced,
    note: !!s.disposition?.hearing_impaired,
    title: s.tags?.title?.slice(0, 200) ?? null,
    codec: s.codec_name,
    lang: s.tags?.language ?? null,
    profile: s.profile,
    channels: s.channels,
  });
  const info = {
    duration,
    width: main.width,
    height: main.height,
    video_codec: main.codec_name,
    video_profile: main.profile,
    gamma: { smpte2084: 'pq', 'arib-std-b67': 'hlg' }[main.color_transfer],
    dv_profile: main.side_data_list?.find((s) => s.dv_profile != null)?.dv_profile,
    audio: audio.map(track),
    subs: streams.filter((s) => s.codec_type === 'subtitle').map(track),
    chapters: chapters.slice(0, 2000).map((ch, i) => ({
      time: Number(ch.start_time) || 0,
      title: String(ch.tags?.title || 'Chapter ' + (i + 1)).slice(0, 300),
    })),
  };
  const tech = techFromInfo(info, {});
  return {
    duration,
    fps: main.avg_frame_rate,
    info,
    tech,
    segments: segmentsFromChapters(info),
    width: main.width,
    resolution: tech.resolution,
    video: tech.video_codec,
    hdr: tech.hdr_format,
    sound: unique([...(tech.audio_codec?.split(', ') ?? []), ...audio.map((s) => s.codec_name?.toUpperCase())]),
    audio: unique(info.audio.map((s) => s.lang)),
    subtitles: unique(info.subs.filter((s) => !s.forced).map((s) => s.lang || 'und')),
  };
}

export function createIndex(store, root, signal, metadata, intros) {
  const { db } = store;
  // Never apply a historical grouping rule to newly added titles.
  const legacyMax =
    store.read('oldFileIds') ??
    store.put('oldFileIds', 0, '', db.prepare('SELECT COALESCE(MAX(id),0) AS last FROM files').get().last);
  const insert = db.prepare('INSERT OR IGNORE INTO files(path) VALUES(?)');
  const getId = db.prepare('SELECT id FROM files WHERE path=?');
  function fileId(key) {
    const row = getId.get(key);
    if (row) return row.id;
    insert.run(key);
    return getId.get(key).id;
  }
  const readInfo = db.prepare('SELECT value FROM media_info WHERE id=? AND fingerprint=?');
  const saveInfo = db.prepare('INSERT OR REPLACE INTO media_info VALUES(?,?,?)');
  const dropInfo = db.prepare('DELETE FROM media_info WHERE id=?');
  let unavailable = false;
  let task;
  const index = {
    files: new Map(),
    extras: new Map(),
    images: new Map(),
    fileId,
    scan,
    get scanning() {
      return !!task;
    },
    loadInfo,
    get(id) {
      return index.files.get(id);
    },
    allowed(f, p) {
      if (!f || (p.folders && !p.folders.some((name) => f.relative.startsWith(name + sep)))) return false;
      if (f.type === 'track') return true;
      return allowedForMaturity({ certification: f.local.certification ?? metadata.get(f)?.certification }, p.maturity);
    },
  };
  function loadInfo(f) {
    if (f.info || unavailable || signal.aborted) return f.info;
    return (f.pending ??= probe(f, signal)
      .then((info) => {
        if (!info || signal.aborted || index.files.get(f.id) !== f) return info;
        saveInfo.run(f.id, 'v2:' + f.fingerprint, JSON.stringify(info));
        return (f.info = info);
      })
      .catch((e) => {
        if (e.code === 'ENOENT' && e.syscall === 'spawn ffprobe') unavailable = true;
      })
      .finally(() => {
        f.pending = undefined;
      }));
  }
  async function analyze(files) {
    for (const f of files.values()) {
      if (unavailable || signal.aborted || index.files !== files) return;
      if (!f.info) await loadInfo(f);
    }
  }
  function scan() {
    return (task ??= refresh().finally(() => {
      task = null;
    }));
  }
  async function refresh() {
    const files = new Map(),
      extras = new Map(),
      legacyKeys = new Map(),
      images = new Map();
    const artKey = store.read('key');
    function artwork(path) {
      if (!path || !image.test(path)) return;
      const name = digest(artKey + path) + extname(path).toLowerCase();
      images.set(name, path);
      return '/art/' + name;
    }
    const parsed = new Map();
    async function parse(path) {
      if (!path) return {};
      if (!parsed.has(path)) parsed.set(path, nfoFields(await localText(path).catch(() => null)));
      return parsed.get(path);
    }
    async function walk(path, parent) {
      if (signal.aborted) return;
      const listing = (await readdir(path, { withFileTypes: true })).filter(
        (e) => !e.name.startsWith('.') && !e.isSymbolicLink()
      );
      const names = new Map(listing.filter((e) => e.isFile()).map((e) => [e.name.toLowerCase(), join(path, e.name)]));
      const find = (...keys) => keys.map((k) => names.get(k.toLowerCase())).find(Boolean);
      const art = (...keys) =>
        artwork(find(...keys.flatMap((k) => ['.jpg', '.jpeg', '.png', '.webp'].map((ext) => k + ext))));
      const show = await parse(find('tvshow.nfo'));
      const poster = art('poster', 'folder');
      const backdrop = art('fanart', 'backdrop');
      const logo = art('clearlogo', 'logo');
      const series = {
        ...parent,
        ...show,
        ...(poster && { poster }),
        ...(backdrop && { backdrop }),
        ...(logo && { logo }),
      };
      for (const e of listing) {
        if (signal.aborted) return;
        const full = join(path, e.name);
        if (e.isDirectory()) {
          if (bonus.test(e.name)) {
            const clips = extras.get(path) ?? [];
            for (const extra of await readdir(full, { withFileTypes: true })) {
              if (extra.isFile() && video.test(extra.name) && !extra.name.startsWith('.')) {
                const file = join(full, extra.name);
                clips.push({
                  full: file,
                  id: digest(file),
                  label: basename(file, extname(file)).replace(/[._]/g, ' '),
                  optimized: false,
                });
              }
            }
            extras.set(path, clips);
          } else await walk(full, /^(?:season[ ._-]*\d+|s\d+|specials)$/i.test(e.name) ? series : undefined);
          continue;
        }
        if (!e.isFile() || !(video.test(e.name) || music.test(e.name))) continue;
        const info = await stat(full).catch(() => null);
        if (!info?.size) continue;
        const rel = relative(root, full);
        const id = fileId(rel);
        const stamp = fingerprint(info);
        const cached = readInfo.get(id, 'v2:' + stamp);
        const stem = basename(full, extname(full));
        const entry = {
          id,
          full,
          relative: rel,
          fingerprint: stamp,
          info: cached && JSON.parse(cached.value),
          bytes: info.size,
          added: info.mtime.toISOString(),
        };
        if (music.test(e.name)) {
          files.set(id, {
            ...entry,
            type: 'track',
            cover: art(stem, 'cover', 'folder', 'front', 'album'),
            lyrics: find(stem + '.lrc', stem + '.txt'),
          });
          continue;
        }
        // Use the desktop parser for season folders, 1x02, specials, daily
        // shows and multi-episode files. File IDs still follow the same relative path.
        let parsed = index.get(id)?.parsed;
        if (!parsed) {
          try {
            parsed = parseVideoFile(toRawFile(rel, info.mtimeMs));
          } catch {
            parsed = { kind: 'movie', title: cleanTitle(stem) || stem, year: null };
          }
        }
        const legacy = /^(.*?)[ ._-]*s(\d{1,3})e(\d{1,4})(.*)$/i.exec(stem);
        const ep =
          parsed.kind === 'tv'
            ? parsed
            : legacy
              ? {
                  showTitle: cleanTitle(legacy[1] || basename(path)),
                  season: Number(legacy[2]),
                  episodes: [Number(legacy[3])],
                }
              : null;
        const title = ep ? ep.showTitle || series.title || stem : parsed.title || stem;
        const year = parsed.year;
        const group = ep
          ? 'tv:' + (rel.includes(sep) ? rel.split(sep)[0] : '') + ':' + title.toLowerCase() + (year ? ':' + year : '')
          : 'movie:' + id;
        const groupId = fileId('/' + group);
        const key = ep ? 'tv-' + groupId : 'movie-' + id;
        if (ep && id <= legacyMax) {
          // Older standalone libraries only recognized SxxExx. Resolve their
          // saved show keys and previously misclassified movies without
          // rewriting collections when a media share is partly offline.
          if (legacy) {
            const before = legacy[1] || basename(path);
            const date = before.match(/(?:^|[ (._])((?:19|20)\d\d)\b/);
            const oldTitle = before.slice(0, date?.index).replace(/[._]/g, ' ').trim() || stem;
            const oldGroup = 'tv:' + rel.split(sep)[0].replace(e.name, '') + ':' + oldTitle.toLowerCase();
            if (oldGroup !== group) {
              const prior = getId.get('/' + oldGroup);
              if (prior && prior.id <= legacyMax) {
                const oldKey = 'tv-' + prior.id;
                if (!legacyKeys.has(oldKey)) legacyKeys.set(oldKey, new Set());
                legacyKeys.get(oldKey).add(key);
              }
            }
          } else if (getId.get('/movie:' + id)?.id <= legacyMax) {
            legacyKeys.set('movie-' + id, new Set(['episode-' + id]));
          }
        }
        const nfo = await parse(find(stem + '.nfo', ...(ep ? [] : ['movie.nfo'])));
        // In flat shares the series can have its own artwork alongside loose
        // episodes. Never use a single episode still as the entire show's poster.
        const prefix = ep ? title : stem;
        const local = { ...(ep ? series : nfo) };
        const images = {
          poster: art(prefix + '-poster', ...(ep ? [] : [stem])) ?? (ep ? series.poster : poster),
          backdrop: art(prefix + '-fanart', prefix + '-backdrop') ?? (ep ? series.backdrop : backdrop),
          logo: art(prefix + '-clearlogo', prefix + '-logo') ?? (ep ? series.logo : logo),
        };
        for (const [field, url] of Object.entries(images)) if (url) local[field] = url;
        const still = ep && art(stem + '-thumb', stem + '-still', stem);
        const subs = [];
        for (const [filename, file] of names) {
          if (filename.startsWith(stem.toLowerCase() + '.') && subtitle.test(filename)) {
            const parts = filename
              .slice(stem.length + 1)
              .split('.')
              .slice(0, -1);
            subs.push({
              file,
              lang: parts.find((s) => /^[a-z]{2,3}(-[a-z]{2})?$/.test(s) && s !== 'sdh') ?? 'und',
              forced: parts.includes('forced'),
              codec: extname(file).slice(1),
            });
          }
        }
        const suffix = stem.match(/(?:s\d{1,3}[ ._-]?e\d{1,4}|\d{1,2}x\d{2,3})[ ._-]+(.+)$/i)?.[1];
        const episodeName = ep && (nfo.title || (suffix && ep.episodes.length === 1 ? cleanTitle(suffix) : ''));
        files.set(id, {
          ...entry,
          parsed,
          key,
          title,
          year,
          type: ep ? 'episode' : 'movie',
          season: ep?.season ?? null,
          episode: ep?.episodes[0] ?? null,
          combined: ep?.episodes.length > 1 ? ep.episodes : undefined,
          airDate: ep?.airDate,
          episodeName,
          episodeData: ep ? { ...nfo, ...(still && { still }) } : null,
          label: ep
            ? title + ' · S' + ep.season + ' E' + ep.episodes[0] + (episodeName ? ' · ' + episodeName : '')
            : title,
          local,
          subs,
        });
      }
    }
    await walk(root);
    if (signal.aborted) return;
    index.supplement?.(files);
    Object.assign(index, { files, images, extras, legacyKeys });
    unavailable = false;
    for (const { id } of db.prepare('SELECT id FROM media_info').all()) if (!files.has(id)) dropInfo.run(id);
    intros.reset(files);
    void analyze(files)
      .then(() => {
        if (index.files === files) return intros.analyze(files);
      })
      .catch((e) => {
        if (e.name !== 'AbortError' && !signal.aborted)
          console.warn('Background media analysis stopped. Check the server audio worker.');
      });
    metadata.scan(files);
  }
  return index;
}
