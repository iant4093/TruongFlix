import { genreIds } from '../../lib/catalogGenres.ts';
import type { SearchResult } from '../tmdb';
import type { Seed } from './rank.ts';
import { LABEL_WEIGHT } from './model.ts';

type Kind = SearchResult['kind'];
const equivalents: Record<Kind, Record<string, string>> = {
  movie: { 'Sci-Fi & Fantasy': 'Science Fiction', 'Action & Adventure': 'Action', 'War & Politics': 'War' },
  tv: { 'Science Fiction': 'Sci-Fi & Fantasy', Fantasy: 'Sci-Fi & Fantasy', Action: 'Action & Adventure',
    Adventure: 'Action & Adventure', War: 'War & Politics' },
};

function preferences(examples: Seed[], field: 'genres' | 'people') {
  const totals = new Map<string, number>();
  const support = new Map<string, number>();
  for (const { item, weight } of examples) {
    const values = new Set(item[field]);
    for (const name of values) {
      totals.set(name, (totals.get(name) ?? 0) + weight / Math.sqrt(values.size));
      if (weight >= LABEL_WEIGHT) support.set(name, (support.get(name) ?? 0) + 1);
    }
  }
  // Only describe a genre or person as a favorite after independent support.
  const repeated = [...totals].filter(([name, score]) => score > 0 && (support.get(name) ?? 0) >= 2)
    .sort((a, b) => b[1] - a[1]).map(([name]) => name);
  const scale = Math.max(1, ...[...totals.values()].map(Math.abs));
  const score = (keys: string[] = []) => keys.reduce((sum, k) => sum + (totals.get(k) ?? 0), 0)
    / (scale * Math.sqrt(keys.length || 1));
  return { totals, repeated, score };
}

// Find up to three independently supported tastes. Two genres attached to
// the same films aren't separate interests. Skip an umbrella such as Drama
// if it would obscure two distinct groups of crime and romance titles.
function distinctInterests(examples: Seed[], repeated: string[]) {
  const positives = examples.filter(s => s.weight >= LABEL_WEIGHT);
  if (positives.length < 4) return [];
  const groups = repeated.map(genre => ({
    genre, members: new Set(positives.filter(s => s.item.genres?.includes(genre))),
  }));
  const independent = (a: typeof groups[number], b: typeof groups[number]) => {
    const smaller = Math.min(a.members.size, b.members.size);
    let overlap = 0;
    for (const seed of a.members) if (b.members.has(seed)) overlap++;
    return smaller - overlap >= 2 && overlap <= smaller / 2;
  };
  const selected: typeof groups = [];
  for (const group of groups) {
    if (!selected.length && !groups.some(other => independent(group, other))) continue;
    if (selected.every(other => independent(group, other))) selected.push(group);
    if (selected.length === 3) break;
  }
  return selected.map(g => g.genre);
}

// taste() has already collapsed episodes, rewatches, saves and ratings by title.
// Use the same evidence to select catalog sources and to rank their results.
export function interests(kind: Kind, seeds: Seed[]) {
  const examples: Seed[] = [];
  const anchors: Seed[] = [];
  const weak: Seed[] = [];
  const disliked = new Set<string>();
  let strong = 0, negative = 0;
  for (const seed of seeds.slice(0, 256)) {
    if (!seed.weight || seed.reason === 'hidden') continue;
    const { item, weight } = seed;
    if (item.kind !== kind) {
      const genres = [...new Set(item.genres?.map(g => equivalents[kind][g] ?? g))];
      weak.push({ ...seed, item: { ...item, genres } });
    } else if (Math.abs(weight) < LABEL_WEIGHT) {
      weak.push(seed);
    } else {
      examples.push(seed);
      if (weight < 0) {
        negative -= weight;
        item.genres?.forEach(g => disliked.add(g));
      } else {
        // A series is one vote for confidence, even after a whole season.
        strong += seed.reason === 'watched' ? Math.min(1, weight) : weight;
        if (item.id > 0) anchors.push(seed);
      }
    }
  }
  // A large watchlist or a long movie history should not drown out the first
  // TV completion. Bound their combined weight in the model as well.
  const scale = Math.max(1, weak.reduce((sum, s) => sum + Math.abs(s.weight), 0));
  let hints = 0;
  for (const seed of weak) {
    const weight = Math.min(0.45, Math.max(-0.45, seed.weight / scale));
    examples.push({ ...seed, weight });
    if (weight > 0) hints += weight;
    else negative -= weight;
  }
  const genres = preferences(examples, 'genres');
  const people = preferences(examples, 'people');
  const groups = distinctInterests(examples, genres.repeated);
  // Shrink normalized plot, cast, genre and related-title boosts together.
  // Eight independent completions give the personal signal half strength.
  const evidence = strong + hints;
  const confidence = evidence / (8 + evidence);
  return {
    examples, anchors, genres, groups, people, confidence, personal: strong > 0,
    // A single unfinished title must not disqualify an entire genre.
    avoid: (item: SearchResult) => item.genres?.some(g => disliked.has(g)) && genres.score(item.genres) < 0,
    negativeConfidence: negative / (8 + negative),
  };
}

// Use one existing genre query to explore outside the profile. Keep it stable
// all day and share the public genre cache across profiles.
export function spotlight(kind: Kind, day: number, totals: Map<string, number>, favorite?: string) {
  const choices = ['Comedy', 'Mystery', 'Animation', 'Science Fiction', 'Documentary', 'Action & Adventure',
    'Crime', 'Adventure', 'Drama', 'Sci-Fi & Fantasy', 'Thriller', 'Family', 'Fantasy', 'Romance', 'Action', 'Horror']
    .filter(g => Object.hasOwn(genreIds[kind], g) && g !== favorite && (totals.get(g) ?? 0) >= 0);
  if (!choices.length) return;
  // Once every genre has appeared, explore less frequent interests instead
  // of losing the spotlight for viewers with broad histories.
  const unseen = choices.filter(g => !totals.has(g));
  const pool = unseen.length ? unseen : choices.sort((a, b) => totals.get(a)! - totals.get(b)!).slice(0, 4);
  return pool[day % pool.length];
}
