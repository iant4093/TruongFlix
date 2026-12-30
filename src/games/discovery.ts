import { gameKey } from './stats';
import type { GameGenre } from './source';
import type { GameCard, GameDetail, GameRow, LibraryGame } from './types';

export interface GameCatalog {
  popular: GameRow[];
  newest: GameDetail[];
  page: number;
  pages: number;
  sample: GameDetail[];
  tags: GameGenre[];
}

/** Each shelf has a unique set of preview posters and a complete, independently browsable grid. */
export interface BrowseRow extends GameRow {
  preview: GameCard[];
  page?: number;
  pages?: number;
  tag?: number;
}

/** Reserve the first two pages for recent additions. Vary the older sample each day. */
export function catalogPage(pages: number, seed: number) {
  return pages > 2 ? 3 + seed % (pages - 2) : null;
}

function shuffled<T>(items: T[], seed: number) {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i--) {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    const j = Math.floor(seed / 0x100000000 * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

export function distinctPosts<T extends GameCard>(games: T[]): T[] {
  const seen = new Set<string>();
  return games.filter(game => game.slug && game.title && !seen.has(game.slug) && seen.add(game.slug));
}

/** Match editions the same way play history does, without collapsing numbered sequels. */
function picker() {
  const slugs = new Set<string>();
  const titles = new Set<string>();
  return (game: Pick<GameCard, 'slug' | 'title'>, claim = true) => {
    const key = gameKey(game.title);
    if (slugs.has(game.slug) || titles.has(key)) return false;
    if (claim) {
      slugs.add(game.slug);
      titles.add(key);
    }
    return true;
  };
}

// Ignore rendering formats, perspective, and source housekeeping tags when comparing tastes.
function genresOf(names: string[]) {
  return [...new Set(names.map(genreKey).filter(Boolean))];
}

function genreKey(name: string) {
  const key = name.trim().toLowerCase();
  const technical = /^(?:[23](?:\.5)?d|first[ -]person|third[ -]person|side|top[ -]down|isometric|updates?|repacks?|repack features)$/;
  return key.length <= 40 && !technical.test(key) ? key : '';
}

function recommendations(games: GameDetail[], library: LibraryGame[]) {
  const tastes = new Map<string, number>();
  for (const game of library) {
    if (!game.playSeconds || !game.detail?.genres) continue;
    for (const genre of genresOf(game.detail.genres)) {
      tastes.set(genre, (tastes.get(genre) ?? 0) + Math.log1p(game.playSeconds));
    }
  }
  if (!tastes.size) return [];
  const unowned = picker();
  library.forEach(game => unowned(game));
  return games.filter(game => unowned(game))
    .map(game => ({ game, score: genresOf(game.genres ?? []).reduce((score, genre) => score + (tastes.get(genre) ?? 0), 0) }))
    .filter(match => match.score > 0)
    .sort((a, b) => b.score - a.score)
    .map(match => match.game);
}

export function discoverGames(catalog: GameCatalog, library: LibraryGame[], seed: number) {
  const { popular, newest, sample, tags, page, pages } = catalog;
  // Interleave the rankings. A title leading three widgets earns one spot, not three rows.
  const rankings: GameCard[] = [];
  const longest = Math.max(0, ...popular.map(row => row.games.length));
  for (let i = 0; i < longest; i++) {
    for (const row of popular) if (row.games[i]) rankings.push(row.games[i]);
  }
  const recent = distinctPosts(newest);
  const pool = distinctPosts([...recent, ...sample]);
  const details = new Map(recent.map(game => [game.slug, game]));
  const ranked = distinctPosts(rankings).map(game => details.get(game.slug) ?? game);
  const mix = shuffled(pool, seed);
  const seen = picker();
  // Keep room for posters on small sources. Extra pages never move a focused billboard.
  const fresh = picker();
  const candidates = [...ranked.slice(0, 12), ...recent.slice(0, 12)].filter(game => fresh(game));
  // Moving the lead explicitly keeps Shuffle useful even when there are only two games.
  const lead = candidates.length ? candidates[seed % candidates.length] : null;
  const others = shuffled(candidates.filter(game => game !== lead), seed);
  const featured = lead ? [lead, ...others.slice(0, Math.floor(others.length / 5))] : [];
  featured.forEach(game => seen(game));

  const rows: BrowseRow[] = [];
  const add = (title: string, games: GameCard[], count: number, pagination?: Pick<BrowseRow, 'page' | 'pages' | 'tag'>) => {
    if ((!games.length && !pagination) || rows.some(row => row.title === title)) return;
    const unique = picker();
    const preview = count ? games.filter(game => seen(game, false) && unique(game)).slice(0, count) : [];
    if (preview.length < 4 && rows.some(row => row.preview.length)) preview.length = 0;
    preview.forEach(game => seen(game));
    rows.push({ title, games, preview, ...pagination });
  };
  if (recent.length || pages > page) add('Newly Added', recent, 14, { page, pages });
  add('Popular Now', ranked, 16);
  const picks = recommendations(mix, library);
  if (picks.length >= 4) add('Picks for You', picks, 12);
  // Keep each source ranking available in the menu without displaying duplicate poster rows.
  if (popular.length > 1) {
    for (const row of popular) {
      const title = row.title.trim().replace(/^Popular this (week|month|year)$/i,
        (_, period: string) => 'Popular This ' + period[0].toUpperCase() + period.slice(1));
      if (title) add(title, distinctPosts(row.games), 0);
    }
  }

  // The configured source can expose genres as tags or only in the post's metadata.
  // Prefer the index for full pagination, but still offer local groups on smaller sources.
  const genres = new Map<string, { name: string; tag?: number; games: GameDetail[] }>();
  for (const { name, id } of tags) {
    const key = genreKey(name);
    if (key && !genres.has(key)) genres.set(key, { name, tag: id, games: [] });
  }
  for (const game of pool) {
    for (const name of game.genres ?? []) {
      const key = genreKey(name);
      if (!key) continue;
      if (!genres.has(key)) genres.set(key, { name, games: [] });
      const group = genres.get(key)!;
      if (group.games.at(-1) !== game) group.games.push(game);
    }
  }
  const groups = [...genres.values()].sort((a, b) => a.name.localeCompare(b.name));
  const highlights = shuffled(groups.filter(group => group.games.filter(game => seen(game, false)).length >= 6), seed).slice(0, 2);
  for (const group of groups) {
    const spotlight = highlights.includes(group);
    add(group.name, spotlight ? shuffled(group.games, seed) : group.games, spotlight ? 12 : 0,
      group.tag ? { tag: group.tag, page: 0, pages: 1 } : undefined);
  }
  const remaining = mix.filter(game => seen(game, false));
  if (remaining.length >= 4) add('More to Explore', remaining, 24);
  return { featured, rows, canShuffle: candidates.length > 1 || pages > 3 };
}
