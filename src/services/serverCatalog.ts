import { catalogGenres } from '../lib/catalogGenres';
import { cachedLogo, rememberLogo } from './catalogArtwork';
import { useLibraryStore } from '../store/useLibraryStore';
import { canDownload } from '../lib/downloadAccess';
import { localDateKey } from './airdates';
import { ApiError, rateLimit, type Caller } from './remotecontrol';
import { getCatalog, getCatalogLogo, getCatalogDetail, getCatalogSeason, getRecommendations, searchPeople, getPersonTitles } from './tmdb';
import type { Profile } from '../types/media';
import type { BrowseTarget } from '../types/browse';
import { downloads, revokeQueued, runQueued, streamStatus, verificationAction, type RequestState } from './catalogQueue';

const openings = new Map<string, { id: string; profile: number; controller: AbortController }>();

function jobView(job: RequestState) {
  return {
    id: job.id, selection: job.selection, copy: job.copy, started: job.started,
    message: job.message, verification: job.challenge?.token, confirm: !!job.confirm, done: job.done,
  };
}

export function revokeCatalogRequest(filter: { session?: string; profile?: number }) {
  for (const [session, job] of openings) {
    if ((filter.session == null || session === filter.session) && (filter.profile == null || job.profile === filter.profile))
      job.controller.abort();
  }
  revokeQueued(filter);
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
  if (path === '/catalog/discover/more' && method === 'GET') {
    rateLimit(caller, 'discovery-more', 40, 60000);
    const { moreDiscovery } = await import('./discovery/server');
    return moreDiscovery(profileFor, input);
  }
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
  if (path === '/catalog/auto-check' && method === 'POST') {
    rateLimit(caller, 'auto-check', 90, 60000);
    if (input.action === 'start') rateLimit(caller, 'auto-check-start', 8, 60000);
    const { autoCheck } = await import('./autoCheck');
    return autoCheck(profileFor, input.action, input.request, session);
  }
  if (path === '/catalog/verification' && method === 'POST') return verificationAction(caller, profileFor, input);
  if (path === '/catalog/stream/status' && method === 'POST') {
    rateLimit(caller, 'stream-status', 90, 60000);
    return streamStatus(session, profile.id, input.request);
  }
  const pending = downloads.get(session);
  if (path === '/catalog/status' && method === 'GET') {
    rateLimit(caller, 'catalog-status', 90, 60000);
    const job = pending?.profile === profile.id ? pending : null;
    if (job) job.lastSeen = Date.now();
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
    else if (input.accept === true && job.confirm) { job.authorize(); job.confirm(true); }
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
  const complete = !!data?.complete && !!episodes.length && episodes.length === data.episodes.length;
  if (method === 'GET') return { detail, season, episodes, complete, allowed, enabled, configured: !!sourceUrl,
    upcoming: kind === 'movie' && !!detail.releaseDate && detail.releaseDate > today };
  if (!detail.imdbId || (kind === 'movie' && (!detail.releaseDate || detail.releaseDate > today))) throw new ApiError(409, 'This title is unavailable');
  const quality = input.quality;
  if (quality !== '1080p' && quality !== '4K') throw new ApiError(400, 'Choose a quality');
  const pack = input.fullSeason === true;
  if (pack && (!season || !complete || path !== '/catalog/request')) throw new ApiError(409, 'Choose an aired episode instead.');
  const episode = season && !pack ? positive(input.episode) : 0;
  if (episode && !episodes.some(e => e.episode_number === episode)) throw new ApiError(409, 'Choose an aired episode');
  const target: BrowseTarget = { title: detail.title, year: detail.year, imdbId: detail.imdbId, quality,
    ...(pack ? { kind: 'season', season, expected: episodes.map(e => e.episode_number), complete } : season ? { kind: 'episode', season, episode } : { kind: 'movie' }) };
  const abort = new AbortController();
  const authorize = () => {
    const live = profileFor();
    const settings = useLibraryStore.getState().settings;
    if (!settings.remote_downloads || abort.signal.aborted || live.id !== profile.id || live.maturity !== 'all'
      || !canDownload(live, kind) || settings.browse_source_url !== sourceUrl)
      throw new ApiError(403, 'Access changed');
    return live.id;
  };
  const job: RequestState = {
    profile: profile.id, session, abort, authorize, lastSeen: Date.now(), id: path === '/catalog/stream' ? String(input.request) : crypto.randomUUID(),
    message: 'Finding a copy…', done: false, selection: { kind, tmdbId: id, title: detail.title, season, episode, quality },
  };
  authorize();
  if (path === '/catalog/stream') {
    const { acquire, copies } = await import('./automation');
    const slot = {season,episode};
    const playable = () => copies(detail,slot).find(row => !useLibraryStore.getState().blockedDownloads.has(row.file_path));
    authorize();
    if (!playable() && !copies(detail,slot).length) {
      const cancel = () => abort.abort();
      signal?.addEventListener('abort', cancel, { once: true });
      try {
        await runQueued(job, (signal, verification) => acquire(detail, slot, quality, true, authorize, { signal, verification }));
      } catch (e) {
        if (e instanceof ApiError) throw e;
        if (!playable()) throw new ApiError(409, (e as Error).message === 'Waiting for free space' ? 'Not enough free space on the server to start a stream.' : (e as Error).name === 'SourceSearchError'
          ? 'The source check ended. Press Play to retry.' : 'Couldn’t start a stream. Try another quality or check Downloads.');
      } finally { signal?.removeEventListener('abort', cancel); }
    }
    authorize();
    const row = playable();
    if (!row) throw new ApiError(409,'Waiting for this episode to finish downloading.');
    return { type:kind === 'movie' ? 'movie' : 'episode', id:row.id, label:detail.title, resume:-1, sourceQuality:quality };
  }
  if (downloads.get(session)?.done === false) throw new ApiError(409, 'Finish your current download request first.');
  downloads.set(session, job);
  void runQueued(job, async (signal, verification) => {
    const { quickTorrent } = await import('./browse');
    return quickTorrent({
      sourceUrl, target, item: detail, mode: 'download', signal, verification,
      progress: message => {
        if (message === 'Starting download…') job.message = 'Adding to Library…';
        if (message === 'Waiting for the previous search…') job.message = message;
      },
      remote: { authorize, confirm: (resolution, bytes, counts) => new Promise<boolean>(resolve => {
        job.copy = { resolution, bytes, ...counts };
        job.message = 'Confirm download';
        job.confirm = resolve;
      }) },
    });
  }).then(() => { job.started = true; job.message = 'Download started on the server.'; }, error => {
    job.message = abort.signal.aborted ? 'Request cancelled or expired.'
        : error?.name === 'InsufficientSpace' ? error.message
        : error?.name === 'SourceSearchError' ? 'The source check ended. Retry your download.'
        : error?.message === 'Already available' ? 'Already in Library.' : error?.message === 'Already transferring' ? 'Already in Downloads.'
        : error?.message === 'Source busy' ? 'The desktop is using the source. Try again shortly.'
        : error?.name === 'NoReleaseMatch' ? 'No matching copy. Try another quality.'
        : error instanceof ApiError ? error.message : 'Could not start this download. Check the server setup.';
  }).finally(() => {
    job.done = true;
    job.confirm = undefined;
    setTimeout(() => { if (downloads.get(session) === job) downloads.delete(session); }, 60000);
  });
  return { ok: true, job: jobView(job) };
}
