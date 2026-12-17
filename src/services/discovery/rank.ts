import type { SearchResult } from '../tmdb';
import type { FeedbackSignal, HistorySignal } from '../../types/recommendations';
import { fitTaste, type Example } from './model';

type Kind = SearchResult['kind'];
export const keyOf = (item: SearchResult) => item.kind + ':' + item.id;
export interface Seed extends Example { watched?: boolean; season?: number; lastWatchedDay?: string; reason: string }
export interface Shelf { key: string; title: string; items: SearchResult[]; reasons?: Record<number, string> }
export interface Pool extends Omit<Shelf, 'key'> { param?: string; source: 'trending' | 'new' | 'top' | 'related' | 'genre' | 'person' | 'popular' | 'limited' | 'upcoming' | 'returning' | 'gems' }
// Keys survive translated headings, changed profile names and updated reasons.
export function poolKey({ source, param }: Pick<Pool, 'source' | 'param'>) {
  return param ? source + ':' + param : source;
}

export interface RankInput {
  kind: Kind;
  name: string;
  today: string;
  owned: string[];
  suppressed?: number[];
  seeds: Seed[];
  pools: Pool[];
}

// A save or a rating may have come from an offline card with just a title
// and artwork. Keep the information already recorded with the viewing.
function enrich(previous: SearchResult | undefined, item: SearchResult): SearchResult {
  if (!previous) return item;
  return {
    ...item, overview: item.overview || previous.overview,
    title: item.title?.trim() && item.title !== 'Untitled' ? item.title : previous.title,
    year: item.year ?? previous.year, releaseDate: item.releaseDate ?? previous.releaseDate,
    voteAverage: item.voteAverage || previous.voteAverage, votes: item.votes ?? previous.votes,
    genres: item.genres?.length ? item.genres : previous.genres,
    keywords: item.keywords?.length ? item.keywords : previous.keywords,
    people: item.people?.length ? item.people : previous.people,
    language: item.language || previous.language,
    poster: item.poster ?? previous.poster, backdrop: item.backdrop ?? previous.backdrop,
  };
}

export function taste(kind: Kind, history: HistorySignal[], feedback: FeedbackSignal[], saved: SearchResult[], now = Date.now()) {
  const seeds = new Map<string, Seed>();
  for (const h of history) {
    if (h.seconds < 90 || !h.title) continue;
    const item: SearchResult = {
      id: h.tmdbId ?? 0, kind: h.kind, title: h.title, year: h.year ?? null, overview: h.overview || '',
      keywords: h.keywords, people: h.people, genres: h.genres, language: h.language, voteAverage: 0, poster: h.poster ?? null, backdrop: null,
    };
    const key = h.tmdbId ? keyOf(item) : [h.kind, h.title, h.year].join(':');
    const days = Math.max(0, (now - Date.parse(h.day)) / 86400000) || 0;
    const fraction = h.seconds / (h.duration || (h.kind === 'movie' ? 7200 : 2700));
    const affinity = fraction >= 1.65 ? 1.45 : fraction >= 0.78 ? 1 : fraction >= 0.5 ? 0.45
      : days > 14 && fraction < 0.35 && h.duration ? -0.18 : 0;
    const weight = affinity * (0.35 + 0.65 * Math.pow(0.5, days / 180));
    const prev = seeds.get(key);
    // Limit the influence of a long series while recognizing repeat viewing.
    const best = Math.max(weight, prev?.weight ?? weight);
    const extra = prev && prev.weight > 0 && weight > 0 ? 0.12 * Math.min(prev.weight, weight) : 0;
    seeds.set(key, {
      item: prev?.item ?? item, watched: true, reason: 'watched',
      lastWatchedDay: prev?.lastWatchedDay && prev.lastWatchedDay > h.day ? prev.lastWatchedDay : h.day,
      weight: Math.min(1.6, best + extra), season: Math.max(prev?.season ?? 0, h.season ?? 0),
    });
  }
  for (const item of saved) {
    const key = keyOf(item);
    const old = seeds.get(key);
    if (!old || old.weight < 0.4) seeds.set(key, { ...old, item: enrich(old?.item, item), weight: 0.4, reason: 'saved' });
  }
  for (const { item, value } of feedback) {
    const key = keyOf(item);
    const weight = { love: 2, like: 1.3, dislike: -1.5, hide: -0.65 }[value];
    const old = seeds.get(key);
    seeds.set(key, { ...old, item: enrich(old?.item, item), weight, reason: value === 'love' ? 'loved' : 'liked' });
  }
  const sorted = [...seeds.values()].map(s => ({ ...s, weight: s.weight * (s.item.kind === kind ? 1 : 0.45) }))
    .sort((a, b) => Math.abs(b.weight) - Math.abs(a.weight));
  if (sorted.length <= 256) return sorted;

  // The hook trains on the first 256 and keeps the rest for exclusions.
  // A long list of dislikes or a large movie history must not displace
  // every TV favorite, particularly recently watched shows with new seasons.
  const local = sorted.filter(s => s.item.kind === kind);
  const selected = new Set([
    ...local.filter(s => s.weight > 0).slice(0, 64),
    ...local.filter(s => s.weight < 0).slice(0, 32),
    ...local.filter(s => s.weight > 0 && s.item.id > 0 && s.lastWatchedDay)
      .sort((a, b) => b.lastWatchedDay!.localeCompare(a.lastWatchedDay!)).slice(0, 8),
  ]);
  for (const seed of sorted) {
    if (selected.size >= 256) break;
    selected.add(seed);
  }
  return [...sorted.filter(s => selected.has(s)), ...sorted.filter(s => !selected.has(s))];
}

export function preferences(seeds: Seed[], field: 'genres' | 'people') {
  const totals = new Map<string, number>();
  for (const { item, weight } of seeds) {
    const values = item[field] ?? [];
    for (const name of values) totals.set(name, (totals.get(name) ?? 0) + weight / Math.sqrt(values.length));
  }
  return [...totals].sort((a, b) => b[1] - a[1]);
}

function rankCandidates({ kind, seeds, pools, today, owned, suppressed }: RankInput) {
  const known = new Set(owned);
  const excluded = new Set<number>(suppressed);
  const watched = new Set<number>();
  for (const seed of seeds) if (seed.item.kind === kind && seed.item.id > 0) {
    if (seed.weight < -0.3) excluded.add(seed.item.id);
    if (seed.watched || seed.weight >= 1.3) watched.add(seed.item.id);
  }
  const examples = seeds.filter(s => s.weight !== 0).slice(0, 256);
  const positive = examples.some(s => s.weight > 0);
  const genres = preferences(examples, 'genres');
  const favorites = new Set(genres.filter(([, v]) => v > 0).slice(0, 3).map(([g]) => g));
  const affinity = (list: [string, number][]) => {
    const scale = Math.max(0.5, ...list.map(([, n]) => Math.abs(n)));
    const weights = new Map(list.map(([key, v]) => [key, v / scale]));
    return (keys: string[] = []) => keys.reduce((sum, k) => sum + (weights.get(k) ?? 0), 0) / Math.sqrt(keys.length || 1);
  };
  const genreScore = affinity(genres);
  const peopleScore = affinity(preferences(examples, 'people'));
  const sources = new Map<number, Set<string>>();
  const titles = new Map<number, SearchResult>();
  for (const pool of pools) for (const item of pool.items) {
    if (item.kind !== kind || excluded.has(item.id)) continue;
    const tags = sources.get(item.id) ?? new Set();
    tags.add(pool.source);
    sources.set(item.id, tags);
    titles.set(item.id, enrich(titles.get(item.id), item));
  }
  // Credits can include undated projects with no poster. Merge all sources
  // before screening cards so a sparse credit cannot erase a complete hit.
  const candidates = [...titles.values()].filter(i => i.poster && i.year && i.title?.trim() && i.title !== 'Untitled');
  const model = examples.length ? fitTaste(examples, candidates) : null;
  const upcoming = (i: SearchResult) => !!i.releaseDate && i.releaseDate > today;
  const seen = (i: SearchResult) => known.has(keyOf(i)) || watched.has(i.id);
  const day = Math.floor(Date.parse(today) / 86400000);
  const ranked = candidates.map((item, i) => {
    const tags = sources.get(item.id)!;
    const votes = item.votes ?? 100;
    const quality = (item.voteAverage * votes + 6 * 80) / (votes + 80);
    // A small daily tie-breaker lets equally good titles rotate without
    // reshuffling the feed on each visit.
    const rotation = ((Math.imul(item.id ^ day, 2654435761) >>> 0) / 4294967296) * 0.018;
    const score = rotation + (model?.score(i) ?? 0) + 0.25 * genreScore(item.genres) + 0.2 * peopleScore(item.people)
      + (tags.has('related') ? 0.22 : 0) + (tags.has('person') ? 0.1 : 0)
      + quality * 0.042 + (tags.has('trending') ? 0.035 : 0) - (seen(item) ? 1 : 0);
    return { item, score };
  }).sort((a, b) => b.score - a.score).map(r => r.item);
  const available = ranked.filter(item => !seen(item) && !upcoming(item));
  return {
    positive, favorites, sources, available, ranked, upcoming, seen, genreScore,
  };
}

type Ranked = ReturnType<typeof rankCandidates>;

// See All uses the same profile, eligibility rules and ordering as the shelf.
// The feed reserves titles for neighboring rows. A standalone category does not.
function category(key: string, { available, ranked, upcoming, seen, favorites, genreScore }: Ranked) {
  switch (key) {
    case 'picks': return available.filter(i => genreScore(i.genres) >= 0);
    case 'different': return available.filter(i => i.genres?.length && !i.genres.some(g => favorites.has(g)));
    case 'gems': return available.filter(i => i.voteAverage >= 7 && (i.votes ?? 0) >= 40 && (i.votes ?? 0) < 1500);
    case 'upcoming': return ranked.filter(i => !seen(i) && upcoming(i));
    case 'returning': return ranked;
    case 'explore': return ranked.filter(i => !seen(i));
    default: return available;
  }
}

export function rankCategory(input: RankInput, key: string) {
  return category(key, rankCandidates(input));
}

export function rank(input: RankInput): Shelf[] {
  const { name, kind, pools } = input;
  const scores = rankCandidates(input);
  const { positive, favorites, sources } = scores;
  const rows: (Shelf & { list: SearchResult[] })[] = [];
  const used = new Set<number>();
  // Reserve a useful first page for each shelf before broad categories
  // like Top Picks can consume every title from a narrower one.
  const take = (key: string, title: string, list: SearchResult[], min = 8) => {
    const items = list.filter(i => !used.has(i.id)).slice(0, 12);
    if (items.length < min) return;
    rows.push({ key, title, items, list });
    items.forEach(i => used.add(i.id));
  };
  const poolRow = (pool: Pool) => {
    const ids = new Set(pool.items.map(i => i.id));
    const key = poolKey(pool);
    const returning = pool.source === 'returning';
    take(key, pool.title, category(key, scores).filter(i => ids.has(i.id)),
      returning ? 1 : pool.source === 'person' || pool.source === 'related' ? 3 : 8);
  };
  // Cap a genre's share of the first row when there are other strong options.
  if (positive) {
    const counts = new Map<string, number>();
    const relevant = category('picks', scores);
    const diverse = relevant.filter(i => {
      const genre = i.genres?.[0] ?? '';
      counts.set(genre, (counts.get(genre) ?? 0) + 1);
      return !genre || counts.get(genre)! <= 4;
    });
    take('picks', 'Top Picks for ' + name, [...new Set([...diverse, ...relevant])], 3);
  }
  for (const source of ['returning', 'related', 'trending', 'person', 'new', 'genre', 'limited'] as const) {
    for (const pool of pools) if (pool.source === source) poolRow(pool);
  }
  take('gems', 'Hidden Gems', category('gems', scores));
  if (favorites.size) take('different', 'Something Different', category('different', scores));
  for (const pool of pools) if (['top', 'popular', 'upcoming'].includes(pool.source)) poolRow(pool);
  if (!rows.length) take('explore', 'Explore ' + (kind === 'movie' ? 'Movies' : 'TV Shows'), category('explore', scores), 1);
  // Share overlapping candidates fairly. Each cursor only moves forward.
  let pending = rows.map(row => ({ ...row, next: 0 }));
  while (pending.length) {
    const remaining: typeof pending = [];
    for (const row of pending) {
      while (row.next < row.list.length && used.has(row.list[row.next].id)) row.next++;
      if (row.next === row.list.length) continue;
      const item = row.list[row.next++];
      row.items.push(item);
      used.add(item.id);
      if (row.items.length < 36) remaining.push(row);
    }
    pending = remaining;
  }
  return rows.map(({ key, title, items }) => {
    const reasons: Record<number, string> = {};
    for (const item of items) {
      const source = pools.find(p => (p.source === 'related' || p.source === 'person') && p.items.some(i => i.id === item.id));
      const match = item.genres?.find(g => favorites.has(g));
      reasons[item.id] = source?.title ?? (match ? 'Because you enjoy ' + match : sources.get(item.id)?.has('trending') ? 'Trending this week' : title);
    }
    return { key, title, items, reasons };
  });
}
