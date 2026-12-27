import { lastContiguousEpisode } from '../lib/episodeNumbers.ts';
import { formatDuration } from '../lib/format.ts';
import type {
  CastMember,
  ContinueEntry,
  EpisodeRow,
  Maturity,
  MediaItem,
  MovieRow,
  MovieVersion,
  NextEpisode,
  PlayTarget,
  SeasonRating,
  SeriesRow,
  TechInfo,
} from '../types/media';
import { formatSize, parseMediaInfo } from '../services/mediainfo.ts';
import { airDayLabel, daysUntil } from '../services/airdates.ts';

const parseJson = <T,>(s: string | null, fallback: T): T => {
  if (!s) return fallback;
  try {
    return JSON.parse(s) as T;
  } catch {
    return fallback;
  }
};

/** Libraries scanned earlier stored full-size `original` backdrops; w1280 is plenty for any screen here. */
const backdropUrl = (url: string | null) => (url ? url.replace('/t/p/original/', '/t/p/w1280/') : url);

const RES_RANK: Record<string, number> = { '4K': 3, HD: 2, '720p': 1 };
const resRank = (r: string | null) => (r ? (RES_RANK[r] ?? 0) : 0);

function bestTech(rows: TechInfo[]): TechInfo {
  const out: TechInfo = { resolution: null, video_codec: null, hdr_format: null, audio_codec: null };
  for (const r of rows) {
    if (resRank(r.resolution) > resRank(out.resolution)) out.resolution = r.resolution;
    if (!out.hdr_format || r.hdr_format === 'Dolby Vision') out.hdr_format = r.hdr_format ?? out.hdr_format;
    out.video_codec ??= r.video_codec;
    if (!out.audio_codec || (r.audio_codec?.length ?? 0) > out.audio_codec.length) out.audio_codec = r.audio_codec ?? out.audio_codec;
  }
  return out;
}

const techOf = (r: TechInfo): TechInfo => ({ resolution: r.resolution, video_codec: r.video_codec, hdr_format: r.hdr_format, audio_codec: r.audio_codec });

export function versionLabel(m: TechInfo & { file_size: number | null }): string {
  const res = m.resolution === 'HD' ? '1080p' : m.resolution;
  return [res ?? 'Unknown quality', m.hdr_format, m.video_codec, formatSize(m.file_size)].filter(Boolean).join(' · ');
}

const qualityScore = (r: MovieRow | EpisodeRow) => resRank(r.resolution) * 10 + (r.hdr_format === 'Dolby Vision' ? 3 : r.hdr_format ? 2 : 0) + (r.file_size ?? 0) / 1e13;

function movieToItem(m: MovieRow, all: MovieRow[] = [m]): MediaItem {
  const versions: MovieVersion[] = [...all]
    .sort((a, b) => qualityScore(b) - qualityScore(a))
    .map((v) => ({ id: v.id, filePath: v.file_path, label: versionLabel(v), tech: techOf(v), fileSize: v.file_size }));
  return {
    metadata:m.metadata, libraries:[...new Set(all.flatMap(row=>row.libraries??[]))],
    key: `movie-${m.id}`,
    kind: 'movie',
    id: m.id,
    tmdbId: m.tmdb_id,
    title: m.title,
    year: m.year,
    overview: m.overview ?? '',
    tagline: m.tagline,
    voteAverage: m.vote_average ?? 0,
    genres: parseJson<string[]>(m.genres, []),
    cast: parseJson<CastMember[]>(m.cast_crew, []),
    poster: m.poster_path,
    backdrop: backdropUrl(m.backdrop_path),
    logo: m.logo_path,
    runtime: m.runtime,
    seasonCount: 0,
    episodeCount: 0,
    tech: { resolution: m.resolution, video_codec: m.video_codec, hdr_format: m.hdr_format, audio_codec: m.audio_codec },
    myList: all.some((version) => !!version.my_list),
    createdAt: m.created_at,
    lastWatchedAt: m.last_watched_at,
    matched: m.tmdb_id != null,
    imdbId: m.imdb_id || null,
    imdbRating: m.imdb_rating ?? null,
    imdbVotes: m.imdb_votes ?? null,
    imdbSeasons: {},
    rtScore: m.rt_score ?? null,
    metacritic: m.metacritic ?? null,
    stinger: m.stinger === 'during' || m.stinger === 'after' || m.stinger === 'both' ? m.stinger : null,
    certification: m.certification || null,
    trailerKey: m.trailer_key || null,
    collectionId: m.collection_id || null,
    collectionName: m.collection_name,
    tmdbStatus: null,
    nextEpisode: null,
    tmdbSeasons: 0,
    versions,
    mediaInfo: parseMediaInfo(m.media_info),
    filePath: m.file_path,
    rawFilename: m.raw_filename,
    progressSeconds: m.progress_seconds ?? 0,
    durationSeconds: m.duration_seconds ?? 0,
    watched: !!m.watched,
  };
}

function seriesToItem(s: SeriesRow, eps: EpisodeRow[]): MediaItem {
  const seasons = new Set(eps.map((e) => e.season_number));
  const { episodes } = episodeChoices(eps);
  return {
    metadata:s.metadata, libraries:[...new Set(eps.flatMap(row=>row.libraries??[]))],
    key: `tv-${s.id}`,
    kind: 'tv',
    id: s.id,
    tmdbId: s.tmdb_id > 0 ? s.tmdb_id : null,
    title: s.title,
    year: s.year,
    overview: s.overview ?? '',
    tagline: null,
    voteAverage: s.vote_average ?? 0,
    genres: parseJson<string[]>(s.genres, []),
    cast: parseJson<CastMember[]>(s.cast_crew, []),
    poster: s.poster_path,
    backdrop: backdropUrl(s.backdrop_path),
    logo: s.logo_path,
    runtime: null,
    seasonCount: seasons.size,
    episodeCount: episodes.length,
    tech: bestTech(eps),
    myList: !!s.my_list,
    createdAt: s.created_at,
    lastWatchedAt: s.last_watched_at,
    matched: s.tmdb_id > 0,
    imdbId: s.imdb_id || null,
    imdbRating: s.imdb_rating ?? null,
    imdbVotes: s.imdb_votes ?? null,
    imdbSeasons: parseJson<Record<number, SeasonRating>>(s.imdb_season_ratings, {}),
    rtScore: s.rt_score ?? null,
    metacritic: s.metacritic ?? null,
    stinger: null,
    certification: s.certification || null,
    trailerKey: s.trailer_key || null,
    collectionId: null,
    collectionName: null,
    tmdbStatus: s.tmdb_status,
    nextEpisode: parseJson<NextEpisode | null>(s.next_episode, null),
    tmdbSeasons: s.tmdb_id > 0 ? s.number_of_seasons : 0,
    versions: [],
    mediaInfo: null,
    filePath: null,
    rawFilename: null,
    progressSeconds: 0,
    durationSeconds: 0,
    watched: episodes.length > 0 && episodes.every((e) => !!e.watched),
  };
}

/** One movie card from every file sharing its TMDB id (or a single unmatched file). The card shows
 * the copy watched most recently (a copy finished months ago used to win over the one in progress,
 * dropping the film from Continue Watching), otherwise the highest quality. */
export function buildMovieItem(rows: MovieRow[], blocked?: ReadonlySet<string>): MediaItem {
  const better = (a: MovieRow, b: MovieRow) => {
    if (blocked?.has(a.file_path) !== blocked?.has(b.file_path)) return !blocked?.has(b.file_path);
    const [x, y] = [a.last_watched_at ?? '', b.last_watched_at ?? ''];
    if (x !== y) return y > x;
    return qualityScore(b) > qualityScore(a);
  };
  return movieToItem(rows.reduce((a, b) => (better(a, b) ? b : a)), rows);
}

export const buildSeriesItem = seriesToItem;

/** Builds unified items. Duplicate movie files sharing a TMDB id collapse into one card. */
export function buildItems(movies: MovieRow[], series: SeriesRow[], episodesBySeries: Map<number, EpisodeRow[]>, blocked?: ReadonlySet<string>): MediaItem[] {
  const groups = new Map<number, MovieRow[]>();
  const singles: MovieRow[] = [];
  for (const m of movies) {
    if (m.tmdb_id == null) singles.push(m);
    else {
      const list = groups.get(m.tmdb_id);
      if (list) list.push(m);
      else groups.set(m.tmdb_id, [m]);
    }
  }
  const items = [
    ...[...groups.values()].map((rows) => buildMovieItem(rows, blocked)),
    ...singles.map((m) => movieToItem(m)),
  ];
  for (const s of series) items.push(seriesToItem(s, episodesBySeries.get(s.id) ?? []));
  return items;
}

export function groupEpisodes(episodes: EpisodeRow[]): Map<number, EpisodeRow[]> {
  const map = new Map<number, EpisodeRow[]>();
  for (const e of episodes) {
    const list = map.get(e.series_id);
    if (list) list.push(e);
    else map.set(e.series_id, [e]);
  }
  for (const list of map.values()) list.sort((a, b) => a.season_number - b.season_number || a.episode_number - b.episode_number);
  return map;
}

export const epLabel = (e: Pick<EpisodeRow, 'season_number' | 'episode_number'>) => `S${e.season_number}:E${e.episode_number}`;

export function episodeVersions(episode: EpisodeRow, episodes: readonly EpisodeRow[]): EpisodeRow[] {
  return episodes.filter((row) => sameEpisode(row, episode));
}

function preferredEpisode(a: EpisodeRow, b: EpisodeRow) {
  const at = a.watch_changed_at ?? a.last_watched_at ?? '';
  const bt = b.watch_changed_at ?? b.last_watched_at ?? '';
  if (at !== bt) return bt > at ? b : a;
  if (!!a.watched !== !!b.watched) return b.watched ? b : a;
  if (!!a.progress_seconds !== !!b.progress_seconds) return b.progress_seconds ? b : a;
  return qualityScore(b) > qualityScore(a) ? b : a;
}

export function episodeChoices(rows: EpisodeRow[], blocked?: ReadonlySet<string>) {
  const episodes: EpisodeRow[] = [];
  const versions = new Map<number, EpisodeRow[]>();
  for (let start = 0; start < rows.length;) {
    let end = start + 1;
    while (end < rows.length && sameEpisode(rows[start], rows[end])) end++;
    if (end === start + 1) {
      episodes.push(rows[start]);
    } else {
      const copies = rows.slice(start, end);
      const ready = blocked?.size ? copies.filter((copy) => !blocked.has(copy.file_path)) : copies;
      const preferred = (ready.length ? ready : copies).reduce(preferredEpisode);
      episodes.push(preferred);
      versions.set(preferred.id, copies);
    }
    start = end;
  }
  return { episodes, versions };
}

export function followingEpisode(current: EpisodeRow, rows: EpisodeRow[], blocked?: ReadonlySet<string>) {
  const { episodes } = episodeChoices(rows, blocked);
  const index = episodes.findIndex((entry) => sameEpisode(entry, current));
  if (index < 0) return undefined;
  const last = lastContiguousEpisode(current);
  const next = episodes.find((row, i) => i > index &&
    (row.season_number !== current.season_number || row.episode_number > last));
  if (!next || blocked?.has(next.file_path) || current.season_number < 1) return undefined;
  if (next.season_number === current.season_number && next.episode_number === last + 1) return next;
  // Season boundaries are checked against the episode guide before autoplay.
  if (next.season_number === current.season_number + 1 && next.episode_number === 1) return next;
}

export function episodeTarget(e: EpisodeRow, series: { title: string }): PlayTarget {
  return {
    type: 'episode',
    id: e.id,
    filePath: e.file_path,
    startTime: e.watched ? 0 : (e.progress_seconds ?? 0),
    label: `${series.title} · ${epLabel(e)} “${e.title}”`,
  };
}

/**
 * TV "Next Up": the in-progress episode, or — if the last-watched episode was completed —
 * the following episode (SxxE(xx+1), rolling over to S(xx+1)E01).
 */
export function nextUpEpisode(rows: EpisodeRow[], blocked?: ReadonlySet<string>): EpisodeRow | null {
  return nextUpChoice(episodeChoices(rows, blocked).episodes);
}

function nextUpChoice(eps: EpisodeRow[]): EpisodeRow | null {
  const touched = eps.filter((e) => e.last_watched_at);
  if (!touched.length) return null;
  const follows = (a: EpisodeRow, b: EpisodeRow) =>
    a.season_number > b.season_number || (a.season_number === b.season_number && a.episode_number > b.episode_number);
  const moreRecent = (a: EpisodeRow, b: EpisodeRow) => {
    const at = a.last_watched_at ?? '';
    const bt = b.last_watched_at ?? '';
    return bt > at || (bt === at && !!a.watched && !!b.watched && follows(b, a)) ? b : a;
  };
  const last = touched.reduce(moreRecent);
  if (!last.watched && last.progress_seconds > 0) return last;
  if (!last.watched) return null;
  // A special watched last (S00, listed first) says nothing about where the series is: Next Up
  // follows the latest regular episode watched (it used to jump back to S1E1).
  const base =
    last.season_number === 0
      ? touched.filter((e) => e.season_number > 0).reduce<EpisodeRow | null>((a, b) => a ? moreRecent(a, b) : b, null)
      : last;
  if (!base) return null;
  if (!base.watched && base.progress_seconds > 0) return base;
  return eps.find((e) => follows(e, base) && !e.watched) ?? null;
}

/** Two files of the same episode (different copies or qualities). */
export const sameEpisode = (a: EpisodeRow, b: EpisodeRow) => a.series_id === b.series_id && a.season_number === b.season_number && a.episode_number === b.episode_number;

/** What "Play" on a series should start: Next Up, otherwise the first regular episode. */
export function seriesPlayEpisode(rows: EpisodeRow[], blocked?: ReadonlySet<string>): EpisodeRow | null {
  const { episodes: eps } = episodeChoices(rows, blocked);
  return nextUpChoice(eps) ?? eps.find((e) => e.season_number > 0 && !e.watched) ?? eps.find((e) => e.season_number > 0) ?? eps[0] ?? null;
}

export function playTargetFor(item: MediaItem, episodesBySeries: Map<number, EpisodeRow[]>, blocked?: ReadonlySet<string>): PlayTarget | null {
  if (item.kind === 'movie') {
    if (!item.filePath) return null;
    return {
      type: 'movie',
      id: item.id,
      filePath: item.filePath,
      startTime: item.watched ? 0 : item.progressSeconds,
      label: item.title,
    };
  }
  const ep = seriesPlayEpisode(episodesBySeries.get(item.id) ?? [], blocked);
  return ep ? episodeTarget(ep, item) : null;
}

export function continueWatching(items: MediaItem[], episodesBySeries: Map<number, EpisodeRow[]>, blocked?: ReadonlySet<string>): ContinueEntry[] {
  const out: ContinueEntry[] = [];
  for (const item of items) {
    if (item.kind === 'movie') {
      if (item.watched || item.progressSeconds <= 0 || !item.lastWatchedAt) continue;
      const target = playTargetFor(item, episodesBySeries)!;
      const dur = item.durationSeconds || (item.runtime ?? 0) * 60;
      out.push({
        item,
        target,
        episode: null,
        progress: dur ? Math.min(1, item.progressSeconds / dur) : 0,
        remainingSeconds: Math.max(0, dur - item.progressSeconds),
        sortDate: item.lastWatchedAt,
      });
    } else {
      if (!item.lastWatchedAt) continue;
      const ep = nextUpEpisode(episodesBySeries.get(item.id) ?? [], blocked);
      if (!ep) continue;
      const dur = ep.duration_seconds || (ep.runtime ?? 0) * 60;
      const prog = ep.watched ? 0 : ep.progress_seconds;
      out.push({
        item,
        target: episodeTarget(ep, item),
        episode: ep,
        progress: dur ? Math.min(1, prog / dur) : 0,
        remainingSeconds: Math.max(0, dur - prog),
        sortDate: item.lastWatchedAt,
      });
    }
  }
  return out.sort((a, b) => b.sortDate.localeCompare(a.sortDate));
}

export function formatRuntime(minutes: number | null | undefined): string {
  return minutes ? formatDuration(minutes * 60) : '';
}

export function formatRemaining(seconds: number): string {
  const m = Math.round(seconds / 60);
  if (m <= 0) return '';
  if (m < 60) return `${m}m left`;
  return `${Math.floor(m / 60)}h ${m % 60}m left`;
}

/** Normalises TMDB TV genres ("Sci-Fi & Fantasy") onto movie-style row names. */
export function genreBuckets(genres: string[]): string[] {
  const out = new Set<string>();
  for (const g of genres) {
    if (g === 'Action & Adventure') out.add('Action & Adventure');
    else if (g === 'Action' || g === 'Adventure') out.add('Action & Adventure');
    else if (g === 'Sci-Fi & Fantasy') {
      out.add('Sci-Fi');
      out.add('Fantasy');
    } else if (g === 'Science Fiction') out.add('Sci-Fi');
    else if (g === 'War & Politics') out.add('War');
    else out.add(g);
  }
  return [...out];
}

export function seededShuffle<T>(arr: T[], seed: number): T[] {
  const a = [...arr];
  let s = seed || 1;
  for (let i = a.length - 1; i > 0; i--) {
    s = (s * 9301 + 49297) % 233280;
    const j = Math.floor((s / 233280) * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// ---------------------------------------------------------------------------
// Age ratings & profiles
// ---------------------------------------------------------------------------

const CERT_LEVEL: Record<string, number> = {
  G: 0, 'TV-Y': 0, 'TV-Y7': 0, 'TV-Y7-FV': 0, 'TV-G': 0,
  PG: 1, 'TV-PG': 1,
  'PG-13': 2, 'TV-14': 2,
  R: 3, 'NC-17': 3, 'TV-MA': 3, NR: 3, Unrated: 3,
};

/** Kids: G/PG/TV-PG and below. Teen: up to PG-13/TV-14. Unrated titles are hidden on both. */
export function allowedForMaturity(item: MediaItem, maturity: Maturity): boolean {
  if (maturity === 'all') return true;
  const level = item.certification ? CERT_LEVEL[item.certification] : undefined;
  if (level == null) return false;
  return level <= (maturity === 'kids' ? 1 : 2);
}

export const MATURITY_LABEL: Record<Maturity, string> = { kids: 'Kids', teen: 'Teens', all: 'All Maturity Ratings' };

/** "Friday" within a week, otherwise "Nov 6" (calendar days in the local time zone). */
export { airDayLabel };

/** The next episode airs within the coming week (or aired in the last few days). */
export const newEpisodeSoon = (n: NextEpisode | null, now: Date = new Date()) => {
  if (!n?.air_date) return false;
  const days = daysUntil(n.air_date, now);
  return days >= -3 && days < 7;
};
