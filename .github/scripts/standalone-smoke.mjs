// Run against an extracted release, without the server's test-fixture features.
import assert from 'node:assert/strict';
import { spawn, execFileSync, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile, copyFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { createServer } from 'node:net';

const exe = resolve(process.env.TF_SERVER_EXE);
const build = execFileSync(exe, ['--version'], { encoding: 'utf8', timeout: 10000 }).trim();
assert.match(build, /^TruongFlix Server \d+\.\d+\.\d+$/);
if (process.env.TF_SERVER_VERSION) assert.equal(build, 'TruongFlix Server ' + process.env.TF_SERVER_VERSION);
const root = await mkdtemp(join(tmpdir(), 'TruongFlix Server '));
const media = join(root, "Léa's films [1080p]");
const file = join(media, "Léa's Journey (2026).mp4");
const config = join(root, 'server settings.json');
const env = { ...process.env, TF_CODE: '999999', TF_MEDIA: join(root, 'not the library') };
delete env.TF_DIST;
const settings = {
  TF_HOST: '127.0.0.1', TF_PORT: 0, TF_CODE: '001234', TF_MEDIA: media, TF_NAME: 'Theatre',
  TF_DISCOVERY: false, TF_DETECT_INTROS: false, TF_PROFILES: [{ name: 'Owner', pin: '0123' }],
};
let child;
let serverId;

async function exercise(port, resume = 0) {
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
  if (resume) return;
  const target = { ...access, id: play.id, type: 'movie', formats: ['mp4:h264:aac'] };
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
  const profile = join(root, 'local');
  if (launcher) {
    await mkdir(join(profile, 'TruongFlix Server'), { recursive: true });
    await copyFile(config, join(profile, 'TruongFlix Server', 'settings.json'));
  }
  child = spawn(launcher ? process.env.ComSpec : exe, launcher ? ['/d', '/c', '.\\Start.cmd'] : ['--config', config], {
    cwd: launcher ? resolve(dirname(exe), '..') : root, env: launcher ? { ...env, LOCALAPPDATA: profile } : env,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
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
      await exercise(Number(match[1]), resume);
      return;
    }
    throw new Error('Packaged server failed to start');
  } finally {
    clearTimeout(timer);
    stop();
    await exit;
  }
}

async function windowsService() {
  assert.equal(process.env.GITHUB_ACTIONS, 'true', 'Service installation test requires a disposable Windows runner.');
  const script = resolve(dirname(exe), '..', 'Server.ps1');
  const state = join(process.env.ProgramData, 'TruongFlix Server');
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
  } finally {
    invoke('Remove');
  }
  assert.notEqual(spawnSync('sc.exe', ['query', 'TruongFlixServer']).status, 0);
  assert.deepEqual(await readFile(installed), initial);
  assert.deepEqual(mediaPermissions(), originalPermissions);
  assert.ok((await readFile(join(state, 'data', 'server.sqlite'))).length);
  assert.ok((await readFile(file)).length);
  console.log('Service start, restart, update, failure recovery and removal passed.');
}

try {
  await mkdir(media);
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
  await writeFile(config, '\ufeff' + JSON.stringify(options));
  await foreground(0);
  await foreground(45);
  console.log('Packaged server sign-in, ranges, previews, captions, seeking and resume passed.');
  if (process.platform === 'win32') await windowsService();
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
}
