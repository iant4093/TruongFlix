import type { SearchResult } from '../tmdb';

// Only rerank the visible prefix. A shared secondary genre also counts, so
// swapping the order of the same two tags doesn't fool the diversity rule.
// There is no quota to fill with weak matches in a narrow or offline catalog.
export function diversify(items: SearchResult[], score: (item: SearchResult) => number, confidence: number, groups: string[] = []) {
  const remaining = [...items];
  const result: SearchResult[] = [];
  const counts = new Map<string, number>();
  // Stronger profiles produce wider score gaps. Increase the repetition
  // penalty with them so the whole billboard cannot collapse to one genre.
  const tags = (item: SearchResult) => item.genres?.length ? item.genres : [''];
  const penalty = 0.055 + 0.09 * confidence;
  while (remaining.length && result.length < 12) {
    let best = 0, bestScore = -Infinity;
    for (let i = 0; i < remaining.length; i++) {
      const item = remaining[i];
      const genres = tags(item);
      const overlap = genres.reduce((sum, g) => sum + (counts.get(g) ?? 0), 0) / genres.length;
      // Give a competitive title from another established interest a chance
      // in the first few slots, once per interest. Never force a poor match.
      const uncovered = groups.some(g => !counts.has(g) && genres.includes(g));
      const value = score(item) - penalty * overlap + (uncovered ? 0.16 * confidence : 0);
      if (value > bestScore) {
        best = i;
        bestScore = value;
      }
    }
    const [next] = remaining.splice(best, 1);
    for (const g of tags(next)) counts.set(g, (counts.get(g) ?? 0) + 1);
    result.push(next);
  }
  return result.concat(remaining);
}
