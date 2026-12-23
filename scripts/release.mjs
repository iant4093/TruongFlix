#!/usr/bin/env node
// One-command release build:
//   1. bundles libmpv and builds the offline remux helper
//   2. builds with Tauri, signing the updater archive with your private key
//   3. writes latest.json (the manifest the in-app updater reads)
//
// Usage: npm run app:build [-- --notes "What changed"] [-- <extra tauri build args>]
// Signing key: $TAURI_SIGNING_PRIVATE_KEY, or ~/.tauri/truongflix.key (created by `tauri signer generate`).

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const notesIdx = args.indexOf('--notes');
const notes = notesIdx >= 0 ? args.splice(notesIdx, 2)[1] : '';

const conf = JSON.parse(readFileSync(join(root, 'src-tauri', 'tauri.conf.json'), 'utf8'));
// Honour `--config '{...}'` overrides passed through to `tauri build`.
const cfgIdx = args.indexOf('--config');
const override = cfgIdx >= 0 && args[cfgIdx + 1]?.trim().startsWith('{') ? JSON.parse(args[cfgIdx + 1]) : {};
const version = override.version ?? conf.version;
const endpoint = override.plugins?.updater?.endpoints?.[0] ?? conf.plugins?.updater?.endpoints?.[0] ?? '';

// 1. libmpv
execFileSync(process.execPath, [join(root, 'scripts', 'bundle-libmpv.mjs')], { stdio: 'inherit' });

// 2. Signing key for updater artifacts
const env = { ...process.env };
if (!env.TAURI_SIGNING_PRIVATE_KEY) {
  const keyFile = join(homedir(), '.tauri', 'truongflix.key');
  if (!existsSync(keyFile)) {
    console.error('[release] No signing key. Run: npx tauri signer generate -w ~/.tauri/truongflix.key');
    process.exit(1);
  }
  env.TAURI_SIGNING_PRIVATE_KEY = readFileSync(keyFile, 'utf8');
  env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD ??= '';
}

execFileSync(process.execPath, [join(root, 'scripts', 'bundle-remux.mjs')], { stdio: 'inherit' });
const build = spawnSync('npx', ['tauri', 'build', '--config', 'src-tauri/bin/remux.conf.json', ...args], { cwd: root, env, stdio: 'inherit' });
if (build.status !== 0) process.exit(build.status ?? 1);

// 3. latest.json — upload it plus the .tar.gz/.zip next to it to the GitHub release v<version>.
const bundleDir = join(root, 'src-tauri', 'target', 'release', 'bundle');
const platformKey = `${process.platform === 'darwin' ? 'darwin' : process.platform === 'win32' ? 'windows' : 'linux'}-${
  process.arch === 'arm64' ? 'aarch64' : 'x86_64'
}`;
const downloadBase = endpoint.includes('/releases/latest/download/')
  ? endpoint.replace(/\/releases\/latest\/download\/.*$/, `/releases/download/v${version}/`)
  : '';

const archives = [];
for (const sub of ['macos', 'nsis', 'msi', 'appimage', 'deb']) {
  const dir = join(bundleDir, sub);
  if (!existsSync(dir)) continue;
  for (const f of readdirSync(dir)) {
    if (f.endsWith('.sig') && (process.platform !== 'linux' || f.includes(`_${version}_`))) archives.push({ sub, file: f.slice(0, -4), dir, sig: readFileSync(join(dir, f), 'utf8').trim() });
  }
}
if (!archives.length) {
  console.warn('[release] No signed updater archives found (is createUpdaterArtifacts enabled?)');
  process.exit(0);
}
const platforms = {};
for (const item of archives) {
  const platform = process.platform === 'linux' ? `${platformKey}-${item.sub}` : platformKey;
  platforms[platform] ??= { signature: item.sig, url: `${downloadBase}${encodeURIComponent(item.file)}` };
  if (item.sub === 'appimage') platforms[platformKey] = platforms[platform];
}
const manifest = {
  version,
  notes: notes || `TruongFlix ${version}`,
  pub_date: new Date().toISOString(),
  platforms,
};
const out = join(bundleDir, 'latest.json');
writeFileSync(out, JSON.stringify(manifest, null, 2) + '\n');
console.log(`\n[release] ${archives.map(({ file }) => file).join(', ')} (+ .sig) and latest.json are in ${bundleDir}`);
console.log(`[release] Upload the signed packages and manifest to the GitHub release “v${version}”.`);
