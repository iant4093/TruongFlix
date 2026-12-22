import { open, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { currentFile } from './indexer.mjs';
import { canDownload } from '../src/lib/downloadAccess.ts';
import { SUBTITLE_LANGUAGES, subtitleMatches } from '../src/lib/subtitleLanguages.ts';
import { random, requireValue, validId } from './state.mjs';

const api = 'https://api.opensubtitles.com/api/v1';
const providerHost = (url) =>
  url.protocol === 'https:' &&
  !url.port &&
  !url.username &&
  !url.password &&
  /(^|\.)opensubtitles\.(com|org)$/.test(url.hostname);

async function releaseId(f) {
  if (f.bytes < 131072 || !(await currentFile(f.full, f.fingerprint))) return;
  const handle = await open(f.full, 'r');
  try {
    let sum = BigInt(f.bytes);
    for (const offset of [0, f.bytes - 65536]) {
      const { bytesRead, buffer } = await handle.read(Buffer.alloc(65536), 0, 65536, offset);
      if (bytesRead !== 65536) return;
      for (let i = 0; i < 65536; i += 8) sum += buffer.readBigUInt64LE(i);
    }
    return BigInt.asUintN(64, sum).toString(16).padStart(16, '0');
  } finally {
    await handle.close();
  }
}

export function createSubtitles(
  store,
  storage,
  { subtitleKey, subtitleUser, subtitlePassword, fetcher = fetch },
  signal
) {
  let login;
  function available(p, f) {
    return !!subtitleKey && canDownload(p, f.type === 'movie' ? 'movie' : 'tv');
  }
  const folder = join(storage, 'subtitles');
  const saved = (f) => (store.read('subtitles', 0, f.id) ?? []).filter((s) => s.fingerprint === f.fingerprint);
  const tracks = (f) =>
    saved(f).map((s) => ({
      file: join(folder, s.name),
      lang: s.language,
      download: s.id,
      codec: 'srt',
      title: s.release,
    }));
  async function request(url, body, token) {
    const response = await fetcher(url, {
      method: body ? 'POST' : 'GET',
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]),
      headers: {
        'User-Agent': 'TruongFlix v3.0.0',
        'Api-Key': subtitleKey,
        Accept: 'application/json',
        ...(body && { 'Content-Type': 'application/json' }),
        ...(token && { Authorization: 'Bearer ' + token }),
      },
      body: body && JSON.stringify(body),
    });
    if (response.status === 401) login = null;
    requireValue(response.ok, 503, 'OpenSubtitles is unavailable. Check the server credentials or download allowance.');
    return response.json();
  }
  async function download(hit) {
    if (subtitleUser && subtitlePassword && (!login || login.until < Date.now())) {
      const result = await request(api + '/login', { username: subtitleUser, password: subtitlePassword });
      const base = result.base_url
        ? new URL('https://' + result.base_url.replace(/^https:\/\//, '')).origin + '/api/v1'
        : api;
      requireValue(result.token && providerHost(new URL(base)), 503, 'Could not sign in to OpenSubtitles.');
      login = { base, token: result.token, until: Date.now() + 3600000 };
    }
    const source = await request(
      (login?.base ?? api) + '/download',
      { file_id: hit.fileId, sub_format: 'srt' },
      login?.token
    );
    const url = new URL(source.link);
    requireValue(providerHost(url), 503, 'Unexpected subtitle host.');
    const response = await fetcher(url, {
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]),
    });
    requireValue(response.ok && response.body, 503, 'Subtitle file unavailable.');
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      requireValue(size < 8 * 1024 * 1024, 413);
      chunks.push(chunk);
    }
    const bytes = Buffer.concat(chunks);
    requireValue(bytes.includes('-->') && !bytes.includes(0), 503, 'Could not read this subtitle.');
    return bytes;
  }
  async function route(path, ctx, s, check) {
    const { p, body } = ctx;
    const f = s.f;
    requireValue(!s.extra && available(p, f), 403);
    if (path === '/play/subtitles') {
      const lang = SUBTITLE_LANGUAGES.find((l) => l.code === body.language);
      requireValue(lang, 400, 'Choose a language.');
      const params = new URLSearchParams({ languages: lang.code });
      const code = await releaseId(f);
      if (code) params.set('moviehash', code);
      if (s.meta.tmdb_id) params.set(f.type === 'movie' ? 'tmdb_id' : 'parent_tmdb_id', s.meta.tmdb_id);
      else params.set('query', s.meta.series_title || s.meta.title);
      if (f.type === 'episode') {
        params.set('season_number', f.season);
        params.set('episode_number', f.episode);
      }
      const data = await request(api + '/subtitles?' + params);
      const results = subtitleMatches(data, lang.code).filter((r) => validId(r.fileId));
      check();
      s.matches = { results, until: Date.now() + 600000 };
      return { results };
    }
    const hit = s.matches?.results.find((r) => r.fileId === body.fileId);
    requireValue(hit && s.matches.until > Date.now(), 409, 'Search again to select a subtitle.');
    const previous = saved(f).find((v) => v.source === hit.fileId);
    if (previous && (await currentFile(join(folder, previous.name)))) return { subtitleId: previous.id };
    const bytes = await download(hit);
    check();
    const name = random() + '.srt';
    await mkdir(folder, { recursive: true });
    const file = join(folder, name);
    await writeFile(file, bytes, { flag: 'wx' });
    try {
      check();
      const records = store.read('subtitles', 0, f.id) ?? [];
      const id = (store.read('lastSubtitle') ?? 0) + 1;
      store.put('lastSubtitle', 0, '', id);
      const next = [
        { name, id, fingerprint: f.fingerprint, language: hit.language, release: hit.release, source: hit.fileId },
        ...records,
      ];
      store.put('subtitles', 0, f.id, next.slice(0, 32));
      for (const old of next.slice(32)) void rm(join(folder, old.name), { force: true }).catch(() => {});
      return { subtitleId: id };
    } catch (e) {
      await rm(file, { force: true });
      throw e;
    }
  }
  return { available, tracks, route };
}
