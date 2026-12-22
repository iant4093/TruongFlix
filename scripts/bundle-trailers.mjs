// Pinned, checksum-verified helpers for HD trailer resolution. The installer includes
// the runtime and its dependencies so users do not need Python, yt-dlp, Deno, or FFmpeg installed on their computer.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
// The Linux server image already includes Node, which can run the resolver's JS.
const server = process.argv[2] === '--server';
const host = server ? ({arm64: 'aarch64-unknown-linux-gnu', x64: 'x86_64-unknown-linux-gnu'})[process.arch] : execFileSync('rustc', ['-vV'], { encoding: 'utf8' }).match(/^host: (.+)$/m)?.[1];
const target = server ? host : process.env.TAURI_ENV_TARGET_TRIPLE || host;
if (!target || !['aarch64-apple-darwin', 'x86_64-apple-darwin', 'x86_64-pc-windows-msvc', 'x86_64-unknown-linux-gnu', 'aarch64-unknown-linux-gnu'].includes(target)) {
  throw new Error(`Trailer helpers are not configured for ${target}`);
}
const windows = target.includes('windows');
const out = join(root, 'src-tauri', 'bin');
const downloads = join(out, 'downloads');
const ytVersion = '2026.10.26';
const denoVersion = 'v2.9.8';
const linux = target.includes('linux');
const arm = target.startsWith('aarch64');
// Bundle the upstream directory distribution once. The single-file build
// unpacks its entire Python runtime into a new temporary folder on every preview.
const ytExecutable = windows ? 'yt-dlp.exe' : linux ? (arm ? 'yt-dlp_linux_aarch64' : 'yt-dlp_linux') : 'yt-dlp_macos';
const ytAsset = windows ? 'yt-dlp_win.zip' : `${ytExecutable}.zip`;
const ytHash = windows
  ? 'fd51b212cf8380c7a52ee08c0d6be7f3c59b2f2c832eaf7b45acfae6eab57419'
  : linux
  ? (arm ? '74708e707e8fa8177c8347e58152337edf320149cd7b225defd453f7cde47822' : 'f34053415136e55073dd64ba5326d161ecc23ce0e98c081d8752867b37809450')
  : '20d98fa608998eff87d1d35a6e9fb65e4b874639a6cc89addc19da3becde3ef1';
const denoAsset = `deno-${target}.zip`;
const denoHashes = {
  'aarch64-unknown-linux-gnu': 'd49596c20b9788cf8f5d8ddf644103d4bde56ed239753f0bdb92ba9361d51905',
  'x86_64-unknown-linux-gnu': 'e890975bc2549807bbcc0b584ffafda72cc7c93349dd99c80483dd784f6c4609',
  'aarch64-apple-darwin': '9f0bf660393da2eaff044cdc7444cb08c73f235849b61d224d825a194ce7c98e',
  'x86_64-apple-darwin': '4b2f5edd2639b7470f034238b321d7002d8dfb4726d8558f52c17afac370eb2c',
  'x86_64-pc-windows-msvc': 'cba84b26e0df5ae7f74fc66b86a95b866872a86292ebd84fa1e959927edd93bf',
};
const ytName = windows ? 'yt-dlp.exe' : 'yt-dlp';
const denoName = windows ? 'deno.exe' : 'deno';
function verify(runtime) {
  for (const [name, expected] of [[ytName, ytVersion], [denoName, denoVersion.slice(1)]]) {
    if (server && name === denoName) continue;
    const version = execFileSync(join(runtime, name), ['--version'], { encoding: 'utf8' }).split('\n')[0].trim();
    if (!version.includes(expected)) throw new Error(`Unexpected ${name} version: ${version}`);
    console.log(`[trailers] Verified ${name} ${version}`);
  }
}
if (process.argv[2] === '--verify') {
  verify(resolve(process.argv[3]));
  process.exit(0);
}
mkdirSync(downloads, { recursive: true });

const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
async function download(url, path, expected) {
  if (existsSync(path) && (!expected || hash(readFileSync(path)) === expected)) return;
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Trailer helper download failed: HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (expected && hash(bytes) !== expected) throw new Error(`Checksum mismatch: ${path}`);
  writeFileSync(path, bytes);
}
const yt = join(downloads, `${ytVersion}-${ytAsset}`);
const deno = join(downloads, `${denoVersion}-${denoAsset}`);
await Promise.all([
  download(`https://github.com/yt-dlp/yt-dlp/releases/download/${ytVersion}/${ytAsset}`, yt, ytHash),
  !server && download(`https://github.com/denoland/deno/releases/download/${denoVersion}/${denoAsset}`, deno, denoHashes[target]),
]);
const runtime = join(out, 'trailer-runtime');
// Only this generated resource directory belongs to these two archives. Never
// mix files from older builds or a different target into the installer.
rmSync(runtime, { force: true, recursive: true });
mkdirSync(runtime);
if (windows) {
  const sevenZip = 'C:\\Program Files\\7-Zip\\7z.exe';
  const unzip = existsSync(sevenZip) ? sevenZip : '7z';
  execFileSync(unzip, ['x', yt, `-o${runtime}`, '-y'], { stdio: 'ignore' });
  execFileSync(unzip, ['e', deno, `-o${runtime}`, denoName, '-y'], { stdio: 'ignore' });
} else {
  execFileSync('unzip', ['-oq', yt, '-d', runtime]);
  if (!server) execFileSync('unzip', ['-joq', deno, denoName, '-d', runtime]);
  renameSync(join(runtime, ytExecutable), join(runtime, ytName));
}
for (const name of (server ? [ytName] : [ytName, denoName])) chmodSync(join(runtime, name), 0o755);
if (target === host) verify(runtime);
const licenses = join(out, 'licenses');
mkdirSync(licenses, { recursive: true });
await Promise.all([
  download(`https://raw.githubusercontent.com/yt-dlp/yt-dlp/${ytVersion}/LICENSE`, join(licenses, 'yt-dlp-LICENSE.txt')),
  download(`https://raw.githubusercontent.com/yt-dlp/yt-dlp/${ytVersion}/THIRD_PARTY_LICENSES.txt`, join(licenses, 'yt-dlp-THIRD_PARTY_LICENSES.txt')),
  !server && download(`https://raw.githubusercontent.com/denoland/deno/${denoVersion}/LICENSE.md`, join(licenses, 'deno-LICENSE.md')),
]);
console.log(`[trailers] Bundled yt-dlp ${ytVersion}${server ? '' : ` and Deno ${denoVersion}`} for ${target}`);
