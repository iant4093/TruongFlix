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
export type HistoryClient = {
  read: (query: string, offset: number, limit: number, signal: AbortSignal) => Promise<ReturnType<typeof historyPage>>;
  remove: (entry: ActivityEntry) => Promise<unknown>;
};
export function historyPage(log: ActivityEntry[], query: string, offset = 0, limit = 100) {
  const q = query.trim().toLowerCase();
  const matches = log
    .filter((row) => !q || [row.title, row.series_title].some((v) => v?.toLowerCase().includes(q)))
    .sort((a, b) => b.day.localeCompare(a.day));
  return {
    rows: matches
      .slice(offset, offset + limit)
      .map(
        ({
          profile_id,
          media_type,
          media_id,
          day,
          seconds,
          title,
          series_id,
          series_title,
          season_number,
          episode_number,
          key,
          available,
        }) => ({
          profile_id,
          media_type,
          media_id,
          day,
          seconds,
          title,
          series_id,
          series_title,
          season_number,
          episode_number,
          key,
          available,
        })
      ),
    count: matches.length,
    total: matches.reduce((n, r) => n + r.seconds, 0),
  };
}
export type YearSummary = {
  years: number[];
  year: number;
  stats: WrappedStats;
  musicStats: MusicWrappedStats | null;
  gameStats: GameWrappedStats | null;
};
