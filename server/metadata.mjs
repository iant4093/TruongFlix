import { createTmdb, TmdbError } from '../src/lib/tmdb.ts';
import { ApiError } from '../src/lib/apiError.ts';
import { requireValue } from './state.mjs';

const kind = (f) => (f.type === 'movie' ? 'movie' : 'tv');
const preparePeople = (list) =>
  list.map((person) => ({
    name: person.name,
    id: person.id,
    role: person.job || person.character || null,
    photo: person.profile_path ?? null,
  }));
export function card(item) {
  return {
    id: item.tmdbId ?? item.id,
    kind: item.kind,
    title: item.title,
    year: item.year ?? null,
    poster: item.poster ?? null,
    backdrop: item.backdrop ?? null,
    overview: item.overview ?? '',
    voteAverage: item.voteAverage ?? item.imdbRating ?? 0,
    genres: item.genres ?? [],
    logo: item.logo ?? null,
  };
}
export function publicError(error) {
  if (error instanceof TmdbError)
    throw new ApiError(
      503,
      error.status === 401 ? 'Check the TMDB key on the server.' : 'The catalog is unavailable. Please try again.'
    );
  throw error;
}

/** Read-only file shares stay read-only. Keep matches, episode summaries and edits in the data volume. */
export function createMetadata(store, { tmdbKey = '', fetcher = fetch }, signal, updated) {
  const enabled = !!tmdbKey.trim();
  const records = new Map(store.rows('metadata'));
  const matches = new Map();
  let files;
  const groups = new Map();
  const tmdb = createTmdb({
    fetch: (url, options) =>
      fetcher(url, { ...options, redirect: 'error', signal: AbortSignal.any([signal, options.signal]) }),
    async studios(key, studios) {
      if (!signal.aborted) store.put('studios', 0, key, studios);
    },
  });
  tmdb.setApiKey(tmdbKey);
  const get = (f) => {
    const cached = records.get(f.key)?.value;
    return f.local.tmdbId && cached?.tmdbId !== f.local.tmdbId ? null : cached;
  };
  function save(p, item, value) {
    const hit = card(item);
    if (hit.id) store.put('saved', p.id, hit.kind + ':' + hit.id, value ? hit : null, 5000);
  }
  async function match(f, group) {
    const movie = kind(f) === 'movie';
    const id =
      f.local.tmdbId ??
      (movie
        ? await tmdb.findMovie(f.local.title || f.title, f.year)
        : await tmdb.findSeries(f.local.title || f.title, f.year));
    if (!id || signal.aborted) return null;
    const d = movie ? await tmdb.getMovieDetails(id) : await tmdb.getSeriesDetails(id, false);
    if (signal.aborted) return;
    const extras = d.extras ?? {};
    const people = preparePeople(d.cast_crew.filter((c) => !c.job));
    const crew = preparePeople(d.cast_crew.filter((c) => c.job));
    const value = {
      tmdbId: id,
      kind: kind(f),
      title: d.title,
      year: d.year,
      overview: d.overview,
      tagline: d.tagline,
      runtime: d.runtime,
      voteAverage: d.vote_average,
      genres: d.genres,
      poster: d.poster_path,
      backdrop: d.backdrop_path,
      logo: d.logo_path,
      imdbId: d.imdb_id,
      people,
      crew,
      studios: store.read('studios', 0, kind(f) + ':' + id),
      certification: extras.certification,
      status: extras.tmdb_status,
      stinger: extras.stinger || null,
    };
    if (extras.collection_id) {
      const collection = await tmdb.getCollection(extras.collection_id).catch(() => null);
      value.collection = {
        id: extras.collection_id,
        name: extras.collection_name,
        art: collection?.backdrop_path ?? collection?.poster_path,
        parts: collection?.parts ?? [],
      };
    }
    if (!movie) {
      const wanted = new Set(group?.dates);
      const seasons = group?.seasons ?? new Set();
      const loaded = new Set();
      value.episodes = {};
      value.byDate = {};
      async function readSeason(n) {
        if (signal.aborted || loaded.has(n)) return;
        loaded.add(n);
        const episodes = await tmdb.getSeasonEpisodes(id, n, false);
        for (const [number, ep] of episodes) {
          const dated = wanted.delete(ep.air_date);
          if (dated) value.byDate[ep.air_date] = { season: n, episode: number };
          if (dated || seasons.has(n))
            value.episodes[n + '-' + number] = {
              title: ep.title,
              overview: ep.overview,
              runtime: ep.runtime,
              still: ep.still_path,
            };
        }
      }
      for (const n of seasons) await readSeason(n);
      // Daily shows can be filed by broadcast date. Resolve each season once,
      // newest first, stopping as soon as every date in the folder has a match.
      for (let n = Math.min(200, d.number_of_seasons || 1); n > 0 && wanted.size && !signal.aborted; n--)
        await readSeason(n);
      if ([...seasons].filter((n) => n > 0).length >= d.number_of_seasons)
        value.totalEpisodes = Object.keys(value.episodes).filter((key) => !key.startsWith('0-')).length;
    }
    return value;
  }
  function refresh(f) {
    requireValue(enabled, 409, 'Set TF_TMDB_KEY on the server to refresh from TMDB.');
    if (matches.has(f.key)) return matches.get(f.key);
    const batch = files;
    const group = groups.get(f.key);
    const task = match(f, group)
      .then((value) => {
        if (signal.aborted || batch !== files) return;
        const row = { checked: Date.now(), scope: group?.scope, value };
        records.set(f.key, row);
        store.put('metadata', 0, f.key, row);
        updated();
        return value;
      })
      .catch(publicError)
      .finally(() => matches.delete(f.key));
    matches.set(f.key, task);
    return task;
  }
  function scan(batch) {
    files = batch;
    if (!enabled) return;
    groups.clear();
    for (const f of batch.values()) {
      if (f.type === 'track') continue;
      if (!groups.has(f.key)) groups.set(f.key, { file: f, seasons: new Set(), dates: new Set() });
      const group = groups.get(f.key);
      if (f.airDate) group.dates.add(f.airDate);
      else if (f.type === 'episode') group.seasons.add(f.season);
    }
    for (const group of groups.values()) {
      const f = group.file;
      group.scope = JSON.stringify([
        f.local.tmdbId,
        f.local.title || f.title,
        f.year,
        [...group.seasons].sort(),
        [...group.dates].sort(),
      ]);
    }
    // One title at a time. Startup and local playback never wait for an online lookup.
    void (async () => {
      for (const { file: f, scope } of groups.values()) {
        if (signal.aborted || files !== batch) return;
        const cached = records.get(f.key);
        if (cached && cached.scope === scope && Date.now() - cached.checked < (cached.value ? 7 : 1) * 86400000)
          continue;
        try {
          await refresh(f);
        } catch (e) {
          if (e.status === 503) return;
        }
      }
    })().catch(() => {});
  }
  async function artwork(f, item) {
    const result =
      enabled && item.tmdbId
        ? await tmdb.artworkOptions(item.kind, item.tmdbId)
        : { poster: [], backdrop: [], logo: [] };
    for (const field of Object.keys(result)) {
      const path = get(f)?.[field];
      if (path && !result[field].includes(path)) result[field].unshift(path);
    }
    return result;
  }
  return { enabled, tmdb, get, scan, save, refresh, artwork };
}
