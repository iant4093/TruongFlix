#!/usr/bin/env node
// Copies libmpv and every non-system dependency into src-tauri/libmpv/, rewrites their install
// names to @loader_path so they resolve inside TruongFlix.app/Contents/Frameworks, re-signs them,
// and writes src-tauri/tauri.macos.conf.json so `tauri build` bundles them.
//
// Windows: downloads shinchiro's libmpv-2.dll into src-tauri/libmpv/ instead (see bundleWindows).
//
// Usage: node scripts/bundle-libmpv.mjs [path/to/libmpv.2.dylib] [--force]

import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync, chmodSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(root, 'src-tauri', 'libmpv');
const confPath = join(root, 'src-tauri', 'tauri.macos.conf.json');

if (process.platform === 'win32') {
  await bundleWindows();
  process.exit(0);
}
if (process.platform === 'linux') {
  // Linux links the playback library so linuxdeploy follows libmpv and its
  // dependencies into the AppImage. Debian installs the system package.
  execFileSync('pkg-config', ['--atleast-version=2.0.0', 'mpv']);
  // linuxdeploy excludes JACK as a system audio driver, but Ubuntu's mpv
  // and FFmpeg both link the client library even for PulseAudio playback.
  // A clean desktop without JACK would otherwise exit before opening a window.
  const staged = join(outDir, 'appimage');
  const lib = join(staged, 'lib', 'libjack.so.0');
  const notice = join(staged, 'share', 'doc', 'libjack', 'copyright');
  mkdirSync(dirname(lib), { recursive: true });
  rmSync(lib, { force: true });
  rmSync(notice, { force: true });
  const libdir = execFileSync('pkg-config', ['--variable=libdir', 'mpv'], { encoding: 'utf8' }).trim();
  const dependencies = execFileSync('ldd', [join(libdir, 'libmpv.so')], { encoding: 'utf8' });
  const jack = dependencies.match(/^\s*libjack\.so\.0 => (\S+)/m)?.[1];
  if (jack) {
    copyFileSync(jack, lib);
    for (const pkg of ['libjack0', 'libjack-jackd2-0']) {
      const copyright = join('/usr/share/doc', pkg, 'copyright');
      if (!existsSync(copyright)) continue;
      mkdirSync(dirname(notice), { recursive: true });
      copyFileSync(copyright, notice);
      break;
    }
  }
  console.log('[bundle-libmpv] libmpv development package verified');
  process.exit(0);
}

const run = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8' });

function versionOrder(version) {
  const [major, minor = 0, patch = 0] = version.split('.').map(Number);
  return major * 1_000_000 + minor * 1_000 + patch;
}

function minimumMacOSVersion(files, baseline) {
  let minimum = baseline;
  for (const file of files) {
    const build = run('xcrun', ['vtool', '-arch', 'arm64', '-show-build', file]);
    const version = build.match(/^\s*minos\s+([\d.]+)\s*$/m)?.[1]
      ?? build.match(/LC_VERSION_MIN_MACOSX\s+cmdsize\s+\d+\s+version\s+([\d.]+)/)?.[1];
    if (!version) throw new Error(`Could not read the macOS deployment target for ${file}`);
    if (versionOrder(version) > versionOrder(minimum)) minimum = version;
  }
  return minimum;
}

if (process.argv[2] === '--verify-app') {
  const contents = join(process.argv[3], 'Contents');
  const plist = join(contents, 'Info.plist');
  const declared = run('/usr/libexec/PlistBuddy', ['-c', 'Print :LSMinimumSystemVersion', plist]).trim();
  const frameworks = join(contents, 'Frameworks');
  const dylibs = readdirSync(frameworks).filter((name) => name.endsWith('.dylib'));
  if (!dylibs.includes('libmpv.2.dylib')) throw new Error('The app is missing its bundled playback engine');
  const programs = join(contents, 'MacOS');
  const minimum = minimumMacOSVersion([
    ...dylibs.map((name) => join(frameworks, name)),
    ...readdirSync(programs).map((name) => join(programs, name)),
  ], '15.0');
  const runner = run('sw_vers', ['-productVersion']).trim();
  if (versionOrder(declared) < versionOrder(minimum) || versionOrder(declared) > versionOrder(runner)) {
    throw new Error(`The app declares macOS ${declared}, its binaries require ${minimum}, and the runner is ${runner}`);
  }
  console.log(`[bundle-libmpv] macOS ${declared} deployment target verified`);
  process.exit(0);
}

/**
 * Windows: download shinchiro's self-contained libmpv build (one DLL with FFmpeg statically
 * linked) and extract libmpv-2.dll. tauri.windows.conf.json ships it next to the executable.
 */
async function bundleWindows() {
  const release = '20261111';
  const asset = 'mpv-dev-x86_64-20261111-git-bcde6b93cc.7z';
  const expectedArchive = '273c079b11ea5575822f972756f4c9a71149a5c10130353abeb8586738938452';
  const expectedDll = '88504ee5560942a955405e99dfb5971368e4cf851321f36565bf2a667271db1b';
  const sha256 = (data) => createHash('sha256').update(data).digest('hex');
  const dll = join(outDir, 'libmpv-2.dll');
  if (!process.argv.includes('--force') && existsSync(dll) && sha256(readFileSync(dll)) === expectedDll) {
    console.log('[bundle-libmpv] Verified libmpv-2.dll already present');
    return;
  }

  mkdirSync(outDir, { recursive: true });
  const stage = mkdtempSync(join(outDir, 'download-'));
  try {
    const url = `https://github.com/shinchiro/mpv-winbuild-cmake/releases/download/${release}/${asset}`;
    console.log(`[bundle-libmpv] downloading ${asset}`);
    const download = await fetch(url, { headers: { 'User-Agent': 'TruongFlix-build' } });
    if (!download.ok) throw new Error(`Download failed: ${download.status}`);
    const bytes = Buffer.from(await download.arrayBuffer());
    if (sha256(bytes) !== expectedArchive) throw new Error('The libmpv archive does not match the pinned SHA-256 digest');
    const archive = join(stage, asset);
    writeFileSync(archive, bytes);
    const sevenZip = ['C:\\Program Files\\7-Zip\\7z.exe', '7z'].find((p) => p === '7z' || existsSync(p));
    execFileSync(sevenZip, ['e', archive, `-o${stage}`, 'libmpv-2.dll', '-y'], { stdio: 'ignore' });
    const extracted = join(stage, 'libmpv-2.dll');
    if (sha256(readFileSync(extracted)) !== expectedDll) throw new Error('libmpv-2.dll does not match the pinned SHA-256 digest');
    copyFileSync(extracted, dll);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
  console.log(`[bundle-libmpv] libmpv-2.dll (${(statSync(dll).size / 1e6).toFixed(1)} MB) → src-tauri/libmpv/`);
}

const source =
  process.argv.slice(2).find((a) => !a.startsWith('--')) ??
  ['/opt/homebrew/lib/libmpv.2.dylib', '/usr/local/lib/libmpv.2.dylib'].find((p) => existsSync(p));
if (!source || !existsSync(source)) {
  console.error('[bundle-libmpv] libmpv not found. Install it with `brew install mpv` or pass a path.');
  process.exit(1);
}

const isSystem = (p) => p.startsWith('/usr/lib/') || p.startsWith('/System/');

/** Install name ("id") of a dylib, e.g. /opt/homebrew/opt/ffmpeg/lib/libavcodec.63.dylib */
const installId = (file) => run('otool', ['-D', file]).split('\n')[1]?.trim() || file;

/** Load commands of a dylib (excluding its own id line). */
function references(file) {
  const id = installId(file);
  return run('otool', ['-L', file])
    .split('\n')
    .slice(1)
    .map((l) => l.trim().split(' (')[0])
    .filter((p) => p && p !== id && !isSystem(p));
}

function resolveRef(ref, from) {
  if (ref.startsWith('@rpath/') || ref.startsWith('@loader_path/') || ref.startsWith('@executable_path/')) {
    const name = ref.split('/').slice(1).join('/');
    const rpaths = run('otool', ['-l', from])
      .split('Load command')
      .filter((c) => c.includes('LC_RPATH'))
      .map((c) => c.match(/path (.+?) \(offset/)?.[1])
      .filter(Boolean)
      .map((p) => p.replace('@loader_path', dirname(from)));
    for (const dir of [dirname(from), ...rpaths, '/opt/homebrew/lib', '/usr/local/lib']) {
      const candidate = join(dir, name);
      if (existsSync(candidate)) return realpathSync(candidate);
    }
    throw new Error(`Cannot resolve ${ref} referenced by ${from}`);
  }
  return realpathSync(ref);
}

// 1. Walk the dependency graph from libmpv. Key = real file, value = bundled file name.
const libs = new Map();
const pending = [realpathSync(source)];
while (pending.length) {
  const file = pending.pop();
  if (libs.has(file)) continue;
  libs.set(file, basename(installId(file)));
  for (const ref of references(file)) pending.push(resolveRef(ref, file));
}
// libmpv itself is loaded by name from Contents/Frameworks.
libs.set(realpathSync(source), 'libmpv.2.dylib');

const names = new Set(libs.values());
if (names.size !== libs.size) throw new Error('Two dependencies would share a file name');

// 2. Copy into a clean output dir.
rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });
for (const [file, name] of libs) {
  copyFileSync(file, join(outDir, name));
  chmodSync(join(outDir, name), 0o644);
}

// 3. Rewrite ids and references to @loader_path (all libs sit side by side in Frameworks).
const nameForRef = (ref, from) => libs.get(resolveRef(ref, from));
for (const [file, name] of libs) {
  const target = join(outDir, name);
  const args = ['-id', `@loader_path/${name}`];
  for (const ref of references(file)) {
    const dep = nameForRef(ref, file);
    if (dep) args.push('-change', ref, `@loader_path/${dep}`);
  }
  // Drop Homebrew rpaths so nothing can resolve outside the bundle.
  const rpaths = run('otool', ['-l', target])
    .split('Load command')
    .filter((c) => c.includes('LC_RPATH'))
    .map((c) => c.match(/path (.+?) \(offset/)?.[1])
    .filter(Boolean);
  for (const rp of rpaths) args.push('-delete_rpath', rp);
  execFileSync('install_name_tool', [...args, target], { stdio: ['ignore', 'ignore', 'pipe'] });
}

// 4. Verify no reference escapes the bundle, then ad-hoc sign (required on Apple Silicon after
//    editing; `tauri build` re-signs with your Developer ID when one is configured).
const bundled = readdirSync(outDir).filter((f) => f.endsWith('.dylib'));
for (const f of bundled) {
  const bad = references(join(outDir, f)).filter((r) => !r.startsWith('@loader_path/'));
  if (bad.length) throw new Error(`${f} still references: ${bad.join(', ')}`);
  execFileSync('codesign', ['--force', '--sign', '-', join(outDir, f)], { stdio: 'ignore' });
}

// 5. Platform config consumed by `tauri build` (merged over tauri.conf.json on macOS).
const frameworks = bundled.sort().map((f) => `./libmpv/${f}`);
const minimumSystemVersion = minimumMacOSVersion([...libs.keys()], '15.0');
writeFileSync(confPath, JSON.stringify({ bundle: { macOS: { frameworks, minimumSystemVersion } } }, null, 2) + '\n');

const total = bundled.reduce((n, f) => n + statSync(join(outDir, f)).size, 0);
console.log(`[bundle-libmpv] ${bundled.length} libraries (${(total / 1e6).toFixed(1)} MB) → src-tauri/libmpv/`);
console.log(`[bundle-libmpv] wrote ${basename(confPath)} for macOS ${minimumSystemVersion} and later`);
