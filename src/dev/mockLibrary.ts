/** Browser-only sample host. No native paths, keys, or server-side requests. */
import { checkChanges, mergeChoices, type ProfilePatch } from '../lib/profileSync';
import type { TogetherState, TogetherTitle } from '../lib/serverTypes';
import { identity, shuffled, type Mutation, type QueueRequest } from '../lib/library';
import type { YearSummary } from '../lib/activity';
import { filterVideoLibrary } from '../lib/videoAccess';
import { allowedForMaturity, buildItems, episodeChoices, episodeTarget, groupEpisodes, playTargetFor } from '../store/selectors';
import type { CollectionRow, MediaItem, Profile, WatchLogRow } from '../types/media';
import { mockMusicPlayRows } from '../music/mock';
import { handleGamesSql } from './mockGames';
import { previewIndex, type previewShelves } from './mockShelves';

type Input = Record<string, unknown>;
export type PreviewState = {
  progress_seconds: number;
  duration_seconds: number;
  watched: number;
  my_list: number;
  last_watched_at: string | null;
  watch_changed_at?: string | null;
};
export type PreviewWatch = WatchLogRow & { hidden?: number; excluded?: number };
type Fixtures = {
  profiles: Profile[];
  collections: CollectionRow[];
  shelves: ReturnType<typeof previewShelves>;
  watchLog: PreviewWatch[];
  state: (viewer: number, kind: string, id: number) => PreviewState;
  save: (viewer: number, item: MediaItem, value: boolean) => void;
};

function fail(status: number, error: string): never {
  throw { status, error };
}

const day = (date = new Date()) => new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 10);

// Browser preview only has the seeded library, with no provider for missing episodes.
function previewNext(input: Input) {
  const current = input.current as ReturnType<typeof import('../lib/streamPlan').episodeInput> | undefined;
  const next = current?.candidate;
  return current && next && !next.blocked && current.season > 0 && current.episode > 0 &&
    current.season === next.season && current.episode + 1 === next.episode ? next.id : null;
}

export function previewPlan(input: Input) {
  const original = { res: 'original', level: 'high' };
  const format = input.client === 'dlna-compat' ? 'ts' : input.client === 'download' ? 'mp4' : 'direct';
  return {
    options: { format, width: 0, height: 0, tone_map: false, aid: null, sid: null, sub_style: [] },
    quality: original, default: original, choices: [{ res: 'original', label: 'Original', asIs: true, sizes: { high: null } }],
    native: !!input.native, aid: input.aid ?? null, sid: input.sid ?? 0, audioTracks: [], subTracks: [], videoFormat: 'mp4:h264:aac',
    reason: '', method: 'Direct play', estimate: null, subStyle: { size: 'medium', background: 'none' },
    audioDelay: 0, subDelay: 0, renderedSpeed: 1,
    nextId: previewNext(input),
  };
}

function card(item: MediaItem) {
  const { key, kind, title, year, overview, poster, backdrop, logo, certification, imdbRating, runtime,
    seasonCount, genres, tmdbId, watched, myList, lastWatchedAt } = item;
  return { key, kind, title, year, overview, poster, backdrop, logo, certification, imdbRating, runtime,
    seasonCount, genres, tmdbId, watched, myList, lastWatchedAt };
}

export function previewLibrary(data: Fixtures) {
  type Saved = { revision: number; queueRevision: number; choices: ProfilePatch; scope: string };
  const sync = new WeakMap<Profile, Saved>();
  let blocked = new Set<string>();
  let party: { viewer: number; state: TogetherState } | undefined;
  const leave = () => { party = undefined; };

  async function request(path: string, input: Input) {
    if (path === '/together/leave') {
      if (party && input.code === party.state.code) leave();
      return { ok: true };
    }
    const viewer = path === '/together/poll' && input.code === party?.state.code ? party?.viewer : input.profile;
    const p = data.profiles.find((profile) => profile.id === viewer);
    if (!p) fail(403, 'Open a profile to continue.');
    const owner = p.id;
    if (path === '/play/next') return input.guide ? { message: 'You’re caught up' } : { nextId: previewNext(input) };
    if (path === '/players/list') return { players: [] };
    if (path === '/players/sync') return {};
    if (path === '/players/result') return { status: 'expired' };
    if (path === '/players/send') fail(404, 'Device unavailable in browser preview.');

    const adult = p.maturity === 'all';
    const admin = adult && p.role === 'admin';
    const scope = JSON.stringify([p.role, p.maturity, p.video_access]);
    const saved: Saved = sync.get(p) ?? { revision: 0, queueRevision: 0, choices: {}, scope };
    if (saved.scope !== scope) {
      saved.scope = scope;
      saved.queueRevision = ++saved.revision;
    }
    sync.set(p, saved);
    const revision = (value: number) => owner + '.' + value;
    if (path === '/sync' && !input.changes && input.since === revision(saved.revision)) return null;
    const db = await import('../services/db');
    const rows = filterVideoLibrary(await db.loadLibrary(owner), p);
    const bySeries = groupEpisodes(rows.episodes);
    const items = buildItems(rows.movies, rows.series, bySeries, blocked).filter((item) => allowedForMaturity(item, p.maturity));
    const visible = new Map<string, MediaItem>();
    for (const item of items) {
      visible.set(item.key, item);
      visible.set(identity(item), item);
      for (const version of item.versions) visible.set('movie-' + version.id, item);
      if (item.kind === 'tv') for (const ep of bySeries.get(item.id) ?? []) visible.set('episode-' + ep.id, item);
    }
    function resolveQueue(query: QueueRequest) {
      if (!Array.isArray(query?.keys) || !query.keys.every((k) => typeof k === 'string')
        || (query.episodes && !['all', 'watched', 'unwatched', 'one'].includes(query.episodes))
        || (query.season != null && (!Number.isSafeInteger(query.season) || query.season < 0))) fail(400, 'Invalid queue.');
      const targets = [...new Set(query.keys)].flatMap((key) => {
        const item = visible.get(key);
        if (!item) return [];
        const episodes = bySeries.get(item.id) ?? [];
        if (key.startsWith('episode-')) {
          const ep = episodes.find((r) => 'episode-' + r.id === key);
          return ep ? [{ ...episodeTarget(ep, item), key }] : [];
        }
        if (key !== identity(item) && key !== item.key) return [];
        if (query.episodes && item.kind === 'tv') {
          return episodeChoices(episodes, blocked).episodes.filter((ep) =>
            (query.season == null || query.season === ep.season_number) &&
            (query.episodes === 'watched' ? !!ep.watched : query.episodes !== 'unwatched' || !ep.watched)
          ).map((ep) => ({ ...episodeTarget(ep, item), key }));
        }
        const target = playTargetFor(item, bySeries, blocked);
        return target ? [{ ...target, key }] : [];
      }).filter((t) => !blocked.has(t.filePath));
      const order = query.episodes ? shuffled(targets) : targets;
      return (query.first || query.episodes === 'one' ? order.slice(0, 1) : order)
        .map(({ id, key, type, label, startTime }) => ({ id, key, type, label, resume: query.episodes ? 0 : startTime }));
    }
    if (path === '/shelves/queue') return resolveQueue(input.query as QueueRequest);
    if (path === '/shelves' || path === '/shelves/change' || path === '/shelves/index') {
      const catalog = { p, items, visible, bySeries, blocked, collections: data.collections, state: data.state };
      if (path === '/shelves/index') return previewIndex(catalog);
      return data.shelves.request(catalog, input.since, path === '/shelves/change' ? input.change as Mutation : undefined);
    }
    if (path === '/sync') {
      if (input.changes) {
        const patch = checkChanges(input.changes, admin);
        if (!adult && patch.albums) fail(403, 'This profile cannot save albums.');
        if (patch.queue && input.expectedQueueRevision != null && revision(saved.queueRevision) !== input.expectedQueueRevision)
          fail(409, 'The queue changed on another device. Refresh and try again.');
        saved.choices = mergeChoices(saved.choices, patch);
        saved.revision++;
        if (patch.queue) saved.queueRevision = saved.revision;
      }
      const { queue = [], ...choices } = structuredClone(saved.choices);
      if (!adult) delete choices.albums;
      if (!admin) for (const rule of [choices.homeRule, choices.moviesRule, choices.tvRule])
        if (rule?.filter) delete rule.filter.location;
      if (input.playback === 1) return { choices };
      const queueRevision = revision(saved.queueRevision);
      return { revision: revision(saved.revision), queueRevision, choices,
        queue: input.queueRevision === queueRevision ? undefined : resolveQueue({ keys: queue }) };
    }
    if (path === '/library') {
      const all = items.map(card);
      return { featured: all.find((r) => r.backdrop) ?? null, rows: [{ title: 'Recently Added', items: all.slice(0, 24) }], all };
    }
    if (path === '/title') {
      const item = visible.get(String(input.item));
      if (!item) fail(404, 'Not found');
      const target = playTargetFor(item, bySeries, blocked);
      const play = target && { type: target.type, id: target.id, label: target.label, resume: target.startTime };
      const episodes = item.kind === 'movie' ? [] : (bySeries.get(item.id) ?? []).map((e) => ({
        id: e.id, title: e.title, season: e.season_number, episode: e.episode_number, runtime: e.runtime, still: e.still_path,
        watched: !!e.watched, progress: e.watched ? 1 : e.progress_seconds / (e.duration_seconds || 1), overview: e.overview,
      }));
      return { item: card(item), play, episodes, cast: item.cast.filter((c) => !c.job).slice(0, 6).map((c) => c.name) };
    }
    if (path.startsWith('/activity') || path === '/wrapped') {
      const restricted = p.maturity !== 'all' || (p.video_access && p.role !== 'admin');
      const log = data.watchLog.filter((r) => r.profile_id === owner && !r.hidden &&
        (!restricted || visible.has(r.media_type + '-' + r.media_id)));
      if (path === '/activity/hide') {
        for (const r of log) if (r.media_type === input.type && r.media_id === input.id && r.day === input.day) {
          r.hidden = 1;
          r.excluded = r.seconds;
        }
        return { ok: true };
      }
      const entries = log.map((r) => ({ ...r, seconds: r.seconds - (r.excluded ?? 0) }));
      if (path === '/wrapped') return recap(p, entries, Number(input.year) || new Date().getFullYear());
      const q = String(input.q ?? '').trim().toLowerCase();
      const offset = Math.max(0, Number(input.offset) || 0);
      const found = entries.filter((r) => !q || [r.title, r.series_title].some((v) => v?.toLowerCase().includes(q)))
        .sort((a, b) => b.day.localeCompare(a.day));
      const page = found.slice(offset, offset + 100).map(({ profile_id, media_type, media_id, day, seconds, title,
        series_id, series_title, season_number, episode_number }) => {
        const key = visible.get(media_type + '-' + media_id)?.key;
        return { profile_id, media_type, media_id, day, seconds, title, series_id, series_title,
          season_number, episode_number, key, available: !!key };
      });
      return { rows: page, total: found.reduce((n, r) => n + r.seconds, 0), count: found.length };
    }
    if (path.startsWith('/together/')) {
      if (party?.viewer !== owner) leave();
      const title: TogetherTitle | undefined = input.type === 'movie' || input.type === 'episode'
        ? { type: input.type, id: Number(input.id) } : party?.state.title;
      const item = title && visible.get(title.type + '-' + title.id);
      if (path === '/together/rooms') return [];
      if (!title || !item) fail(404, 'No active watch party in this preview.');
      if (path === '/together/create') {
        party = { viewer: owner, state: {
          code: 'PREVIEW', membership: 1, title, label: item.title, playing: !!input.playing,
          held: false, position: Number(input.position) || 0, rate: Number(input.rate) || 1, serverTime: Date.now(),
          waitForAll: false, events: [], seq: 1,
          members: [{ id: 'desktop', name: p.name, device: 'This computer', kind: 'desktop', host: true, you: true, buffering: false }],
        } };
      }
      if (!party || (input.code && input.code !== party.state.code)) fail(404, 'Room unavailable.');
      const state = party.state;
      if (input.action === 'title') { state.title = title; state.label = item.title; }
      if (input.action === 'pause' || input.action === 'play') state.playing = input.action === 'play';
      if (input.position != null) state.position = Number(input.position);
      if (input.rate != null) state.rate = Number(input.rate);
      if (input.on != null) state.waitForAll = !!input.on;
      if (input.action) state.seq++;
      return { ...state, serverTime: Date.now() };
    }
    const kind = String(input.type ?? input.kind);
    const id = Number(input.id);
    const item = visible.get(kind + '-' + id);
    if (!item) fail(404, 'Not found');
    const row = data.state(owner, kind, id);
    if (path === '/mylist') {
      for (const n of item.versions.length ? item.versions.map((v) => v.id) : [id])
        data.state(owner, kind, n).my_list = Number(!!input.value);
      data.save(owner, item, !!input.value);
      return { ok: true };
    }
    if (kind !== 'episode' && kind !== 'movie') fail(400, 'Select a playable title.');
    const ep = kind === 'episode' ? rows.episodes.find((e) => e.id === id) : undefined;
    const at = Number(input.at) || Date.now();
    const stamp = new Date(at).toISOString().replace('T', ' ').slice(0, -1);
    const mark = (r: PreviewState, watched: boolean, progress = 0) => {
      Object.assign(r, { watched: Number(watched), progress_seconds: progress,
        last_watched_at: watched || progress ? stamp : null, watch_changed_at: stamp });
      if (ep && (watched || progress)) data.state(owner, 'tv', ep.series_id).last_watched_at = stamp;
    };
    if (path === '/watched') {
      if (ep) {
        for (const other of bySeries.get(ep.series_id) ?? [])
          if (other.season_number === ep.season_number && other.episode_number === ep.episode_number)
            mark(data.state(owner, kind, other.id), !!input.watched);
      } else mark(row, !!input.watched);
      return { ok: true };
    }
    if (path !== '/progress') fail(404, 'Unavailable in browser preview.');
    const seconds = Number(input.seconds ?? input.watched);
    if (seconds > 0) {
      const today = day();
      const existing = data.watchLog.find((r) => r.profile_id === owner && r.media_type === kind && r.media_id === id && r.day === today);
      if (existing) { existing.hidden = 0; existing.seconds += seconds; }
      else data.watchLog.push({ profile_id: owner, media_type: kind, media_id: id, title: ep?.title ?? item.title, day: today, seconds,
        series_id: ep?.series_id ?? null, series_title: ep ? item.title : null, genres: JSON.stringify(item.genres),
        season_number: ep?.season_number ?? null, episode_number: ep?.episode_number ?? null, poster: item.poster });
    }
    if (input.seconds != null) return { ok: true };
    const time = Number(input.time), duration = Number(input.duration);
    const complete = time >= duration * 0.9;
    const save = duration > 0 && (complete || time > 30) && !input.unchanged && (row.watch_changed_at ?? '') < stamp;
    if (save) {
      row.duration_seconds = Math.round(duration);
      mark(row, complete, complete ? 0 : Math.floor(time));
    }
    return { outcome: !save ? 'ignored' : complete ? 'completed' : 'progress',
      at, lastProgress: Date.now(), totalWatched: input.totalWatched ?? null };
  }
  return { request, leave, configure: (settings: unknown) => {
    blocked = new Set((settings as { incompleteFiles?: string[] })?.incompleteFiles ?? []);
  } };
}

// Keep the demo cards representative of the selected year without loading the native database.
function recap(profile: Profile, entries: PreviewWatch[], year: number): YearSummary {
  type Session = { slug: string; title: string; started_at: string; profile_id: number | null; seconds: number };
  const adult = profile.maturity === 'all';
  const plays = adult ? mockMusicPlayRows(profile.id) : [];
  const sessions = __GAMES__ && adult
    ? (handleGamesSql('SELECT * FROM games_play_sessions', []) as Session[]).filter((s) => s.profile_id == null || s.profile_id === profile.id)
    : [];
  const years = new Set([new Date().getFullYear(), ...entries.map((r) => Number(r.day.slice(0, 4))),
    ...plays.map((r) => new Date(r.played_at).getFullYear()), ...sessions.map((r) => new Date(r.started_at).getFullYear())]);
  const videos = entries.filter((r) => r.day.startsWith(year + '-'));
  const songs = plays.filter((r) => new Date(r.played_at).getFullYear() === year);
  const games = sessions.filter((r) => new Date(r.started_at).getFullYear() === year);

  function group<T, K>(rows: T[], key: (r: T) => K) {
    const groups = new Map<K, T[]>();
    for (const row of rows) {
      const k = key(row);
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k)!.push(row);
    }
    return [...groups.values()];
  }
  const total = (r: { seconds: number | null; duration?: number }[]) => r.reduce((n, e) => n + (e.seconds ?? e.duration ?? 0), 0);
  const ranked = <T extends {seconds: number}>(rows: T[]) => rows.sort((a, b) => b.seconds - a.seconds).slice(0, 5);
  const mostPlayed = <T extends {seconds: number; plays: number}>(rows: T[]) =>
    rows.sort((a, b) => b.plays - a.plays || b.seconds - a.seconds).slice(0, 5);
  const months = Array<number>(12).fill(0), weekdays = Array<number>(7).fill(0);
  for (const r of videos) {
    const d = new Date(r.day + 'T12:00:00');
    months[d.getMonth()] += r.seconds;
    weekdays[d.getDay()] += r.seconds;
  }
  const movies = group(videos.filter((r) => r.media_type === 'movie'), (r) => r.media_id);
  const episodes = videos.filter((r) => r.media_type === 'episode');
  const shows = group(episodes, (r) => r.series_id);
  const tracks = group(songs, (r) => r.track_id), artists = group(songs, (r) => r.artist), albums = group(songs, (r) => r.album_id);
  const titles = group(games, (r) => r.slug);
  return {
    year, years: [...years].sort((a, b) => b - a),
    stats: {
      year, seconds: total(videos), days: group(videos, (r) => r.day).length, movies: movies.length,
      episodes: group(episodes, (r) => r.media_id).length, shows: shows.length,
      topMovies: ranked(movies.map((g) => ({ id: g[0].media_id, title: g[0].title ?? 'Movie', poster: g[0].poster, seconds: total(g) }))),
      topShows: ranked(shows.map((g) => ({ id: g[0].series_id!, title: g[0].series_title!, poster: g[0].poster,
        seconds: total(g), episodes: group(g, (r) => r.media_id).length }))),
      months, weekdays, topGenres: [], binge: null, longestStreak: null, busiestDay: null,
    },
    musicStats: !songs.length ? null : {
      seconds: total(songs), plays: songs.length, songs: tracks.length, artists: artists.length, albums: albums.length,
      days: group(songs, (r) => day(new Date(r.played_at))).length,
      topSongs: mostPlayed(tracks.map((g) => ({ id: g[0].track_id, title: g[0].title, artist: g[0].artist, art: g[0].art,
        plays: g.length, seconds: total(g) }))),
      topArtists: ranked(artists.map((g) => ({ key: g[0].artist, name: g[0].artist, art: g[0].art,
        songs: group(g, (r) => r.track_id).length, plays: g.length, seconds: total(g) }))),
      topAlbums: mostPlayed(albums.map((g) => ({ id: g[0].album_id, title: g[0].album, artist: g[0].album_artist, art: g[0].art,
        plays: g.length, seconds: total(g) }))),
      topGenres: [], longestStreak: null, busiestDay: null, onRepeat: null, timeOfDay: null, firstSong: null, months: null,
    },
    gameStats: !games.length ? null : {
      seconds: total(games), sessions: games.length, games: titles.length, days: group(games, (r) => day(new Date(r.started_at))).length,
      topGames: ranked(titles.map((g) => ({ slug: g[0].slug, title: g[0].title, cover: null, seconds: total(g), sessions: g.length }))),
      shared: games.some((r) => r.profile_id == null), averageSession: total(games) / games.length,
      topGenres: [], longestSession: null, busiestDay: null, longestStreak: null, timeOfDay: null, months: null,
    },
  };
}
