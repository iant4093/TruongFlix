import type { EpisodeRow, MovieRow } from '../types/media';
import { lastContiguousEpisode } from './episodeNumbers';
import { episodeChoices } from '../store/selectors';
import { parseMediaInfo } from '../services/mediainfo';
import type { RemoteStream, RemoteSubStyle } from '../remote/types';
import type { LanguageChoice } from './profileSync';
import type { Quality } from './quality';

export type StreamClient = 'browser' | 'chromecast' | 'dlna' | 'dlna-compat';

export interface StreamOptions {
  /** Host-generated only. Checked against the native registry before a quality change or cast. */
  playback?: { profile: number; kind: 'movie' | 'episode'; id: number; version: string; casting: boolean };
  paired_token?: string;
  /** Preserve the H.264 bitstream and optionally convert just the audio to AAC. */
  remux?: 'copy' | 'audio';
  /** Compatibility for TV decoders that stall on reordered frames. */
  no_b_frames?: boolean;
  audio_delay?: number;
  sub_delay?: number;
  /** Start segment zero at this timestamp on players without frame-accurate seeking. */
  hls_origin?: number;
  /** Retimed HLS only for clients with no local playback rate control. */
  hls_speed?: number;
  /**
   * 'mp4': one progressive MP4 for saving offline. 'aac': audio-only conversion for music a player
   * can't decode. 'alac': lossless audio-only conversion, for Safari (exact seeking).
   */
  format: 'direct' | 'hls' | 'ts' | 'mp4' | 'aac' | 'alac';
  width: number;
  height: number;
  tone_map: boolean;
  reshape_dv?: boolean;
  aid: number | null;
  sid: number | null;
  subtitle_file?: string;
  native_subs?: Record<string, string>;
  sub_style: [string, string][];
  /** Video bitrate in kbit/s (omitted or 0: the encoder's default quality). */
  bitrate?: number;
  /** Peak video bitrate in kbit/s. */
  maxrate?: number;
}

export interface StreamAudioTrack {
  id: number;
  lang: string | null;
  title: string | null;
  codec: string | null;
  channels: number | null;
  default: boolean;
  selected: boolean;
}

export interface StreamSubTrack {
  id: number;
  lang: string | null;
  title: string | null;
  codec: string | null;
  forced: boolean;
  default: boolean;
  selected: boolean;
  external: boolean;
  external_filename: string | null;
}

export interface StreamChapter {
  title: string;
  time: number;
}

export interface StreamProbe {
  width?: number;
  height?: number;
  colour?: 'sdr' | 'hdr' | 'dolbyvision' | null;
  duration: number;
  fps: number;
  audio: StreamAudioTrack[];
  subs: StreamSubTrack[];
  chapters: StreamChapter[];
}

/** Pass just the first later slot and its preferred copy to the shared
 * playback planner. A blocked slot must not be skipped over. */
export function episodeInput(current: EpisodeRow, rows: EpisodeRow[], blocked: ReadonlySet<string>, guided: boolean) {
  const season = current.season_number, episode = lastContiguousEpisode(current);
  const next = episodeChoices(rows, blocked).episodes.find(row =>
    row.season_number > season || (row.season_number === season && row.episode_number > episode));
  return {
    season, episode, guided,
    candidate: next && {
      id: next.id, season: next.season_number, episode: next.episode_number,
      blocked: blocked.has(next.file_path),
    },
  };
}

export interface StreamChoice {
  current?: ReturnType<typeof episodeInput>;
  probe?: StreamProbe | null;
  saved?: { id: number; lang?: string | null; canAttach?: boolean };
  language?: LanguageChoice;
  native?: boolean;
  partial?: boolean;
  extra?: boolean;
  alternate?: boolean;
  forceConversion?: boolean;
  audioDelay?: number;
  subDelay?: number;
  serverSpeed?: number;
  noBFrames?: boolean;
  aid?: number;
  sid?: number;
  subStyle?: RemoteSubStyle;
  quality?: Partial<Quality>;
  formats?: string[];
}

export type VideoPlan = Pick<RemoteStream, 'aid' | 'sid' | 'audioTracks' | 'subTracks' | 'quality' | 'subStyle'> & {
  nextId?: number | null;
  options: StreamOptions;
  choices: RemoteStream['qualities'];
  default: Quality;
  native: boolean;
  audioDelay: number;
  subDelay: number;
  renderedSpeed: number;
  method: string;
  reason: string;
  videoFormat: string | null;
  estimate: number | null;
};

export const registeredId = 2147483647;
export const canAttach = (path?: string | null) => !!path && /\.(srt|ass|ssa|vtt)$/i.test(path);

export interface StreamUrl {
  url: string;
  path: string;
  offset: number;
}

export function durationOf(row: MovieRow | EpisodeRow): number {
  return parseMediaInfo(row.media_info)?.duration || row.duration_seconds || (row.runtime ?? 0) * 60;
}

/** A bounded metadata request. Playback grants, local paths, profile keys and
 * application settings are never required to decide how to stream a file. */
export function videoInput(
  row: MovieRow | EpisodeRow,
  client: StreamClient | 'download',
  { probe, ...choice }: StreamChoice,
) {
  const info = parseMediaInfo(row.media_info);
  return {
    ...choice,
    client,
    movie: !('series_id' in row),
    extension: row.file_path.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase(),
    hdr: row.hdr_format,
    duration: durationOf(row),
    bytes: row.file_size,
    media: info && {
      width: info.width,
      height: info.height,
      video_codec: info.video_codec,
      video_profile: info.video_profile,
      gamma: info.gamma,
      dv_profile: info.dv_profile,
      error: !!info.error || undefined,
      tail_ok: info.tail_ok,
      audio: info.audio,
      subs: info.subs,
    },
    probe: probe && {
      colour: probe.colour,
      audio: probe.audio,
      subs: probe.subs.map(({ external_filename, ...sub }) => ({
        ...sub,
        canAttach: !(sub.external || external_filename) || canAttach(external_filename),
      })),
    },
  };
}
