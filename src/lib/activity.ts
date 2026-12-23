import type { WatchLogRow } from '../types/media';
import type { GameWrappedStats, MusicWrappedStats, WrappedStats } from '../services/wrapped';

export type ActivityEntry = Pick<
  WatchLogRow,
  | 'profile_id'
  | 'media_type'
  | 'media_id'
  | 'day'
  | 'seconds'
  | 'title'
  | 'series_id'
  | 'series_title'
  | 'season_number'
  | 'episode_number'
> & { key?: string; available?: boolean };
export type HistoryPage = { rows: ActivityEntry[]; count: number; total: number };
export type HistoryClient = {
  read: (query: string, offset: number, limit: number, signal: AbortSignal) => Promise<HistoryPage>;
  remove: (entry: ActivityEntry) => Promise<unknown>;
};
export type YearSummary = {
  years: number[];
  year: number;
  stats: WrappedStats;
  musicStats: MusicWrappedStats | null;
  gameStats: GameWrappedStats | null;
};
