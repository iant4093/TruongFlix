// Exercise the actual NSIS hooks on the disposable Windows runner, using the
// installed player from the preceding playback test.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const env = process.env;
assert.equal(process.platform, 'win32');
assert.equal(env.GITHUB_ACTIONS, 'true');
const dir = join(env.RUNNER_TEMP, 'TruongFlixSmoke');
const setup = resolve('release-assets', 'TruongFlix-Windows-Setup.exe');
const uninstaller = join(dir, 'uninstall.exe');
const exe = join(dir, 'truongflix.exe');
assert.ok(existsSync(exe) && existsSync(uninstaller));

// The last NSIS argument extends to the end of the unquoted command line.
// _?= keeps the uninstaller in-process so we can check the result immediately.
const run = (file, args) => execFileSync(file, ['/S', ...args], {
  windowsVerbatimArguments: true, timeout: 120_000, stdio: 'inherit',
});
const root = join(env.LOCALAPPDATA, 'TruongFlix');
const legacy = 'com.iantruong.truongflix';
const personal = [
  join(root, 'downloads', 'my-movie.mkv'),
  join(root, 'data', 'my-notes.txt'),
  join(root, 'backups', 'export.truongflix-backup'),
  join(env.APPDATA, legacy, 'downloads', 'saved.mp4'),
  join(env.LOCALAPPDATA, legacy, 'personal.txt'),
];
const settings = [join(root, 'data', 'router-off.json'), join(root, 'auto_update.json')];
const temporary = [join(root, 'cache', 'frames', 'frame.jpg'), join(root, 'logs', 'errors.log')];
const marker = 'TruongFlix uninstall test';
function seed(files) {
  for (const path of files) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, marker);
  }
}
function verify(files, keep) {
  for (const path of files) {
    if (keep) assert.equal(readFileSync(path, 'utf8'), marker, path);
    else assert.equal(existsSync(path), false, path);
  }
}

// All three steps use the same installation. Only the first one seeds the
// personal files, so a later step cannot mask data loss by recreating them.
const modes = { upgrade: '/UPDATE', keep: '', delete: '/DELETEAPPDATA' };
const stages = process.argv.length > 2 ? process.argv.slice(2) : Object.keys(modes);
for (const stage of stages) {
  assert.ok(Object.hasOwn(modes, stage), `Unknown uninstall test: ${stage}`);
  const mode = modes[stage];
  if (stage === 'upgrade') seed([...personal, ...settings]);
  else verify([...personal, ...settings], true);
  console.log('Checking', mode || 'ordinary uninstall');
  seed(temporary);
  run(uninstaller, [...(mode ? [mode] : []), '_?=' + dir]);
  assert.equal(existsSync(exe), false);
  for (const helper of ['yt-dlp.exe', 'deno.exe', '_internal/base_library.zip']) {
    assert.equal(existsSync(join(dir, 'trailer-runtime', helper)), false, helper);
  }
  for (const file of ['ffmpeg.exe', 'FFmpeg-LICENSE.txt', 'FFmpeg-build.txt']) {
    assert.equal(existsSync(join(dir, 'remux-runtime', file)), false, file);
  }
  verify(personal, true);
  verify(settings, mode !== '/DELETEAPPDATA');
  verify(temporary, mode === '/UPDATE');
  if (mode !== '/DELETEAPPDATA') run(setup, ['/D=' + dir]);
}
