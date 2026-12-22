const containers = { mp4: 'video/mp4', webm: 'video/webm', mkv: 'video/x-matroska' };
const video = {
  h264: ['avc1.640028'],
  vp9: ['vp09.00.51.08'],
  av1: ['av01.0.08M.08'],
  hevc: ['hvc1.1.6.L120.B0', 'hev1.1.6.L120.B0'],
};
const audio = {
  aac: 'mp4a.40.2',
  mp3: 'mp4a.6b',
  opus: 'opus',
  vorbis: 'vorbis',
  ac3: 'ac-3',
  eac3: 'ec-3',
  flac: 'flac',
};
let available: string[] | undefined;

export function browserVideoFormats(): string[] {
  if (available) return available;
  const element = document.createElement('video');
  available = [];
  for (const [container, mime] of Object.entries(containers)) {
    for (const [name, codecs] of Object.entries(video)) {
      const supported = (track = '') =>
        codecs.some((codec) => !!element.canPlayType(mime + '; codecs="' + codec + track + '"'));
      if (supported()) available.push(container + ':' + name);
      for (const [track, audioCodec] of Object.entries(audio)) {
        if (supported(', ' + audioCodec)) available.push([container, name, track].join(':'));
      }
    }
  }
  return available;
}
