import { catalogGenres } from '../lib/catalogGenres';
import { cachedLogo, rememberLogo } from './catalogArtwork';
import { useLibraryStore } from '../store/useLibraryStore';
import { canDownload } from '../lib/downloadAccess';
import { localDateKey } from './airdates';
import { ApiError, rateLimit, type Caller } from './remotecontrol';
import { getCatalog, getCatalogLogo, getCatalogDetail, getCatalogSeason, getRecommendations, searchPeople, getPersonTitles } from './tmdb';
import type { Profile } from '../types/media';
import type { BrowseTarget } from '../types/browse';

type RequestState = {
  selection: { kind: 'movie' | 'tv'; tmdbId: number; title: string; season: number; episode: number; quality: string };
  copy?: { resolution: string; bytes: number };
  started?: boolean;
  profile: number; session: string; id: string; abort: AbortController;
  message: string; done: boolean; confirm?: (accept: boolean) => void;
};
const openings = new Map<string, { id: string; profile: number; controller: AbortController }>();
let pending: RequestState | undefined;

function jobView(job: RequestState) {
  return {
    id: job.id, selection: job.selection, copy: job.copy, started: job.started,
    message: job.message, confirm: !!job.confirm, done: job.done,
  };
}

export function revokeCatalogRequest(filter: { session?: string; profile?: number }) {
  for (const [session, job] of openings) {
    if ((filter.session == null || session === filter.session) && (filter.profile == null || job.profile === filter.profile))
      job.controller.abort();
  }
  if (!pending || (filter.session != null && pending.session !== filter.session)
    || (filter.profile != null && pending.profile !== filter.profile)) return;
  pending.abort.abort();
  pending = undefined;
}

function positive(value: unknown) {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n <= 0 || n > 2147483647) throw new ApiError(400, 'Invalid selection');
  return n;
}

export async function serverCatalog(caller: Caller, profileFor: () => Profile, method: string, path: string, input: Record<string, unknown>) {
  if (method !== 'POST' || !['/catalog/stream','/catalog/stream/cancel'].includes(path))
    return catalogAction(caller, profileFor, method, path, input);
  const profile = profileFor();
  const id = input.request;
  if (typeof id !== 'string' || !id || id.length > 80) throw new ApiError(400,'Invalid stream request');
  const current = openings.get(caller.session);
  if (path.endsWith('/cancel')) {
    if (current?.id === id && current.profile === profile.id) current.controller.abort();
    return { ok:true };
  }
  current?.controller.abort();
  const controller = new AbortController();
  const job = {id, profile:profile.id, controller};
  openings.set(caller.session,job);
  try {
    return await catalogAction(caller, () => {
      if (controller.signal.aborted) throw new ApiError(409,'Cancelled');
      return profileFor();
    },method,path,input,controller.signal);
  } finally {
    if (openings.get(caller.session) === job) openings.delete(caller.session);
  }
}

async function catalogAction(caller: Caller, profileFor: () => Profile, method: string, path: string,
  input: Record<string, unknown>, signal?: AbortSignal) {
  const profile = profileFor();
  if (profile.maturity !== 'all') throw new ApiError(403, 'Catalog unavailable for this profile');
  const state = useLibraryStore.getState();
  const session = caller.session;
  if (path === '/catalog/ratings' && (method === 'GET' || method === 'POST')) {
    rateLimit(caller, 'catalog-ratings', 40, 60000);
    const db = await import('./db');
    if (method === 'GET') return db.recommendationFeedback(profile.id);
    const { kind, value } = input;
    const id = positive(input.id);
    if ((kind !== 'movie' && kind !== 'tv') || (value !== null && value !== 'like' && value !== 'love'
      && value !== 'dislike' && value !== 'hide')) throw new ApiError(400, 'Invalid rating');
    const identity = { kind, id, title: '', year: null, poster: null, backdrop: null, voteAverage: 0, overview: '' } as const;
    const item = value ? await getCatalogDetail(identity) : identity;
    const live = profileFor();
    if (live.id !== profile.id || live.maturity !== 'all') throw new ApiError(403, 'Access changed');
    await db.setRecommendationFeedback(profile.id, item, value);
    if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('truongflix:taste', { detail: profile.id }));
    return { ok: true };
  }
  if (path === '/catalog/saved' && (method === 'GET' || method === 'POST')) {
    rateLimit(caller, 'catalog-saved', 40, 60000);
    const db = await import('./db');
    if (method === 'GET') return db.listSavedBrowseTitles(profile.id);
    const { kind, value } = input;
    const id = positive(input.id);
    if ((kind !== 'movie' && kind !== 'tv') || typeof value !== 'boolean') throw new ApiError(400, 'Invalid selection');
    const identity = { kind, id, title: '', year: null, poster: null, backdrop: null, voteAverage: 0, overview: '' } as const;
    const item = value ? await getCatalogDetail(identity) : identity;
    const live = profileFor();
    if (live.id !== profile.id || live.maturity !== 'all') throw new ApiError(403, 'Access changed');
    await db.setSavedBrowseTitle(profile.id, item, value);
    if (state.activeProfile?.id === profile.id && typeof window !== 'undefined') {
      window.dispatchEvent(new Event('truongflix:list'));
      void state.reload().catch(() => state.toast('Could not refresh My List.', 'error'));
    }
    return { ok: true };
  }
  if (path === '/catalog/following' && (method === 'GET' || method === 'POST')) {
    rateLimit(caller, 'following', 60, 60000);
    const { following } = await import('./automation');
    try {
      return await following(profileFor, method === 'POST' ? input.change as import('../lib/following').Action : undefined, true);
    } catch { throw new ApiError(403, 'Could not update Following. Check your permissions and try again.'); }
  }
  if (path === '/catalog/status' && method === 'GET') {
    rateLimit(caller, 'catalog-status', 90, 60000);
    const job = pending?.session === session && pending.profile === profile.id ? pending : null;
    const transfers = state.torrents.filter(t => t.requestedBy === profile.id && t.mode === 'download' && t.tmdbId && t.mediaKind && t.purpose !== 'game')
      .sort((a, b) => Number(a.finished) - Number(b.finished) || b.createdAt.localeCompare(a.createdAt))
      .slice(0, 30).map(t => ({ title: t.displayTitle, percent: Math.floor(t.progressPct), kind: t.mediaKind,
        tmdbId: t.tmdbId, bytes: t.progressBytes, total: t.totalBytes, speed: t.downloadSpeedBps, eta: t.etaSecs,
        status: t.finished ? 'Complete' : t.error ? 'Needs attention' : t.paused ? 'Paused' : 'Downloading' }));
    return { job: job && jobView(job), transfers };
  }
  if (path === '/catalog/decision' && method === 'POST') {
    const job = pending;
    if (!job || job.session !== session || job.profile !== profile.id || job.id !== input.request || job.done) throw new ApiError(409, 'Request expired');
    if (input.accept === false) job.abort.abort();
    else if (input.accept === true && job.confirm) job.confirm(true);
    else throw new ApiError(400, 'Invalid decision');
    job.confirm = undefined;
    return { ok: true };
  }
  if (method === 'GET' && path === '/catalog/people') {
    const query = String(input.q ?? '').trim();
    if (query.length < 2 || query.length > 100) throw new ApiError(400, 'Invalid name');
    rateLimit(caller, 'people', 30, 60000);
    return searchPeople(query);
  }
  if (method === 'GET' && path === '/catalog/credits') {
    const id = positive(input.id);
    rateLimit(caller, 'credits', 20, 60000);
    const titles = await Promise.all((['movie', 'tv'] as const).map(kind => getPersonTitles(kind, { id, name: '' })));
    return titles.flatMap(rows => rows.filter(t => t.title && t.title !== 'Untitled'));
  }
  const kind = input.kind;
  if (kind !== 'movie' && kind !== 'tv') throw new ApiError(400, 'Choose movies or TV');
  if (method === 'POST' && path === '/catalog/trailer') {
    rateLimit(caller, 'catalog-trailer', 18, 60000);
    const id = positive(input.id);
    const { resolveTrailer } = await import('./trailers');
    const { invoke } = await import('@tauri-apps/api/core');
    const source = await resolveTrailer({ kind, tmdbId: id, trailerKey: null }, input.refresh === true, input.progressive === true);
    const media = new URL(source.videoUrl).pathname.split('/')[2];
    if (profileFor().maturity !== 'all') throw new ApiError(403, 'Catalog unavailable');
    const grant = await invoke<string>('web_trailer_grant', { media, session, profile: profile.id });
    return { ...source, videoUrl: '/trailer/' + grant + '/video', audioUrl: source.audioUrl ? '/trailer/' + grant + '/audio' : null };
  }
  if (method === 'GET' && path === '/catalog/logo') {
    const id = positive(input.id);
    const key = kind + ':' + id;
    const cached = cachedLogo(key);
    if (cached && cached.until > Date.now()) return { logo: cached.logo };
    rateLimit(caller, 'catalog-logo', 24, 60000);
    return { logo: rememberLogo(key, await getCatalogLogo(kind, id)) };
  }
  rateLimit(caller, 'catalog', 50, 60000);
  const sourceUrl = state.settings.browse_source_url;
  const allowed = canDownload(profile, kind);
  const enabled = state.settings.remote_downloads;
  if (method === 'GET' && path === '/catalog') {
    const page = positive(input.page ?? 1);
    const query = String(input.q ?? '').trim();
    if (page > 500 || query.length > 120) throw new ApiError(400, 'Invalid search');
    const list = input.list === 'top' || input.list === 'new' || input.list === 'upcoming'
      || input.list === 'popular' || input.list === 'discover' ? input.list : 'trending';
    const genre = input.genre ? String(input.genre) : undefined;
    const language = input.language ? String(input.language) : undefined;
    const year = input.year ? positive(input.year) : undefined;
    const rating = input.rating ? positive(input.rating) : undefined;
    if ((genre && !catalogGenres(kind).includes(genre)) || (language && !/^[a-z]{2}$/.test(language))
      || (year && (year < 1880 || year > 2100)) || (rating && rating > 10)) throw new ApiError(400, 'Invalid filters');
    const result = input.similar && !query ? await getRecommendations(kind, positive(input.similar), page)
      : await getCatalog(kind, list, page, query, { genre, language, year, rating, limited: kind === 'tv' && input.limited === '1' });
    return { ...result, items: result.items.filter(i => i.title && (i.poster || i.backdrop)).map(i => ({
      ...i, logo: cachedLogo(i.kind + ':' + i.id)?.logo ?? null,
    })) };
  }
  if (!(method === 'POST' && (path === '/catalog/request' || path === '/catalog/stream')) && !(method === 'GET' && path === '/catalog/title')) throw new ApiError(404, 'Unknown action');
  if (method === 'POST') {
    if (!allowed || !enabled) throw new ApiError(403, 'Downloads are disabled for this profile');
    if (!sourceUrl) throw new ApiError(409, 'Set up a source on the server first');
    rateLimit(caller, 'catalog-download', 6, 60000);
  }
  const id = positive(input.id);
  // Always resolve identifiers, names and episodes locally. Clients cannot provide sources or paths.
  const detail = await getCatalogDetail({ kind, id, title: '', year: null, overview: '', poster: null, backdrop: null, voteAverage: 0 });
  const season = kind === 'tv' ? positive(input.season ?? detail.seasons[0]?.number ?? 1) : 0;
  const data = season && detail.seasons.some(s => s.number === season) ? await getCatalogSeason(detail, season) : null;
  const today = localDateKey();
  const episodes = data?.episodes.filter(e => e.air_date && (e.airTime != null ? e.airTime <= Date.now() : e.air_date <= today)) ?? [];
  if (method === 'GET') return { detail, season, episodes, allowed, enabled, configured: !!sourceUrl,
    upcoming: kind === 'movie' && !!detail.releaseDate && detail.releaseDate > today };
  if (!detail.imdbId || (kind === 'movie' && (!detail.releaseDate || detail.releaseDate > today))) throw new ApiError(409, 'This title is unavailable');
  const quality = input.quality;
  if (quality !== '1080p' && quality !== '4K') throw new ApiError(400, 'Choose a quality');
  const episode = season ? positive(input.episode) : 0;
  if (season && !episodes.some(e => e.episode_number === episode)) throw new ApiError(409, 'Choose an aired episode');
  const target: BrowseTarget = { title: detail.title, year: detail.year, imdbId: detail.imdbId, quality,
    ...(season ? { kind: 'episode', season, episode } : { kind: 'movie' }) };
  if (path === '/catalog/stream') {
    const { acquire, copies } = await import('./automation');
    const authorize = () => {
      const live = profileFor();
      if (live.id !== profile.id || !canDownload(live,kind) || !useLibraryStore.getState().settings.remote_downloads)
        throw new ApiError(403,'Access changed');
      return live.id;
    };
    const slot = {season,episode};
    const playable = () => copies(detail,slot).find(row => !useLibraryStore.getState().blockedDownloads.has(row.file_path));
    authorize();
    if (!playable() && !copies(detail,slot).length) {
      try { await acquire(detail,slot,quality,true,authorize,{signal}); }
      catch { if (!playable()) throw new ApiError(409,'Couldn’t start a stream. Try another quality or check Downloads.'); }
    }
    authorize();
    const row = playable();
    if (!row) throw new ApiError(409,'Waiting for this episode to finish downloading.');
    return { type:kind === 'movie' ? 'movie' : 'episode', id:row.id, label:detail.title, resume:-1, sourceQuality:quality };
  }
  if (pending && !pending.done) throw new ApiError(409, 'The server is checking another selection. Try again shortly.');
  const abort = new AbortController();
  const job: RequestState = {
    profile: profile.id, session, abort, id: crypto.randomUUID(), message: 'Finding a copy…', done: false,
    selection: { kind, tmdbId: id, title: detail.title, season, episode, quality },
  };
  const authorize = () => {
    const live = profileFor();
    const settings = useLibraryStore.getState().settings;
    if (!settings.remote_downloads || abort.signal.aborted || live.id !== profile.id || !canDownload(live, kind) || settings.browse_source_url !== sourceUrl)
      throw new ApiError(403, 'Access changed');
    return live.id;
  };
  authorize();
  pending = job;
  const timer = setTimeout(() => abort.abort(), 180000);
  void import('./browse').then(({ quickTorrent }) => quickTorrent({
    sourceUrl, target, item: detail, mode: 'download', signal: abort.signal,
    verification: challenge => { if (challenge) { job.message = 'The source needs verification on the desktop.'; abort.abort(); } },
    progress: message => {
      if (!abort.signal.aborted && message === 'Starting download…') job.message = 'Adding to Library…';
    },
    remote: { authorize, confirm: (resolution, bytes) => new Promise(resolve => {
      job.copy = { resolution, bytes };
      job.message = detail.title + (season ? ' · S' + season + ' E' + episode : '') + ' · ' + resolution + ' · ' + (bytes / 1073741824).toFixed(2) + ' GB';
      job.confirm = resolve;
    }) },
  })).then(() => { job.started = true; job.message = 'Download started on the server.'; }, error => {
    if (!job.message.includes('verification on the desktop')) {
      job.message = error?.message === 'Already available' ? 'Already in Library.' : error?.message === 'Already transferring' ? 'Already in Downloads.'
        : error?.message === 'Source busy' ? 'The desktop is using the source. Try again shortly.'
        : error?.name === 'NoReleaseMatch' ? 'No matching copy. Try another quality.'
        : abort.signal.aborted ? 'Request cancelled or expired.' : 'Could not start this download. Check the server setup.';
    }
  }).finally(() => {
    clearTimeout(timer);
    job.done = true;
    job.confirm = undefined;
    setTimeout(() => { if (pending === job) pending = undefined; }, 60000);
  });
  return { ok: true, job: jobView(job) };
}
