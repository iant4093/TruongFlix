import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import { startServer } from '../../server/server.mjs';

// Run the exact channel ZIP through the SceneGraph simulator. Relative URLs
// keep the player, the server and the worker on one isolated test origin.
const harness = `<!doctype html><body>
<video id="player"></video><canvas id="display" width="1280" height="720"></canvas><div id="stats"></div>
<script src="/brs.api.js"></script><script>
(async () => {
  const extensions = new Map([[brs.SupportedExtension.SceneGraph, './brs-sg.js']]);
  await brs.initialize({displayMode:'720p', extensions}, {debugToConsole:true});
  brs.subscribe('tests', (event, data) => {
    if (event === 'started') window.started = true;
    if (['error','exception','closed'].includes(event)) console.error(event, JSON.stringify(data));
  });
  brs.execute('TruongFlix.zip', await (await fetch('/app.zip')).arrayBuffer());
  brs.redraw(false,1280,720);
})();
</script>`;


// Simulate a catalog provider and another room participant, while the channel uses
// the production menu handlers and plays an actual video from the test server.
async function featureFixture(page, origin, id) {
  const { tvMenu } = await import('../../src/lib/tv/index.ts');
  const menuRequests = [];
  const actions = [];
  const testDetail = {
    kind: 'movie',
    id: 55,
    title: 'Odyssey',
    year: 2025,
    overview: 'On the edge of an unexplored world, a scientist discovers a startling secret.',
    genres: ['Science Fiction', 'Family'],
    cast: [{ id: 1, name: 'Pilot' }],
    voteAverage: 8.8,
    imdbId: 'tt1234567',
    certification: 'PG',
    runtime: 130,
  };
  const tvApi = {
    profile: 2,
    adult: true,
    get: async (path, params = {}) =>
      ({
        '/catalog': { items: [testDetail, { ...testDetail, title: 'Another world', id: 56 }], pages: 1 },
        '/catalog/discover': [{ title: 'Trending now', items: [testDetail] }],
        '/catalog/title': { detail: testDetail },
        '/catalog/saved': [],
        '/catalog/ratings': [],
        '/catalog/following': { rules: [], requests: [], can: [] },
        '/library': { all: [] },
        '/music/lyrics': { text: '[00:00.0]A long day\n[00:04.0]Meet me on the hill\n[00:09.0]One more while' },
        '/music/library': {
          tracks: [{ id: 12, title: 'One', artist: 'Piano', album: 'Wave', genre: 'Modern', plays: 4, codec: 'mp3' }],
          albums: [],
          playlists: [],
        },
      })[path],
    post: async (path, params) => {
      actions.push([path, params]);
      return {};
    },
    fail: (msg) => {
      throw Error(msg);
    },
  };
  await page.route(origin + '/api/tv', async (route) => {
    const { intent, profile, key } = route.request().postDataJSON();
    assert.equal(profile, 2);
    assert.ok(key && route.request().headers()['x-tf-token']);
    const result = await tvMenu(tvApi, intent);
    menuRequests.push(intent);
    await route.fulfill({ json: result });
  });

  const roomCalls = [];
  const room = {
    code: 'GROUND',
    membership: 12,
    title: { type: 'episode', id },
    label: 'Orbit',
    rate: 1,
    position: 43.5,
    playing: true,
    held: false,
    waitForAll: true,
    events: [],
    seq: 1,
    members: [
      { id: 'a', name: 'Guest', host: true },
      { id: 'b', name: 'Home', you: true, host: false },
    ],
  };
  let at = Date.now();
  await page.route(origin + '/api/together/**', async (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname.substring(14);
    const body = req.postDataJSON();
    roomCalls.push([path, body?.action, body?.position]);
    assert.ok(req.headers()['x-tf-token']);
    if (path === 'rooms') return route.fulfill({ json: [room] });
    if (path === 'join' || path === 'create') {
      assert.equal(body.profile, 2);
      assert.ok(body.key);
      if (path === 'join') assert.equal(body.code, room.code);
      else {
        room.members = [{ id: 'b', you: true, host: true, name: 'Home' }];
        room.position = body.position;
        room.playing = body.playing;
      }
    } else {
      assert.equal(body.code, room.code);
      assert.equal(body.membership, 12);
      if (room.playing && !room.held) room.position += (Date.now() - at) / 1000;
      if (path === 'report') {
        if (body.action === 'play' || body.action === 'pause') room.playing = body.action === 'play';
        if (body.position != null) room.position = body.position;
      }
    }
    at = Date.now();
    await route.fulfill({ json: path === 'leave' ? { ok: true } : room });
  });
  return { actions, menuRequests, room, roomCalls };
}
for (const extended of [false,true,'menus']) test(extended==='menus'
  ? 'Roku searches the catalog, rates a title, follows lyrics and synchronizes a Watch Together room'
  : extended
  ? 'Roku filters and shuffles titles, autoplays, restores the device session and signs out'
  : 'Roku remote signs in, filters shows, resumes an episode and saves before releasing playback',
{ timeout: 200_000 }, async t => {
  const tmp = await mkdtemp(join(tmpdir(), 'tf-roku-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const zip = process.env.ROKU_PACKAGE ? resolve(process.env.ROKU_PACKAGE) : join(tmp, 'channel.zip');
  if (!process.env.ROKU_PACKAGE)
    execFileSync('zip', ['-q', '-r', zip, 'manifest', 'components', 'source', 'images'], { cwd: '../roku' });
  const media = join(tmp, 'media');
  const data = join(tmp, 'data');
  await mkdir(media);
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=12',
    '-t', '90', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast', '-g', '120',
    '-movflags', '+faststart', join(media, 'Orbit S01E01.mp4')], { timeout: 20000 });
  await copyFile(join(media, 'Orbit S01E01.mp4'), join(media, 'Aurora.mp4'));
  if (extended) await copyFile(join(media,'Orbit S01E01.mp4'),join(media,'Orbit S01E02.mp4'));
  const profiles = [{ name: 'Guest' }, { name: 'Home', pin: '7531' }];
  const code = '385274';
  const server = await startServer({ code, profiles, port: 0, media, data });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const db = new DatabaseSync(join(data, 'server.sqlite'));
  t.after(() => db.close());
  const { id } = db.prepare("SELECT id FROM files WHERE path='Orbit S01E01.mp4'").get();
  db.prepare('INSERT INTO progress VALUES(?,?,?,?,?)').run(2, id, 43.5, 90, Date.now());
  const prefs = {
    revision: '1', settings: { hidden: [], order: [], pins: [] }, people: [], art: {},
    lists: [{ id: 1, name: 'Movie night', members: [], rule: { filter: {kind:'movie'}, sort: 'Title', desc: false } }],
  };
  db.prepare('INSERT INTO preferences VALUES(?,?)').run(2, JSON.stringify(prefs));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const files = new Map([
    ['/', ['text/html', Buffer.from(harness)]],
    ['/app.zip', ['application/zip', await readFile(zip)]],
    ['/brs.api.js', ['text/javascript', await readFile('node_modules/brs-engine/lib/brs.api.js')]],
    ['/brs.worker.js', ['text/javascript', await readFile('node_modules/brs-engine/lib/brs.worker.js')]],
    ['/brs-sg.js', ['text/javascript', await readFile('node_modules/brs-scenegraph/lib/brs-sg.js')]],
    ['/assets/common.zip', ['application/zip', await readFile('node_modules/brs-scenegraph/assets/common.zip')]],
  ]);
  const calls = [];
  const [handle] = server.listeners('request');
  server.removeListener('request', handle);
  server.on('request', (req, res) => {
    const url = new URL(req.url, origin);
    res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    const asset = files.get(url.pathname);
    if (asset) {
      res.setHeader('Content-Type', asset[0]);
      return res.end(asset[1]);
    }
    if (url.pathname.startsWith('/api/')) {
      res.on('finish', () => calls.push({ path: url.pathname, item: url.searchParams.get('item'), status: res.statusCode }));
    }
    handle(req, res);
  });

  const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--autoplay-policy=no-user-gesture-required'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', msg => {
    if (msg.type() === 'error' && !msg.text().startsWith('Failed to load resource')) errors.push(msg.text());
  });
  // Standalone handles real video and profile requests. Advertise the desktop
  // server's optional music API here to exercise SceneGraph's Audio node too.
  const song = join(tmp, 'song.mp3');
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=13',
    '-c:a', 'libmp3lame', song], { timeout: 10000 });
  files.set('/stream/test/file/song.mp3', ['audio/mpeg', await readFile(song)]);
  await page.route(origin + '/api/profiles', async route => {
    const response = await route.fetch();
    const profiles = await response.json();
    await route.fulfill({ response, json: profiles.map(profile => ({ ...profile, musicAvailable: true, catalogConfigured:extended==='menus' })) });
  });
  const features=extended==='menus'?await featureFixture(page,origin,id):null;
  const music = [];
  await page.route(origin + '/api/music/**', async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const body = request.postDataJSON();
    music.push([path, body, !!request.headers()['x-tf-token']]);
    if (path === '/api/music/library') return route.fulfill({ json: {
      tracks: [{ id: 12, title: 'One', artist: 'Piano', album: 'Wave', favourite: false, duration: 13, codec: 'mp3' }],
      albums: [{ title: 'Wave', artist: 'Piano', trackIds: [12] }], artists: [], playlists: [],
    } });
    if (path === '/api/music/stream') return route.fulfill({ json: { url: '/stream/test/file', transcoded: false } });
    return route.fulfill({ json: { ok: true } });
  });
  // A desktop host may also offer OpenSubtitles. Keep provider traffic local.
  const starts = [];
  const subtitleRequests = [];
  if (!extended) {
    await page.route(origin + '/api/play', async route => {
      const response = await route.fetch();
      const stream = await response.json();
      starts.push(route.request().postDataJSON());
      if (starts.length === 1) {
        stream.subtitleLanguage = 'en';
        stream.subtitleLanguages = [{name:'English',code:'en'}, {name:'German',code:'de'}];
      }
      return route.fulfill({ response, json:stream });
    });
    await page.route(origin + '/api/play/subtitles**', async route => {
      subtitleRequests.push(route.request().postDataJSON());
      return route.fulfill({ json: { results:[{fileId:11,release:'Orbit',hashMatch:true}], subtitleId:44 } });
    });
  }
  let checks = 0;
  await page.route('https://github.com/iant4093/TruongFlix/releases/latest/download/tv-latest.json', route => {
    checks++;
    assert.equal(route.request().headers()['x-tf-token'], undefined);
    return route.fulfill({
      json: { version: '3.0.99999' },
      headers: { 'Access-Control-Allow-Origin': '*', 'Cross-Origin-Resource-Policy': 'cross-origin' },
    });
  });
  await page.goto(origin);
  page.setDefaultTimeout(10000);
  await page.waitForFunction(() => window.started, undefined, { timeout: 25000 });
  await delay(1100);

  async function press(...keys) {
    for (const key of keys) {
      await page.evaluate(k => brs.sendKeyPress(k, 70), key);
      await delay(key.startsWith('lit_') ? 205 : 275);
    }
  }
  async function type(value) {
    await press('select', 'up', ...[...value].map(c => 'lit_' + c), 'down', 'down', 'down', 'down', 'select');
    await delay(500);
  }
  async function response(path, status = 200) {
    for (let i = 0; i < 80 && !calls.some(call => call.path === path); i++) await delay(100);
    const found = calls.find(call => call.path === path);
    assert.equal(found?.status, status, JSON.stringify({ path, calls, errors }));
    await delay(450);
    return found;
  }

  await type(origin.slice(7));
  await type(code);
  await response('/api/profiles');
  await press('down');
  await type('0000');
  await response('/api/unlock', 403);
  assert.equal(calls.some(c => c.path === '/api/library'), false);
  await type(profiles[1].pin);
  await response('/api/library');
  if (extended==='menus') {
    const {actions,menuRequests,room,roomCalls}=features;
    // The real focus path goes through the tabs, grid, title, rating and back.
    const select = async (...keys) => { await press(...keys, 'select'); await delay(520); };
    await select('up', ...Array(8).fill('right'));
    await select();
    await select('down');
    await select();
    await select('down','down');
    await select();
    assert.deepEqual(actions[0],['/catalog/ratings',{id:55,kind:'movie',value:'love'}]);
    await press('back','back','back','back');
    await delay(500);
    await select('up', ...Array(7).fill('right'));
    await select();
    await select();
    await press('up');
    await delay(700);
    assert.ok(menuRequests.some(v=>v.view==='music.lyrics'&&v.id===12),JSON.stringify({music,menuRequests,errors}));
    await press('down','up','back','down','down','select');
    await press('back','back','info');
    await delay(500);
    assert.ok(music.some(([path,body])=>path==='/api/music/favourite'&&body.id===12&&body.value===true));
    await press('back','back','back','back');
    await delay(550);
    await select('info','down','down','down','down');
    await select('down','down');
    await response('/api/play');
    const video=page.locator('video');
    await page.waitForFunction(()=>{const v=document.querySelector('video');return v.currentTime>44&&!v.paused&&v.videoWidth>0;});
    await delay(1400);
    await press('select');await delay(700);
    await press('right');await delay(700);
    await press('select');await delay(700);
    room.held=true;
    await page.waitForFunction(()=>document.querySelector('video').paused);
    room.held=false;
    await page.waitForFunction(()=>!document.querySelector('video').paused);
    await delay(600);
    await press('down');
    assert.equal(await video.evaluate(el=>el.paused),false);
    await press('back','back');
    await response('/api/stop');
    assert.ok(roomCalls.some(v=>v[0]==='leave'));
    assert.ok(roomCalls.some(v=>v[1]==='pause'));
    assert.ok(roomCalls.some(v=>v[1]==='seek' && v[2]>52));
    assert.ok(roomCalls.some(v=>v[1]==='play'));
    assert.deepEqual(errors, []);
    return;
  }
  if (extended) {
    async function browse(...keys) {
      calls.length = 0;
      await press(...keys);
      await response('/api/shelves/browse');
    }
    await browse('info','select');
    await browse('down','down','select','down','select');
    await press('up','up','select');
    await browse('info','down','select');
    await browse('down','down','select','down','select');
    await press('back');
    await delay(550);
    await press('up','right','right','select');
    await delay(500);
    await press('select');
    assert.match((await response('/api/title')).item,/^tv-/);
    // Resume the current episode from the season and episode pages.
    await press('down','down','select','select','select');
    await delay(400);
    await press('select');
    await response('/api/play');
    await page.waitForFunction(()=>{
      const v=document.querySelector('video');
      return v.currentTime>44 && !v.paused && v.videoWidth>0;
    });
    calls.length = 0;
    await page.locator('video').evaluate(v=>{v.currentTime=85;});
    await response('/api/stop');
    await response('/api/play');
    assert.deepEqual(calls.filter(c=>['/api/progress','/api/stop','/api/play'].includes(c.path)).slice(-3).map(c=>c.path),
      ['/api/progress','/api/stop','/api/play']);
    assert.equal(db.prepare('SELECT seconds FROM progress WHERE profile=2 AND id=?').get(id).seconds, 90);
    await page.waitForFunction(()=>{
      const v=document.querySelector('video');
      return v.currentTime<10 && !v.paused && v.videoWidth>0;
    });
    await press('back');
    await delay(1500);
    const stored = await page.evaluate(()=>Object.entries(localStorage).filter(([k])=>k.includes('.TruongFlix.')));
    const credential = stored.find(([k])=>k.endsWith('.TruongFlix.session'))?.[1];
    assert.ok(credential);
    assert.ok(stored.every(([,v])=>v!==code && v!==profiles[1].pin));
    calls.length=0;
    await page.reload();
    await page.waitForFunction(()=>window.started,undefined,{timeout:25000});
    await response('/api/profiles');
    assert.equal(calls.some(c=>c.path==='/api/login'||c.path==='/api/library'),false);
    await delay(900);
    await press('down','down','select');
    await response('/api/logout');
    assert.equal((await fetch(origin+'/api/profiles',{headers:{'X-TF-Token':credential}})).status,401);
    assert.equal(await page.evaluate(()=>Object.keys(localStorage).some(k=>k.endsWith('.TruongFlix.session'))),false);
    assert.deepEqual(errors, []);
    return;
  }
  await press('up', 'right', 'right', 'select');
  await delay(450);
  await press('select');
  assert.match((await response('/api/title')).item, /^tv-/);
  await press('select');
  await response('/api/play');
  await page.waitForFunction(() => {
    const video = document.querySelector('video');
    return video.currentTime > 46 && !video.paused && video.videoWidth > 0;
  }, undefined, { timeout: 16000 });
  const video = page.locator('video');
  await press('select');
  await page.waitForFunction(() => document.querySelector('video').paused);
  const time = await video.evaluate(el => el.currentTime);
  await press('right');
  await page.waitForFunction(start => {
    const el = document.querySelector('video');
    return el.paused && Math.abs(el.currentTime - start - 10) < 2;
  }, time, { timeout: 8000 });
  await response('/api/play/preview');
  await delay(600);
  assert.equal(await video.evaluate(el => el.paused), true);
  await press('select');
  await page.waitForFunction(() => !document.querySelector('video').paused);
  await press('down');
  await page.waitForFunction(() => document.querySelector('video').paused);
  await press('back');
  await page.waitForFunction(() => !document.querySelector('video').paused);

  // Switch a paused episode to compatible playback, then rewind beyond
  // the first HLS segment. Both replacement playlists must stay paused.
  await press('select');
  await page.waitForFunction(() => document.querySelector('video').paused);
  const position = await video.evaluate(el => el.currentTime);
  calls.length = 0;
  await press('down', 'down', 'down', 'select', 'select');
  await delay(650);
  await press('select');
  await response('/api/play');
  assert.equal(subtitleRequests[0].language, 'en');
  assert.equal(subtitleRequests[1].fileId, 11);
  assert.equal(starts[1].subtitleId, 44);
  assert.ok(starts[0].formats.includes('mp4:h264:aac'));
  assert.ok(Math.abs(starts[1].start - position) < 2);
  await page.waitForFunction(t => {
    const el = document.querySelector('video');
    return el.videoWidth > 0 && el.paused && Math.abs(el.currentTime - t) < 2;
  },position, {timeout:10000});
  const before = await video.evaluate(el => el.currentTime);
  const restart = async () => {
    await response('/api/play');
    await page.waitForFunction(() => {
      const el = document.querySelector('video');
      return el.currentSrc.startsWith('blob:') && el.videoWidth > 0 && el.paused && el.currentTime < 2;
    }, undefined, { timeout: 14000 });
    // Loading a new playlist also briefly sets paused before autoplay.
    await delay(1800);
    assert.equal(await video.evaluate(el => el.paused && el.currentTime < 2), true);
  };
  calls.length = 0;
  await press('down');
  await delay(350);
  await press('down', 'down', 'select');
  await restart();
  calls.length = 0;
  await press('left');
  await restart();
  calls.length = 0;
  await press('back');
  await response('/api/stop');
  assert.deepEqual(calls.filter(c => ['/api/progress', '/api/stop'].includes(c.path)).slice(-2)
    .map(c => [c.path, c.status]), [['/api/progress', 200], ['/api/stop', 200]]);
  const saved = db.prepare('SELECT seconds FROM progress WHERE profile=2 AND id=?').get(id);
  assert.ok(Math.abs(saved.seconds - (before - 10)) < 2, JSON.stringify(saved));
  await delay(750);
  calls.length = 0;
  await press('up', 'right', 'right', 'select');
  await response('/api/shelves/collections');
  await press('select');
  await delay(500);
  await press('select');
  assert.match((await response('/api/title')).item, /^movie-/);
  await press('back');
  await delay(500);
  calls.length = 0;
  await press('up', 'right');
  await type('orbit');
  await press('select');
  assert.match((await response('/api/title')).item, /^tv-/);
  await press('back');
  await delay(450);
  await press('up', 'right', 'right', 'select');
  async function musicCall(path, ms = 6000) {
    for (let i = 0; i < ms / 100 && !music.some(entry => entry[0] === path); i++) await delay(100);
    const event = music.find(entry => entry[0] === path);
    assert.ok(event, JSON.stringify({ path, requested: music.map(entry => entry[0]), errors }));
    assert.ok(event[2], 'missing session header');
    await delay(420);
    return event[1];
  }
  await musicCall('/api/music/library');
  await press('down', 'down', 'select', 'select', 'select');
  const track = await musicCall('/api/music/stream');
  assert.equal(track.id, 12);
  assert.equal(track.profile, 2);
  await press('info');
  assert.equal((await musicCall('/api/music/favourite')).value, true);
  assert.equal((await musicCall('/api/music/played', 12000)).id, 12);
  await press('back');
  const report = await musicCall('/api/music/listened');
  assert.ok(report.seconds >= 6 && report.seconds < 13);
  await press('back', 'back', 'back');
  assert.equal(checks, 1);
  assert.equal(await page.evaluate(() =>
    Object.entries(localStorage).find(([key]) => key.endsWith('.TruongFlix.available'))?.[1]
  ), '3.0.99999');
  assert.deepEqual(errors, []);
});
