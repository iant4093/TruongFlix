// Build an offline FFmpeg sidecar for H.264 packet copy and optional AAC audio.
// Only release builds include the generated Tauri overlay. Debug builds and
// cargo test can still run without an FFmpeg toolchain or a generated helper.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const bin = join(root, 'src-tauri', 'bin');
const runtime = join(bin, 'remux-runtime');
const windows = process.platform === 'win32';
const executable = windows ? 'ffmpeg.exe' : 'ffmpeg';
const version = '9.0.3';
const archiveName = `ffmpeg-${version}.tar.xz`;
const source = `https://ffmpeg.org/releases/${archiveName}`;
// Verified with FFmpeg's release key FCF986EA15E6E293A5644F10B4322F04D67658D8.
const sha256 = 'ca9648b3add91f598ae8fecdddc18d8e58adc210efff22fd14a3ed39664aa7da';
const digest = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
const configure = [
  '--disable-autodetect',
  '--disable-debug',
  '--disable-doc',
  '--disable-network',
  '--disable-programs',
  '--enable-ffmpeg',
  '--disable-avdevice',
  '--disable-swscale',
  '--disable-shared',
  '--enable-static',
  '--enable-small',
  '--disable-x86asm',
  '--disable-everything',
  '--enable-protocol=file,pipe',
  '--enable-demuxer=matroska,mov,mpegts',
  '--enable-muxer=hls,mpegts',
  '--enable-bsf=h264_mp4toannexb,aac_adtstoasc,extract_extradata',
  '--enable-parser=h264,aac,ac3,dca,flac,mpegaudio,opus,vorbis,mlp',
  // Even for stream copy, Matroska needs the H.264 decoder during input
  // probing to determine the reorder delay for B-frames and rebuild DTS.
  '--enable-decoder=h264',
  '--enable-decoder=aac,ac3,eac3,dca,flac,mp3float,opus,vorbis,alac,truehd,mlp,pcm_s16le,pcm_s24le,pcm_s32le,pcm_s16be,pcm_s24be,pcm_f32le',
  '--enable-encoder=aac',
  '--enable-filter=aresample',
];
if (windows) configure.push('--disable-pthreads', '--enable-w32threads', '--extra-ldflags=-static');
if (process.platform === 'darwin')
  configure.push('--extra-cflags=-mmacosx-version-min=15.0', '--extra-ldflags=-mmacosx-version-min=15.0');

function verify(dir, fixture = join(root, '.github/scripts/fixtures/client.mp4')) {
  const ffmpeg = join(dir, executable);
  // The installed executable must work without a compiler, a system FFmpeg
  // install, or a directory of MinGW runtime DLLs on PATH.
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.toUpperCase() === 'PATH') delete env[key];
  env.PATH = windows ? join(process.env.SystemRoot, 'System32') : '/usr/bin:/bin';
  const cwd = mkdtempSync(join(tmpdir(), 'TruongFlix remux '));
  try {
    const options = { cwd, env, timeout: 15000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 };
    const run = (...args) => execFileSync(ffmpeg, ['-hide_banner', ...args], options).toString();
    if (
      !run('-version').startsWith(`ffmpeg version ${version} `) ||
      !readFileSync(join(dir, 'FFmpeg-build.txt'), 'utf8').includes(sha256) ||
      !readFileSync(join(dir, 'FFmpeg-LICENSE.txt'), 'utf8').includes('LESSER GENERAL PUBLIC LICENSE')
    )
      throw new Error('Missing or incorrect FFmpeg helper or notices');
    const encoders = run('-encoders');
    if (!/^ A\S+\s+aac\s/m.test(encoders) || /^ V\S+\s+\w/m.test(encoders) || /\bhttps?\b/.test(run('-protocols')))
      throw new Error('Expected an offline FFmpeg build with only AAC encoding');
    // Exercise the actual pipe and atomic EVENT playlist, including on Windows.
    const output = execFileSync(
      ffmpeg,
      [
        '-v',
        'error',
        '-xerror',
        '-nostdin',
        '-copyts',
        '-start_at_zero',
        '-noaccurate_seek',
        '-ss',
        '5.3',
        '-i',
        resolve(fixture),
        '-map',
        '0:V:0',
        '-map',
        '0:a:0?',
        '-c:v',
        'copy',
        '-c:a',
        'aac',
        '-ac',
        '2',
        '-b:a',
        '192k',
        '-avoid_negative_ts',
        'disabled',
        '-hls_segment_options',
        'mpegts_copyts=1',
        '-f',
        'hls',
        '-hls_time',
        '4',
        '-hls_playlist_type',
        'event',
        '-hls_flags',
        'single_file+temp_file',
        '-hls_segment_filename',
        'pipe:1',
        'index.m3u8',
      ],
      options
    );
    const manifest = readFileSync(join(cwd, 'index.m3u8'), 'utf8');
    const ranges = [...manifest.matchAll(/#EXT-X-BYTERANGE:(\d+)@(\d+)/g)];
    let pos = 0;
    for (const [, size, offset] of ranges) {
      if (+offset !== pos || +size % 188 || output[pos] !== 0x47) throw new Error('Invalid MPEG-TS byte range');
      pos += +size;
    }
    if (ranges.length < 2 || pos !== output.length || !manifest.includes('#EXT-X-ENDLIST'))
      throw new Error('Incomplete remux output');
    console.log(`[remux] FFmpeg ${version} copied ${ranges.length} H.264 segments from the test video`);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}
if (process.argv[2] === '--verify') {
  verify(resolve(process.argv[3]), process.argv[4]);
  process.exit(0);
}

const downloads = join(bin, 'downloads');
mkdirSync(downloads, { recursive: true });
const archive = join(downloads, archiveName);
const work = mkdtempSync(join(tmpdir(), 'truongflix-ffmpeg-'));
try {
  if (!existsSync(archive) || digest(archive) !== sha256) {
    const temp = join(work, archiveName);
    execFileSync('curl', ['--retry', '3', '-fsSL', source, '-o', temp], { stdio: 'inherit' });
    if (digest(temp) !== sha256) throw new Error('FFmpeg archive checksum mismatch');
    copyFileSync(temp, archive);
  }
  execFileSync('tar', ['-xf', archive, '-C', work]);
  const cwd = join(work, `ffmpeg-${version}`);
  const options = { cwd, stdio: 'inherit' };
  const jobs = Math.min(8, availableParallelism());
  if (windows) {
    const shell = join(process.env.MSYS2_ROOT || 'C:\\msys64', 'usr', 'bin', 'bash.exe');
    const env = { ...process.env, CHERE_INVOKING: '1', MSYSTEM: 'UCRT64' };
    execFileSync(shell, ['-lc', `./configure "$@" && make -r -j${jobs} ffmpeg.exe`, 'build', ...configure], {
      ...options,
      env,
    });
  } else {
    execFileSync('./configure', configure, options);
    execFileSync('make', ['-j', String(jobs), 'ffmpeg'], options);
  }
  mkdirSync(runtime, { recursive: true });
  const binary = join(runtime, executable);
  copyFileSync(join(cwd, executable), binary);
  chmodSync(binary, 0o755);
  copyFileSync(join(cwd, 'COPYING.LGPLv2.1'), join(runtime, 'FFmpeg-LICENSE.txt'));
  writeFileSync(
    join(runtime, 'FFmpeg-build.txt'),
    [
      `FFmpeg ${version}, Copyright the FFmpeg developers, LGPL 2.1 or later.`,
      `Unmodified source: ${source}`,
      `Also distributed as ${archiveName} at https://github.com/iant4093/TruongFlix/releases`,
      `Source SHA-256: ${sha256}`,
      `Build: ${process.platform}-${process.arch}${windows ? ' (MSYS2 UCRT64)' : ''}`,
      `./configure ${configure.join(' ')}`,
      `make ${executable}`,
      '',
    ].join('\n')
  );
  verify(runtime);
  const files = { '/usr/libexec/TruongFlix/remux-runtime': 'bin/remux-runtime' };
  const bundle =
    process.platform === 'linux'
      ? {
          linux: {
            deb: { files },
            appimage: { files: { 'usr/libexec/TruongFlix/remux-runtime': 'bin/remux-runtime' } },
          },
        }
      : { resources: { 'bin/remux-runtime/': 'remux-runtime/' } };
  writeFileSync(join(bin, 'remux.conf.json'), JSON.stringify({ bundle }));
} finally {
  rmSync(work, { recursive: true, force: true });
}
