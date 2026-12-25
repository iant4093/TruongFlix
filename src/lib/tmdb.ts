import { genreIds } from './catalogGenres.ts';
export { catalogGenres } from './catalogGenres.ts';
import type { CastMember, CollectionPart } from '../types/media';
import type { EpisodeMetadata, MovieExtras, MovieMetadata, SeriesExtras, SeriesMetadata } from '../services/db';
import type { CatalogDetail, CatalogSeason } from '../types/browse';
import { cachedAirSchedule, getAirSchedule, type GuideStorage, localDateKey, mergeNextEpisode, mergeSeasonAirDates, seasonNeedsSchedule, type ShowIds } from '../services/airdates.ts';
import { timeoutSignal } from './timeout.ts';

const API = 'https://api.themoviedb.org/3';
const IMG = 'https://image.tmdb.org/t/p';

export const img = (path: string | null | undefined, size: 'w92' | 'w185' | 'w342' | 'w300' | 'w500' | 'w780' | 'w1280' | 'original') =>
  path ? `${IMG}/${size}${path}` : null;

/** Re-sizes a stored TMDB URL (e.g. original backdrop -> w780 for card thumbnails). */
export function resize(url: string | null | undefined, size: string): string | null {
  if (!url) return null;
  return url.replace(/\/t\/p\/[^/]+\//, `/t/p/${size}/`);
}

export class TmdbError extends Error {
  readonly status: number | null;
  readonly network: boolean;
  constructor(message: string, status: number | null, network = false) {
    super(message);
    this.status = status;
    this.network = network;
  }
}

interface TmdbImage {
  file_path: string;
  iso_639_1: string | null;
  vote_average: number;
  vote_count: number;
}

interface TmdbCredits {
  cast?: { id: number; name: string; character?: string; profile_path?: string | null; order?: number }[];
  crew?: { id: number; name: string; job?: string; profile_path?: string | null }[];
}

interface TmdbMovie {
  vote_count?: number;
  popularity?: number;
  status?: string;
  original_language?: string;
  id: number;
  title: string;
  original_title?: string;
  release_date?: string;
  overview?: string;
  tagline?: string;
  runtime?: number;
  vote_average?: number;
  genres?: { name: string }[];
  poster_path?: string | null;
  backdrop_path?: string | null;
  production_companies?: { name: string }[];
  credits?: TmdbCredits;
  images?: { logos?: TmdbImage[] };
  imdb_id?: string | null;
  release_dates?: { results?: { iso_3166_1: string; release_dates: { certification: string; type: number; release_date?: string }[] }[] };
  videos?: { results?: TmdbVideo[] };
  belongs_to_collection?: { id: number; name: string } | null;
  keywords?: { keywords?: { id: number; name: string }[] };
}

interface TmdbVideo {
  key: string;
  site: string;
  type: string;
  official?: boolean;
  iso_639_1?: string;
  published_at?: string;
  size?: number;
}

interface TmdbNextEpisode {
  season_number: number;
  episode_number: number;
  name: string;
  air_date: string | null;
}

interface TmdbTv {
  vote_count?: number;
  popularity?: number;
  keywords?: { results?: { name: string }[] };
  tagline?: string;
  original_language?: string;
  episode_run_time?: number[];
  number_of_episodes?: number;
  networks?: { name: string }[];
  id: number;
  name: string;
  first_air_date?: string;
  overview?: string;
  vote_average?: number;
  number_of_seasons?: number;
  genres?: { name: string }[];
  poster_path?: string | null;
  backdrop_path?: string | null;
  created_by?: { id: number; name: string; profile_path?: string | null }[];
  production_companies?: { name: string }[];
  credits?: TmdbCredits;
  images?: { logos?: TmdbImage[] };
  external_ids?: { imdb_id?: string | null; tvdb_id?: number | null };
  content_ratings?: { results?: { iso_3166_1: string; rating: string }[] };
  videos?: { results?: TmdbVideo[] };
  status?: string;
  next_episode_to_air?: TmdbNextEpisode | null;
  last_episode_to_air?: TmdbNextEpisode | null;
  seasons?: { season_number: number; name: string; episode_count: number; air_date?: string | null }[];
}

interface TmdbEpisode {
  id: number;
  name: string;
  overview?: string;
  still_path?: string | null;
  air_date?: string | null;
  runtime?: number | null;
  season_number: number;
  episode_number: number;
}

export interface SearchResult {
  id: number;
  kind: 'movie' | 'tv';
  title: string;
  year: number | null;
  releaseDate?: string | null;
  overview: string;
  poster: string | null;
  backdrop: string | null;
  voteAverage: number;
  genres?: string[];
  people?: string[];
  keywords?: string[];
  language?: string;
  votes?: number;
  popularity?: number;
}

interface MovieSearchHit {
  id: number;
  title: string;
  original_title?: string;
  release_date?: string;
  overview?: string;
  poster_path?: string | null;
  backdrop_path?: string | null;
  vote_average?: number;
}

export interface TmdbCollection {
  id: number;
  name: string;
  overview: string | null;
  poster_path: string | null;
  backdrop_path: string | null;
  parts: CollectionPart[];
}

export interface PersonInfo {
  id: number;
  name: string;
  biography: string;
  birthday: string | null;
  place_of_birth: string | null;
  profile: string | null;
  known_for: string | null;
}

interface TvSearchHit {
  id: number;
  name: string;
  original_name?: string;
  first_air_date?: string;
  overview?: string;
  poster_path?: string | null;
  backdrop_path?: string | null;
  vote_average?: number;
  origin_country?: string[];
}

export type CatalogList = 'trending' | 'popular' | 'new' | 'top' | 'upcoming' | 'discover';

export interface CatalogFilters {
  genre?: string;
  year?: number;
  language?: string;
  rating?: number;
  minVotes?: number;
  maxVotes?: number;
  limited?: boolean;
}

type CatalogKind = SearchResult['kind'];

interface CatalogHit extends MovieSearchHit, Partial<Omit<TvSearchHit, 'id'>> {
  adult?: boolean;
  genre_ids?: number[];
  original_language?: string;
  vote_count?: number;
  popularity?: number;
}

export interface CatalogPage { items: SearchResult[]; pages: number }

/** Cache and pace requests separately for each host. Database writes belong to the host. */
export function createTmdb(cache: {
  fetch?: typeof fetch;
  saveSeasonCache?: typeof import('../services/db').saveSeasonCache;
  guides?: GuideStorage;
  studios?: (key: string, studios: string[]) => Promise<void>;
  rememberLogo?: (key:string,logo:string|null) => void;
} = {}) {
  // ---------------------------------------------------------------------------
  // Rate-limited request queue (TMDB allows ~50 req/s; stay well below)
  // ---------------------------------------------------------------------------

  const MAX_CONCURRENT = 6;
  const MIN_INTERVAL_MS = 25;

  let apiKey = '';
  let active = 0;
  let lastStart = 0;
  const waiting: (() => void)[] = [];

  function setApiKey(key: string) {
    if (apiKey !== key.trim()) {
      responses.clear();
      inflight.clear();
      catalogDetails.clear();
      pendingCatalogDetails.clear();
    }
    apiKey = key.trim();
  }

  function acquire(): Promise<void> {
    return new Promise((resolve) => {
      const tryStart = () => {
        if (active >= MAX_CONCURRENT) return waiting.push(tryStart);
        const wait = lastStart + MIN_INTERVAL_MS - Date.now();
        if (wait > 0) return void setTimeout(tryStart, wait);
        active++;
        lastStart = Date.now();
        resolve();
      };
      tryStart();
    });
  }

  function release() {
    active--;
    const next = waiting.shift();
    if (next) next();
  }

  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const isBearer = (key: string) => key.startsWith('eyJ');

  // Coalesce identical reads from discovery, search, metadata and details.
  // Only reuse stable responses after completion. Keep manual refresh and key checks live.
  const inflight = new Map<string, Promise<unknown>>();
  const responses = new Map<string, { expires: number; value: unknown }>();

  function request<T>(path: string, params: Record<string, string | number | undefined> = {}, key = apiKey): Promise<T> {
    if (!key || key !== apiKey || path === '/configuration') return fetchTmdb<T>(path, params, key);
    const id = JSON.stringify([path, Object.entries(params).filter(([, v]) => v != null && v !== '').sort(([a], [b]) => a.localeCompare(b))]);
    const saved = responses.get(id);
    if (saved && saved.expires > Date.now()) return Promise.resolve(saved.value as T);
    const existing = inflight.get(id);
    if (existing) return existing as Promise<T>;
    const ttl = path.startsWith('/person/') ? 15 * 60_000 :
      path.endsWith('/external_ids') ? 6 * 3600_000 :
      path.endsWith('/videos') ? 30 * 60_000 :
      path.endsWith('/recommendations') || path.endsWith('/top_rated') ? 10 * 60_000 :
      /^\/(trending|discover|search)\//.test(path) ? 90_000 : 0;
    const task = fetchTmdb<T>(path, params, key).then(value => {
      if (ttl && key === apiKey && inflight.get(id) === task) {
        responses.delete(id);
        responses.set(id, { value, expires: Date.now() + ttl });
        if (responses.size > 150) responses.delete(responses.keys().next().value!);
      }
      return value;
    }).finally(() => { if (inflight.get(id) === task) inflight.delete(id); });
    inflight.set(id, task);
    return task;
  }

  async function fetchTmdb<T>(path: string, params: Record<string, string | number | undefined> = {}, key = apiKey): Promise<T> {
    if (!key) throw new TmdbError('TMDB API key is not configured', 401);
    const url = new URL(API + path);
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') url.searchParams.set(k, String(v));
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (isBearer(key)) headers.Authorization = `Bearer ${key}`;
    else url.searchParams.set('api_key', key);

    for (let attempt = 0; attempt < 4; attempt++) {
      await acquire();
      let res: Response;
      try {
        // A hung request would hold one of the few request slots for good (and stall every scan).
        res = await (cache.fetch ?? fetch)(url.toString(), { headers, signal: timeoutSignal(20_000) });
      } catch (e) {
        release();
        if (attempt === 3) throw new TmdbError(`Network error: ${String(e)}`, null, true);
        await sleep(500 * (attempt + 1));
        continue;
      }
      release();
      if (res.status === 429) {
        const retry = Number(res.headers.get('Retry-After')) || 1;
        await sleep(retry * 1000);
        continue;
      }
      if (!res.ok) {
        let msg = res.statusText;
        try {
          msg = (await res.json()).status_message ?? msg;
        } catch {
          /* ignore */
        }
        throw new TmdbError(msg, res.status);
      }
      try {
        return (await res.json()) as T;
      } catch (e) {
        // The answer stopped partway (timed out, connection dropped): a network error, retried later.
        throw new TmdbError(`Network error: ${String(e)}`, null, true);
      }
    }
    throw new TmdbError('TMDB rate limit exceeded', 429);
  }

  async function validateApiKey(key: string): Promise<boolean> {
    try {
      await request('/configuration', {}, key.trim());
      return true;
    } catch (e) {
      if (e instanceof TmdbError && e.network) throw e;
      return false;
    }
  }

  // ---------------------------------------------------------------------------
  // Raw response shapes
  // ---------------------------------------------------------------------------



  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  const yearOf = (date?: string | null) => (date && /^\d{4}/.test(date) ? parseInt(date.slice(0, 4), 10) : null);
  const norm = (s: string) =>
    s
      .toLowerCase()
      .normalize('NFKD')
      .replace(/&/g, 'and')
      .replace(/[^\p{L}\p{N}]/gu, '');

  /** Highest-voted English PNG logo (the Netflix-style "ClearLogo"). */
  function pickLogo(logos: TmdbImage[] | undefined): string | null {
    if (!logos?.length) return null;
    const rank = (l: TmdbImage) => [l.vote_average, l.vote_count];
    const sorted = [...logos].sort((a, b) => rank(b)[0] - rank(a)[0] || rank(b)[1] - rank(a)[1]);
    const png = (l: TmdbImage) => l.file_path.toLowerCase().endsWith('.png');
    const best =
      sorted.find((l) => l.iso_639_1 === 'en' && png(l)) ??
      sorted.find((l) => l.iso_639_1 == null && png(l)) ??
      sorted.find((l) => png(l));
    return best ? img(best.file_path, 'w500') : null;
  }

  function castFrom(credits: TmdbCredits | undefined, creators: TmdbTv['created_by'] = []): CastMember[] {
    const cast: CastMember[] = (credits?.cast ?? []).slice(0, 10).map((c) => ({
      id: c.id,
      name: c.name,
      character: c.character,
      profile_path: img(c.profile_path, 'w185'),
    }));
    const directors = (credits?.crew ?? [])
      .filter((c) => c.job === 'Director')
      .slice(0, 2)
      .map((c) => ({ id: c.id, name: c.name, job: 'Director', profile_path: img(c.profile_path, 'w185') }));
    const creatorList = creators.slice(0, 2).map((c) => ({ id: c.id, name: c.name, job: 'Creator', profile_path: img(c.profile_path, 'w185') }));
    return [...cast, ...directors, ...creatorList];
  }

  /** Picks results[0], unless a later top-5 result is an exact title (+year) match. */
  function pickBest<T extends { id: number }>(results: T[], title: string, year: number | null, getTitle: (r: T) => string[], getYear: (r: T) => number | null) {
    if (!results.length) return null;
    const target = norm(title);
    const top = results.slice(0, 5);
    return (
      top.find((r) => getTitle(r).some((t) => norm(t) === target) && (year == null || getYear(r) === year)) ??
      top.find((r) => getTitle(r).some((t) => norm(t) === target)) ??
      results[0]
    );
  }

  // ---------------------------------------------------------------------------
  // Movies
  // ---------------------------------------------------------------------------


  async function rawSearchMovie(query: string, year?: number | null) {
    const data = await request<{ results: MovieSearchHit[] }>('/search/movie', {
      query,
      primary_release_year: year ?? undefined,
      include_adult: 'false',
    });
    return data.results ?? [];
  }

  /** Search with the year, then retry without it (festival vs. theatrical year mismatches). */
  async function findMovie(title: string, year: number | null): Promise<number | null> {
    let results = await rawSearchMovie(title, year);
    if (!results.length && year != null) results = await rawSearchMovie(title);
    const best = pickBest(results, title, year, (r) => [r.title, r.original_title ?? ''], (r) => yearOf(r.release_date));
    return best?.id ?? null;
  }

  async function getMovieDetails(tmdbId: number): Promise<MovieMetadata> {
    const d = await request<TmdbMovie>(`/movie/${tmdbId}`, {
      append_to_response: 'credits,images,release_dates,videos,keywords',
      include_image_language: 'en,null',
    });
    await storeStudios('movie', d);
    return {
      tmdb_id: d.id,
      title: d.title,
      original_title: d.original_title ?? null,
      year: yearOf(d.release_date),
      overview: d.overview || null,
      tagline: d.tagline || null,
      runtime: d.runtime || null,
      vote_average: d.vote_average ?? null,
      genres: (d.genres ?? []).map((g) => g.name),
      cast_crew: castFrom(d.credits),
      poster_path: img(d.poster_path, 'w500'),
      backdrop_path: img(d.backdrop_path, 'w1280'),
      logo_path: pickLogo(d.images?.logos),
      imdb_id: d.imdb_id || '',
      extras: movieExtras(d),
    };
  }

  function movieExtras(d: TmdbMovie): MovieExtras {
    const us = d.release_dates?.results?.find((r) => r.iso_3166_1 === 'US');
    const dates = [...(us?.release_dates ?? [])].sort((a, b) => (a.type === 3 ? -1 : 0) - (b.type === 3 ? -1 : 0));
    return {
      certification: dates.find((r) => r.certification)?.certification ?? '',
      collection_id: d.belongs_to_collection?.id ?? 0,
      collection_name: d.belongs_to_collection?.name ?? null,
      trailer_key: pickTrailer(d.videos?.results),
      stinger: stingerOf(d),
    };
  }

  /** TMDB tags movies with "duringcreditsstinger" / "aftercreditsstinger" when there's a scene in or after the credits. */
  function stingerOf(d: TmdbMovie): string {
    const names = new Set((d.keywords?.keywords ?? []).map((k) => k.name.toLowerCase()));
    const during = names.has('duringcreditsstinger');
    const after = names.has('aftercreditsstinger');
    return during && after ? 'both' : during ? 'during' : after ? 'after' : '';
  }

  /** Best YouTube trailer: official English trailer, then any trailer, then a teaser. */
  function rankedTrailers(videos: TmdbVideo[] | undefined): TmdbVideo[] {
    const yt = (videos ?? []).filter((v) => v.site === 'YouTube' && /^[\w-]{11}$/.test(v.key) && ['Trailer', 'Teaser'].includes(v.type));
    const rank = (v: TmdbVideo) =>
      (v.type === 'Trailer' ? 4 : v.type === 'Teaser' ? 2 : 0) + (v.official ? 2 : 0) + (v.iso_639_1 === 'en' ? 1 : 0);
    return [...yt].sort((a, b) => rank(b) - rank(a) || Math.min(b.size ?? 0, 1080) - Math.min(a.size ?? 0, 1080) || (b.published_at ?? '').localeCompare(a.published_at ?? ''));
  }
  function pickTrailer(videos: TmdbVideo[] | undefined): string { return rankedTrailers(videos)[0]?.key ?? ''; }

  async function getTrailerCandidates(kind: 'movie' | 'tv', tmdbId: number): Promise<string[]> {
    const data = await request<{ results?: TmdbVideo[] }>(`/${kind}/${tmdbId}/videos`);
    return [...new Set(rankedTrailers(data.results).map((v) => v.key))];
  }

  /** Rating, collection and trailer for a movie already in the library (one request). */
  async function getMovieExtras(tmdbId: number): Promise<MovieExtras> {
    const d = await request<TmdbMovie>(`/movie/${tmdbId}`, { append_to_response: 'release_dates,videos,keywords' });
    return movieExtras(d);
  }

  function seriesExtras(d: TmdbTv): SeriesExtras {
    const next = d.next_episode_to_air;
    return {
      certification: d.content_ratings?.results?.find((r) => r.iso_3166_1 === 'US')?.rating ?? '',
      trailer_key: pickTrailer(d.videos?.results),
      tmdb_status: d.status ?? null,
      next_episode:
        next && next.air_date
          ? { season: next.season_number, episode: next.episode_number, name: next.name, air_date: next.air_date }
          : null,
    };
  }

  const externalIds = new Map<number, ShowIds>();

  async function showIds(tvId: number, known?: TmdbTv['external_ids']): Promise<ShowIds> {
    if (known?.imdb_id || known?.tvdb_id) externalIds.set(tvId, { imdb: known.imdb_id, tvdb: known.tvdb_id });
    const saved = externalIds.get(tvId);
    if (saved) return saved;
    const d = await request<NonNullable<TmdbTv['external_ids']>>(`/tv/${tvId}/external_ids`);
    const ids = { imdb: d.imdb_id, tvdb: d.tvdb_id };
    if (ids.imdb || ids.tvdb) externalIds.set(tvId, ids);
    if (externalIds.size > 512) externalIds.delete(externalIds.keys().next().value!);
    return ids;
  }

  /** Moves the next episode onto its earliest release (streaming often precedes TMDB's broadcast date). */
  async function withEarliestNext(extras: SeriesExtras, d: TmdbTv): Promise<SeriesExtras> {
    if (d.status === 'Ended' || d.status === 'Canceled') return extras;
    const schedule = await getAirSchedule(d.id, () => showIds(d.id, d.external_ids), cache.guides);
    return { ...extras, next_episode: mergeNextEpisode(extras.next_episode, schedule) };
  }

  /** Rating, trailer, status and next airing for a show already in the library. */
  async function getSeriesExtras(tmdbId: number): Promise<SeriesExtras> {
    const d = await request<TmdbTv>(`/tv/${tmdbId}`, { append_to_response: 'content_ratings,videos,external_ids' });
    return withEarliestNext(seriesExtras(d), d);
  }


  async function getCollection(id: number): Promise<TmdbCollection> {
    const d = await request<{
      id: number;
      name: string;
      overview?: string;
      poster_path?: string | null;
      backdrop_path?: string | null;
      parts?: { id: number; title: string; release_date?: string; poster_path?: string | null; backdrop_path?: string | null; overview?: string }[];
    }>(`/collection/${id}`);
    const parts = (d.parts ?? [])
      .map((p) => ({
        tmdb_id: p.id,
        title: p.title,
        year: yearOf(p.release_date),
        release_date: p.release_date || null,
        poster: img(p.poster_path, 'w342'),
        backdrop: img(p.backdrop_path, 'w780'),
        overview: p.overview ?? '',
      }))
      .sort((a, b) => (a.release_date ?? '9999').localeCompare(b.release_date ?? '9999'));
    return { id: d.id, name: d.name, overview: d.overview || null, poster_path: img(d.poster_path, 'w500'), backdrop_path: img(d.backdrop_path, 'w1280'), parts };
  }

  async function searchPeople(query: string) {
    const data = await request<{ results?: { id: number; name: string; adult?: boolean; profile_path?: string; known_for_department?: string }[] }>(
      '/search/person', { query: query.trim(), include_adult: 'false' });
    return (data.results ?? []).filter(p => !p.adult && p.id > 0 && p.name)
      .slice(0, 8).map(p => ({ id: p.id, name: p.name, profile: img(p.profile_path, 'w185'), department: p.known_for_department }));
  }


  /** Person details by id, or by name search for older library entries without ids. */
  async function getPerson(ref: { id?: number; name: string }): Promise<PersonInfo | null> {
    let id = ref.id;
    if (!id) {
      const res = await request<{ results?: { id: number; name: string }[] }>('/search/person', { query: ref.name, include_adult: 'false' });
      id = res.results?.find((r) => r.name.toLowerCase() === ref.name.toLowerCase())?.id ?? res.results?.[0]?.id;
      if (!id) return null;
    }
    const d = await request<{
      id: number;
      name: string;
      biography?: string;
      birthday?: string | null;
      place_of_birth?: string | null;
      profile_path?: string | null;
      known_for_department?: string;
    }>(`/person/${id}`);
    return {
      id: d.id,
      name: d.name,
      biography: d.biography ?? '',
      birthday: d.birthday ?? null,
      place_of_birth: d.place_of_birth ?? null,
      profile: img(d.profile_path, 'w500'),
      known_for: d.known_for_department ?? null,
    };
  }

  /** IMDb id for a movie or show already in the library (backfill for older rows). */
  async function getWikidataId(kind: CatalogKind, id: number) {
    const result = await request<{ wikidata_id?: string }>(`/${kind}/${id}/external_ids`);
    return result.wikidata_id;
  }

  async function getImdbId(kind: 'movie' | 'tv', tmdbId: number): Promise<string> {
    try {
      const d = await request<{ imdb_id?: string | null }>(`/${kind}/${tmdbId}/external_ids`);
      return d.imdb_id || '';
    } catch (e) {
      if (e instanceof TmdbError && e.status === 404) return '';
      throw e;
    }
  }

  // ---------------------------------------------------------------------------
  // TV
  // ---------------------------------------------------------------------------


  async function rawSearchTv(query: string, year?: number | null) {
    const data = await request<{ results: TvSearchHit[] }>('/search/tv', {
      query,
      first_air_date_year: year ?? undefined,
      include_adult: 'false',
    });
    return data.results ?? [];
  }

  async function findSeries(title: string, year: number | null): Promise<number | null> {
    // "The Office (US)" / "(UK)": searched without the tag, and that country's show wins (TMDB names
    // both "The Office", so the tag used to be dropped and either could be picked).
    const tagged = title.match(/^(.*?)\s*\((US|UK|AU|CA|NZ|IE)\)$/);
    if (tagged) {
      const country = tagged[2] === 'UK' ? 'GB' : tagged[2];
      let hits = await rawSearchTv(tagged[1], year);
      if (!hits.length && year != null) hits = await rawSearchTv(tagged[1]);
      const local = hits.filter((r) => r.origin_country?.includes(country));
      const best = pickBest(local.length ? local : hits, tagged[1], year, (r) => [r.name, r.original_name ?? ''], (r) => yearOf(r.first_air_date));
      return best?.id ?? null;
    }
    let results = await rawSearchTv(title, year);
    if (!results.length && year != null) results = await rawSearchTv(title);
    const best = pickBest(results, title, year, (r) => [r.name, r.original_name ?? ''], (r) => yearOf(r.first_air_date));
    return best?.id ?? null;
  }

  async function getSeriesDetails(tmdbId: number, includeSchedule = true): Promise<SeriesMetadata> {
    const d = await request<TmdbTv>(`/tv/${tmdbId}`, {
      append_to_response: 'credits,images,external_ids,content_ratings,videos',
      include_image_language: 'en,null',
    });
    await storeStudios('tv', d);
    const extras = seriesExtras(d);
    return {
      tmdb_id: d.id,
      title: d.name,
      year: yearOf(d.first_air_date),
      overview: d.overview || null,
      vote_average: d.vote_average ?? null,
      genres: (d.genres ?? []).map((g) => g.name),
      cast_crew: castFrom(d.credits, d.created_by),
      poster_path: img(d.poster_path, 'w500'),
      backdrop_path: img(d.backdrop_path, 'w1280'),
      logo_path: pickLogo(d.images?.logos),
      number_of_seasons: d.number_of_seasons ?? 1,
      imdb_id: d.external_ids?.imdb_id || '',
      extras: includeSchedule ? await withEarliestNext(extras, d) : extras,
    };
  }

  function toEpisodeMeta(e: TmdbEpisode): EpisodeMetadata {
    return {
      tmdb_episode_id: e.id,
      season_number: e.season_number,
      episode_number: e.episode_number,
      title: e.name || `Episode ${e.episode_number}`,
      overview: e.overview || null,
      still_path: img(e.still_path, 'w500'),
      air_date: e.air_date || null,
      runtime: e.runtime || null,
    };
  }

  /**
   * Whole-season lookup. The scanner uses this (cached per season) so a 10-episode season costs
   * one request instead of ten; the payload carries the same fields as the per-episode endpoint.
   */
  async function getSeasonEpisodes(tvId: number, season: number, includeSchedule = true): Promise<Map<number, EpisodeMetadata>> {
    const map = new Map<number, EpisodeMetadata>();
    try {
      const data = await request<{ episodes?: TmdbEpisode[] }>(`/tv/${tvId}/season/${season}`);
      let episodes = (data.episodes ?? []).map(toEpisodeMeta);
      if (season > 0 && seasonNeedsSchedule(episodes.map((e) => e.air_date))) {
        const schedule = includeSchedule
          ? await getAirSchedule(tvId, () => showIds(tvId), cache.guides)
          : await cachedAirSchedule(tvId, cache.guides);
        episodes = mergeSeasonAirDates(season, episodes, schedule);
      }
      for (const e of episodes) map.set(e.episode_number, e);
      // Keep the full season list for "missing" and "upcoming" episodes on the show page.
      await cache.saveSeasonCache?.(
        tvId,
        season,
        [...map.values()].map((e) => ({
          episode_number: e.episode_number,
          name: e.title,
          overview: e.overview,
          still_path: e.still_path,
          air_date: e.air_date,
          runtime: e.runtime,
        })),
        !includeSchedule,
      ).catch(() => {});
    } catch (e) {
      if (!(e instanceof TmdbError && e.status === 404)) throw e;
    }
    return map;
  }

  // ---------------------------------------------------------------------------
  // Interactive search (Fix Match)
  // ---------------------------------------------------------------------------

  async function searchTitles(kind: 'movie' | 'tv', query: string, year: number | null): Promise<SearchResult[]> {
    if (!query.trim()) return [];
    if (kind === 'movie') {
      const results = await rawSearchMovie(query.trim(), year);
      return results.slice(0, 8).map((r) => ({
        id: r.id,
        kind,
        title: r.title,
        year: yearOf(r.release_date),
        overview: r.overview ?? '',
        poster: img(r.poster_path, 'w185'),
        backdrop: img(r.backdrop_path, 'w780'),
        voteAverage: r.vote_average ?? 0,
      }));
    }
    const results = await rawSearchTv(query.trim(), year);
    return results.slice(0, 8).map((r) => ({
      id: r.id,
      kind,
      title: r.name,
      year: yearOf(r.first_air_date),
      overview: r.overview ?? '',
      poster: img(r.poster_path, 'w185'),
      backdrop: img(r.backdrop_path, 'w780'),
      voteAverage: r.vote_average ?? 0,
    }));
  }

  // Discovery uses TMDB's lists, independently of the local library.

  // List and recommendation pages return genre IDs. Decode them in one pass
  // instead of fetching a separate detail response for every card.
  const genreNames = new Map(Object.entries({ ...genreIds.movie, ...genreIds.tv }).map(([name, id]) => [id, name]));


  function mapTitles(kind: CatalogKind, hits: CatalogHit[] = []): SearchResult[] {
    return hits.filter((r) => !r.adult && r.id > 0).map((r) => {
      const releaseDate = (kind === 'movie' ? r.release_date : r.first_air_date) || null;
      return {
        id: r.id, kind, title: (kind === 'movie' ? r.title : r.name) || 'Untitled',
        year: yearOf(releaseDate), releaseDate, overview: r.overview ?? '',
        poster: img(r.poster_path, 'w342'), backdrop: img(r.backdrop_path, 'w1280'), voteAverage: r.vote_average ?? 0,
        genres: (r.genre_ids ?? []).flatMap((id) => genreNames.get(id) ?? []),
        language: r.original_language, votes: r.vote_count, popularity: r.popularity,
      };
    });
  }


  async function getCatalog(kind: CatalogKind, list: CatalogList, page = 1, query = '', filters: CatalogFilters = {}): Promise<CatalogPage> {
    const movie = kind === 'movie';
    const { genre, language, year, rating } = filters;
    const limited = !movie && filters.limited;
    const homeReleases = movie && list === 'new';
    const genreId = genre && Object.hasOwn(genreIds[kind], genre) ? genreIds[kind][genre] : undefined;
    const params: Record<string, string | number | undefined> = {
      page, include_adult: 'false', language: 'en-US', region: movie ? 'US' : undefined,
      [movie ? 'primary_release_year' : 'first_air_date_year']: year,
    };
    let path: string;
    if (query.trim()) {
      path = `/search/${kind}`;
      params.query = query.trim();
    } else if (homeReleases || list === 'discover' || list === 'upcoming' || genreId || language || year || rating || limited || filters.minVotes || filters.maxVotes) {
      path = `/discover/${kind}`;
      const date = movie ? 'primary_release_date' : 'first_air_date';
      const tomorrow = new Date();
      tomorrow.setDate(tomorrow.getDate() + 1);
      Object.assign(params, {
        // TMDB regional release types 4 and 5 are digital and physical.
        with_release_type: homeReleases ? '4|5' : undefined,
        with_genres: genreId, with_original_language: language, with_type: limited ? 2 : undefined,
        'vote_average.gte': rating || undefined, 'vote_count.gte': filters.minVotes ?? (list === 'top' ? 100 : undefined),
        'vote_count.lte': filters.maxVotes,
        sort_by: list === 'top' ? 'vote_average.desc' : list === 'new' ? `${date}.desc` : 'popularity.desc',
        [`${date}.gte`]: list === 'upcoming' ? localDateKey(tomorrow) : undefined,
        [homeReleases ? 'release_date.lte' : `${date}.lte`]: list === 'new' ? localDateKey() : undefined,
      });
    } else {
      path = list === 'trending' ? `/trending/${kind}/week`
        : `/${kind}/${list === 'new' ? 'on_the_air' : list === 'top' ? 'top_rated' : 'popular'}`;
    }
    const data = await request<{ results?: CatalogHit[]; total_pages?: number }>(path, params);
    let items = mapTitles(kind, data.results);
    // TMDB search only supports the year. Use the metadata already on the
    // hits for the other filters so a search never fans out to title details.
    if (query.trim()) items = items.filter((item) =>
      (!genreId || item.genres?.includes(genre!)) && (!language || item.language === language)
      && (!rating || item.voteAverage >= rating));
    return { pages: Math.min(500, data.total_pages ?? 1), items };
  }

  async function getRecommendations(kind: CatalogKind, id: number, page = 1): Promise<CatalogPage> {
    const data = await request<{ results?: CatalogHit[]; total_pages?: number }>(`/${kind}/${id}/recommendations`, { page, language: 'en-US' });
    return { pages: Math.min(500, data.total_pages ?? 1), items: mapTitles(kind, data.results).filter(item => item.id !== id) };
  }

  /** Both movie and TV credits include cast and crew. Prefer stable person IDs
   * and refuse fuzzy matches when older viewing logs only retained the name. */
  async function getPersonTitles(kind: CatalogKind, person: string | { name: string; id?: number }): Promise<SearchResult[]> {
    const { name, id } = typeof person === 'string' ? { name: person } : person;
    let personId = id;
    if (!personId) {
      if (!name.trim()) return [];
      const data = await request<{ results?: { id: number; name: string; adult?: boolean }[] }>(
        '/search/person', { query: name.trim(), include_adult: 'false' });
      const matches = data.results?.filter(r => !r.adult && norm(r.name) === norm(name)) ?? [];
      if (matches.length !== 1) return [];
      personId = matches[0].id;
    }
    const credits = await request<{ cast?: CatalogHit[]; crew?: (CatalogHit & { job: string })[] }>(
      `/person/${personId}/${kind}_credits`, { language: 'en-US' });
    const crew = (credits.crew ?? []).filter((r) => r.job === 'Director' || r.job === 'Creator');
    const distinct = new Map([...(credits.cast ?? []), ...crew].filter((r) => !r.adult).map((r) => [r.id, r]));
    const hits = [...distinct.values()].sort((a, b) => (b.popularity ?? 0) - (a.popularity ?? 0));
    return mapTitles(kind, hits).map((item) => ({ ...item, people: [name] }));
  }

  const catalogDetails = new Map<string, { detail: CatalogDetail; fetchedAt: number }>();
  const pendingCatalogDetails = new Map<string, Promise<CatalogDetail>>();

  async function getCatalogLogo(kind: CatalogKind, id: number) {
    const key = JSON.stringify([apiKey, kind, id]);
    const cached = catalogDetails.get(key);
    if (cached && Date.now() - cached.fetchedAt < 15 * 60_000) return cached.detail.logo ?? null;
    const loading = pendingCatalogDetails.get(key);
    if (loading) return (await loading).logo ?? null;
    const images = await request<{ logos?: TmdbImage[] }>(`/${kind}/${id}/images`, { include_image_language: 'en,null' });
    return pickLogo(images.logos);
  }

  function getCatalogDetail(item: SearchResult): Promise<CatalogDetail> {
    const key = JSON.stringify([apiKey, item.kind, item.id]);
    const saved = catalogDetails.get(key);
    if (saved && Date.now() - saved.fetchedAt < 15 * 60_000) return Promise.resolve(saved.detail);
    const pending = pendingCatalogDetails.get(key);
    if (pending) return pending;

    // Only catalog fields may enter this shared cache. Saved titles can carry a private episode selection.
    const result = loadCatalogDetail(item).then((detail) => {
      if (pendingCatalogDetails.get(key) !== result) return detail;
      cache.rememberLogo?.(item.kind + ':' + item.id, detail.logo ?? null);
      catalogDetails.set(key, { detail, fetchedAt: Date.now() });
      if (catalogDetails.size > 60) catalogDetails.delete(catalogDetails.keys().next().value!);
      return detail;
    }).finally(() => { if (pendingCatalogDetails.get(key) === result) pendingCatalogDetails.delete(key); });
    pendingCatalogDetails.set(key, result);
    return result;
  }

  async function loadCatalogDetail(item: SearchResult): Promise<CatalogDetail> {
    if (item.kind === 'movie') {
      const d = await request<TmdbMovie>(`/movie/${item.id}`, { append_to_response: 'credits,images,release_dates,keywords', include_image_language: 'en,null' });
      const cast = castFrom(d.credits);
      return { id: item.id, kind: item.kind, votes: d.vote_count ?? item.votes, popularity: d.popularity ?? item.popularity,
        people: cast.map((c) => c.name), keywords: (d.keywords?.keywords ?? []).map((k) => k.name),
        title: d.title, year: yearOf(d.release_date), overview: d.overview ?? '',
        poster: img(d.poster_path, 'w500'), backdrop: img(d.backdrop_path, 'w1280'), voteAverage: d.vote_average ?? item.voteAverage,
        imdbId: d.imdb_id ?? '', certification: movieExtras(d).certification, genres: (d.genres ?? []).map((g) => g.name), runtime: d.runtime || null,
        logo: pickLogo(d.images?.logos), tagline: d.tagline ?? '', cast, language: d.original_language ?? '', releaseDate: d.release_date ?? null,
        homeRelease: d.release_dates?.results?.flatMap(r => r.release_dates)
          .filter(r => r.type === 4 || r.type === 5).map(r => r.release_date?.slice(0, 10)).filter((date): date is string => !!date).sort()[0] ?? null,
        seasons: [], status: d.status ?? '', nextSeason: null, lastSeason: null, lastEpisode: null };
    }
    const d = await request<TmdbTv>(`/tv/${item.id}`, { append_to_response: 'external_ids,content_ratings,credits,images,keywords', include_image_language: 'en,null' });
    const cast = castFrom(d.credits, d.created_by);
    return { id: item.id, kind: item.kind, votes: d.vote_count ?? item.votes, popularity: d.popularity ?? item.popularity,
      people: cast.map((c) => c.name), keywords: (d.keywords?.results ?? []).map((k) => k.name),
      title: d.name, year: yearOf(d.first_air_date), overview: d.overview ?? '',
      poster: img(d.poster_path, 'w500'), backdrop: img(d.backdrop_path, 'w1280'), voteAverage: d.vote_average ?? item.voteAverage,
      imdbId: d.external_ids?.imdb_id ?? '', certification: seriesExtras(d).certification,
      genres: (d.genres ?? []).map((g) => g.name), runtime: d.episode_run_time?.[0] || null, status: d.status ?? '',
      logo: pickLogo(d.images?.logos), tagline: d.tagline ?? '', cast, language: d.original_language ?? '',
      releaseDate: d.first_air_date ?? null, totalEpisodes: d.number_of_episodes, networks: (d.networks ?? []).map((n) => n.name),
      seasons: (d.seasons ?? []).filter((s) => s.season_number > 0).map((s) => ({
        number: s.season_number, name: s.name, count: s.episode_count, airDate: s.air_date ?? null,
      })), nextSeason: d.next_episode_to_air?.season_number ?? null,
      lastSeason: d.last_episode_to_air?.season_number ?? null, lastEpisode: d.last_episode_to_air?.episode_number ?? null };
  }

  async function getCatalogSeason(detail: CatalogDetail, season: number): Promise<CatalogSeason> {
    const episodes = [...(await getSeasonEpisodes(detail.id, season)).values()].sort((a, b) => a.episode_number - b.episode_number);
    const declared = detail.seasons.find((s) => s.number === season)?.count ?? 0;
    // An aired list alone cannot establish that an ongoing season has finished.
    const closed = ['Ended', 'Canceled'].includes(detail.status)
      || (detail.nextSeason != null && detail.nextSeason > season)
      || (detail.lastSeason != null && detail.lastSeason > season);
    const today = localDateKey();
    const complete = closed && declared > 0 && episodes.length === declared
      && episodes.every((e) => !!e.air_date && e.air_date < today)
      && new Set(episodes.map((e) => e.episode_number)).size === declared;
    return { episodes, complete };
  }

  async function storeStudios(kind: string, d: TmdbMovie | TmdbTv) {
    if (!d.production_companies?.length) return;
    try {
      await cache.studios?.(kind + ':' + d.id, d.production_companies.map((c) => c.name));
    } catch (error) {
      console.warn('Studio cache', error);
    }
  }

  async function artworkOptions(kind: 'movie' | 'tv', id: number) {
    const data = await request<Record<string, TmdbImage[]>>(`/${kind}/${id}/images`);
    const urls = (type: string, size: 'w500' | 'w1280') =>
      (data[type] ?? [])
        .filter((i) => type !== 'logos' || i.file_path.endsWith('.png'))
        .sort((a, b) => Number(b.iso_639_1 === 'en') - Number(a.iso_639_1 === 'en'))
        .slice(0, 80)
        .map((i) => img(i.file_path, size)!);
    return { poster: urls('posters', 'w500'), backdrop: urls('backdrops', 'w1280'), logo: urls('logos', 'w500') };
  }

  return {
    setApiKey,
    validateApiKey,
    findMovie,
    getMovieDetails,
    getTrailerCandidates,
    getMovieExtras,
    getSeriesExtras,
    getCollection,
    searchPeople,
    getPerson,
    getWikidataId,
    getImdbId,
    findSeries,
    getSeriesDetails,
    getSeasonEpisodes,
    searchTitles,
    getCatalog,
    getRecommendations,
    getPersonTitles,
    getCatalogLogo,
    getCatalogDetail,
    getCatalogSeason,
    artworkOptions,
  };
}
