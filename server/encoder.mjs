import { spawn } from 'node:child_process';
import { extname, join } from 'node:path';
import { symlink, stat, rm, mkdtemp } from 'node:fs/promises';
import { setTimeout as wait } from 'node:timers/promises';
import { currentFile, runFile } from './indexer.mjs';
import { requireValue } from './state.mjs';

let filters;
function capabilities() {
  return (filters ??= runFile('ffmpeg', ['-hide_banner', '-filters'], { timeout: 7000 })
    .then(({ stdout }) => ({
      text: /\s+subtitles\s/.test(stdout),
      hdr: /\s+zscale\s/.test(stdout) && /\s+tonemap\s/.test(stdout),
    }))
    .catch(() => ({ text: false, hdr: false })));
}
function appearance(style) {
  const size = { small: 15, medium: 19, large: 24, xlarge: 30 }[style.size] ?? 19;
  const look = {
    none: 'BorderStyle=1,Outline=0,Shadow=0',
    shadow: 'BorderStyle=1,Outline=1,Shadow=2',
    translucent: 'BorderStyle=3,Outline=3,Shadow=0,OutlineColour=&H88000000',
    solid: 'BorderStyle=3,Outline=3,Shadow=0,OutlineColour=&H00000000',
  }[style.background];
  return 'Fontsize=' + size + ',' + look;
}
const isGraphic = (s) => s && ['dvd_subtitle', 'hdmv_pgs_subtitle', 'dvb_subtitle', 'xsub'].includes(s.codec);

export const toneMap =
  'zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv';

async function argumentsFor(source, dir, { plan, audio, sub, style, speed = 1, start = 0 }) {
  const hls = plan.format === 'hls';
  const video = [];
  const args = [
    '-nostdin',
    '-hide_banner',
    '-loglevel',
    'error',
    '-progress',
    'pipe:1',
    '-protocol_whitelist',
    'file,crypto,data',
    '-ss',
    String(start),
    '-i',
    source.full,
  ];
  const bitmap = isGraphic(sub);
  if (plan.tone_map) {
    requireValue(
      (await capabilities()).hdr,
      503,
      'Install FFmpeg with zscale and tonemap on the server for HDR conversion.'
    );
    video.push(toneMap);
  }
  if (plan.width && plan.height)
    video.push(
      'scale=' + plan.width + ':' + plan.height + ':force_original_aspect_ratio=decrease:force_divisible_by=2'
    );
  if (sub && !bitmap) {
    requireValue(
      (await capabilities()).text,
      503,
      'Install FFmpeg with libass on the server to display text subtitles.'
    );
    const file = sub.file ?? source.full;
    requireValue(await currentFile(file), 404, 'Subtitle unavailable.');
    // Never interpolate a media name into an FFmpeg filter expression.
    const alias = 'caption' + extname(file).toLowerCase();
    await symlink(file, join(dir, alias));
    video.push(
      'setpts=PTS+' + start + '/TB',
      'subtitles=filename=' +
        alias +
        (sub.file ? '' : ':si=' + (sub.id - 1)) +
        ":force_style='" +
        appearance(style) +
        "'",
      'setpts=PTS-' + start + '/TB'
    );
  }
  if (speed !== 1) video.push('setpts=(PTS-STARTPTS)/' + speed);
  if (bitmap) {
    args.push(
      '-filter_complex',
      '[0:V:0][0:s:' + (sub.id - 1) + ']overlay=eof_action=pass' + (video.length ? ',' + video.join(',') : '') + '[v]',
      '-map',
      '[v]'
    );
  } else {
    args.push('-map', '0:V:0');
    if (video.length) args.push('-vf', video.join(','));
  }
  args.push(
    '-map',
    '0:a:' + (audio ? audio.id - 1 : 0) + '?',
    '-sn',
    '-dn',
    '-map_metadata',
    '-1',
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-threads',
    '4',
    '-pix_fmt',
    'yuv420p'
  );
  if (plan.bitrate)
    args.push('-b:v', plan.bitrate + 'k', '-maxrate', plan.maxrate + 'k', '-bufsize', 2 * plan.maxrate + 'k');
  if (plan.no_b_frames || speed !== 1) args.push('-bf', '0');
  if (speed !== 1) {
    if (audio) args.push('-af', 'atempo=' + speed + ',asetpts=PTS-STARTPTS');
    // HLS computes the last segment from frame durations. A constant cadence keeps
    // the manifest clock aligned with retimed audio, including half-speed playback.
    args.push('-fps_mode', 'cfr');
  }
  args.push('-c:a', 'aac', '-b:a', '192k', '-ac', '2');
  if (hls) {
    args.push(
      '-force_key_frames',
      'expr:gte(t,n_forced*4)',
      '-f',
      'hls',
      '-hls_time',
      '4',
      '-hls_playlist_type',
      'event',
      '-hls_flags',
      'temp_file',
      '-hls_segment_filename',
      '%06d.ts',
      'index.m3u8'
    );
  } else args.push('-movflags', '+faststart', '-f', 'mp4', 'video.mp4');
  return args;
}

export function stopEncoder(s) {
  s.cancelled = true;
  if (s.suspended) s.process?.kill('SIGCONT');
  if (s.process && s.process.exitCode == null) {
    s.process.kill();
    const kill = setTimeout(() => {
      if (s.process.exitCode == null) s.process.kill('SIGKILL');
    }, 2500);
    kill.unref();
    s.process.once('close', () => clearTimeout(kill));
  }
  if (s.dir)
    void Promise.resolve(s.done)
      .then(() => rm(s.dir, { recursive: true, force: true, maxRetries: 3 }))
      .catch(() => {});
}

// Limit how far an EVENT stream runs ahead of a paused player. Resume on segment demand.
export function demand(s, segment) {
  s.demand = Math.max(s.demand ?? 0, 4 * segment);
  if (s.suspended && s.demand + 40 > s.encoded) {
    s.process?.kill('SIGCONT');
    s.suspended = false;
  }
}
export async function encode(s, folder, opts, check) {
  s.dir = await mkdtemp(join(folder, 'encode-'));
  try {
    check();
    const args = await argumentsFor(s.source, s.dir, opts);
    check();
    const hls = opts.plan.format === 'hls';
    const child = spawn('ffmpeg', args, { cwd: s.dir, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    s.process = child;
    s.encoded = 0;
    s.demand = 0;
    s.status = 'converting';
    let partial = '';
    child.stdout.on('data', (chunk) => {
      const lines = (partial + chunk).split('\n');
      partial = lines.pop();
      for (const line of lines) {
        if (!line.startsWith('out_time_us=')) continue;
        s.encoded = Number(line.slice(12)) / 1e6 || 0;
        if (hls && !s.cancelled && process.platform !== 'win32' && !s.suspended && s.encoded > s.demand + 90) {
          s.suspended = child.kill('SIGSTOP');
        }
      }
    });
    s.done = new Promise((resolve) => {
      child.on('error', () => {
        s.status = 'failed';
      });
      child.once('close', (code) => {
        s.status = code === 0 && !s.cancelled ? 'ready' : 'failed';
        resolve(s.status);
      });
    });
    if (!hls) return;
    for (let n = 0; n < 300 && s.status !== 'failed'; n++) {
      check();
      if (await stat(join(s.dir, 'index.m3u8')).catch(() => null)) return;
      await wait(100);
    }
    requireValue(false, 503, 'Could not convert this video. Check FFmpeg on the server.');
  } catch (e) {
    stopEncoder(s);
    throw e;
  }
}
