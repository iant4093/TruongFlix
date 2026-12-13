import type { SearchResult } from '../services/tmdb';

export type Feedback = 'love' | 'like' | 'dislike' | 'hide';
export interface FeedbackSignal { item: SearchResult; value: Feedback }
export interface HistorySignal {
  kind: 'movie' | 'tv';
  tmdbId: number | null;
  title: string;
  day: string;
  seconds: number;
  duration: number | null;
  genres: string[];
  overview?: string;
  people?: string[];
  year?: number | null;
  season?: number | null;
  episode?: number | null;
  language?: string;
  keywords?: string[];
  poster?: string | null;
}
