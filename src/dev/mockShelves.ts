/** In-memory shelf fixtures for Vite. Native apps use the shared library host. */
import { defaults, identity, personKey, type Art, type Edits, type Entry, type Facts, type List,
  type Mutation, type Person, type Preferences, type ShelfSettings } from '../lib/library';
import { checkRule } from '../lib/profileSync';
import { episodeChoices, episodeTarget } from '../store/selectors';
import type { CollectionRow, EpisodeRow, MediaItem, Profile } from '../types/media';
import type { PreviewState } from './mockLibrary';

type Library = {
  p: Profile;
  items: MediaItem[];
  visible: Map<string, MediaItem>;
  bySeries: Map<number, EpisodeRow[]>;
  blocked: Set<string>;
  collections: CollectionRow[];
  state: (viewer: number, kind: string, id: number) => PreviewState;
};

const unrestricted = (p: Profile) => p.maturity === 'all' && (p.role === 'admin' || !p.video_access);
const image = (url?: string | null) => url?.startsWith('https://image.tmdb.org/t/p/') ? url : null;

export function previewIndex({ p, items, bySeries, blocked, collections }: Library) {
  const facts: Record<string, Facts> = {};
  const groups = new Set<number>();
  for (const i of items) {
    const series = i.kind === 'tv' ? bySeries.get(i.id) ?? [] : [];
    const { episodes, versions } = episodeChoices(series, blocked);
    const minutes = i.runtime ?? (i.kind === 'tv' ? episodes.reduce((n, e) => n + (e.runtime ?? 0), 0) : i.durationSeconds / 60);
    const left = i.kind === 'movie' ? minutes - i.progressSeconds / 60
      : episodes.reduce((n, e) => n + (e.watched ? 0 : Math.max(0, (e.runtime ?? 0) - e.progress_seconds / 60)), 0);
    const paths = i.kind === 'movie' ? i.versions.map((v) => v.filePath) : series.map((e) => e.file_path);
    const info = i.mediaInfo;
    if (i.collectionId) groups.add(i.collectionId);
    facts[identity(i)] = {
      added: i.createdAt, last: i.lastWatchedAt ?? undefined, library: i.libraries, score: i.imdbRating ?? i.voteAverage,
      tags: i.metadata?.tags, sortTitle: i.metadata?.sortTitle, edition: i.metadata?.edition,
      minutes, left: i.watched ? 0 : Math.max(0, Math.round(left)), episodes: episodes.length || undefined,
      bytes: series.reduce((n, e) => n + (e.file_size ?? 0), 0) + i.versions.reduce((n, v) => n + (v.fileSize ?? 0), 0),
      partial: !i.watched && (i.progressSeconds > 0 || episodes.some((e) => !e.watched && e.progress_seconds > 0)),
      copies: i.versions.length > 1 || versions.size > 0, bad: paths.every((path) => blocked.has(path)),
      resolution: i.tech.resolution ?? undefined, hdr: i.tech.hdr_format ?? undefined, video: i.tech.video_codec ?? undefined,
      sound: i.tech.audio_codec?.split(', '), audio: info?.audio.map((a) => a.lang || 'und'),
      subtitles: info?.subs.filter((s) => !s.forced).map((s) => s.lang || 'und'),
      people: i.cast.filter((c) => !c.job).map((c) => c.name), directors: i.cast.filter((c) => c.job).map((c) => c.name),
      collection: i.collectionId || undefined, franchise: i.collectionName || undefined,
    };
  }
  return { facts, franchises: collections.filter((c) => groups.has(c.id)).map((c) => ({
    id: c.id, name: c.name, art: unrestricted(p) ? c.backdrop_path : undefined,
    parts: unrestricted(p) ? JSON.parse(c.parts || '[]') : [],
  })) };
}

export function previewShelves() {
  const settings = new WeakMap<Profile, ShelfSettings>();
  const scopes = new WeakMap<Profile, string>();
  const people = new WeakMap<Profile, Person[]>();
  const lists = new Map<number, List>();
  const edits = new Map<string, Edits>();
  const art = new Map<string, Art>();
  let revision = 1, artwork = 1, sequence = 0;

  // loadLibrary() reads overrides alongside fixture SQL, including after a detail edit.
  function sql(q: string, values: unknown[]) {
    if (!/artwork_overrides|metadata_overrides/.test(q) || q.startsWith('CREATE')) return;
    const table = q.includes('artwork_overrides') ? art : edits;
    const key = String(values[0]);
    if (q.startsWith('SELECT')) return [...table].filter(([id]) => !values.length || id === key)
      .map(([item, entry]) => ({ item, data: JSON.stringify(entry) }));
    if (q.startsWith('DELETE')) table.delete(key);
    if (q.startsWith('INSERT')) table.set(key, JSON.parse(String(values[1])));
    revision++;
    artwork++;
    return [1, 0];
  }

  function request(lib: Library, since: unknown, change?: Mutation): Preferences | null {
    const { p, items, visible, bySeries, state } = lib;
    const admin = p.role === 'admin' && p.maturity === 'all';
    const scope = JSON.stringify([p.role, p.maturity, p.video_access]);
    if (scopes.has(p) && scopes.get(p) !== scope) revision++;
    scopes.set(p, scope);
    const stamp = () => p.id + '.' + revision;
    const cast = new Set(items.flatMap((i) => i.cast.map(personKey)));
    const allowed = (key: string) => visible.has(key) && (key.startsWith('episode-') || identity(visible.get(key)!) === key);
    const check = (ok: unknown) => { if (!ok) throw Error('Unavailable in this profile.'); };
    const current = (id: number, version: number) => {
      const list = lists.get(id);
      if (id && (!list || list.owner !== p.id || list.version !== version))
        throw Error('This collection changed on another device. Reopen it to see the latest version.');
    };
    if (change) {
      switch (change.action) {
        case 'settings': settings.set(p, structuredClone(change.settings)); break;
        case 'favorite': {
          const { id, name, profile } = change.person;
          const key = personKey(change.person);
          const saved = (people.get(p) ?? []).filter((person) => personKey(person) !== key);
          if (change.add) {
            check(unrestricted(p) || cast.has(key));
            saved.unshift({ id, name, profile: image(profile) });
          }
          people.set(p, saved);
          break;
        }
        case 'save': {
          const { id, version, members, cover, name, description, rule, shared } = change.list;
          current(id, version);
          check((!shared || unrestricted(p)) && members.every(allowed) && (!cover || allowed(cover)));
          if (rule) checkRule(rule, admin && !shared);
          const key = id || ++sequence;
          lists.set(key, { id: key, owner: p.id, version: id ? version + 1 : 1, name, description, rule, shared,
            cover, members: rule ? [] : [...new Set(members)] });
          break;
        }
        case 'delete':
          current(change.id, change.version);
          lists.delete(change.id);
          break;
        case 'art': {
          check(admin && allowed(change.key));
          const value: Art = {};
          for (const field of ['poster', 'backdrop', 'logo'] as const) {
            const url = change.art[field];
            if (url) { check(image(url)); value[field] = url; }
          }
          if (Object.keys(value).length) art.set(change.key, value);
          else art.delete(change.key);
          artwork++;
          break;
        }
        case 'edit':
          check(admin && change.keys.every(allowed));
          for (const key of change.keys) {
            const old = edits.get(key);
            const next = { ...old };
            for (const field of ['title', 'overview', 'year', 'tags', 'genres', 'sortTitle', 'edition'] as const) {
              if (!(field in change.patch)) continue;
              const value = change.patch[field];
              if (!value || (Array.isArray(value) && !value.length)) delete next[field];
              else Object.assign(next, { [field]: value });
            }
            if (change.appendTags && next.tags) next.tags = [...new Set([...(old?.tags ?? []), ...next.tags])];
            edits.set(key, next);
          }
          artwork++;
          break;
        case 'reset': {
          const item = visible.get(change.key);
          if (!item) throw Error('Title unavailable.');
          for (const f of item.kind === 'movie' ? item.versions : bySeries.get(item.id) ?? []) {
            const row = state(p.id, item.kind === 'movie' ? 'movie' : 'episode', f.id);
            if (!row.watched) { row.progress_seconds = 0; row.last_watched_at = null; }
          }
          artwork++;
          break;
        }
        case 'local':
        case 'refresh': check(admin); break;
      }
      revision++;
    } else if (since === stamp()) return null;
    const shared = [...lists.values()].reverse().filter((list) => list.owner === p.id || list.shared).map((list) => ({
      ...list, members: list.members.filter(allowed), cover: list.cover && allowed(list.cover) ? list.cover : undefined,
    })).filter((list) => list.owner === p.id || list.members.length || list.rule);
    const wanted = new Set(shared.flatMap((l) => l.members));
    const clips: Entry[] = [];
    for (const item of items) if (item.kind === 'tv') for (const episode of bySeries.get(item.id) ?? []) {
      const key = 'episode-' + episode.id;
      if (wanted.has(key)) clips.push({ kind: 'tv', key, episodeRef: episode.id, year: item.year, poster: item.poster,
        title: episodeTarget(episode, item).label, backdrop: episode.still_path || item.backdrop, logo: null,
        genres: item.genres, certification: item.certification, overview: episode.overview ?? '', runtime: episode.runtime,
        watched: !!episode.watched, seasonCount: 0, imdbRating: null });
    }
    return structuredClone({ settings: settings.get(p) ?? defaults, revision: stamp(), artVersion: String(artwork), clips,
      lists: shared, people: (people.get(p) ?? []).filter((person) => unrestricted(p) || cast.has(personKey(person))),
      art: admin ? Object.fromEntries(art) : {}, edits: admin ? Object.fromEntries(edits) : undefined });
  }
  function remove(owner: number) {
    for (const [id, list] of lists) if (list.owner === owner) lists.delete(id);
    revision++;
  }
  return { request, sql, remove };
}
