/** Data shared by desktop, browsers and TV clients. */
export type {
  RemoteCommandAction,
  RemoteProfile,
  RemoteItem,
  RemotePerson,
  RemoteRow,
  RemoteLibrary,
  RemotePlayable,
  RemoteEpisode,
  RemoteTitle,
  RemoteAudioTrack,
  RemoteSubTrack,
  RemoteChapter,
  RemoteSegment,
  RemoteSubStyle,
  RemoteNowPlaying,
  RemoteQualityOption,
  RemoteQualities,
  RemoteStream,
  RemoteDownload,
  RemoteDownloadStatus,
  RemoteVersion,
  RemoteCollection,
  RemoteControls,
} from '../lib/serverTypes';

/** A Live TV channel from the PC's sources. */
export interface RemoteLiveChannel {
  favorite?: boolean;
  playlistId: string;
  id: string;
  name: string;
  group: string;
  /** The source's name, as the user typed it. */
  source: string;
}

export interface RemoteLiveTeam {
  name: string;
  abbreviation: string;
  score: string;
  color: string;
  logo: string;
  rank?: number;
}

export interface RemoteLiveEvent {
  favorite?: boolean;
  id: string;
  name: string;
  league: string;
  leagueLabel: string;
  date: string;
  status: 'live' | 'upcoming' | 'finished';
  detail: string;
  broadcasts: string[];
  teams: RemoteLiveTeam[];
  /** Channels that carry this game. */
  channels: RemoteLiveChannel[];
}

export interface RemoteLive {
  channelCount?: number;
  moreChannels: boolean;
  groups?: string[];
  events: RemoteLiveEvent[];
  channels: RemoteLiveChannel[];
  /** Some leagues could not be refreshed. */
  partial: boolean;
  /** Every league the PC follows ([id, name]), with or without games today. */
  leagues?: [string, string][];
}

/** The refusal for a PIN profile whose unlock has expired (the PC restarted, or 12 hours passed). */
export const PROFILE_LOCKED = 'This profile is locked';
