export interface WrappedStats {
  year: number;
  seconds: number;
  days: number;
  movies: number;
  episodes: number;
  shows: number;
  topGenres: { name: string; seconds: number }[];
  topShows: { id: number; title: string; poster: string | null; seconds: number; episodes: number }[];
  topMovies: { id: number; title: string; poster: string | null; seconds: number }[];
  /** Most episodes of one show watched in a single day. */
  binge: { title: string; poster: string | null; episodes: number; day: string } | null;
  longestStreak: { days: number; from: string; to: string } | null;
  months: number[]; // seconds per month
  weekdays: number[]; // seconds per weekday (0 = Sunday)
  busiestDay: { day: string; seconds: number } | null;
}

export interface Streak {
  days: number;
  from: string;
  to: string;
}

export type DayPart = 'morning' | 'afternoon' | 'evening' | 'night';

export interface GameWrappedStats {
  seconds: number;
  sessions: number;
  games: number;
  /** Days with a recorded session. */
  days: number;
  topGames: { slug: string; title: string; cover: string | null; seconds: number; sessions: number }[];
  longestSession: { title: string; cover: string | null; seconds: number; day: string } | null;
  /** Day with the most play time, when it adds up to more than the longest session. */
  busiestDay: { day: string; seconds: number } | null;
  /** Average recorded session, with at least two of them. */
  averageSession: number | null;
  /** Two or more days in a row. */
  longestStreak: Streak | null;
  topGenres: { name: string; seconds: number }[];
  /** When most play time started, with three or more recorded sessions. */
  timeOfDay: { part: DayPart; share: number } | null;
  /** Seconds per month, when at least two months have play time. */
  months: number[] | null;
  /** Includes time recorded before sessions noted who played (shown as "on this PC"). */
  shared: boolean;
}

export interface MusicWrappedStats {
  /** Listening time (plays without a recorded time count as the song's length). */
  seconds: number;
  plays: number;
  songs: number;
  artists: number;
  albums: number;
  days: number;
  topSongs: { id: number; title: string; artist: string; art: string | null; plays: number; seconds: number }[];
  topArtists: { key: string; name: string; art: string | null; plays: number; seconds: number; songs: number }[];
  topAlbums: { id: number; title: string; artist: string; art: string | null; plays: number; seconds: number }[];
  topGenres: { name: string; seconds: number }[];
  /** Two or more days in a row. */
  longestStreak: Streak | null;
  /** Day with the most listening, when music was played on more than one day. */
  busiestDay: { day: string; seconds: number; plays: number } | null;
  /** One song played three or more times in a day. */
  onRepeat: { title: string; artist: string; art: string | null; plays: number; day: string } | null;
  /** When most listening happened, with three or more plays. */
  timeOfDay: { part: DayPart; share: number } | null;
  /** First song of the year, when more than one song was played. */
  firstSong: { title: string; artist: string; art: string | null; day: string } | null;
  /** Seconds per month, when at least two months have listening. */
  months: number[] | null;
}

/** Whole minutes, for music ("1,234"). */
export const formatMinutes = (seconds: number) => Math.round(seconds / 60).toLocaleString();

export function formatHours(seconds: number): string {
  const h = seconds / 3600;
  if (h >= 10) return `${Math.round(h).toLocaleString()}`;
  if (h >= 1) return h.toFixed(1);
  return `${Math.round(seconds / 60)}m`;
}
