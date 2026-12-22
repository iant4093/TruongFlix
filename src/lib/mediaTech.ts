import type { MediaInfo, TechInfo } from '../types/media';

export const VIDEO_CODECS: Record<string, string> = { hevc: 'HEVC', h264: 'H.264', av1: 'AV1', vp9: 'VP9', mpeg2video: 'MPEG-2', vc1: 'VC-1' };

export function resolutionLabel(width: number, height: number): string | null {
  if (!width || !height) return null;
  if (width >= 3200 || height >= 1900) return '4K';
  if (width >= 1800 || height >= 1000) return 'HD';
  if (width >= 1200 || height >= 700) return '720p';
  return 'SD';
}

function mainAudio(info: MediaInfo) {
  return info.audio.find((a) => a.default) ?? info.audio[0] ?? null;
}

/** Quality badges from the real streams (more reliable than the file name). */
export function techFromInfo(info: MediaInfo, fallback: TechInfo): TechInfo {
  const audio = mainAudio(info);
  const desc = `${audio?.profile ?? ''} ${audio?.title ?? ''}`;
  const tags: string[] = [];
  if (/atmos/i.test(desc)) tags.push('Atmos');
  else if (audio && (audio.codec === 'truehd' || audio.codec === 'flac' || audio.codec?.startsWith('pcm') || /DTS-HD MA|DTS:X/i.test(desc))) {
    tags.push('Lossless Audio');
  }
  const ch = audio?.channels ?? 0;
  if (ch >= 8) tags.push('7.1');
  else if (ch >= 6) tags.push('5.1');

  let hdr: string | null = null;
  if (info.dv_profile != null) hdr = 'Dolby Vision';
  else if (info.gamma === 'pq') hdr = fallback.hdr_format === 'HDR10+' ? 'HDR10+' : 'HDR10';
  else if (info.gamma === 'hlg') hdr = 'HLG';

  return {
    resolution: resolutionLabel(info.width, info.height) ?? fallback.resolution,
    video_codec: (info.video_codec && VIDEO_CODECS[info.video_codec]) ?? info.video_codec?.toUpperCase() ?? fallback.video_codec,
    hdr_format: hdr,
    audio_codec: tags.length ? tags.join(', ') : audio ? null : fallback.audio_codec,
  };
}
