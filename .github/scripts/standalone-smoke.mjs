// Run against an extracted release, without the server's test-fixture features.
import assert from 'node:assert/strict';
import { spawn, execFileSync, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile, copyFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { createServer } from 'node:net';

const exe = resolve(process.env.TF_SERVER_EXE);
const build = execFileSync(exe, ['--version'], { encoding: 'utf8', timeout: 10000 }).trim();
assert.match(build, /^TruongFlix Server \d+\.\d+\.\d+(-dev)?$/);
if (process.env.TF_SERVER_VERSION) assert.equal(build, 'TruongFlix Server ' + process.env.TF_SERVER_VERSION);
const root = await mkdtemp(join(tmpdir(), 'TruongFlix Server '));
const media = join(root, "Léa's films [1080p]");
const file = join(media, 'Cinema', "Léa's Journey (2026).mp4");
const config = join(root, 'server settings.json');
const env = { ...process.env, TF_CODE: '999999', TF_MEDIA: join(root, 'not the library') };
delete env.TF_DIST;
const settings = {
  TF_HOST: '127.0.0.1', TF_PORT: 0, TF_CODE: '001234', TF_MEDIA: media, TF_NAME: 'Theatre',
  TF_DISCOVERY: false, TF_DETECT_INTROS: false, TF_PROFILES: [{ name: 'Owner', pin: '0123' }],
  TF_RESERVE_BYTES: 64 * 1024 * 1024,
};
let serverId;

async function openMovie(port, resume) {
  const origin = 'http://127.0.0.1:' + port;
  // Service restarts block the test process. Don't reuse a pooled connection
  // to a previous process after the next listener takes the same port.
  const resource = (url, init) => fetch(origin + url, {
    signal: AbortSignal.timeout(45000), ...init, headers: { ...init?.headers, Connection: 'close' },
  });
  const info = await (await resource('/api/server/info')).json();
  serverId ??= info.id;
  assert.match(serverId, /^[0-9a-f]{32}$/);
  assert.equal(info.id, serverId);
  assert.equal(info.name, 'Theatre');
  assert.match(await (await resource('/')).text(), /data-standalone/);
  assert.equal((await resource('/api/profiles')).status, 401);
  let token = '';
  const api = async (path, body, expected = 200) => {
    const r = await resource('/api/' + path, {
      method: body ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json', 'X-TF-Token': token },
      body: body && JSON.stringify(body),
    });
    const result = await r.json();
    assert.equal(r.status, expected, path.split('?')[0] + ': ' + (result.error || r.status));
    return result;
  };
  token = (await api('login', { code: settings.TF_CODE })).token;
  await api('library?profile=1', null, 403);
  const { key } = await api('unlock', { profile: 1, pin: '0123' });
  const access = { profile: 1, key };
  assert.equal('TruongFlix Server ' + (await api('admin/status', access)).buildVersion, build);
  const get = (path, params) => api(path + '?' + new URLSearchParams({ ...access, ...params }));
  const { all } = await get('library');
  assert.equal(all.length, 1);
  const { play } = await get('title', { item: all[0].key });
  assert.equal(play.resume || 0, resume);
  if (resume) assert.equal(all[0].myList, true);
  return { origin, resource, api, access, item: all[0].key, play };
}

async function verifySavedMovie({ api, access, play }, nextPosition) {
  const target = { ...access, id: play.id, type: 'movie' };
  const stream = await api('play', { ...target, native: true });
  assert.deepEqual(stream.segments, [{ kind: 'intro', start: 0, end: 2, source: 'manual' }]);
  if (nextPosition) await api('progress', { ...target, token: stream.token, time: nextPosition, duration: 120 });
  await api('stop', { ...access, token: stream.token });
}

async function exercise(port, resume = 0, lowSpace = false) {
  const movie = await openMovie(port, resume);
  const { origin, resource, api, access, item, play } = movie;
  const target = { ...access, id: play.id, type: 'movie', formats: ['mp4:h264:aac'] };
  if (lowSpace) {
    const denied = await api('shelves/files', { ...access, item, height: 480 }, 409);
    assert.match(denied.error, /free space/);
    for (const route of ['play', 'download']) {
      const result = await api(route, { ...target, forceConversion: true }, 409);
      assert.match(result.error, /free space/);
      const direct = await api(route, { ...target, sid: 0 });
      assert.match(direct.url, /\/file$/);
      await api('stop', { token: direct.token });
    }
  }
  if (resume) return verifySavedMovie(movie);
  const original = await api('play', { ...target, sid: 0 });
  assert.equal(original.mode, 'direct');
  assert.equal(original.subTracks.length, 2);
  const chunk = await resource(original.url, { headers: { Range: 'bytes=100-119' } });
  assert.equal(chunk.status, 206);
  assert.deepEqual(Buffer.from(await chunk.arrayBuffer()), (await readFile(file)).subarray(100, 120));
  const preview = await api('play/preview', { ...access, token: original.token, time: 7 });
  assert.equal(Buffer.from(preview.jpeg, 'base64').readUInt16BE(), 0xffd8);
  await api('progress', { ...target, token: original.token, time: 45, duration: 120 });
  await api('stop', { token: original.token });
  await api('mylist', { ...access, id: play.id, kind: 'movie', value: true });
  await api('admin/markers', { ...target, segments: [{ kind: 'intro', start: 0, end: 2 }] });
  for (const sid of [1, 2]) {
    const converted = await api('play', { ...target, sid, start: 2, serverSpeed: 1.5 });
    assert.equal(converted.mode, 'hls');
    assert.equal(converted.sid, sid);
    const manifest = await (await resource(converted.url)).text();
    assert.match(manifest, /#EXTM3U/);
    const segment = new URL(manifest.match(/^\d+\.ts$/m)[0], origin + converted.url);
    assert.ok((await (await resource(segment.pathname)).arrayBuffer()).byteLength > 1000);
    const moved = await api('seek', { token: converted.token, time: 16 });
    assert.equal(moved.offset, 16);
    assert.match(await (await resource(moved.url)).text(), /#EXTM3U/);
    await api('stop', { token: converted.token });
  }
}

async function foreground(resume) {
  // The second launch on Windows uses the actual double-click entry point
  // and a previously saved per-user settings file in an isolated profile.
  const launcher = resume && process.platform === 'win32';
  const mac = resume && process.platform === 'darwin';
  const profile = join(root, 'local');
  if (launcher) {
    await mkdir(join(profile, 'TruongFlix Server'), { recursive: true });
    await copyFile(config, join(profile, 'TruongFlix Server', 'settings.json'));
  }
  const start = mac ? resolve(dirname(exe), '..', 'Start.command') : exe;
  const child = spawn(launcher ? process.env.ComSpec : start, launcher ? ['/d', '/c', '.\\Start.cmd'] : mac ? [config] : ['--config', config], {
    cwd: launcher ? resolve(dirname(exe), '..') : root,
    env: launcher ? { ...env, LOCALAPPDATA: profile } : mac ? { ...env, HOME: profile } : env,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  await whileServing(child, launcher, port => exercise(port, resume, Boolean(resume)));
}

async function whileServing(child, launcher, check) {
  const exit = once(child, 'close');
  const stop = () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    if (launcher) spawnSync('taskkill.exe', ['/F', '/T', '/PID', String(child.pid)]);
    else child.kill();
  };
  const timer = setTimeout(stop, 60000);
  try {
    for await (const line of createInterface({ input: child.stdout })) {
      const match = /^TruongFlix listening on port (\d+)/.exec(line);
      if (!match) continue;
      clearTimeout(timer);
      await check(Number(match[1]));
      return;
    }
    throw new Error('Packaged server failed to start');
  } finally {
    clearTimeout(timer);
    stop();
    await exit;
  }
}

async function serverBackup(options) {
  const file = join(root, "Léa's server.truongflix-server");
  const data = join(root, 'backup restore');
  const configFile = join(root, 'backup settings.json');
  const configure = folder => writeFile(configFile, JSON.stringify({
    ...options, TF_DATA: folder, TF_RESERVE_BYTES: 64 * 1024 * 1024,
  }));
  const cli = (...args) => execFileSync(exe, ['--config', configFile, ...args], { env, cwd: root, timeout: 30000 });
  const rejectRestore = (input, ...flags) => {
    const result = spawnSync(exe, ['--config', configFile, '--restore-server', input, ...flags], {
      env, cwd: root, timeout: 10000, encoding: 'utf8',
    });
    assert.equal(result.status, 1, result.error?.message ?? result.stdout);
  };
  const verify = async (resume, nextPosition) => {
    const child = spawn(exe, ['--config', configFile], { env, cwd: root, stdio: ['ignore', 'pipe', 'inherit'] });
    await whileServing(child, false, async port => {
      if (nextPosition) rejectRestore(file); // Never replace the database while the server is running.
      await verifySavedMovie(await openMovie(port, resume), nextPosition);
    });
  };
  await configure(options.TF_DATA);
  cli('--backup-server', file);
  const original = await readFile(file);
  assert.ok(original.length);
  await mkdir(data);
  await configure(data);
  const broken = join(root, 'damaged.truongflix-server');
  await writeFile(broken, original.subarray(0, 40));
  rejectRestore(broken, '--dry-run');
  cli('--restore-server', file, '--dry-run');
  await assert.rejects(stat(join(data, 'server.sqlite')), { code: 'ENOENT' });
  cli('--restore-server', file);
  await verify(45, 72);

  // Replacing a library must save its *current* state separately from the input.
  cli('--restore-server', file, '--dry-run');
  cli('--restore-server', file);
  await verify(45);
  const recovery = join(data, 'recovery');
  const copies = (await readdir(recovery)).filter(name => name.endsWith('.truongflix-server'));
  assert.equal(copies.length, 1);
  const recovered = join(root, 'recovered data');
  await mkdir(recovered);
  await configure(recovered);
  cli('--restore-server', join(recovery, copies[0]));
  await verify(72);
  assert.deepEqual(await readFile(file), original);
  console.log('Packaged server backup, preview, restore and recovery preserved the expected playback state.');
}

async function desktopFixture() {
  const { desktopExport } = await import('../../server/test-backup.mjs');
  const profile = join(root, 'First launch');
  const film = join(profile, 'Home media', 'Films');
  await mkdir(film, { recursive: true });
  await writeFile(join(film, 'Café.mp4'), 'film');
  const backup = join(root, 'desktop.truongflix-backup');
  const db = desktopExport(backup);
  db.exec('PRAGMA application_id=0x54524658; PRAGMA user_version=2');
  db.prepare('UPDATE profiles SET video_access=? WHERE id=2').run(JSON.stringify(['D:\\Films']));
  db.close();
  return { profile, film, backup };
}

async function macSetup() {
  const { profile, film, backup } = await desktopFixture();
  const run = (...answers) => execFileSync(resolve(dirname(exe), '..', 'Import Desktop Backup.command'), {
    env: { ...env, HOME: profile }, cwd: root, input: [...answers, ''].join('\n'), encoding: 'utf8', timeout: 30000,
  });
  const preview = run(dirname(film), '10.0.333.1', '', '123', '000312', '0', '0345', backup, 'n');
  assert.match(preview, /Preview only/);
  assert.ok(!preview.includes('000312') && !preview.includes('0345'));
  const file = join(profile, 'Library', 'Application Support', 'TruongFlix Server', 'settings.json');
  const saved = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(saved.TF_MEDIA, dirname(film));
  assert.equal(saved.TF_HOST, '127.0.0.1');
  assert.equal(saved.TF_CODE, '000312');
  assert.equal(saved.TF_ADMIN_PIN, '0345');
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  await assert.rejects(stat(saved.TF_DATA), { code: 'ENOENT' });
  assert.match(run(backup, 'y'), /1 matched file/);
  assert.ok((await stat(join(saved.TF_DATA, 'server.sqlite'))).size);
  console.log('Mac first launch, settings, import preview and confirmation passed.');
}

async function macService() {
  assert.equal(process.env.GITHUB_ACTIONS, 'true', 'Service installation requires a disposable Mac runner.');
  const label = 'com.iantruong.truongflix.server';
  const plist = '/Library/LaunchDaemons/' + label + '.plist';
  const job = 'system/' + label;
  const profile = join(root, 'Mac home');
  const state = join(profile, 'Library', 'Application Support', 'TruongFlix Server');
  const installed = join(state, 'settings.json');
  const marker = join(state, '.truongflix-service.pid');
  const invoke = (name, ...args) => execFileSync(resolve(dirname(exe), '..', name + '.command'), args, {
    env: { ...env, HOME: profile }, cwd: root, timeout: 120000, stdio: 'inherit',
  });
  const active = () => spawnSync('/bin/launchctl', ['print', job], { stdio: 'ignore' }).status === 0;
  assert.equal(active(), false, 'Existing Mac service');
  await assert.rejects(stat(plist), { code: 'ENOENT' });
  const permissions = (await stat(media)).mode;
  const listener = createServer().listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const { port } = listener.address();
  await new Promise(done => listener.close(done));
  await writeFile(config, JSON.stringify({ ...settings, TF_PORT: port }));
  serverId = undefined;
  let initial;
  try {
    invoke('Install Service', config);
    assert.equal(active(), true);
    assert.equal((await stat(plist)).uid, 0);
    assert.equal((await stat(installed)).mode & 0o777, 0o600);
    initial = await readFile(installed);
    const pid = () => readFile(marker, 'utf8').then(s => s.trim()).catch(() => '');
    const previous = await pid();
    assert.match(previous, /^\d+$/);
    assert.equal(Number(execFileSync('ps', ['-p', previous, '-o', 'uid='])), process.getuid());
    await exercise(port);
    execFileSync('/usr/bin/sudo', ['/bin/launchctl', 'kickstart', '-k', job], { timeout: 60000 });
    for (let i = 0; i < 120; i++) {
      const current = await pid();
      if (current && current !== previous) break;
      await delay(500);
    }
    assert.notEqual(await pid(), previous);
    await exercise(port, 45);
    invoke('Install Service');
    await exercise(port, 45);
    // A candidate that passes preflight and fails at launch must roll back.
    const good = join(root, 'previous-server');
    await rename(exe, good);
    try {
      await writeFile(exe, '#!/bin/sh\nif [ "$1" = --version ]; then exit 0; fi\nexit 1\n', { mode: 0o755 });
      assert.throws(() => invoke('Install Service'));
    } finally {
      await rename(good, exe);
    }
    await exercise(port, 45);
    assert.equal((await readdir(state)).some(file => file.startsWith('Service Backup ')), false);
    await writeFile(join(state, 'Service', 'personal.txt'), 'keep me');
  } finally {
    invoke('Remove Service');
  }
  assert.equal(active(), false);
  await assert.rejects(stat(plist), { code: 'ENOENT' });
  await assert.rejects(stat(join(state, 'Service')), { code: 'ENOENT' });
  const retained = (await readdir(state)).find(file => file.startsWith('Service Backup '));
  assert.equal(await readFile(join(state, retained, 'personal.txt'), 'utf8'), 'keep me');
  assert.deepEqual(await readFile(installed), initial);
  assert.equal((await stat(media)).mode, permissions);
  assert.ok((await stat(join(state, 'data', 'server.sqlite'))).size);
  assert.ok((await stat(file)).size);
  console.log('Mac boot service, user account, restart, upgrade, rollback and removal passed.');
}

async function windowsSetup() {
  const { profile, film, backup } = await desktopFixture();
  const local = join(profile, 'TruongFlix Server');
  const data = join(local, 'data');
  await mkdir(local);
  await writeFile(join(local, 'settings.json'), JSON.stringify({ ...settings, TF_MEDIA: dirname(film), TF_DATA: data }));
  const options = {
    cwd: root, encoding: 'utf8', env: { ...env, LOCALAPPDATA: profile, TF_SAMPLE: backup,
      TF_LAUNCHER: resolve(dirname(exe), '..', 'Server.ps1'), TF_CONFIRM: 'n' },
  };
  // Supply answers to Read-Host without depending on a Windows console.
  const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', `
    function Read-Host([string]$Prompt) {
      if ($Prompt -like 'Path to a desktop backup*') { return $env:TF_SAMPLE }
      if ($Prompt -like 'Import into *') { return $env:TF_CONFIRM }
      throw "Unexpected prompt: $Prompt"
    }
    & $env:TF_LAUNCHER -Action Start
  `];
  const preview = spawnSync('powershell.exe', args, { ...options, timeout: 30000 });
  assert.equal(preview.status, 1);
  assert.match(preview.stdout, /Preview only/);
  assert.match(preview.stderr, /Import cancelled/);
  await assert.rejects(stat(join(data, 'server.sqlite')), { code: 'ENOENT' });
  options.env.TF_CONFIRM = 'y';
  const child = spawn('powershell.exe', args, { ...options, stdio: ['ignore', 'pipe', 'inherit'] });
  await whileServing(child, true, async port => {
    const base = 'http://127.0.0.1:' + port + '/api/';
    const login = await fetch(base + 'login', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: settings.TF_CODE }), signal: AbortSignal.timeout(10000) });
    assert.equal(login.status, 200);
    const { token } = await login.json();
    const profiles = await fetch(base + 'profiles', { headers: { 'X-TF-Token': token }, signal: AbortSignal.timeout(10000) });
    assert.deepEqual((await profiles.json()).map(p => p.name), ['Owner', 'Family']);
  });
  assert.ok((await stat(join(data, 'server.sqlite'))).size);
  console.log('Windows first launch, import preview, confirmation and sign-in passed.');
}

async function windowsService() {
  assert.equal(process.env.GITHUB_ACTIONS, 'true', 'Service installation test requires a disposable Windows runner.');
  const script = resolve(dirname(exe), '..', 'Server.ps1');
  const state = join(process.env.ProgramData, 'TruongFlix Server');
  const program = join(process.env.ProgramFiles, 'TruongFlix Server');
  const invoke = (action, ...args) => execFileSync('powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-Action', action, ...args],
    { timeout: 120000, stdio: 'inherit' });
  assert.notEqual(spawnSync('sc.exe', ['query', 'TruongFlixServer']).status, 0, 'Existing service');
  await assert.rejects(readFile(join(state, 'settings.json')), { code: 'ENOENT' });
  // Only this generated media folder is shared with LocalService.
  execFileSync('icacls.exe', [media, '/grant', '*S-1-5-19:(OI)(CI)RX', '/T']);
  const mediaPermissions = () => execFileSync('icacls.exe', [media, '/T']);
  const originalPermissions = mediaPermissions();
  const listener = createServer().listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const { port } = listener.address();
  await new Promise(done => listener.close(done));
  await writeFile(config, JSON.stringify({ ...settings, TF_PORT: port }));
  serverId = undefined;
  const installed = join(state, 'settings.json');
  let initial;
  try {
    invoke('Install', '-FromSettings', config);
    await exercise(port);
    initial = await readFile(installed);
    // The access code must remain private even when installed from a different PowerShell runtime.
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', String.raw`
      $ErrorActionPreference = 'Stop'
      $sid = [Security.Principal.NTAccount]::new('NT SERVICE\TruongFlixServer').Translate([Security.Principal.SecurityIdentifier]).Value
      $file = Join-Path $env:ProgramData 'TruongFlix Server\settings.json'
      $security = [Security.AccessControl.FileSecurity]::new($file, 'Access')
      $serviceRead = $false
      foreach ($rule in $security.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
        $id = $rule.IdentityReference.Value
        if ($id -in @('S-1-5-18','S-1-5-32-544')) { continue }
        if ($id -ne $sid -or ($rule.FileSystemRights -band [Security.AccessControl.FileSystemRights]::WriteData)) {
          throw 'Unexpected permissions on server settings.'
        }
        $serviceRead = $true
      }
      if (!$serviceRead) { throw 'Service cannot read server settings.' }
    `], { stdio: 'inherit' });
    const service = execFileSync('sc.exe', ['qc', 'TruongFlixServer'], { encoding: 'utf8' });
    assert.match(service, /LocalService/i);
    assert.match(service, /AUTO_START/);
    assert.ok(!service.includes(settings.TF_CODE));
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `
      $ErrorActionPreference = 'Stop'
      $server = Restart-Service TruongFlixServer -PassThru
      $server.WaitForStatus('Running', [timespan]::FromSeconds(60))
    `], { timeout: 90000, stdio: 'inherit' });
    await exercise(port, 45);
    invoke('Install');
    await exercise(port, 45);
    // Replace only the extracted candidate. The installed copy must recover from a broken upgrade.
    await copyFile(exe, join(root, 'good.exe'));
    try {
      await writeFile(exe, 'Invalid Windows executable');
      assert.throws(() => invoke('Install'));
    } finally {
      await copyFile(join(root, 'good.exe'), exe);
    }
    await exercise(port, 45);
    assert.ok(!(await readdir(program)).some(file => file.startsWith('Previous runtime ')));
    await writeFile(join(program, 'runtime', 'personal.txt'), 'keep me');
    // A partially removed installation still owns its runtime directory.
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      'Stop-Service TruongFlixServer -ErrorAction Stop'], { timeout: 90000, stdio: 'inherit' });
    await rm(join(program, 'runtime', 'truongflix-server.exe'), { maxRetries: 10, retryDelay: 300, recursive: true });
    invoke('Remove');
    await assert.rejects(stat(join(program, 'runtime')), { code: 'ENOENT' });
    const previous = (await readdir(program)).find(file => file.startsWith('Previous runtime '));
    assert.equal(await readFile(join(program, previous, 'personal.txt'), 'utf8'), 'keep me');
    // Older removers left the receipt and runtime behind after deleting the service.
    await rename(join(program, previous), join(program, 'runtime'));
    invoke('Remove');
    await assert.rejects(stat(join(program, 'runtime')), { code: 'ENOENT' });
    invoke('Install');
    await exercise(port, 45);
  } finally {
    invoke('Remove');
  }
  const saved = (await readdir(program)).find(file => file.startsWith('Previous runtime '));
  assert.equal(await readFile(join(program, saved, 'personal.txt'), 'utf8'), 'keep me');
  assert.notEqual(spawnSync('sc.exe', ['query', 'TruongFlixServer']).status, 0);
  assert.deepEqual(await readFile(installed), initial);
  assert.deepEqual(mediaPermissions(), originalPermissions);
  assert.ok((await readFile(join(state, 'data', 'server.sqlite'))).length);
  assert.ok((await readFile(file)).length);
  console.log('Service start, restart, update, failure recovery and removal passed.');
}

try {
  await mkdir(dirname(file), { recursive: true });
  const caption = '1\n00:00:01,000 --> 00:00:30,000\nHello\n';
  const srt = join(root, 'embedded.srt');
  await writeFile(srt, caption);
  execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i',
    'color=c=blue:size=160x96:rate=4:duration=1,format=yuv420p10le', '-vf',
    'setparams=color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc,zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,subtitles=embedded.srt',
    '-pix_fmt', 'yuv420p', '-c:v', 'libx264', 'check.mp4'], { cwd: root, timeout: 30000 });
  const tags = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name,color_transfer', 'check.mp4'],
    { cwd: root, encoding: 'utf8', timeout: 10000 });
  assert.match(tags, /color_transfer=bt709/);
  assert.match(tags, /codec_name=h264/);
  await writeFile(file.replace(/\.mp4$/, '.en.srt'), caption);
  execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x96:rate=5',
    '-f', 'lavfi', '-i', 'sine=frequency=330', '-i', srt, '-t', '120', '-c:v', 'libx264',
    '-preset', 'ultrafast', '-c:a', 'aac', '-c:s', 'mov_text', '-movflags', '+faststart', file], { timeout: 30000 });
  const options = { ...settings, TF_DATA: join(root, 'private data') };
  await writeFile(config, JSON.stringify({ ...options, TF_TEST_OPTIONS: 'unexpected' }));
  const invalid = spawnSync(exe, ['--config', config], { env, encoding: 'utf8', timeout: 5000 });
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /Unknown server setting/);
  assert.ok(!invalid.stderr.includes(settings.TF_CODE));
  await writeFile(config, JSON.stringify({ ...options, TF_RESERVE_BYTES: '-1' }));
  const reserve = spawnSync(exe, ['--config', config], { env, encoding: 'utf8', timeout: 5000 });
  assert.equal(reserve.status, 1);
  assert.match(reserve.stderr, /TF_RESERVE_BYTES/);
  await writeFile(config, '\ufeff' + JSON.stringify(options));
  await foreground(0);
  // The disposable Windows build exports a real stopped SQLite library.
  // macOS imports it under a new absolute root, with native separators.
  if (process.env.TF_MIGRATION_OUT) {
    const out = process.env.TF_MIGRATION_OUT;
    await mkdir(out);
    await cp(media, join(out, 'media'), { recursive: true });
    await cp(options.TF_DATA, join(out, 'data'), { recursive: true });
    await writeFile(join(out, 'identity.json'), JSON.stringify({ serverId }));
  }
  await writeFile(config, JSON.stringify({ ...options, TF_RESERVE_BYTES: Number.MAX_SAFE_INTEGER }));
  await foreground(45);
  console.log('Packaged server sign-in, ranges, previews, captions, seeking and resume passed.');
  await serverBackup(options);
  if (process.env.TF_MIGRATION_IN) {
    const source = process.env.TF_MIGRATION_IN;
    const restored = join(root, 'restored');
    await cp(source, restored, { recursive: true });
    ({ serverId } = JSON.parse(await readFile(join(restored, 'identity.json'), 'utf8')));
    await writeFile(config, JSON.stringify({ ...options, TF_RESERVE_BYTES: Number.MAX_SAFE_INTEGER, TF_DATA: join(restored, 'data'), TF_MEDIA: join(restored, 'media') }));
    await rm(join(root, 'local'), { recursive: true, force: true });
    await foreground(45);
    console.log('Restored the Windows server ID, My List, progress and skip markers.');
  }
  if (process.platform === 'win32') {
    await windowsSetup();
    await windowsService();
  }
  if (process.platform === 'darwin') {
    await macSetup();
    if (process.env.TF_MAC_SERVICE_TEST === '1') await macService();
  }
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
}
