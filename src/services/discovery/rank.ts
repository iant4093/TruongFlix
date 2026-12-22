import type { SearchResult } from '../tmdb';
import type { FeedbackSignal, HistorySignal } from '../../types/recommendations';
import { fitTaste, type Example } from './model.ts';
import { interests } from './interests.ts';
import { diversify } from './diversity.ts';
import { matchesTheme, themePicker } from './themes.ts';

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
export function enrichCard(previous: SearchResult | undefined, item: SearchResult): SearchResult {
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
    if (!old || old.weight < 0.4) seeds.set(key, { ...old, item: enrichCard(old?.item, item), weight: 0.4, reason: 'saved' });
  }
  for (const { item, value } of feedback) {
    const key = keyOf(item);
    const weight = { love: 2, like: 1.3, dislike: -1.5, hide: -0.65 }[value];
    const old = seeds.get(key);
    const reason = { love: 'loved', like: 'liked', dislike: 'disliked', hide: 'hidden' }[value];
    seeds.set(key, { ...old, item: enrichCard(old?.item, item), weight, reason });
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

function rankCandidates({ kind, seeds, pools, today, owned, suppressed }: RankInput) {
  const known = new Set(owned);
  const excluded = new Set<number>(suppressed);
  const watched = new Set<number>();
  for (const seed of seeds) if (seed.item.kind === kind && seed.item.id > 0) {
    if (seed.weight < -0.3) excluded.add(seed.item.id);
    if (seed.watched || seed.weight >= 1.3) watched.add(seed.item.id);
  }
  const { examples, personal, confidence, negativeConfidence, genres, groups, people, avoid } = interests(kind, seeds);
  const favorites = new Set(groups.length ? groups : genres.repeated.slice(0, 3));
  const sources = new Map<number, Set<string>>();
  const titles = new Map<number, SearchResult>();
  for (const pool of pools) for (const item of pool.items) {
    if (item.kind !== kind || excluded.has(item.id)) continue;
    const tags = sources.get(item.id) ?? new Set();
    tags.add(pool.source);
    sources.set(item.id, tags);
    titles.set(item.id, enrichCard(titles.get(item.id), item));
  }
  // Credits can include undated projects with no poster. Merge all sources
  // before screening cards so a sparse credit cannot erase a complete hit.
  const candidates = [...titles.values()].filter(i => i.poster && i.year && i.title?.trim() && i.title !== 'Untitled');
  const model = examples.length ? fitTaste(examples, candidates, groups) : null;
  const upcoming = (i: SearchResult) => !!i.releaseDate && i.releaseDate > today;
  const seen = (i: SearchResult) => known.has(keyOf(i)) || watched.has(i.id);
  const day = Math.floor(Date.parse(today) / 86400000);
  const scores = new Map<number, number>();
  candidates.forEach((item, i) => {
    const tags = sources.get(item.id)!;
    const votes = item.votes ?? 100;
    const quality = (item.voteAverage * votes + 6 * 80) / (votes + 80);
    // A small daily tie-breaker lets equally good titles rotate without
    // reshuffling the feed on each visit.
    const rotation = ((Math.imul(item.id ^ day, 2654435761) >>> 0) / 4294967296) * 0.018;
    // Calibrate all personal signals together. In particular a TMDB
    // recommendation is evidence from the same watch, not a second vote.
    const match = (model?.score(i) ?? 0) + 0.25 * genres.score(item.genres) + 0.2 * people.score(item.people)
      + (tags.has('related') ? 0.12 : 0) + (tags.has('person') ? 0.05 : 0);
    const base = quality * 0.06 + (tags.has('trending') ? 0.035 : 0) + (tags.has('popular') ? 0.015 : 0);
    scores.set(item.id, base + rotation + match * (match < 0 ? negativeConfidence : confidence));
  });
  const score = (item: SearchResult) => scores.get(item.id)!;
  const ranked = candidates.sort((a, b) => score(b) - score(a));
  const available = ranked.filter(item => !seen(item) && !upcoming(item));
  return { personal, confidence, favorites, groups, sources, available, ranked, upcoming, seen, avoid, score, day };
}

type Ranked = ReturnType<typeof rankCandidates>;

// See All uses the same profile, eligibility rules and ordering as the shelf.
// The feed reserves titles for neighboring rows. A standalone category does not.
function category(key: string, scores: Ranked, pool?: Pool, used?: Set<number>) {
  const { available, ranked, upcoming, seen, favorites, avoid, confidence, score } = scores;
  const fresh = (i: SearchResult) => !used?.has(i.id);
  if (key.startsWith('theme:')) return available.filter(i => !avoid(i) && matchesTheme(i, key));
  switch (key) {
    case 'picks': return diversify(available.filter(i => fresh(i) && !avoid(i)), score, confidence, scores.groups);
    case 'different': return available.filter(i => i.genres?.length && !avoid(i) && !i.genres.some(g => favorites.has(g)));
    case 'gems': return available.filter(i => i.voteAverage >= 7 && (i.votes ?? 0) >= 40 && (i.votes ?? 0) < 1500);
    case 'explore': return ranked.filter(i => !seen(i));
  }
  const positions = new Map(pool?.items.map((item, index) => [item.id, index]));
  const eligible = key === 'returning' ? ranked : key === 'upcoming' ? ranked.filter(i => !seen(i) && upcoming(i)) : available;
  const list = eligible.filter(i => fresh(i) && (!pool || positions.has(i.id)));
  // Preserve the promise of each chart instead of sorting every row by taste.
  const position = (i: SearchResult) => positions.get(i.id) ?? 0;
  if (key === 'top') return list.sort((a, b) => b.voteAverage - a.voteAverage || position(a) - position(b));
  if (key === 'upcoming') return list.sort((a, b) => a.releaseDate!.localeCompare(b.releaseDate!));
  if (key === 'popular' || key === 'new' || pool?.source === 'related') return list.sort((a, b) => position(a) - position(b));
  if (key === 'trending') {
    const trend = (i: SearchResult) => 1 / (10 + position(i));
    return diversify(list.sort((a, b) => trend(b) - trend(a)), trend, 0);
  }
  return list;
}

export function rankCategory(input: RankInput, key: string) {
  return category(key, rankCandidates(input), input.pools.find(pool => poolKey(pool) === key));
}

export function rank(input: RankInput): Shelf[] {
  const { name, kind, pools } = input;
  const scores = rankCandidates(input);
  const { personal, favorites, sources } = scores;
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
    const key = poolKey(pool);
    take(key, pool.title, category(key, scores, pool, used),
      pool.source === 'returning' ? 1 : pool.source === 'person' || pool.source === 'related' ? 3 : 8);
  };
  if (personal) take('picks', 'Top Picks for ' + name, category('picks', scores), 3);
  const show = (source: Pool['source']) => pools.filter(p => p.source === source).forEach(poolRow);
  show('returning');
  show('trending');
  const related = pools.filter(p => p.source === 'related');
  if (related[0]) poolRow(related[0]);
  show('new');
  // Do not turn the leftovers of a single related or actor row into a
  // second shelf about the very same watch.
  const broad = scores.available.filter(i => !used.has(i.id) && !scores.avoid(i) &&
    ['trending', 'popular', 'top', 'new', 'gems', 'genre', 'limited'].some(tag => sources.get(i.id)?.has(tag)));
  const nextTheme = themePicker(broad, scores.day, favorites);
  // This budget is just for first paint. Scrolling requests another small
  // set of rows without re-ranking or moving the ones already displayed.
  let previews = Math.min(7, 1 + Math.floor(broad.length / 22));
  const showTheme = () => {
    if (!previews) return false;
    const theme = nextTheme(used);
    if (!theme) return false;
    take(theme.key, theme.title, theme.items, theme.min);
    previews--;
    return true;
  };
  showTheme();
  show('genre');
  show('limited');
  take('gems', 'Hidden Gems', category('gems', scores));
  showTheme();
  show('person');
  if (related[1]) poolRow(related[1]);
  if (favorites.size) take('different', 'Something Different', category('different', scores));
  showTheme();
  for (const pool of pools) if (['top', 'popular', 'upcoming'].includes(pool.source)) poolRow(pool);
  // Give the regular charts first claim on their previews. Turn the
  // remaining catalog into additional carousels before extending any row.
  while (showTheme()) { /* Fill the remaining preview slots. */ }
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
      if (key !== 'picks') {
        reasons[item.id] = title;
        continue;
      }
      const source = pools.find(p => (p.source === 'related' || p.source === 'person') && p.items.some(i => i.id === item.id));
      const match = item.genres?.find(g => favorites.has(g));
      const tags = sources.get(item.id)!;
      const chart = tags.has('trending') ? 'Trending this week' : tags.has('top') ? 'Top Rated' : title;
      reasons[item.id] = source?.title ?? (match ? 'Because you enjoy ' + match : chart);
    }
    return { key, title, items, reasons };
  });
}

// Only a small window of unseen public candidates enters each pass. Reuse
// Home's taste model, exclusions and theme definitions on every device.
export function rankMore(input: RankInput, previous: string[]): Shelf[] {
  const { available, avoid, favorites, day } = rankCandidates(input);
  const next = themePicker(available.filter(i => !avoid(i)), day, favorites, new Set(previous));
  const used = new Set<number>();
  const rows: Shelf[] = [];
  while (rows.length < 3) {
    const theme = next(used);
    if (!theme) break;
    const { key, title } = theme;
    const items = theme.items.filter(i => !used.has(i.id)).slice(0, 16);
    items.forEach(i => used.add(i.id));
    rows.push({ key, title, items, reasons: Object.fromEntries(items.map(i => [i.id, title])) });
  }
  return rows;
}
