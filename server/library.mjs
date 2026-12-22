import { sep } from 'node:path';
import { formatRemaining, versionLabel } from '../src/store/selectors.ts';
import { identity, shuffled } from '../src/lib/library.ts';
import { strings } from '../src/lib/libraryChanges.ts';
import { requireValue, unique } from './state.mjs';

const fraction = (f) => (f.duration ? Math.min(1, f.resume / f.duration) : 0);
const best = (a, b) => (b.info?.width ?? 0) - (a.info?.width ?? 0) || b.bytes - a.bytes;
const version = (f) => ({
  id: f.id,
  progress: fraction(f),
  watched: f.watched,
  label: versionLabel({ ...f.info?.tech, file_size: f.bytes }),
});
const date = (f) => (f.stamp ? new Date(f.stamp).toISOString() : null);
const kindOf = (f) => (f.type === 'movie' ? 'movie' : 'tv');
const folder = (f) => (f.relative.includes(sep) ? f.relative.split(sep)[0] : 'Media');
export const target = (f) => ({ key: f.key, label: f.label, id: f.id, type: f.type, resume: f.watched ? 0 : f.resume });

export function watchDetails(f, t) {
  return {
    media_type: f.type,
    title: f.episodeName || f.label,
    series_id: f.type === 'movie' ? null : t.id,
    series_title: f.type === 'movie' ? null : t.item.title,
    genres: JSON.stringify(t.item.genres),
    season_number: f.season,
    episode_number: f.episode,
    poster: t.item.poster,
    tmdb_id: t.item.tmdbId,
    release_year: t.item.year,
  };
}

function itemFor(f, details, edit, art) {
  const d = {
    ...details,
    ...Object.fromEntries(Object.entries(f.local).filter(([, v]) => v != null)),
    ...edit,
    ...art,
  };
  return {
    key: f.key,
    kind: kindOf(f),
    title: d.title || f.title,
    year: d.year ?? f.year,
    overview: d.overview ?? '',
    tmdbId: d.tmdbId ?? null,
    imdbId: d.imdbId ?? null,
    imdbRating: d.imdbRating ?? null,
    rtScore: d.rtScore ?? null,
    metacritic: d.metacritic ?? null,
    poster: d.poster ?? null,
    backdrop: d.backdrop ?? null,
    logo: d.logo ?? null,
    certification: d.certification ?? null,
    tagline: d.tagline ?? null,
    runtime: d.runtime ?? null,
    seasonCount: 0,
    genres: d.genres ?? [],
    status: d.status ?? null,
    metadata: edit,
    stinger: d.stinger ?? null,
  };
}

function prepareTitle(t, states, listed) {
  const { item, files } = t;
  const movie = item.kind === 'movie';
  files.sort((a, b) => a.season - b.season || a.episode - b.episode || best(a, b));
  const versions = new Map();
  for (const f of files) {
    const state = states.get(f.id);
    const signature = movie ? 'movie' : f.season + '-' + f.episode;
    Object.assign(f, {
      key: item.key,
      duration: f.info?.duration || state?.duration || 0,
      resume: state?.seconds ?? 0,
      stamp: state?.stamp ?? 0,
      watched: !!state && state.seconds >= state.duration * 0.9,
      signature,
    });
    if (!versions.has(signature)) versions.set(signature, []);
    versions.get(signature).push(f);
    if (f.combined) {
      const parts = f.combined.flatMap((n) => t.details.episodes?.[f.season + '-' + n] ?? []);
      f.episodeName ||=
        parts
          .map((p) => p.title)
          .filter(Boolean)
          .join(' / ') || 'Episodes ' + f.combined.join('–');
      if (parts.length > 1)
        f.episodeData = { ...f.episodeData, runtime: parts.reduce((sum, ep) => sum + (ep.runtime ?? 0), 0) };
    }
    f.episodeName ||= t.details.episodes?.[signature]?.title;
    f.label = movie
      ? item.title
      : item.title + ' · S' + f.season + ':E' + f.episode + (f.episodeName ? ' · ' + f.episodeName : '');
  }
  const ordered = [...versions.values()].map((group) => group.slice().sort((a, b) => b.stamp - a.stamp)[0]);
  const last = ordered.reduce((a, b) => (a.stamp > b.stamp ? a : b));
  const next = last.stamp && last.watched ? ordered[ordered.indexOf(last) + 1] : null;
  const current =
    last.stamp && !last.watched
      ? last
      : next && !next.watched
        ? next
        : (ordered.find((f) => !f.watched && (movie || f.season > 0)) ?? ordered.find((f) => !f.watched) ?? ordered[0]);
  item.libraries = unique(files.map(folder));
  item.badges = unique([current.info?.resolution, current.info?.hdr, current.info?.tech?.audio_codec]);
  item.seasonCount = movie ? 0 : new Set(ordered.map((f) => f.season)).size;
  item.watched = ordered.every((f) => f.watched);
  item.lastWatchedAt = date(last);
  item.myList = listed.has(item.key) || listed.has(identity(item)) || files.some((f) => listed.has(f.sourceKey));
  item.progress = current.watched ? 0 : fraction(current);
  if (item.lastWatchedAt && !item.watched)
    item.hint = [
      !movie && 'S' + current.season + ':E' + current.episode,
      current.duration > 0 && formatRemaining(current.duration - current.resume),
    ]
      .filter(Boolean)
      .join(' · ');
  if (movie) item.runtime = Math.round(current.duration / 60) || item.runtime;
  Object.assign(t, { current, ordered, versions });
}

function factsFor(t, p, subtitles) {
  const { files, ordered, item } = t;
  const tech = files.slice().sort(best)[0].info;
  const tracks = (key) => unique(files.flatMap((f) => f.info?.[key] ?? []));
  const sub = files.map((f) => [
    ...(f.info?.subtitles ?? []),
    ...f.subs.filter((s) => !s.forced).map((s) => s.lang),
    ...(subtitles.get(String(f.id)) ?? []).map((s) => s.language),
  ]);
  return {
    added: files.reduce((a, b) => (a.added > b.added ? a : b)).added,
    last: item.lastWatchedAt,
    library: item.libraries,
    partial: ordered.some((f) => !f.watched && f.resume > 0),
    tags: item.metadata?.tags ?? t.details.tags,
    edition: item.metadata?.edition ?? t.details.edition,
    sortTitle: item.metadata?.sortTitle ?? t.details.sortTitle,
    score: item.imdbRating ?? t.details.voteAverage,
    minutes: ordered.reduce((n, f) => n + f.duration, 0) / 60,
    left: ordered.reduce((n, f) => n + (f.watched ? 0 : Math.max(0, f.duration - f.resume)), 0) / 60,
    episodes: item.kind === 'tv' ? ordered.length : undefined,
    copies: files.length > ordered.length,
    bytes: files.reduce((n, f) => n + f.bytes, 0),
    locations: p.role === 'admin' ? item.libraries : undefined,
    resolution: tech?.resolution,
    video: tech?.video,
    hdr: tech?.hdr,
    audio: tracks('audio'),
    sound: tracks('sound'),
    subtitles: unique(sub.flat()),
    missingSubs: files.some((f, i) => f.info && !sub[i].length),
    people: t.people.map((person) => person.name),
    directors: t.crew.map((person) => person.name),
    studios: t.details.studios,
    collection: t.details.collection?.id,
    complete:
      !!t.details.totalEpisodes &&
      ordered.filter((f) => f.season > 0).length >= t.details.totalEpisodes &&
      /^(Ended|Canceled)$/i.test(item.status),
  };
}

/** A projection belongs to exactly one authenticated profile and one request. No paths or hidden files are serialized. */
export function libraryFor(store, index, metadata, p) {
  const states = new Map(
    store.db
      .prepare('SELECT * FROM progress WHERE profile=?')
      .all(p.id)
      .map((r) => [r.id, r])
  );
  const listed = new Set(store.rows('listed', p.id).map(([key]) => key));
  const edits = new Map(store.rows('edits'));
  const overrides = new Map(store.rows('art'));
  const titles = new Map(),
    files = new Map(),
    groups = new Map();
  for (const raw of index.files.values()) {
    if (raw.type === 'track' || !index.allowed(raw, p)) continue;
    const f = { ...raw, sourceKey: raw.key };
    const details = metadata.get(f);
    const dated = f.airDate && details?.byDate?.[f.airDate];
    if (dated) {
      f.season = dated.season;
      f.episode = dated.episode;
    }
    const ref = identity({ key: f.key, kind: kindOf(f), tmdbId: f.local.tmdbId || details?.tmdbId });
    let title = groups.get(ref);
    if (!title) {
      const info = { ...details, ...f.local };
      const edit = edits.get(ref) ?? edits.get(f.key);
      const item = itemFor(f, details, edit, overrides.get(ref) ?? overrides.get(f.key));
      title = {
        item,
        id: Number(item.key.split('-')[1]),
        details: info,
        people: info.people ?? [],
        crew: info.crew ?? [],
        files: [],
      };
      groups.set(ref, title);
      titles.set(ref, title);
    }
    titles.set(f.key, title);
    title.files.push(f);
    files.set(f.id, f);
  }
  const values = [...groups.values()];
  for (const title of values) prepareTitle(title, states, listed);
  const all = values.map((t) => t.item);
  const continuing = all
    .filter((t) => t.lastWatchedAt && !t.watched)
    .sort((a, b) => b.lastWatchedAt.localeCompare(a.lastWatchedAt));
  const featured = all.find((t) => t.backdrop && !t.watched) ?? all.find((t) => t.poster) ?? null;
  const rows = [
    { title: 'Continue Watching', items: continuing },
    { title: 'My List', items: all.filter((t) => t.myList) },
  ];
  const rowsByKey = (key) => {
    const t = titles.get(key);
    requireValue(t, 404, 'Title unavailable.');
    return t;
  };
  const file = (id, type) => {
    const f = files.get(id);
    requireValue(f && f.type === type, 404, 'File unavailable.');
    return f;
  };
  function detail(key) {
    const { item, people, crew, files, versions, current, ordered, details } = rowsByKey(key);
    const movie = item.kind === 'movie';
    const collection = details.collection;
    const episodes = movie
      ? []
      : ordered.map((f) => {
          const ep = { ...details.episodes?.[f.signature], ...f.episodeData };
          const group = versions.get(f.signature);
          return {
            ...target(f),
            title: f.episodeName || 'Episode ' + f.episode,
            season: f.season,
            episode: f.episode,
            overview: ep.overview ?? null,
            still: ep.still ?? null,
            runtime: Math.round(f.duration / 60) || ep.runtime || null,
            watched: f.watched,
            progress: fraction(f),
            versions: group.length > 1 ? group.map(version) : undefined,
          };
        });
    const similar = all.filter((i) => i !== item && i.genres.some((g) => item.genres.includes(g))).slice(0, 18);
    return {
      item,
      play: target(current),
      episodes,
      cast: people.map((person) => person.name),
      people,
      crew,
      similar,
      versions: movie && files.length > 1 ? files.map(version) : undefined,
      collection: collection
        ? {
            name: collection.name,
            items: values
              .filter((t) => t.item !== item && t.details.collection?.id === collection.id)
              .map((t) => t.item),
          }
        : null,
    };
  }
  const technical = () => {
    const facts = {},
      franchises = new Map();
    const subtitles = new Map(store.rows('subtitles'));
    for (const t of values) {
      facts[identity(t.item)] = factsFor(t, p, subtitles);
      const group = t.details.collection;
      if (group)
        franchises.set(group.id, { ...group, parts: p.maturity === 'all' && !p.folders ? (group.parts ?? []) : [] });
    }
    return { facts, franchises: [...franchises.values()] };
  };
  function queue(request) {
    requireValue(
      strings(request?.keys, 10000) &&
        (!request.episodes || ['all', 'watched', 'unwatched', 'one'].includes(request.episodes)) &&
        (request.season == null || (Number.isInteger(request.season) && request.season >= 0))
    );
    const tracks = [...new Set(request.keys)].flatMap((k) => {
      if (k.startsWith('episode-')) {
        const f = files.get(Number(k.slice(8)));
        return f?.type === 'episode' ? [{ ...target(f), key: k }] : [];
      }
      const t = titles.get(k);
      if (!t) return [];
      if (!request.episodes || t.item.kind === 'movie') return [{ ...target(t.current), key: identity(t.item) }];
      return t.ordered
        .filter(
          (f) =>
            (request.season == null || request.season === f.season) &&
            (request.episodes !== 'watched' || f.watched) &&
            (request.episodes !== 'unwatched' || !f.watched)
        )
        .map((f) => ({ ...target(f), resume: 0 }));
    });
    const ordered = request.episodes ? shuffled(tracks) : tracks;
    return request.first || request.episodes === 'one' ? ordered.slice(0, 1) : ordered;
  }
  return {
    titles,
    files,
    values,
    edits,
    overrides,
    all,
    continuing,
    rows,
    featured,
    technical,
    queue,
    detail,
    file,
    title: rowsByKey,
  };
}
