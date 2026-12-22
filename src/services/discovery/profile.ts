import { taste } from './rank.ts';
import type { SearchResult } from '../tmdb';
import type { MediaItem } from '../../types/media';
import type { HistorySignal, FeedbackSignal } from '../../types/recommendations';

export function libraryTitle(item: MediaItem): SearchResult {
  return { kind: item.kind, id: item.tmdbId!, title: item.title, year: item.year, genres: item.genres,
    overview: item.overview, voteAverage: item.voteAverage, poster: item.poster, backdrop: item.backdrop,
    people: item.cast?.map(c => c.name) };
}

export function trainingFor(kind: SearchResult['kind'], history: HistorySignal[], feedback: FeedbackSignal[],
  saved: SearchResult[], library: MediaItem[]) {
  const listed = library.filter(i => i.myList && i.tmdbId).map(libraryTitle);
  const seeds = taste(kind, history ?? [], feedback ?? [], [...saved, ...listed]);
  const owned = library.filter(i => i.tmdbId && i.kind === kind).map(i => i.kind + ':' + i.tmdbId);
  // Keep historical exclusions even for large profiles, without sending
  // thousands of plot descriptions to the worker on every refresh.
  const suppressed: number[] = [];
  for (const s of seeds.slice(256)) {
    if (s.item.kind !== kind || !s.item.id) continue;
    if (s.weight < -0.3) suppressed.push(s.item.id);
    if (s.watched || s.weight >= 1.3) owned.push(kind + ':' + s.item.id);
  }
  const training = seeds.slice(0, 256);
  return { training, suppressed, owned };
}
