import type { SearchResult } from '../services/tmdb';

const normalize = (s: string) => s.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

// Preserve the provider's ordering for alternate names and short/ambiguous queries.
// Only collapse weaker hits when there's a well-supported exact title.
export function titleMatches(query: string, items: SearchResult[]) {
  const term = normalize(query);
  const exact = items.filter(i => normalize(i.title) === term)
    .sort((a,b) => (b.votes ?? 0) - (a.votes ?? 0));
  const best = exact[0];
  if (term.length < 3 || !best || (best.votes ?? 0) < 100 || !best.year || !best.backdrop) {
    return { best: null, related: items, other: [] };
  }
  const related: SearchResult[] = [], other: SearchResult[] = [];
  for (const item of items) {
    if (item === best) continue;
    const title = normalize(item.title);
    const strong = (item.votes ?? 0) >= 50 && (title === term || title.startsWith(term + ' ') || title.endsWith(' ' + term));
    (strong ? related : other).push(item);
  }
  return { best, related, other };
}
