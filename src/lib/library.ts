import type { RemoteItem } from '../remote/types';
import type { CollectionPart } from '../types/media';

export type Section = 'home' | 'movies' | 'tv';
export type Mode = 'Shelves' | 'All titles' | 'Collections';
export type Layout = 'Posters' | 'Landscape' | 'List';
export type Person = { id?: number; name: string; profile?: string | null };
export type Art = Partial<Record<'poster' | 'backdrop' | 'logo', string>>;
export type Edits = {
  title?: string;
  sortTitle?: string;
  overview?: string;
  year?: number;
  genres?: string[];
  tags?: string[];
  edition?: string;
};
export type Facts = {
  library?: string[];
  tags?: string[];
  edition?: string;
  sortTitle?: string;
  added: string;
  score?: number;
  last?: string;
  partial?: boolean;
  bytes?: number;
  minutes: number;
  left: number;
  episodes?: number;
  copies?: boolean;
  resolution?: string;
  hdr?: string;
  video?: string;
  sound?: string[];
  audio?: string[];
  subtitles?: string[];
  missingSubs?: boolean;
  bad?: boolean;
  locations?: string[];
  people?: string[];
  directors?: string[];
  studios?: string[];
  collection?: number;
  franchise?: string;
  complete?: boolean;
};
export type Entry = RemoteItem & { facts?: Facts };
export const identity = (i: Pick<Entry, 'key' | 'kind' | 'tmdbId'>) =>
  i.tmdbId && i.tmdbId > 0 ? i.kind + ':' + i.tmdbId : i.key;
export const personKey = (p: Person) => (p.id ? String(p.id) : p.name.trim().toLowerCase());
export const sortNames = [
  'Title',
  'Date added',
  'Release year',
  'Last watched',
  'IMDb',
  'Rotten Tomatoes',
  'Metacritic',
  'Runtime',
  'File size',
  'Resolution',
] as const;
export type Sort = (typeof sortNames)[number];
export type Filter = {
  kind?: 'movie' | 'tv';
  status?: 'Watched' | 'Unwatched' | 'In progress' | 'My List' | '4K & HDR';
  genres?: string[];
  query?: string;
  from?: number;
  to?: number;
  min?: number;
  max?: number;
  rating?: number;
  quality?: string;
  sound?: string;
  video?: string;
  audio?: string;
  subtitles?: string;
  person?: string;
  director?: string;
  studio?: string;
  location?: string;
  library?: string;
  tag?: string;
  size?: number;
  copies?: boolean;
  missingSubs?: boolean;
  unmatched?: boolean;
};
export type Rule = { filter: Filter; sort: Sort; desc: boolean };
export type List = {
  id: number;
  owner: number;
  name: string;
  description: string;
  members: string[];
  rule?: Rule;
  shared: boolean;
  cover?: string;
  version: number;
};
export type Franchise = { id: number; name: string; art?: string | null; parts: CollectionPart[] };
export type ShelfSettings = {
  hidden: string[];
  order: string[];
  pins: number[];
  noHero?: boolean;
  hideWatched?: boolean;
  portrait?: boolean;
  resumeDays?: number;
  dismissed?: string[];
};
export const defaults: ShelfSettings = { hidden: [], order: [], pins: [] };
export type Preferences = {
  settings: ShelfSettings;
  lists: List[];
  people: Person[];
  art: Record<string, Art>;
  revision: string;
  artVersion?: string;
  edits?: Record<string, Edits>;
  clips?: Entry[];
};
export const empty: Preferences = { settings: defaults, lists: [], people: [], art: {}, revision: '' };
export type Mutation =
  | { action: 'local'; key: string }
  | { action: 'reset'; key: string }
  | { action: 'edit'; keys: string[]; patch: Edits; appendTags?: boolean }
  | { action: 'refresh'; keys: string[] }
  | { action: 'settings'; settings: ShelfSettings }
  | { action: 'favorite'; person: Person; add: boolean }
  | { action: 'save'; list: List }
  | { action: 'delete'; id: number; version: number }
  | { action: 'art'; key: string; art: Art };
export type Options = Record<keyof Art, string[]>;
export function inSection(item: Entry, section: Section) {
  return section === 'home' || (section === 'movies' ? item.kind === 'movie' : item.kind === 'tv');
}
export const playable = (i: Entry) => !i.facts?.bad;
export const ultra = (i: Entry) =>
  !!i.facts?.hdr || i.facts?.resolution === '4K' || !!i.badges?.some((b) => /4K|HDR|Dolby Vision/i.test(b));
const fold = (s: string) => s.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
export function matches(i: Entry, f: Filter) {
  const a = i.facts;
  if (f.kind && f.kind !== i.kind) return false;
  if (
    (f.status === 'Watched' && !i.watched) ||
    (f.status === 'Unwatched' && i.watched) ||
    (f.status === 'In progress' && !a?.partial && !(i.progress && i.progress < 1)) ||
    (f.status === 'My List' && !i.myList) ||
    (f.status === '4K & HDR' && !ultra(i))
  )
    return false;
  if (
    f.query &&
    !fold([i.title, a?.edition, ...(a?.tags ?? [])].filter(Boolean).join(' ')).includes(fold(f.query.trim()))
  )
    return false;
  if (f.genres?.length && !f.genres.some((g) => i.genres.includes(g))) return false;
  const minutes = i.runtime ?? a?.minutes;
  if (
    (f.from && (!i.year || i.year < f.from)) ||
    (f.to && (!i.year || i.year > f.to)) ||
    (f.min && (!minutes || minutes < f.min)) ||
    (f.max && (!minutes || minutes > f.max)) ||
    (f.rating && (i.imdbRating ?? 0) < f.rating) ||
    (f.size && (a?.bytes ?? 0) < f.size * 1024 ** 3)
  )
    return false;
  if (f.quality && !(f.quality === 'HDR' ? a?.hdr : f.quality === a?.resolution || f.quality === a?.hdr)) return false;
  if (
    (f.sound && !a?.sound?.includes(f.sound)) ||
    (f.video && f.video !== a?.video) ||
    (f.audio && !a?.audio?.includes(f.audio)) ||
    (f.subtitles && !a?.subtitles?.includes(f.subtitles)) ||
    (f.library && !a?.library?.includes(f.library)) ||
    (f.tag && !a?.tags?.includes(f.tag)) ||
    (f.location && !a?.locations?.includes(f.location)) ||
    (f.studio && !a?.studios?.includes(f.studio)) ||
    (f.copies && !a?.copies) ||
    (f.missingSubs && !a?.missingSubs) ||
    (f.unmatched && !!i.tmdbId && i.tmdbId > 0)
  )
    return false;
  return (!f.person || !!a?.people?.includes(f.person)) && (!f.director || !!a?.directors?.includes(f.director));
}
function value(i: Entry, sort: Sort) {
  switch (sort) {
    case 'Date added':
      return i.facts?.added;
    case 'Release year':
      return i.year;
    case 'Last watched':
      return i.facts?.last;
    case 'IMDb':
      return i.imdbRating;
    case 'Rotten Tomatoes':
      return i.rtScore;
    case 'Metacritic':
      return i.metacritic;
    case 'Runtime':
      return i.runtime ?? i.facts?.minutes;
    case 'File size':
      return i.facts?.bytes;
    case 'Resolution':
      return i.facts?.resolution === '4K'
        ? 2160
        : i.facts?.resolution === 'HD'
          ? 1080
          : parseInt(i.facts?.resolution ?? '') || null;
    default:
      return i.facts?.sortTitle || i.title;
  }
}
const collate = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });
export function results(items: Entry[], { filter, sort, desc }: Rule) {
  return items
    .filter((i) => matches(i, filter))
    .sort((a, b) => {
      const x = value(a, sort),
        y = value(b, sort);
      if (x == null || y == null) return Number(x == null) - Number(y == null) || collate.compare(a.title, b.title);
      const d = typeof x === 'number' && typeof y === 'number' ? x - y : collate.compare(String(x), String(y));
      return (desc ? -d : d) || collate.compare(a.title, b.title);
    });
}
export const indexEntries = (items: Entry[]) => new Map(items.map((i) => [identity(i), i]));
export function members(list: List, items: Entry[], index = indexEntries(items)) {
  if (list.rule) return results(items, list.rule);
  return list.members.flatMap((k) => index.get(k) ?? []);
}
export type Group = {
  key: string;
  name: string;
  items: Entry[];
  list?: List;
  franchise?: Franchise;
  missing?: CollectionPart[];
  art?: string | null;
};
export function groupsFor(items: Entry[], lists: List[], franchises: Franchise[], clips: Entry[] = []) {
  const index = indexEntries([...items, ...clips]);
  const groups: Group[] = lists.map((list) => {
    const contents = members(list, items, index);
    return {
      key: 'list-' + list.id,
      name: list.name,
      items: contents,
      list,
      art: index.get(list.cover ?? '')?.backdrop ?? index.get(list.cover ?? '')?.poster,
    };
  });
  const series = new Map<number, Entry[]>();
  const meta = new Map(franchises.map((f) => [f.id, f]));
  for (const item of items) {
    const id = item.facts?.collection;
    if (!id) continue;
    if (!series.has(id)) series.set(id, []);
    series.get(id)!.push(item);
  }
  for (const [id, owned] of series) {
    const franchise = meta.get(id) ?? { id, name: owned[0].facts?.franchise ?? 'Collection', parts: [] };
    const order = new Map(franchise.parts.map((p, n) => [p.tmdb_id, n]));
    const titleIds = new Set(owned.map((i) => i.tmdbId));
    owned.sort(
      (a, b) =>
        (order.get(a.tmdbId ?? 0) ?? Infinity) - (order.get(b.tmdbId ?? 0) ?? Infinity) || (a.year ?? 0) - (b.year ?? 0)
    );
    groups.push({
      key: 'series-' + id,
      name: franchise.name,
      items: owned,
      franchise,
      art: franchise.art,
      missing: franchise.parts.filter((p) => !titleIds.has(p.tmdb_id)),
    });
  }
  return groups;
}
/** Native grids resolve these keys against the signed-in profile's own
 * library. Keep large artwork and file facts out of each repeated row. */
export function collectionRows(items: Entry[], preferences: Preferences | null,
  index: { facts: Record<string, Facts>; franchises: Franchise[] }) {
  const entries = items.map(item => ({ ...item, facts: index.facts[identity(item)] }));
  const clips = preferences?.clips ?? [];
  const groups = groupsFor(entries, preferences?.lists ?? [], index.franchises, clips);
  return {
    groups: groups.map(({name, items}) => ({ title: name, keys: items.map(item => item.key) })),
    clips: clips.map(({key, title, episodeRef, poster, backdrop, year, progress}) =>
      ({key, title, episodeRef, poster, backdrop, year, progress, kind: 'tv'})),
  };
}

export function shuffled<T>(items: T[]) {
  const copy = items.slice();
  for (let i = copy.length - 1; i > 0; --i) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}
export const availableModes = [
  'Random movie',
  'Under 90 minutes',
  'Highly rated & unwatched',
  'From My List',
  'Watch again',
  'Random episode',
] as const;
export function surprisePool(items: Entry[], mode: string) {
  return items.filter(
    (i) =>
      playable(i) &&
      (mode === 'Random movie'
        ? i.kind === 'movie'
        : mode === 'Under 90 minutes'
          ? i.kind === 'movie' && !!i.runtime && i.runtime < 90
          : mode === 'Highly rated & unwatched'
            ? !i.watched && (i.imdbRating ?? 0) >= 8
            : mode === 'From My List'
              ? i.myList
              : mode === 'Watch again'
                ? i.watched
                : mode === 'Random episode'
                  ? i.kind === 'tv'
                  : true)
  );
}

export type LibraryIndex = { facts: Record<string, Facts>; franchises: Franchise[] };
export type QueueItem = {
  alternate?: string;
  key?: string;
  id: number;
  type: 'movie' | 'episode';
  label: string;
  resume: number;
};
export type QueueRequest = {
  first?: boolean;
  keys: string[];
  episodes?: 'all' | 'watched' | 'unwatched' | 'one';
  season?: number;
};
export interface LibraryClient {
  files?: (item: string, height?: 480 | 720) => Promise<QueueItem[]>;
  read: (since: string) => Promise<Preferences | null>;
  save: (change: Mutation) => Promise<Preferences>;
  index: () => Promise<LibraryIndex>;
  artwork: (key: string) => Promise<Options>;
  queue: (query: QueueRequest) => Promise<QueueItem[]>;
}

export function showResume(item: Entry, settings: ShelfSettings, now = Date.now()) {
  if (settings.dismissed?.includes(identity(item))) return false;
  const last = item.facts?.last ?? item.lastWatchedAt;
  const stamp = last ? Date.parse(last.includes(' ') ? last.replace(' ', 'T') + 'Z' : last) : NaN;
  return !settings.resumeDays || !Number.isFinite(stamp) || now - stamp <= settings.resumeDays * 86400000;
}
export const queueKey = (i: QueueItem) => (i.type === 'episode' ? 'episode-' + i.id : (i.key ?? 'movie-' + i.id));

/** A compact native menu derived from the same facets, ordering and eligibility
 * as the full library. Never send paths or the large per-file index to a TV. */
export async function tvBrowse(
  items: Entry[],
  index: LibraryIndex,
  query: Record<string, unknown>,
  queue: LibraryClient['queue']
) {
  const section = query.section === 'tv' || query.section === 'movies' ? query.section : 'home';
  const allowed = Array.isArray(query.keys) ? new Set(query.keys) : null;
  const entries = items
    .filter((i) => inSection(i, section) && (!allowed || allowed.has(i.key)))
    .map((i) => ({ ...i, facts: index.facts[identity(i)] }));
  const selections = (query.selections ?? {}) as Record<string, string>;
  const fields: { key: string; label: string; values: string[]; selected: string }[] = [];
  const filter: Filter = {};
  function menu(key: string, label: string, options: (string | null | undefined)[]) {
    const values = [...new Set(options.filter((v): v is string => !!v && v.length <= 200))];
    const selected = values.includes(selections[key]) ? selections[key] : '';
    if (values.length) fields.push({ key, label, values, selected });
    return selected;
  }
  const sort = (menu('sort', 'Sort by', [...sortNames]) || 'Title') as Sort;
  const desc = menu('order', 'Order', ['Ascending', 'Descending']) === 'Descending';
  const status = menu('status', 'Show', ['Unwatched', 'Watched', 'In progress', 'My List', '4K & HDR']);
  if (status) filter.status = status as Filter['status'];
  if (section === 'home') {
    const type = menu('kind', 'Type', ['Movies', 'TV shows']);
    if (type) filter.kind = type === 'Movies' ? 'movie' : 'tv';
  }
  const genre = menu('genre', 'Genre', entries.flatMap((i) => i.genres).sort(collate.compare));
  if (genre) filter.genres = [genre];
  const years = entries.map((i) => (i.year ? String(i.year) : '')).sort((a, b) => Number(b) - Number(a));
  const from = menu('from', 'From year', years),
    to = menu('to', 'Through year', years);
  if (from) filter.from = Number(from);
  if (to) filter.to = Number(to);
  const minutes = ['30', '60', '90', '120', '150', '180', '240'];
  const min = menu('min', 'Minimum minutes', minutes),
    max = menu('max', 'Maximum minutes', minutes);
  if (min) filter.min = Number(min);
  if (max) filter.max = Number(max);
  const rating = menu('rating', 'Minimum IMDb rating', ['5', '6', '7', '8', '9']);
  if (rating) filter.rating = Number(rating);
  const size = menu('size', 'Minimum size in GB', ['1', '2', '5', '10', '20', '40', '80']);
  if (size) filter.size = Number(size);
  for (const [key, label, field] of [
    ['library', 'Library', 'library'],
    ['quality', 'Quality', 'resolution'],
    ['video', 'Video', 'video'],
    ['audio', 'Audio language', 'audio'],
    ['sound', 'Sound', 'sound'],
    ['subtitles', 'Subtitle language', 'subtitles'],
    ['tag', 'Tag', 'tags'],
    ['director', 'Director', 'directors'],
    ['person', 'Cast', 'people'],
    ['studio', 'Studio', 'studios'],
  ] as const) {
    const values = entries.flatMap((i) => i.facts?.[field] ?? []);
    if (key === 'quality') values.push(...entries.flatMap((i) => i.facts?.hdr ?? []));
    const selected = menu(key, label, [...new Set(values)].sort(collate.compare));
    if (selected) filter[key] = selected;
  }
  for (const [key, label] of [
    ['copies', 'Multiple versions'],
    ['missingSubs', 'Missing subtitles'],
    ['unmatched', 'Unmatched'],
  ] as const)
    if (menu(key, label, ['Only'])) filter[key] = true;
  const rule = { filter, sort, desc };
  const sorted = typeof query.person === 'string'
    ? entries.filter(i=>i.facts?.people?.includes(query.person as string) || i.facts?.directors?.includes(query.person as string))
    : results(entries, rule);
  if (query.pick) {
    const modes = ['Anything', ...availableModes].filter((m) => surprisePool(sorted, m).length > 0);
    const mode = modes.find((m) => m === query.pick) ?? modes[0] ?? 'Anything';
    const pool = shuffled(surprisePool(sorted, mode));
    const seen = new Set(Array.isArray(query.seen) ? query.seen : []);
    pool.sort((a, b) => Number(seen.has(a.key)) - Number(seen.has(b.key)));
    for (let n = 0; n < pool.length; n += 64) {
      const batch = pool.slice(n, n + 64);
      const [track] = await queue({
        keys: batch.map(identity),
        first: true,
        episodes: mode === 'Random episode' ? 'one' : undefined,
      });
      if (track) {
        const item = batch.find((i) => identity(i) === track.key || i.key === track.key) ?? batch[0];
        return { modes, mode, track, item: { ...item, facts: undefined } };
      }
    }
    return { modes, mode };
  }
  return { fields, rule, keys: sorted.map((i) => i.key) };
}
