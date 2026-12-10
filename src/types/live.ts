export interface LiveTransport {
  url: string;
  referrer: string;
  userAgent: string;
}

export interface LiveChannel {
  id: string;
  tvgId: string;
  name: string;
  logo: string;
  group: string;
  transport: LiveTransport;
}

export interface ChannelHealth {
  state: 'unknown' | 'reachable' | 'verified' | 'suspect' | 'unavailable';
  reason: string;
  checkedAt: number;
  retryAt: number;
  failures: number;
}

export interface LivePlaylist {
  id: string;
  name: string;
  input: string;
  channels: LiveChannel[];
  updatedAt: number;
  health: Record<string, ChannelHealth>;
}

export interface LivePreferences {
  playlist: string;
  favourites: string[];
  teams: string[];
  matches: Record<string, string>;
  showUnavailable: boolean;
}

export interface SportsEvent {
  id: string;
  name: string;
  league: string;
  sport: string;
  date: string;
  status: 'live' | 'upcoming' | 'finished';
  detail: string;
  /** `rank` is the poll ranking (1-25, college sports) when the team is ranked. */
  teams: { id: string; name: string; abbreviation: string; score: string; color: string; logo: string; rank?: number }[];
  broadcasts: string[];
}

export interface MultiviewPane {
  playlistId: string;
  id: string;
  title: string;
  subtitle: string;
  event?: SportsEvent;
}

export const MULTIVIEW_MAX = 2;

export interface LivePlayerSession {
  event?: SportsEvent;
  /** The second multiview pane. */
  multiview?: MultiviewPane;
  channels?: { playlistId: string; id: string }[];
  loadId?: string;
  target: { type: 'live'; id: string; playlistId: string; label: string };
  itemKey: null;
  title: string;
  subtitle: string | null;
  overview: string | null;
  logo: null;
  next: null;
  nextLabel: null;
}

export interface LiveMultiviewState {
  loadId: string;
  paneId: string;
  loaded: boolean;
  paused: boolean;
  buffering: boolean;
  failed: boolean;
}
