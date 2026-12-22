/** Only use extended formats when this particular player advertises a matching combination. */
const standard = ['mp4:h264', 'mp4:h264:aac', 'mp4:h264:mp3'];
const valid = /^(mp4|mkv|webm):(h264|hevc|vp9|av1)(:(aac|mp3|opus|vorbis|ac3|eac3|flac))?$/;
const classic = /^(mp4|webm):(h264|vp9|av1)(:(aac|mp3|opus|vorbis))?$/;

export function parseFormats(value: unknown): string[] {
  const formats = typeof value === 'string' ? value.split(',') : value;
  if (!Array.isArray(formats)) return standard;
  return [...new Set<string>(formats.filter((f) => typeof f === 'string' && valid.test(f)))].slice(0, 96);
}

export function playableFormat(format: string | null, formats?: string[]): boolean {
  if (!format) return false;
  return formats ? valid.test(format) && formats.includes(format) : classic.test(format);
}

export function previewTime(value: unknown, duration: number) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || !duration || value > duration) return null;
  return Math.floor(Math.min(value, Math.max(0, duration - 0.1)) / 5) * 5;
}
