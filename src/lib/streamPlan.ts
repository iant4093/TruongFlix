import { playableFormat } from './clientVideo.ts';
import type { EpisodeRow, MediaInfo, MovieRow } from '../types/media';
import { parseMediaInfo } from '../services/mediainfo.ts';
import type { RemoteQualityOption } from '../remote/types';
import { estimateBytes, QUALITY_LEVELS, resLabel, BITRATES, DEFAULT_CONVERTED, PEAK_FACTOR, QUALITY_STEPS, type Quality, type QualityStep } from './quality.ts';

export type StreamClient = 'browser' | 'chromecast' | 'dlna' | 'dlna-compat';

export interface StreamOptions {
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

export interface StreamChoice {
  forceConvert?: boolean;
  aid?: number | null;
  defaultAid?: number | null;
  sid?: number | null;
  subStyle?: [string, string][];
  /** Browser only: the picked quality (checked against the source with `resolveQuality`). */
  quality?: Partial<Quality>;
  formats?: string[];
}

const ext = (path: string) => path.split('.').pop()?.toLowerCase() ?? '';

export function videoFormat(path: string, info: MediaInfo | null): string | null {
  if (!info?.video_codec || !Array.isArray(info.audio)) return null;
  const container = ext(path) === 'm4v' ? 'mp4' : ext(path);
  const audio = info.audio.find((track) => track.default) ?? info.audio[0];
  if (info.video_codec === 'h264' && /high\s*(10|4:)/i.test(info.video_profile ?? '')) return null;
  if (audio && !audio.codec) return null;
  return [container, info.video_codec, audio?.codec].filter(Boolean).join(':');
}

/** Direct play only for a supported container, video and default audio combination. */
function webCompatible(row: MovieRow | EpisodeRow, info: MediaInfo | null, formats?: string[]): boolean {
  if (!info || !Array.isArray(info.audio) || colorOptions(row, info).tone_map || info.dv_profile) return false;
  return playableFormat(videoFormat(row.file_path, info), formats);
}

/** HLS with the original SDR H.264 video. Track IDs are one-based in both media servers. */
export function remuxMode(row: MovieRow | EpisodeRow, formats?: string[], aid?: number | null, force = false) {
  if (force || !formats?.includes('mp4:h264:aac') || !['mkv', 'mp4', 'm4v'].includes(ext(row.file_path))) return;
  const info = parseMediaInfo(row.media_info);
  if (!info || info.error || info.tail_ok === false || info.video_codec !== 'h264' || !Array.isArray(info.audio) ||
      info.dv_profile || colorOptions(row, info).tone_map || /high\s*(10|4:)|intra|predictive/i.test(info.video_profile ?? '')) return;
  const normal = info.audio.find(t => t.default) ?? info.audio[0];
  const track = aid == null ? normal : info.audio[aid - 1];
  if ((aid != null && !track) || (track === normal && webCompatible(row, info, formats))) return;
  return !track || (track.codec === 'aac' && (track.channels ?? 2) <= 2) ? 'copy' as const : 'audio' as const;
}

const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);
const DIRECT: StreamOptions = { format: 'direct', width: 0, height: 0, tone_map: false, aid: null, sid: null, sub_style: [] };
/** Files without measured size are treated as 1080p, as before. */
const ASSUMED_LINES = 1080;

/** The source's height as if it were 16:9, so a 3840×1600 film counts as 4K. Null when unknown. */
function sourceLines(info: MediaInfo | null): number | null {
  return info?.width && info?.height ? Math.max(info.height, (info.width * 9) / 16) : null;
}

/** Size for a picture `lines` tall at 16:9, keeping the aspect ratio and never enlarging (even numbers). */
function sizeFor(info: MediaInfo | null, lines: number): { width: number; height: number } {
  const w = info?.width || 1920;
  const h = info?.height || 1080;
  const scale = Math.min(1, lines / (sourceLines(info) ?? ASSUMED_LINES));
  return { width: even(w * scale), height: even(h * scale) };
}

/** Resolution steps at or below the source, highest first (with slack for slightly cropped encodes). */
export function qualitySteps(info: MediaInfo | null): QualityStep[] {
  const lines = sourceLines(info) ?? ASSUMED_LINES;
  return QUALITY_STEPS.filter((s) => Number(s) * 0.95 <= lines);
}

export interface QualityChoices {
  /** "Original" sends the file as it is; false means it is converted at its own resolution. */
  asIs: boolean;
  steps: QualityStep[];
  default: Quality;
}

/** What the browser may pick for this file. `needsConversion`: burned-in subtitles or another audio track. */
export function qualityChoices(row: MovieRow | EpisodeRow, needsConversion = false, formats?: string[]): QualityChoices {
  const info = parseMediaInfo(row.media_info);
  const asIs = !needsConversion && webCompatible(row, info, formats);
  const steps = qualitySteps(info);
  const original: Quality = { res: 'original', level: 'high' };
  const fallback: Quality = steps.includes('1080') ? DEFAULT_CONVERTED : steps.length ? { res: steps[0], level: 'high' } : original;
  return { asIs, steps, default: asIs ? original : fallback };
}

/** The quality to use: the request if the source has it, else the next step down, else the default. */
export function resolveQuality(requested: Partial<Quality> | undefined, choices: QualityChoices): Quality {
  const res = requested?.res;
  if (!res || !(res === 'original' || QUALITY_STEPS.includes(res))) return choices.default;
  if (res === 'original') return { res, level: 'high' };
  const level = requested?.level && ['low', 'medium', 'high'].includes(requested.level) ? requested.level : 'high';
  const step = choices.steps.find((s) => Number(s) <= Number(res));
  return step ? { res: step, level } : { res: 'original', level: 'high' };
}

const peak = (kbps: number) => Math.round(kbps * PEAK_FACTOR);

/** Conversion size and bitrate for a quality. "Original" keeps the source size (up to 4K) at the highest bitrate. */
function conversionFor(info: MediaInfo | null, q: Quality): { width: number; height: number; bitrate: number; maxrate: number } {
  if (q.res === 'original') {
    const tier = qualitySteps(info)[0] ?? '480';
    const bitrate = BITRATES[tier].high;
    const size = sourceLines(info) ? sizeFor(info, 2160) : { width: 0, height: 0 };
    return { ...size, bitrate, maxrate: peak(bitrate) };
  }
  const bitrate = BITRATES[q.res][q.level];
  return { ...sizeFor(info, Number(q.res)), bitrate, maxrate: peak(bitrate) };
}

// Older scans may have only a Dolby Vision profile, or just a filename HDR badge.
function colorOptions(row: MovieRow | EpisodeRow, info: MediaInfo | null) {
  const profile = info?.dv_profile;
  const gamma = info?.gamma?.toLowerCase();
  const hdr = /^(pq|hlg|st2084|smpte2084|arib-std-b67)$/.test(gamma ?? '');
  const inferred = !gamma && /^(hdr|hlg|dolby vision|dv)/i.test(row.hdr_format ?? '');
  return {
    tone_map: hdr || inferred || profile === 5 || profile === 7 || (profile === 8 && !gamma),
    ...(profile === 5 && { reshape_dv: true }),
  };
}

/**
 * How a device should get this file: as-is when it can play it, otherwise converted on the fly.
 * Burning in subtitles or switching to a non-default audio track also uses HLS conversion.
 * Browsers pass a `quality`: never above the source, and "Original" only plays as-is when it can.
 */
export function planStream(row: MovieRow | EpisodeRow, client: StreamClient, choice: StreamChoice = {}): StreamOptions {
  const info = parseMediaInfo(row.media_info);
  const aid = choice.aid && choice.aid > 0 ? choice.aid : null;
  const sid = choice.sid && choice.sid > 0 ? choice.sid : null;
  const sub_style = sid ? (choice.subStyle ?? []) : [];
  const convert = (format: 'hls' | 'ts'): StreamOptions => ({
    format,
    ...sizeFor(info, 1080),
    ...colorOptions(row, info),
    aid,
    sid,
    sub_style,
  });
  if (client === 'dlna') return { ...DIRECT };
  if (client === 'dlna-compat') return convert('ts');
  const needsBurnOrTrack = !!choice.forceConvert || sid !== null || (aid !== null && choice.defaultAid != null && aid !== choice.defaultAid);
  if (client === 'browser' && choice.quality) {
    const choices = qualityChoices(row, needsBurnOrTrack, choice.formats);
    const q = resolveQuality(choice.quality, choices);
    if (q.res === 'original' && choices.asIs) return { ...DIRECT };
    return { format: 'hls', ...conversionFor(info, q), ...colorOptions(row, info), aid, sid, sub_style };
  }
  return !needsBurnOrTrack && webCompatible(row, info, choice.formats) ? { ...DIRECT } : convert('hls');
}

/** Saving offline: the file itself when browsers play it as it is, otherwise one MP4 converted on the PC. */
export function planDownload(row: MovieRow | EpisodeRow, requested?: Partial<Quality>, formats?: string[], subtitles?: { sid: number | null; path: string | null; style: [string, string][] }): { options: StreamOptions; quality: Quality } {
  const info = parseMediaInfo(row.media_info);
  const needsSubtitles = Boolean(subtitles?.sid || subtitles?.path);
  const choices = qualityChoices(row, needsSubtitles, formats);
  const quality = resolveQuality(requested, choices);
  if (quality.res === 'original' && choices.asIs) return { options: { ...DIRECT }, quality };
  return {
    options: {
      format: 'mp4', ...conversionFor(info, quality), ...colorOptions(row, info), aid: null,
      sid: subtitles?.sid ?? null, ...(subtitles?.path && { subtitle_file: subtitles.path }),
      sub_style: needsSubtitles ? subtitles?.style ?? [] : [],
    },
    quality,
  };
}

/** Video bitrate (kbit/s) a conversion at `q` aims for. */
export function conversionKbps(row: MovieRow | EpisodeRow, q: Quality): number {
  return conversionFor(parseMediaInfo(row.media_info), q).bitrate;
}

export interface StreamUrl {
  url: string;
  path: string;
  offset: number;
}

export function durationOf(row: MovieRow | EpisodeRow): number {
  return parseMediaInfo(row.media_info)?.duration || row.duration_seconds || (row.runtime ?? 0) * 60;
}

/** The picker's entries for one file, with estimated download sizes. */
export function qualityOptions(row: MovieRow | EpisodeRow, choices: QualityChoices): RemoteQualityOption[] {
  const duration = durationOf(row);
  const size = (q: Quality) => (duration > 0 ? estimateBytes(conversionKbps(row, q), duration) : null);
  const original: RemoteQualityOption = {
    res: 'original',
    label: resLabel('original'),
    asIs: choices.asIs,
    sizes: { high: choices.asIs ? row.file_size || null : size({ res: 'original', level: 'high' }) },
  };
  return [
    original,
    ...choices.steps.map((res) => ({
      res,
      label: resLabel(res),
      sizes: Object.fromEntries(QUALITY_LEVELS.map((level) => [level, size({ res, level })])),
    })),
  ];
}
