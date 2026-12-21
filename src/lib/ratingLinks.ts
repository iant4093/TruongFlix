export type RatingSource = 'rt' | 'metacritic' | 'letterboxd';
export interface RatingSlugs {
  rtSlug?: string;
  metacriticSlug?: string;
  letterboxdSlug?: string;
}

export interface RatingTitle {
  kind: 'movie' | 'tv';
  title: string;
  tmdbId?: number | null;
}

// Identifiers can come from disk, an older host, or Wikidata. Never open a
// stored URL. Build every destination here from a validated, single path part.
export const safeSlug = (slug: unknown) => typeof slug === 'string' && /^[a-zA-Z0-9_-]{1,200}$/.test(slug) ? slug : undefined;

export function ratingUrl(source: RatingSource | 'tmdb', item: RatingTitle, ids?: RatingSlugs | null) {
  const { kind, title, tmdbId } = item;
  const movie = kind === 'movie';
  const id = tmdbId && Number.isSafeInteger(tmdbId) && tmdbId > 0 ? tmdbId : undefined;
  if (source === 'tmdb') return id ? 'https://www.themoviedb.org/' + (movie ? 'movie' : 'tv') + '/' + id : undefined;
  if (source === 'letterboxd' && !movie) return;
  const slug = safeSlug(ids?.[`${source}Slug`]);
  const query = encodeURIComponent(title.trim());
  if (source === 'rt') {
    if (slug) return 'https://www.rottentomatoes.com/' + (movie ? 'm/' : 'tv/') + slug;
    if (query) return 'https://www.rottentomatoes.com/search?search=' + query;
  } else if (source === 'metacritic') {
    if (slug) return 'https://www.metacritic.com/' + (movie ? 'movie/' : 'tv/') + slug + '/';
    if (query) return 'https://www.metacritic.com/search/' + query + '/';
  } else {
    if (slug) return 'https://letterboxd.com/film/' + slug + '/';
    if (id) return 'https://letterboxd.com/tmdb/' + id + '/';
    if (query) return 'https://letterboxd.com/search/films/' + query + '/';
  }
}
