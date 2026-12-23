import { spawn } from 'node:child_process';
import { extname, join } from 'node:path';
import { symlink, stat, rm, mkdtemp, readFile } from 'node:fs/promises';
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

const hlsOutput = [
  '-f', 'hls',
  '-hls_time', '4',
  '-hls_playlist_type', 'event',
  '-hls_flags', 'temp_file',
  '-hls_segment_filename', '%06d.ts',
  'index.m3u8',
];
const aac = ['-c:a', 'aac', '-b:a', '192k', '-ac', '2'];

async function argumentsFor(source, dir, options) {
  const { plan, audio, sub, style, speed = 1, start = 0, audioDelay = 0, subDelay = 0, duration } = options;
  const hls = plan.format === 'hls';
  const bitmap = isGraphic(sub);
  // A positive delay needs samples from before the seek point. Decode that
  // short lead-in once, then trim the streams on the original media clock.
  const lead = Math.min(start, Math.max(0, audioDelay, bitmap ? subDelay : 0));
  const video = [];
  const audioMap = ['-map', '0:a:' + (audio ? audio.id - 1 : 0) + '?', '-sn', '-dn', '-map_metadata', '-1'];
  const args = [
    '-nostdin',
    '-hide_banner',
    '-loglevel',
    'error',
    '-progress',
    'pipe:1',
    // Preserve the actual keyframe timestamp and the corresponding audio
    // preroll, including when another audio track needs conversion to AAC.
    ...(plan.remux ? ['-stats_period', '0.1', '-copyts', '-start_at_zero', '-noaccurate_seek'] : []),
    '-protocol_whitelist',
    'file,crypto,data',
    '-ss',
    String(start - lead),
    '-i',
    source.full,
  ];
  if (plan.remux) {
    return [
      ...args, '-map', '0:V:0', ...audioMap,
      '-c:v', 'copy', ...(plan.remux === 'copy' ? ['-c:a', 'copy'] : aac),
      '-avoid_negative_ts', 'disabled', '-hls_segment_options', 'mpegts_copyts=1',
      ...hlsOutput,
    ];
  }
  if (lead) video.push('trim=start=' + lead, 'setpts=PTS-' + lead + '/TB');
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
    const offset = '(' + (start - subDelay) + ')/TB';
    video.push(
      'setpts=PTS+' + offset,
      'subtitles=filename=' +
        alias +
        (sub.file ? '' : ':si=' + (sub.id - 1)) +
        ":force_style='" +
        appearance(style) +
        "'",
      'setpts=PTS-' + offset
    );
  }
  // Pick frames on the retimed clock before encoding. Leaving frame drops
  // entirely to the muxer can put burned-in cues several frames behind audio.
  if (speed !== 1) {
    video.push('setpts=(PTS-STARTPTS)/' + speed);
    const fps = source.info?.fps;
    if (typeof fps === 'string' && /^\d{1,8}\/\d{1,8}$/.test(fps)) {
      const [frames, seconds] = fps.split('/').map(Number);
      if (frames / seconds >= 1 && frames / seconds <= 120) video.push('fps=' + fps);
    }
  }
  if (bitmap) {
    const stream = '[0:s:' + (sub.id - 1) + ']';
    const overlay = subDelay
      ? stream + 'setpts=PTS+(' + subDelay + ')/TB[caption];[0:V:0][caption]'
      : '[0:V:0]' + stream;
    args.push(
      '-filter_complex',
      overlay + 'overlay=eof_action=pass' + (video.length ? ',' + video.join(',') : '') + '[v]',
      '-map',
      '[v]'
    );
  } else {
    args.push('-map', '0:V:0');
    if (video.length) args.push('-vf', video.join(','));
  }
  args.push(
    ...audioMap,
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
  const sound = [];
  if (audio && (audioDelay || lead)) {
    const trim = lead - audioDelay;
    if (trim > 0) sound.push('atrim=start=' + trim, 'asetpts=PTS-STARTPTS');
    if (trim < 0) sound.push('adelay=' + Math.round(-trim * 1000) + ':all=1');
    // Keep silence at the tail of advanced audio and stop delayed audio at
    // the last video frame so the HLS timeline stays the same length.
    if (audioDelay && duration > start) {
      const remaining = duration - start;
      // Delayed audio already extends past the end. Combining adelay with
      // apad can stall FFmpeg 8 before the first HLS segment is written.
      if (audioDelay < 0) sound.push('apad=whole_dur=' + remaining);
      sound.push('atrim=duration=' + remaining);
    }
  }
  if (speed !== 1) {
    if (audio) sound.push('atempo=' + speed, 'asetpts=PTS-STARTPTS');
    // HLS computes the last segment from frame durations. A constant cadence keeps
    // the manifest clock aligned with retimed audio, including half-speed playback.
    args.push('-fps_mode', 'cfr');
  }
  if (sound.length) args.push('-af', sound.join(','));
  args.push(...aac);
  if (hls) args.push('-force_key_frames', 'expr:gte(t,n_forced*4)', ...hlsOutput);
  else args.push('-movflags', '+faststart', '-f', 'mp4', 'video.mp4');
  return args;
}

// A copy starts at an existing keyframe, sometimes a full GOP before the
// request. Query the generated segment because probing the input can predict
// a different keyframe, particularly in Matroska files with B frames.
async function remuxOffset(dir, start) {
  if (!start) return 0;
  const result = await runFile('ffprobe', [
    '-v', 'error', '-protocol_whitelist', 'file', '-select_streams', 'V:0',
    '-read_intervals', '%+#1', '-show_entries', 'packet=pts_time',
    '-of', 'default=noprint_wrappers=1:nokey=1', join(dir, '000000.ts'),
  ], { timeout: 5000 }).catch(() => null);
  const offset = Number.parseFloat(result?.stdout);
  requireValue(Number.isFinite(offset) && offset >= -0.25 && offset <= start + 0.25, 503, 'Cannot locate first keyframe.');
  return offset < 0.1 ? 0 : Math.min(start, offset);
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
  // A very fast copy can publish another segment between the manifest read
  // and SIGSTOP. A request beyond our snapshot is at the buffered edge.
  if (s.ends) s.requested = Math.max(s.requested ?? 0, segment);
  s.demand = Math.max(s.demand ?? 0, s.ends ? (s.ends[segment] ?? s.encoded) : 4 * segment);
  if (s.suspended && s.demand + 40 > s.encoded) {
    s.process?.kill('SIGCONT');
    s.suspended = false;
  }
}

// HLS stream-copy segments follow existing keyframes. Pause only after a
// complete segment is available and resume based on its actual end time.
async function remuxProgress(s) {
  if (s.checking) return;
  s.checking = true;
  const manifest = await readFile(join(s.dir, 'index.m3u8'), 'utf8').catch(() => null);
  s.checking = false;
  if (!manifest || s.cancelled || s.status !== 'converting') return;
  let time = 0;
  const ends = [];
  for (const [, duration] of manifest.matchAll(/^#EXTINF:([\d.]+),/gm)) {
    time += Number(duration);
    ends.push(time);
  }
  s.ends = ends;
  s.encoded = time;
  if (s.requested != null) {
    s.demand = Math.max(s.demand, ends[s.requested] ?? time);
    s.requested = undefined;
  }
  if (s.encoded > s.demand + 90) s.suspended = s.process.kill('SIGSTOP');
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
    if (opts.plan.remux) s.ends = [];
    s.status = 'converting';
    let partial = '';
    child.stdout.on('data', (chunk) => {
      const lines = (partial + chunk).split('\n');
      partial = lines.pop();
      for (const line of lines) {
        if (!line.startsWith('out_time_us=')) continue;
        if (!s.ends) s.encoded = Number(line.slice(12)) / 1e6 || 0;
        if (hls && !s.cancelled && process.platform !== 'win32' && !s.suspended) {
          if (s.ends) void remuxProgress(s);
          else if (s.encoded > s.demand + 90) s.suspended = child.kill('SIGSTOP');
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
      if (await stat(join(s.dir, 'index.m3u8')).catch(() => null)) {
        if (opts.plan.remux) s.offset = await remuxOffset(s.dir, opts.start);
        requireValue(s.status !== 'failed', 503, 'Could not start the video.');
        return;
      }
      await wait(100);
    }
    requireValue(false, 503, 'Could not convert this video. Check FFmpeg on the server.');
  } catch (e) {
    stopEncoder(s);
    throw e;
  }
}
