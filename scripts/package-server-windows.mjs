// Assemble a portable x64 server. Its FFmpeg needs codecs and filters that
// the small desktop remux helper does not include.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

process.chdir(fileURLToPath(new URL('..', import.meta.url)));
const version = process.env.SERVER_VERSION;
if (process.platform !== 'win32' || process.arch !== 'x64' || !/^\d+\.\d+\.\d+$/.test(version ?? '')) {
  throw new Error('Build on Windows x64 with SERVER_VERSION set.');
}
const root = mkdtempSync(join(tmpdir(), 'tf-server-'));
const stage = join(root, 'package');
const runtime = join(stage, 'runtime');
const ffmpeg = join(runtime, 'ffmpeg');
const licenses = join(runtime, 'licenses');

async function download(url, file, expected) {
  const response = await fetch(url, { signal: AbortSignal.timeout(180000) });
  if (!response.ok) throw new Error('Download failed: ' + response.status + ' ' + url);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (createHash('sha256').update(bytes).digest('hex') !== expected) throw new Error('Checksum mismatch for ' + url);
  writeFileSync(file, bytes);
}

try {
  mkdirSync(ffmpeg, { recursive: true });
  copyFileSync('server/target/release/truongflix-server.exe', join(runtime, 'truongflix-server.exe'));
  cpSync('dist', join(runtime, 'dist'), { recursive: true });
  cpSync('src-tauri/bin/trailer-runtime', join(runtime, 'trailers'), { recursive: true });
  cpSync('src-tauri/bin/licenses', licenses, { recursive: true });
  copyFileSync('server/windows/Server.ps1', join(stage, 'Server.ps1'));
  copyFileSync('server/README.md', join(stage, 'README.md'));
  copyFileSync('LICENSE', join(stage, 'LICENSE'));
  for (const [file, action] of [['Start', 'Start'], ['Install Service', 'Install'], ['Remove Service', 'Remove']]) {
    writeFileSync(join(stage, file + '.cmd'), [
      '@echo off',
      '"%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "%~dp0Server.ps1" -Action ' + action,
      'if errorlevel 1 (pause & exit /b 1)',
      action === 'Start' ? 'exit /b 0' : 'pause', '',
    ].join('\r\n'));
  }
  // Include the matching source archive, upstream license and full build configuration.
  const archive = join(root, 'ffmpeg.zip');
  await download('https://github.com/GyanD/codexffmpeg/releases/download/9.1/ffmpeg-9.1-essentials_build.zip',
    archive, 'b9bbbb3acece000cbeec994f856649354e52c773807841e78908374b24d658fd');
  await download('https://codeload.github.com/FFmpeg/FFmpeg/tar.gz/74e4393595cf2b5857f0da925c4e0dd74ea306e5',
    join(licenses, 'ffmpeg-9.1-source.tar.gz'), '4ae3618b0d38a14bb8f86a6b90de63c4b6b55d4de8e812a4900d07d2188b54de');
  const zip = join(process.env.ProgramFiles, '7-Zip', '7z.exe');
  const extract = (path, cwd) => execFileSync(zip, ['e', archive, 'ffmpeg-9.1-essentials_build/' + path, '-y'], { cwd });
  for (const exe of ['ffmpeg.exe', 'ffprobe.exe']) extract('bin/' + exe, ffmpeg);
  for (const file of ['LICENSE', 'README.txt']) extract(file, ffmpeg);
  mkdirSync('packages', { recursive: true });
  const dest = resolve('packages/TruongFlix-Server-Windows-x64.zip');
  // Never update an existing zip in place. Deleted tools must disappear on upgrades.
  rmSync(dest, { force: true });
  execFileSync(zip, ['a', '-tzip', '-mx=5', dest, '.'], { cwd: stage, stdio: 'inherit' });
  execFileSync(zip, ['t', dest], { stdio: 'inherit' });
  writeFileSync('packages/version-server-Windows.txt', version + '\n');
} finally {
  rmSync(root, { force: true, recursive: true });
}
