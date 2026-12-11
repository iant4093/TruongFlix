const containers = ['mp4', 'webm'] as const;
const video = { h264: 'avc1.640028', vp9: 'vp09.00.51.08', av1: 'av01.0.08M.08' };
const audio = { aac: 'mp4a.40.2', mp3: 'mp4a.6b', opus: 'opus', vorbis: 'vorbis' };
let available: string[] | undefined;

export function browserVideoFormats(): string[] {
  if (available) return available;
  const element = document.createElement('video');
  available = [];
  for (const container of containers) {
    for (const [name, codec] of Object.entries(video)) {
      if (element.canPlayType(`video/${container}; codecs="${codec}"`)) available.push(`${container}:${name}`);
      for (const [track, audioCodec] of Object.entries(audio)) {
        if (element.canPlayType(`video/${container}; codecs="${codec}, ${audioCodec}"`)) available.push(`${container}:${name}:${track}`);
      }
    }
  }
  return available;
}
