import { companions, optimize, localMetadata } from './companions';
import { invoke } from '@tauri-apps/api/core';
import { updateMovieMetadata, upsertSeries, getDb, listCollections, resetResume } from './db';
import { parseMediaInfo } from './mediainfo';
import { getMovieDetails, getSeriesDetails, artworkOptions } from './tmdb';
import { episodeChoices, episodeTarget, playTargetFor } from '../store/selectors';
import { useLibraryStore } from '../store/useLibraryStore';
import type { EpisodeRow, MediaItem, Profile, SeasonEpisodeInfo } from '../types/media';
import { defaults, identity, personKey, shuffled, sortNames } from '../lib/library';
import type {
  Art,
  Facts,
  LibraryClient,
  LibraryIndex,
  List,
  Mutation,
  Person,
  Preferences,
  Rule,
  ShelfSettings,
} from '../lib/library';

type Catalog = { items: MediaItem[]; bySeries: Map<number, EpisodeRow[]> };
const parse = <T>(data: string | undefined, fallback: T): T => {
  try {
    return data ? (JSON.parse(data) ?? fallback) : fallback;
  } catch {
    return fallback;
  }
};
const validImage = (s: unknown): s is string =>
  typeof s === 'string' && /^https:\/\/image\.tmdb\.org\/t\/p\/(?:w\d+|original)\/[\w.-]+\.(jpg|png|webp)$/i.test(s);
const check = (ok: unknown) => {
  if (!ok) throw new Error('Invalid library selection');
};
const strings = (v: unknown, n: number): v is string[] =>
  Array.isArray(v) && v.length <= n && v.every((x) => typeof x === 'string' && x.length <= 200);
const positive = (v: number) => Number.isSafeInteger(v) && v > 0;
const admin = (p: Profile) => p.role === 'admin' && p.maturity === 'all';
const revisionPrefix = Date.now().toString(36);
let changes = 0,
  artChanges = 0;
const revision = () => revisionPrefix + '-' + changes;

function checkRule(rule: Rule, allowLocations: boolean) {
  check(
    sortNames.includes(rule.sort) &&
      typeof rule.desc === 'boolean' &&
      !Array.isArray(rule.filter) &&
      !!rule.filter &&
      typeof rule.filter === 'object'
  );
  for (const [key, value] of Object.entries(rule.filter)) {
    if (value === undefined) continue;
    if (key === 'genres') check(strings(value, 100));
    else if (key === 'kind') check(value === 'tv' || value === 'movie');
    else if (key === 'status')
      check(['Watched', 'Unwatched', 'In progress', 'My List', '4K & HDR'].includes(String(value)));
    else if (['from', 'to', 'min', 'max', 'size', 'rating'].includes(key))
      check(typeof value === 'number' && value >= 0 && value < 1e7);
    else if (['copies', 'missingSubs', 'unmatched'].includes(key)) check(typeof value === 'boolean');
    else
      check(
        ([
          'tag',
          'library',
          'query',
          'quality',
          'sound',
          'video',
          'audio',
          'subtitles',
          'person',
          'director',
          'studio',
        ].includes(key) ||
          (key === 'location' && allowLocations)) &&
          typeof value === 'string' &&
          value.length <= 200
      );
  }
}

async function preferences(profile: Profile, catalog: () => Promise<Catalog>): Promise<Preferences> {
  const stamp = revision();
  const db = await getDb();
  const [prefs, people, rows, art] = await Promise.all([
    db.select<{ settings: string }[]>('SELECT settings FROM library_preferences WHERE profile_id=$1', [profile.id]),
    db.select<{ data: string }[]>('SELECT data FROM favorite_people WHERE profile_id=$1 ORDER BY rowid DESC', [
      profile.id,
    ]),
    db.select<{ id: number; profile_id: number; version: number; shared: number; data: string }[]>(
      'SELECT id,profile_id,version,shared,data FROM user_collections WHERE profile_id=$1 OR shared=1 ORDER BY id DESC',
      [profile.id]
    ),
    admin(profile) ? db.select<{ item: string; data: string }[]>('SELECT item, data FROM artwork_overrides', []) : [],
  ]);
  const restricted = profile.maturity !== 'all' || !!profile.video_access;
  const episodeRefs = new Set(
    rows.flatMap((r) => parse<List | null>(r.data, null)?.members ?? []).filter((k) => k.startsWith('episode-'))
  );
  const current =
    restricted || episodeRefs.size || rows.some((r) => r.profile_id !== profile.id) ? await catalog() : null;
  const allowed = current?.items;
  const clips = (allowed ?? []).flatMap((i) =>
    i.kind !== 'tv'
      ? []
      : (current?.bySeries.get(i.id) ?? [])
          .filter((e) => episodeRefs.has('episode-' + e.id))
          .map((e) => ({
            kind: 'tv' as const,
            key: 'episode-' + e.id,
            episodeRef: e.id,
            title: episodeTarget(e, i).label,
            year: i.year,
            overview: e.overview ?? '',
            poster: i.poster,
            backdrop: e.still_path || i.backdrop,
            myList: false,
            genres: i.genres,
            watched: !!e.watched,
            runtime: e.runtime,
            seasonCount: 0,
            imdbRating: null,
            logo: null,
            certification: i.certification,
            tagline: null,
          }))
  );
  const ids = new Set([...(allowed ?? []).map(identity), ...clips.map((c) => c.key)]);
  const lists: List[] = [];
  for (const row of rows) {
    const value = parse<List | null>(row.data, null);
    if (!value) continue;
    const owner = row.profile_id;
    if (owner !== profile.id || restricted) {
      value.members = value.members.filter((k) => ids.has(k));
      if (!ids.has(value.cover ?? '')) delete value.cover;
      if (owner !== profile.id && !value.members.length && !value.rule) continue;
    }
    lists.push({ ...value, id: row.id, owner, version: row.version, shared: !!row.shared });
  }
  const cast = restricted ? new Set(allowed?.flatMap((i) => i.cast.map(personKey))) : null;
  return {
    revision: stamp,
    clips,
    edits: admin(profile)
      ? Object.fromEntries(
          (await db.select<{ item: string; data: string }[]>('SELECT item,data FROM metadata_overrides', [])).map(
            (r) => [r.item, parse(r.data, {})]
          )
        )
      : undefined,
    artVersion: revisionPrefix + '-' + artChanges,
    settings: parse(prefs[0]?.settings, defaults),
    lists,
    people: people
      .flatMap((p) => parse<Person | null>(p.data, null) ?? [])
      .filter((p) => !cast || cast.has(personKey(p))),
    art: Object.fromEntries(art.map((a) => [a.item, parse(a.data, {})])),
  };
}

async function write(authorize: () => Profile, catalog: () => Promise<Catalog>, change: Mutation) {
  const db = await getDb();
  const profile = authorize();
  const id = profile.id;
  const stale = 'This collection changed on another device. Reopen it to see the latest version.';
  switch (change.action) {
    case 'local': {
      check(admin(profile));
      const { items, bySeries } = await catalog();
      const item = items.find((i) => identity(i) === change.key);
      const target = item && playTargetFor(item, bySeries, useLibraryStore.getState().incompleteFiles);
      if (!item || !target) throw Error('Video unavailable.');
      const { edits, art } = await localMetadata(target.filePath, item.kind === 'tv');
      for (const [table, fields] of [
        ['metadata_overrides', edits],
        ['artwork_overrides', art],
      ] as const) {
        check(admin(authorize()));
        if (!Object.keys(fields).length) continue;
        const [old] = await db.select<{ data: string }[]>('SELECT data FROM ' + table + ' WHERE item=$1', [change.key]);
        await db.execute('INSERT OR REPLACE INTO ' + table + '(item,data) VALUES($1,$2)', [
          change.key,
          JSON.stringify({ ...fields, ...parse(old?.data, {}) }),
        ]);
      }
      break;
    }
    case 'edit':
    case 'refresh': {
      check(admin(profile) && strings(change.keys, 3000) && change.keys.length);
      const index = new Map((await catalog()).items.map((i) => [identity(i), i]));
      for (const key of new Set(change.keys)) {
        const item = index.get(key);
        if (!item) throw Error('Title unavailable');
        check(admin(authorize()));
        if (change.action === 'refresh') {
          if (!item.tmdbId || item.tmdbId < 1) continue;
          if (item.kind === 'movie') {
            const details = await getMovieDetails(item.tmdbId);
            check(admin(authorize()));
            for (const v of item.versions) await updateMovieMetadata(v.id, details);
          } else {
            const details = await getSeriesDetails(item.tmdbId);
            check(admin(authorize()));
            await upsertSeries(details, null);
          }
          continue;
        }
        const [old] = await db.select<{ data: string }[]>('SELECT data FROM metadata_overrides WHERE item=$1', [key]);
        const updated = parse<import('../lib/library').Edits>(old?.data, {});
        for (const [field, value] of Object.entries(change.patch)) {
          const many = ['tags', 'genres'].includes(field);
          check(many || ['title', 'sortTitle', 'overview', 'edition', 'year'].includes(field));
          if (value == null || value === '' || (many && Array.isArray(value) && !value.length)) {
            delete updated[field as keyof typeof updated];
            continue;
          }
          if (many) {
            check(strings(value, 100));
            if (field === 'tags' && change.appendTags) {
              updated.tags = [...new Set([...(updated.tags ?? []), ...(value as string[])])];
              continue;
            }
          } else if (field === 'year')
            check(typeof value === 'number' && Number.isInteger(value) && value >= 1800 && value < 3000);
          else check(typeof value === 'string' && value.length <= (field === 'overview' ? 12000 : 300));
          Object.assign(updated, { [field]: value });
        }
        await db.execute('INSERT OR REPLACE INTO metadata_overrides(item,data) VALUES($1,$2)', [
          key,
          JSON.stringify(updated),
        ]);
      }
      break;
    }
    case 'reset': {
      const { items, bySeries } = await catalog();
      const item = items.find((i) => identity(i) === change.key);
      if (!item) throw Error('Title unavailable');
      authorize();
      await resetResume(
        profile.id,
        item.kind === 'movie' ? 'movie' : 'episode',
        item.kind === 'movie' ? item.versions.map((v) => v.id) : (bySeries.get(item.id) ?? []).map((e) => e.id)
      );
      break;
    }
    case 'settings': {
      const s = change.settings;
      check(
        strings(s.order, 300) &&
          strings(s.hidden, 300) &&
          Array.isArray(s.pins) &&
          s.pins.length <= 100 &&
          s.pins.every(positive)
      );
      const clean: ShelfSettings = {
        order: [...new Set(s.order)],
        hidden: [...new Set(s.hidden)],
        pins: [...new Set(s.pins)],
        hideWatched: !!s.hideWatched,
        noHero: !!s.noHero,
        portrait: !!s.portrait,
        resumeDays: [7, 14, 30, 60, 90, 180, 365].includes(s.resumeDays ?? 0) ? s.resumeDays : undefined,
        dismissed: strings(s.dismissed, 10000) ? s.dismissed : [],
      };
      await db.execute('INSERT OR REPLACE INTO library_preferences(profile_id,settings) VALUES ($1,$2)', [
        id,
        JSON.stringify(clean),
      ]);
      break;
    }
    case 'favorite': {
      const p = change.person;
      check(typeof p.name === 'string' && p.name.trim() && p.name.length < 200 && (!p.id || positive(p.id)));
      const key = personKey(p);
      if (change.add) {
        if (profile.maturity !== 'all')
          check((await catalog()).items.some((i) => i.cast.some((c) => personKey(c) === key)));
        authorize();
        await db.execute('INSERT OR REPLACE INTO favorite_people(profile_id,person,data) VALUES ($1,$2,$3)', [
          id,
          key,
          JSON.stringify({ id: p.id || undefined, name: p.name, profile: validImage(p.profile) ? p.profile : null }),
        ]);
      } else await db.execute('DELETE FROM favorite_people WHERE profile_id=$1 AND person=$2', [id, key]);
      break;
    }
    case 'art': {
      check(
        admin(profile) && (await catalog()).items.some((i) => i.tmdbId && i.tmdbId > 0 && identity(i) === change.key)
      );
      const art: Art = {};
      for (const field of ['poster', 'backdrop', 'logo'] as const) {
        const value = change.art[field];
        if (value) {
          check(validImage(value));
          art[field] = value;
        }
      }
      check(admin(authorize()));
      if (Object.keys(art).length)
        await db.execute('INSERT OR REPLACE INTO artwork_overrides(item,data) VALUES ($1,$2)', [
          change.key,
          JSON.stringify(art),
        ]);
      else await db.execute('DELETE FROM artwork_overrides WHERE item=$1', [change.key]);
      break;
    }
    case 'delete': {
      const result = await db.execute('DELETE FROM user_collections WHERE profile_id=$1 AND id=$2 AND version=$3', [
        id,
        change.id,
        change.version,
      ]);
      if (!result.rowsAffected) throw new Error(stale);
      break;
    }
    case 'save': {
      const l = change.list;
      check(
        typeof l.name === 'string' &&
          l.name.trim() &&
          l.name.length <= 80 &&
          typeof l.description === 'string' &&
          l.description.length <= 600
      );
      check(strings(l.members, 3000) && (!l.shared || profile.maturity === 'all'));
      if (l.rule) checkRule(l.rule, admin(profile) && !l.shared);
      const current = await catalog();
      const allowed = new Set(current.items.map(identity));
      if (l.members.some((k) => k.startsWith('episode-')))
        for (const i of current.items)
          if (i.kind === 'tv') for (const e of current.bySeries.get(i.id) ?? []) allowed.add('episode-' + e.id);
      const members = l.rule ? [] : [...new Set(l.members)];
      if (l.id) {
        const [prev] = await db.select<{ data: string }[]>(
          'SELECT data FROM user_collections WHERE id=$1 AND profile_id=$2',
          [l.id, id]
        );
        if (!prev) throw new Error(stale);
        // Preserve absent titles when the host has an offline drive or a profile's rating changes.
        for (const ref of parse<List | null>(prev.data, null)?.members ?? []) {
          if (!allowed.has(ref) && !members.includes(ref)) members.push(ref);
          allowed.add(ref);
        }
      }
      check(members.every((k) => allowed.has(k)) && (!l.cover || allowed.has(l.cover)));
      const data = JSON.stringify({
        name: l.name.trim(),
        description: l.description.trim(),
        members,
        rule: l.rule,
        cover: l.cover,
      });
      authorize();
      if (l.id) {
        const updated = await db.execute(
          'UPDATE user_collections SET data=$1,shared=$2,version=version+1 WHERE id=$3 AND profile_id=$4 AND version=$5',
          [data, +!!l.shared, l.id, id, l.version]
        );
        if (!updated.rowsAffected) throw new Error(stale);
      } else
        await db.execute('INSERT INTO user_collections(profile_id,data,shared) VALUES ($1,$2,$3)', [
          id,
          data,
          +!!l.shared,
        ]);
      break;
    }
    default:
      throw Error('Unknown library action');
  }
  changes++;
  if (['local', 'art', 'reset', 'edit', 'refresh'].includes(change.action)) {
    artChanges++;
    await useLibraryStore.getState().reload();
  }
}

const unique = (a: (string | null | undefined)[]) => [...new Set(a.filter((s): s is string => !!s))];
async function technicalIndex(profile: Profile, { items, bySeries }: Catalog): Promise<LibraryIndex> {
  const db = await getDb();
  const [subs, seasons, companies, collections] = await Promise.all([
    db.select<{ media_type: string; media_id: number; language: string }[]>(
      'SELECT media_type,media_id,language FROM subtitles',
      []
    ),
    db.select<{ series_tmdb_id: number; season_number: number; episodes: string }[]>(
      'SELECT series_tmdb_id,season_number,episodes FROM season_cache',
      []
    ),
    db.select<{ item: string; studios: string }[]>('SELECT item,studios FROM library_studios', []),
    listCollections(),
  ]);
  const studios = new Map(companies.map((x) => [x.item, parse<string[]>(x.studios, [])]));
  const external = new Map<string, string[]>();
  for (const s of subs) {
    const k = s.media_type + s.media_id;
    external.set(k, [...(external.get(k) ?? []), s.language]);
  }
  const expected = new Map(
    seasons.map((s) => [s.series_tmdb_id + ':' + s.season_number, parse<SeasonEpisodeInfo[]>(s.episodes, [])])
  );
  const facts: Record<string, Facts> = {};
  const groups = new Set<number>();
  const { incompleteFiles, settings } = useLibraryStore.getState();
  const roots = settings.media_directories ?? [];
  for (const i of items) {
    const movie = i.kind === 'movie';
    const rows = movie ? [] : (bySeries.get(i.id) ?? []);
    const { episodes, versions } = episodeChoices(rows, incompleteFiles);
    const info = movie ? [i.mediaInfo] : episodes.map((ep) => parseMediaInfo(ep.media_info));
    const paths = movie ? i.versions.map((v) => v.filePath) : rows.map((r) => r.file_path);
    const sizes = movie ? i.versions.map((v) => v.fileSize ?? 0) : rows.map((r) => r.file_size ?? 0);
    const minutes = (e: typeof i | EpisodeRow) =>
      e.runtime || Math.round(('durationSeconds' in e ? e.durationSeconds : e.duration_seconds) / 60) || 0;
    const duration = movie ? minutes(i) : episodes.reduce((n, e) => n + minutes(e), 0);
    const remaining = movie
      ? i.watched
        ? 0
        : duration - i.progressSeconds / 60
      : episodes.reduce((n, e) => n + (e.watched ? 0 : Math.max(0, minutes(e) - e.progress_seconds / 60)), 0);
    const episodeIds = new Set(episodes.map((e) => e.season_number + ':' + e.episode_number));
    const complete =
      i.tmdbSeasons > 0 &&
      /^(ended|canceled)$/i.test(i.tmdbStatus ?? '') &&
      Array.from({ length: i.tmdbSeasons }, (_, s) => s + 1).every((s) => {
        const required = expected.get(i.tmdbId + ':' + s);
        return required?.length && required.every((e) => episodeIds.has(s + ':' + e.episode_number));
      });
    const trackSubs = info.map((m, j) => [
      ...(m?.subs ?? []).filter((t) => !t.forced).map((t) => t.lang || 'und'),
      ...(external.get(movie ? 'movie' + i.id : 'episode' + episodes[j].id) ?? []),
    ]);
    const audio = info.flatMap((m) => m?.audio ?? []);
    if (i.collectionId) groups.add(i.collectionId);
    facts[identity(i)] = {
      added: i.createdAt,
      library: i.libraries,
      sortTitle: i.metadata?.sortTitle,
      tags: i.metadata?.tags,
      edition: i.metadata?.edition,
      score: settings.imdb_enabled && i.imdbRating != null ? i.imdbRating : i.voteAverage,
      last: i.lastWatchedAt ?? undefined,
      partial:
        (!i.watched && (movie ? i.progressSeconds > 0 : episodes.some((e) => e.progress_seconds > 0 && !e.watched))) ||
        undefined,
      minutes: duration,
      left: Math.max(0, Math.round(remaining)),
      bytes: sizes.reduce((n, b) => n + b, 0),
      locations: admin(profile)
        ? unique(
            paths.map((p) => {
              const n = roots.findIndex((r) => p.startsWith(r + '/') || p.startsWith(r + '\\'));
              return n < 0 ? undefined : 'Folder ' + (n + 1) + ' · ' + roots[n].split(/[\\/]/).filter(Boolean).pop();
            })
          )
        : undefined,
      episodes: episodes.length || undefined,
      complete: complete || undefined,
      copies: i.versions.length > 1 || versions.size > 0 || undefined,
      resolution: i.tech.resolution ?? undefined,
      hdr: i.tech.hdr_format ?? undefined,
      video: i.tech.video_codec ?? undefined,
      sound: unique([...(i.tech.audio_codec?.split(', ') ?? []), ...audio.map((t) => t.codec?.toUpperCase())]),
      audio: unique(audio.map((t) => t.lang)),
      subtitles: unique(trackSubs.flat()),
      missingSubs: trackSubs.some((a, j) => !a.length && !!info[j]) || undefined,
      people: i.cast.filter((c) => !c.job).map((c) => c.name),
      directors: i.cast.filter((c) => c.job).map((c) => c.name),
      studios: studios.get(identity(i)),
      collection: i.collectionId ?? undefined,
      franchise: i.collectionName ?? undefined,
      bad: !paths.length || paths.every((p) => incompleteFiles.has(p)) || undefined,
    };
  }
  const franchises = collections
    .filter((c) => groups.has(c.id))
    .map((c) => ({
      id: c.id,
      name: c.name,
      art: profile.maturity === 'all' ? c.backdrop_path : undefined,
      parts: profile.maturity === 'all' ? parse(c.parts ?? '', []) : [],
    }));
  return { facts, franchises };
}

export function libraryClient(authorize: () => Profile, catalog: () => Promise<Catalog>): LibraryClient {
  return {
    async files(key, height) {
      const { items, bySeries } = await catalog();
      const item = items.find((i) => identity(i) === key);
      const state = useLibraryStore.getState();
      const target = item && playTargetFor(item, bySeries, state.incompleteFiles);
      if (!item || !target || state.incompleteFiles.has(target.filePath)) throw Error('Video unavailable.');
      if (height !== undefined) {
        check(admin(authorize()) && (height === 480 || height === 720));
        const row = (target.type === 'movie' ? state.movies : state.episodes).find((r) => r.id === target.id);
        if (!row) throw Error('Source unavailable');
        optimize(row, height);
      }
      const files = await companions(target.filePath);
      const user = authorize();
      return files
        .filter((f) => f.optimized || user.maturity === 'all')
        .map((f) => ({
          id: target.id,
          key,
          type: target.type,
          label: f.label,
          alternate: f.id,
          resume: f.optimized ? target.startTime : 0,
        }));
    },
    async read(since) {
      const p = authorize();
      if (since === revision()) return null;
      return preferences(p, catalog);
    },
    async save(change) {
      await write(authorize, catalog, change);
      return preferences(authorize(), catalog);
    },
    async index() {
      return technicalIndex(authorize(), await catalog());
    },
    async artwork(key) {
      check(admin(authorize()));
      const item = (await catalog()).items.find((i) => identity(i) === key);
      if (!item?.tmdbId || item.tmdbId < 0) throw Error('Match this title first.');
      return artworkOptions(item.kind, item.tmdbId);
    },
    async queue(q) {
      check(strings(q.keys, 100000) && (!q.episodes || ['all', 'watched', 'unwatched', 'one'].includes(q.episodes)));
      check(q.season == null || (Number.isSafeInteger(q.season) && q.season >= 0));
      const { items, bySeries } = await catalog();
      const index = new Map(items.map((i) => [identity(i), i]));
      const { incompleteFiles } = useLibraryStore.getState();
      const episodes = new Map<number, ReturnType<typeof episodeTarget>>();
      if (q.keys.some((k) => k.startsWith('episode-')))
        for (const item of items)
          if (item.kind === 'tv')
            for (const e of bySeries.get(item.id) ?? []) episodes.set(e.id, episodeTarget(e, item));
      const targets = [...new Set(q.keys)]
        .flatMap((k) => {
          if (k.startsWith('episode-')) {
            const episode = episodes.get(Number(k.slice(8)));
            return episode ? [{ ...episode, key: k }] : [];
          }
          const item = index.get(k);
          if (!item) return [];
          if (q.episodes && item.kind === 'tv') {
            return episodeChoices(bySeries.get(item.id) ?? [], incompleteFiles)
              .episodes.filter(
                (ep) =>
                  (q.season == null || ep.season_number === q.season) &&
                  (q.episodes === 'watched' ? !!ep.watched : q.episodes === 'unwatched' ? !ep.watched : true)
              )
              .map((e) => ({ ...episodeTarget(e, item), key: k }));
          }
          const target = playTargetFor(item, bySeries, incompleteFiles);
          return target ? [{ ...target, key: k }] : [];
        })
        .filter((t) => !incompleteFiles.has(t.filePath));
      const ordered = q.episodes ? shuffled(targets) : targets;
      const available = [];
      for (let n = 0; n < ordered.length; n += 64) {
        authorize();
        const chunk = ordered.slice(n, n + 64);
        const exists = await invoke<boolean[]>('check_paths', { paths: chunk.map((t) => t.filePath) });
        for (const [j, t] of chunk.entries())
          if (exists[j]) {
            available.push({
              key: t.key,
              id: t.id,
              type: t.type,
              label: t.label,
              resume: q.episodes ? 0 : t.startTime,
            });
            if (q.first || q.episodes === 'one') return available;
          }
      }
      return available;
    },
  };
}
