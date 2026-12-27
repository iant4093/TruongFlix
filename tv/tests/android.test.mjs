import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { JSDOM } from 'jsdom';
import { startServer } from '../../server/test-host.mjs';
import { savedServers, serverInfo } from '../vega/src/servers.ts';

const exec = promisify(execFile);
const serial = process.env.ANDROID_SERIAL;
const app = 'app.truongflix.tv';
const adb = async (...args) => (await exec('adb', ['-s', serial, ...args], { timeout: 30000 })).stdout;

// Exercise the packaged Vega chooser in the TV job, which also installs the
// root test dependencies. The WebView bridge is the only native boundary here.
async function vegaSetup(t, state = {}, legacy = '') {
  const html = await readFile(new URL('../vega/assets/index.html', import.meta.url), 'utf8');
  const sent = [];
  const pad = { connected: true, buttons: [], axes: [0, 0] };
  const { window } = new JSDOM(html, {
    runScripts: 'dangerously', pretendToBeVisual: true,
    url: 'https://setup.invalid/#' + encodeURIComponent(JSON.stringify(state)),
    beforeParse(w) {
      if (legacy) w.localStorage.setItem('server', legacy);
      w.ReactNativeWebView = { postMessage: data => sent.push(data) };
      w.navigator.getGamepads = () => [pad];
    },
  });
  t.after(() => window.close());
  await new Promise(resolve => window.addEventListener('load', resolve, { once: true }));
  const { document } = window;
  return { window, sent, pad, document };
}

test('Vega setup uses the default port only for bare hosts and never persists an unverified address', async t => {
  const { window, sent, document } = await vegaSetup(t);
  assert.deepEqual(sent, ['discover']);
  const submit = value => {
    document.querySelector('input').value = value;
    document.querySelector('button').click();
  };
  for (const [input, expected] of [
    ['Media.local', 'http://media.local:8732'], ['[fd00::2]', 'http://[fd00::2]:8732'],
    ['http://host/', 'http://host'], ['https://host', 'https://host'],
    ['host:9100', 'http://host:9100'], ['https://host:9443', 'https://host:9443'],
  ]) {
    submit(input);
    assert.equal(sent.pop(), expected);
  }
  for (const bad of ['https://user:secret@host', 'http://host/media', 'host:0', 'host:65536', 'host?token=abc', 'ftp://host'])
    submit(bad);
  assert.deepEqual(sent, ['discover']);
  assert.equal(window.localStorage.getItem('server'), null);
  const previous = await vegaSetup(t, {}, 'https://living-room:9123');
  assert.deepEqual(previous.sent, ['legacy:https://living-room:9123']);
});

test('Vega shows sender addresses as text and supports controller selection and confirmed removal', async t => {
  const saved = savedServers(JSON.stringify([
    {url: 'https://home:1234', name: 'Home'}, {url: 'http://user@hidden', name:'Ignore'},
  ]));
  assert.deepEqual(saved, [{url: 'https://home:1234', name:'Home'}]);
  const { window, document, sent, pad } = await vegaSetup(t, {saved, message:'back', attempt:saved[0].url});
  window.showNearby([{url: 'http://10.0.0.2:8732', name:'<b>Office</b>'}]);
  assert.equal(document.querySelector('#nearby b'), null);
  const move = code => document.dispatchEvent(new window.KeyboardEvent('keydown', { keyCode: code }));
  move(40); move(40); move(40);
  assert.equal(document.activeElement.closest('section').id, 'nearby');
  await delay(100);
  pad.buttons[0] = { pressed:true };
  await delay(100);
  pad.buttons[0].pressed = false;
  assert.equal(sent.pop(), 'http://10.0.0.2:8732');
  move(38); move(39);
  document.activeElement.click();
  assert.equal(document.activeElement.textContent, 'Forget?');
  assert.deepEqual(sent, ['discover']);
  document.activeElement.click();
  assert.equal(sent.pop(), 'forget:https://home:1234');
  assert.equal(document.querySelector('#saved').hidden, true);
  const offer = {type:'truongflix', version:1, id:'c'.repeat(32), port:8732, name:'Office'};
  for (const invalid of [{port:0}, {port:'8732'}, {id:'fake'}, {version:2}, {type:'other'}, {name:'Office\nHome'}])
    assert.equal(serverInfo(JSON.stringify({...offer,...invalid})), undefined);
});

// This observer runs only in the local fixture. Every button press and
// playback action comes through the APK's real activity and input dispatcher.
const observer = `<script>
const presses = [];
window.addEventListener('tf-tv-input', ({detail}) => {
  if (!detail.release) presses.push(detail.action);
});
setInterval(() => {
  const el = document.activeElement;
  const video = document.querySelector('video');
  const card = el.matches('button[data-item-key]') && el.closest('[data-nav-row]');
  const movie = card && card.querySelector('button[data-item-key][aria-label^="Colors"]');
  const sample = {
    poster: !!card,
    neighbor: movie && movie !== el ? (movie.getBoundingClientRect().x < el.getBoundingClientRect().x ? 'left' : 'right') : null,
    ready: document.documentElement.dataset.tvReady,
    presses: presses.slice(-8),
    digits: document.querySelector('[data-tv-digits] output')?.getAttribute('aria-label'),
    pairing: document.querySelector('dialog[open],[role=dialog]')?.innerText.match(/^[0-9]{6}$/m)?.[0],
    foreground: !document.hidden,
    focus: (el.getAttribute('aria-label') || el.innerText || '').trim().slice(0, 50),
    profile: !!document.querySelector('[data-tv-entry=profiles]'),
    library: !!document.querySelector('[data-tv-card]'),
    play: el.matches('.nf-btn-play'),
    menu: !!el.closest('[data-player-menu]'),
    details: !!el.closest('[role="dialog"],dialog[open]'),
    video: video && {time:video.currentTime, paused:video.paused,
      frames:video.getVideoPlaybackQuality().totalVideoFrames, error:video.error?.code}
  };
  navigator.sendBeacon('/observe', JSON.stringify(sample));
}, 200);
</script>`;

test('signed Android TV discovers, pairs, plays, seeks and reconnects after reinstalling', { timeout: 240_000 }, async t => {
  assert.match(serial ?? '', /^emulator-\d+$/);
  assert.equal((await adb('shell', 'getprop', 'ro.kernel.qemu')).trim(), '1');
  assert.ok(process.env.TV_PACKAGE);
  assert.equal((await adb('shell', 'pm', 'path', app).catch(() => '')).trim(), '', 'Use a fresh emulator');
  const dir = await mkdtemp(join(tmpdir(), 'tf-android-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const media = join(dir, 'media');
  const data = join(dir, 'data');
  await mkdir(media);
  await exec('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=480x270:rate=15',
    '-f', 'lavfi', '-i', 'sine=frequency=440', '-t', '130', '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-preset', 'ultrafast', '-g', '150', '-movflags', '+faststart', join(media, 'Colors.mp4')]);
  await exec('ffmpeg', ['-v', 'error', '-i', join(media, 'Colors.mp4'), '-c', 'copy', join(media, 'Moonrise.mkv')]);
  const server = await startServer({ intercept: true, media, data, code: '385274', port: 0 });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const db = new DatabaseSync(join(data, 'server.sqlite'));
  t.after(() => db.close());
  const { id } = db.prepare("SELECT id FROM files WHERE path='Colors.mp4'").get();
  db.prepare('INSERT INTO progress VALUES(?,?,?,?,?)').run(1, id, 43.5, 130, Date.now());
  const html = (await readFile(new URL('../../dist/remote.html', import.meta.url), 'utf8'))
    .replace('<html ', '<html data-standalone="true" ').replace('<head>', '<head>' + observer);
  const calls = [];
  let sample = {}, legacy = false, unsupported = false;
  const [handle] = server.listeners('request');
  server.removeListener('request', handle);
  server.on('request', (req,res) => {
    if (req.url === '/api/server/info') {
      assert.equal(req.headers['x-tf-token'], undefined);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ type: 'truongflix', version: 1, id: 'a'.repeat(32), name: 'Living room', port: server.address().port }));
      return;
    }
    if (req.url === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      if (legacy) return res.end('<!DOCTYPE html><script>delete HTMLScriptElement.prototype.noModule;</script>');
      return res.end(html);
    }
    if (req.url === '/observe') {
      let value = '';
      req.on('data', bytes => { value += bytes; });
      req.on('end', () => { sample = JSON.parse(value); res.writeHead(204); res.end(); });
      return;
    }
    if (req.url.startsWith('/api/')) res.on('finish', () => calls.push([req.url.split('?')[0], res.statusCode]));
    if (unsupported && req.url === '/api/pair/start') {
      res.writeHead(404);
      return res.end();
    }
    handle(req, res);
  });
  const key = async (...codes) => {
    await adb('shell', 'input', 'keyevent', ...codes.map(String));
    await delay(450);
  };
  async function until(label, check, ms = 16000) {
    for (let i=0; i<ms/200; i++) {
      if (await check()) return;
      await delay(200);
    }
    assert.fail(JSON.stringify({ label, sample, calls }));
  }
  async function launch() {
    assert.match(await adb('install', '--no-incremental', '-r', process.env.TV_PACKAGE), /Success/);
    await adb('shell', 'am', 'start', '-W', '-n', app + '/.TV');
  }
  // Reply from inside the emulator. Its LAN interface is private and its
  // advertised URL is deliberately wrong: only the packet sender is valid.
  const offer = { type: 'truongflix', version: 1, id: 'b'.repeat(32), name: 'Nearby TV',
    port: 9112, url: 'http://wrong.example:4444' };
  const query = adb('shell', "printf '%s' '" + JSON.stringify(offer) + "' | toybox nc -4 -u -l -p 8733 -w 18 -q 1");
  await launch();
  assert.equal(await query, 'TruongFlix/1 discover');
  const [, sender] = await native(/Nearby TV\s+·\s+(10\.0\.2\.\d+):9112/);
  await key(20, 20, 20, 96); // Controller A selects the nearby row.
  await native(/Retry\nChange address/);
  await key(20, 23);
  await adb('shell', 'input', 'text', sender);
  await key(66);
  assert.equal((await native(/(http:\/\/10\.0\.2\.\d+:8732)\nRetry/))[1], 'http://' + sender + ':8732');
  await key(20, 23);
  await adb('shell', 'input', 'text', '10.0.2.2:' + server.address().port);
  await key(66);
  await until('TV keypad', () => sample.ready && sample.focus === '1');
  // The WebView can paint the keypad before the native spinner is gone.
  // The activity activates its media session when it starts accepting keys.
  const deadline = Date.now() + 16000;
  while (!/package=app\.truongflix\.tv\s+(?:[^\n]+\n\s+){0,4}active=true/.test(
    await adb('shell', 'dumpsys', 'media_session'))) {
    assert.ok(Date.now() < deadline, 'TV did not activate its remote input session');
    await delay(200);
  }
  // 385274 on the on-screen number grid, with only D-pad and Select.
  const keypad = [
    [22, 22], [20, 20, 21], [19], [19], [20, 20, 21], [19],
  ];
  for (const [index, directions] of keypad.entries()) {
    await key(...directions);
    await until('keypad focus ' + (index + 1), () => sample.foreground && sample.focus === '385274'[index]);
    await key(23);
    await until('digit ' + (index + 1), () => sample.digits === (index + 1) + ' of 6 digits');
  }
  await until('Continue', () => sample.focus === 'Continue');
  await key(23);
  await until('profile', () => sample.profile && sample.focus.includes('Home'));
  await key(96); // Controller A
  await until('library', () => sample.library && sample.foreground);
  // Recently Added can list either file first. Read the visible row after
  // each real D-pad press, including when the initial library load is slow.
  const focusedMovie = () => sample.poster && sample.focus.startsWith('Colors');
  for (let i = 0; i < 5 && !focusedMovie(); i++) {
    const { focus, neighbor } = sample;
    await key(neighbor === 'left' ? 21 : neighbor === 'right' ? 22 : 20);
    await until('poster navigation', () => sample.focus !== focus || focusedMovie());
  }
  await until('focused poster', focusedMovie);
  await key(96);
  await until('Resume', () => sample.play);
  await key(23);
  await until('decoded video', () => sample.video?.time > 45 && sample.video.frames > 12 && !sample.video.paused);
  assert.ok(sample.video.time < 70);
  await key(108); // Controller Start
  await until('pause', () => sample.video?.paused);
  const paused = sample.video.time;
  await key(105); // Controller right trigger
  await until('seek', () => sample.video?.paused && Math.abs(sample.video.time - paused - 10) < 1);
  // Reach the settings side of the player from Play without a pointer.
  await key(20);
  await until('play button', () => sample.focus === 'Play');
  await key(22, 22, 22);
  await until('mute button', () => sample.focus === 'Mute');
  await key(22);
  await until('audio menu button', () => sample.focus === 'Audio & Subtitles');
  await key(96);
  await until('audio and subtitle choices', () => sample.menu);
  await key(4);
  await until('back to menu button', () => !sample.menu && sample.focus === 'Audio & Subtitles' && sample.video?.paused);
  await key(97); // Controller B
  await until('title after playback', () => sample.details && sample.play && !sample.video && calls.some(([path]) => path === '/api/stop'));
  await key(4); // Remote Back returns from the title to the exact poster.
  await until('focus returns to the movie', () => sample.library && !sample.details && sample.focus.startsWith('Colors'));
  const saved = db.prepare('SELECT seconds FROM progress WHERE profile=1 AND id=?').get(id);
  assert.ok(Math.abs(saved.seconds - paused - 10) < 1, JSON.stringify(saved));
  await key(82);
  await native(/Saved servers\nLiving room\s+·\s+10\.0\.2\.2:\d+\nForget/);
  await key(20, 23); // Change address without replacing the last successful host.
  await adb('shell', 'input', 'text', sender + ':9112');
  await key(66);
  await native(/Retry\nChange address/);
  sample = {};
  await launch();
  await until('remembered address and access', () => sample.ready && (sample.profile || sample.library));
  assert.equal(calls.filter(([path]) => path === '/api/login').length, 1);

  // Forget only this origin. Connecting again must not reuse its old token.
  await key(82);
  await native(/Saved servers\nLiving room/);
  await key(20, 20, 20, 22, 23);
  await native(/Forget server\?/);
  await key(22, 23);
  await native(/computer\.local or 192\.168\.1\.20/);
  sample = {};
  await adb('shell', 'input', 'text', 'http://10.0.2.2:' + server.address().port + '/');
  await key(66);
  await until('forgotten server needs a new sign-in', () => sample.ready && sample.focus === '1' && !sample.profile);

  // The owner uses only the displayed digits. The polling secret is private to the TV.
  const phone = async (path, payload, token, status = 200) => {
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/' + path, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { 'X-TF-Token': token } : {}) },
      body: JSON.stringify(payload),
    });
    assert.equal(response.status, status, path);
    return response.json();
  };
  const { token } = await phone('login', { code: '385274' });
  const approve = async code => {
    const payload = { profile: 1, code };
    assert.ok((await phone('pair/inspect', payload, token)).device);
    assert.equal((await phone('pair/approve', payload, token)).ok, true);
  };
  for (let i = 0; i < 6 && sample.focus !== 'Sign in with your phone'; i++) await key(20);
  await until('phone option below keypad', () => sample.focus === 'Sign in with your phone');
  await key(96);
  await until('web pairing code', () => sample.pairing);
  await approve(sample.pairing);
  await until('web pairing approved', () => sample.profile);

  // The native player is also selectable on TVs with a recent WebView.
  // A rewind before the first HLS segment must open a new playlist, still paused.
  const mkv = db.prepare("SELECT id FROM files WHERE path='Moonrise.mkv'").get().id;
  db.prepare('INSERT INTO progress VALUES(?,?,?,?,?)').run(1, mkv, 43.5, 130, Date.now());
  async function native(pattern) {
    const deadline = Date.now() + 20000;
    let text = '';
    do {
      const xml = await adb('shell', 'uiautomator dump --compressed /data/local/tmp/tf-ui.xml >/dev/null && ' +
        'cat /data/local/tmp/tf-ui.xml && rm /data/local/tmp/tf-ui.xml').catch(() => '');
      text = [...xml.matchAll(/ text="([^"]+)"/g)].map(match => match[1]).join('\n');
      const match = text.match(pattern);
      if (match) return match;
      await delay(200);
    } while (Date.now() < deadline);
    assert.fail('Expected ' + pattern + ' on TV, saw ' + text);
  }
  await key(82);
  await native(/Compatibility player/);
  await key(20, 20, 23);
  await native(/Six-digit access code/);
  const registrations = () => db.prepare("SELECT COUNT(*) n FROM state WHERE area='devices'").get().n;
  const previousDevices = registrations();
  await key(10, 15, 12, 9, 14, 11, 66);
  await native(/Who.s watching/);
  assert.equal(registrations(), previousDevices + 1);
  await key(23);
  const [, first] = await native(/Library\n(Colors|Moonrise)/);
  if (first === 'Colors') await key(22);
  await key(23);
  await native(/Resume\s+Moonrise/);
  const plays = () => calls.filter(([path, status]) => path === '/api/play' && status === 200).length;
  const count = plays();
  await key(23);
  await until('native HLS', () => plays() === count + 1);
  const clock = async () => {
    const [, min, sec] = await native(/▶\s+Moonrise\s+(\d+):(\d+) \//);
    return Number(min) * 60 + Number(sec);
  };
  // Sample the moving pattern, excluding the status overlay. Wait for a
  // decoded frame instead of assuming an emulator's decoder startup time.
  async function picture() {
    const still = join(dir, 'frame.png');
    const png = await exec('adb', ['-s', serial, 'exec-out', 'screencap', '-p'],
      { encoding: 'buffer', timeout: 15000, maxBuffer: 8 << 20 });
    await writeFile(still, png.stdout);
    const { stdout: pixels } = await exec('ffmpeg', ['-v', 'error', '-i', still, '-vf',
      'crop=iw/2:ih/2,scale=12:6', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-'], { encoding: 'buffer' });
    return pixels.filter(v => v > 150).length > 36;
  }
  await until('native decoded video', picture, 6000);
  await key(108);
  const before = await clock();
  await key(104);
  await until('new HLS playlist', () => plays() === count + 2);
  const after = await clock();
  assert.ok(Math.abs(before - after - 10) <= 1, JSON.stringify({ before, after }));
  await until('paused frame after native HLS seek', picture, 4000);
  // A forward seek inside a playlist can land at a nearby keyframe too.
  await key(105);
  await until('forward HLS playlist', () => plays() === count + 3);
  const returned = await clock();
  assert.ok(Math.abs(returned - before) <= 1, JSON.stringify({ before, returned }));
  await until('paused frame after seeking forward', picture, 4000);
  await key(97);
  await until('saved native seek', () => Math.abs(db.prepare('SELECT seconds FROM progress WHERE profile=1 AND id=?').get(mkv).seconds - returned) < 1.1);

  // A WebView without module support must open the native player automatically,
  // without a 25-second timeout or a misleading network error.
  legacy = true;
  await adb('shell', 'am', 'force-stop', app);
  await adb('shell', 'am', 'start', '-W', '-n', app + '/.TV');
  await native(/Six-digit access code/);

  // Legacy WebViews can still link without browser support or typing a password.
  const pairingCode = async () => {
    await key(20, 20, 96);
    return (await native(/\n([0-9]{6})\nOn your signed-in phone/))[1];
  };
  const cancelled = await pairingCode();
  await key(97);
  await native(/Six-digit access code/);
  await until('controller Back cancels pairing', () => calls.some(([path, status]) => path === '/api/pair/cancel' && status === 200));
  await phone('pair/inspect', { profile: 1, code: cancelled }, token, 410);
  unsupported = true;
  await key(20, 20, 23);
  await native(/New code\nUse access code/);
  await key(20, 23);
  await native(/Six-digit access code/);
  unsupported = false;
  await approve(await pairingCode());
  await native(/Who.s watching/);
  assert.equal(registrations(), previousDevices + 1, 'force-stop and pairing replace the previous TV registration');
  await key(97);
  await native(/Six-digit access code/);
  await until('profile Back signs this player out', () => registrations() === previousDevices);
  await key(10, 15, 12, 9, 14, 11, 66);
  await native(/Who.s watching/);
  assert.equal(registrations(), previousDevices + 1);
  await key(96);
  await native(/Library\n(Colors|Moonrise)/);
});
