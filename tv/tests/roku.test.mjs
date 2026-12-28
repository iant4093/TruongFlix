import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import { startServer } from '../../server/test-host.mjs';

// The simulator renders SceneGraph labels into a worker canvas. Observe only
// these screen markers, never typed text. This keeps the channel ZIP intact
// and lets the next remote press wait for the UI, including chained requests.
const screens = {
  discover: 'Search movies and TV shows',
  firstFeature: '1 / 2',
  secondFeature: '2 / 2',
  addFeature: 'Add to My List    ·    Rewind / Fast Forward for more    ·    * Library options',
  removeFeature: 'Remove from My List    ·    Rewind / Fast Forward for more    ·    * Library options',
  movies: 'Trending',
  trending: 'Odyssey',
  series: 'Harbor',
  seasonTwo: 'Season 2',
  later: 'E1   ·   Wave 1   ·   2099-12-27',
  undated: 'E2   ·   Wave 2',
  stream: 'Stream    1080p',
  download: 'Download on server    1080p',
  confirmEpisode: 'Download Harbor in 1080p on the server?',
  reviewEpisode: 'Confirm download',
  savedEpisode: 'Harbor   ·   Complete   ·   100%',
  title: 'Rate this title',
  ratings: 'Love it',
  rated: 'Rating updated',
  music: 'All songs',
  playing: 'Playing',
  lyrics: 'Meet me on the hill',
  rooms: 'Refresh rooms',
  profiles: 'Signed-in devices',
  serverSettings: 'Server name    ·    Default',
  serverAsk: 'Ask if still watching    ·    4 episodes',
  serverLock: 'This setting is managed on the host.',
  serverSaved: 'Server settings saved.',
  serverConflict: 'Settings changed elsewhere. Reopen Server settings to try again.',
  serverOld: 'Update the server to manage its settings from this TV.',
  serverPin: 'Enter the admin PIN again to manage this server.',
  button: 'Button received    ·    right',
  subtitles: 'Select subtitles',
  recent: 'Recently Added',
  noServers: 'No new servers found. Enter an address or check your network and try again.',
  server: 'TruongFlix Server',
  study: 'Study library',
  viewers: 'Who’s watching?',
  checking: 'Checking server…',
  returning: 'Returning…',
  bareAddress: 'Change address    ·    http://127.0.0.1:8732',
  offline: 'Retry connection',
  office: 'Office',
  nearby: 'Nearby    ·    Study    ·    http://192.168.45.9:9931',
  changed: 'Server identity changed. Check the address before signing in again.',
  pairing: 'Choose Link a device and enter this code.',
  expired: 'Code expired. Choose Sign in with phone for another code.',
  unavailable: 'Phone sign-in is unavailable. Enter your server access code instead.',
  options: 'Playback options',
  settings: 'Playback settings',
  chapters: 'Chapters',
  speed: 'Playback speed',
  timer: 'Sleep timer',
  queueBack: 'Back to playback options',
  emptyQueue: 'Queue    ·    0',
  nextFirst: 'Next    Orbit · S1:E1',
  nextSecond: 'Next    Orbit · S1:E2',
  playingVideo: 'OK to pause',
  oneEpisode: 'Season 1    ·    1 episode',
  episodes: 'OK for episode details    ·    Play to start    ·    Back to seasons',
  episodeAction: 'Mark as watched',
  resumeEpisode: 'Resume    S1:E1',
  skipHint: 'OK to skip    ·    Back to dismiss',
  quality: 'Playback quality',
  sync: 'Audio and subtitle sync',
  activity: 'Server activity    ·    1 active',
  idle: 'Server activity    ·    0 active',
  missingMedia: 'Scan library    ·    1 media path unavailable',
  markers: 'Skip markers',
  otherPlayers: 'Other devices',
  playElsewhere: 'Play on this device',
  moving: 'Move playback here',
  moved: 'Playing on Study',
  unreachable: 'Device unavailable',
  receiveOff: 'Receive playback from other devices    ·    Off',
};
const watchPaint = `
{
  const labels = new Set(${JSON.stringify(Object.values(screens))});
  const context = OffscreenCanvasRenderingContext2D.prototype;
  const draw = context.fillText;
  context.fillText = function(text, ...args) {
    const result = draw.call(this, text, ...args);
    if (labels.has(text)) console.debug('Roku painted: ' + text);
    return result;
  };
}
`;

// Read just the byte-mode payload from a rendered pairing image. Our links
// fit in the right-hand strips of this fixed 37-module, mask-zero layout.
const watchPairImage = `
{
  const context = OffscreenCanvasRenderingContext2D.prototype;
  const draw = context.drawImage;
  const seen = new WeakSet();
  context.drawImage = function(image, ...args) {
    const result = draw.call(this, image, ...args);
    if (image.width !== 270 || image.height !== 270 || seen.has(image)) return result;
    seen.add(image);
    const copy = new OffscreenCanvas(270, 270).getContext('2d');
    draw.call(copy, image, 0, 0);
    const pixels = copy.getImageData(0, 0, 270, 270).data;
    let bits = '';
    for (let col = 36; col >= 22; col -= 2) {
      for (let row = 0; row < 37; row++) {
        const y = col % 4 ? row : 36 - row;
        for (const x of [col, col - 1]) {
          if (y === 6 || (x >= 29 && y <= 8) || (x >= 28 && x <= 32 && y >= 28 && y <= 32)) continue;
          const dark = pixels[4 * ((27 + y * 6) * 270 + 27 + x * 6)] < 128;
          bits += Number(dark !== ((x + y) % 2 === 0));
        }
      }
    }
    const size = parseInt(bits.slice(4, 12), 2);
    let target = '';
    for (let i = 0; i < size; i++) target += String.fromCharCode(parseInt(bits.slice(12 + i*8, 20 + i*8), 2));
    if (bits.startsWith('0100')) console.debug('Roku pairing target ' + target);
    return result;
  };
}
`;

// The browser build has no native UDP. Substitute just the simulator's
// transport, leaving its socket events and the packaged channel intact.
const study = { type: 'truongflix', version: 1, id: '7'.repeat(32), name: 'Study', port: 9931 };
function withDiscovery(worker) {
  const replies = [
    ['203.0.113.8', study],
    ['10.0.0.8', { ...study, id: 'bad' }],
    ['192.168.45.10', { ...study, port: 65536 }],
    ['172.20.2.10', { ...study, version: 2 }],
    ['192.168.45.9', { ...study, host: 'http://203.0.113.20' }],
    ['192.168.45.9', study],
  ];
  const socket = /(super\("roDataGramSocket"\).{1,700}?this\.bridge=)[^;]+;/;
  const source = worker.toString();
  assert.ok(socket.test(source), 'Missing browser datagram transport');
  return Buffer.from(source.replace(socket, `$1{
    setBroadcast(enabled) { this.enabled = enabled; return {ok:true, errorCode:0}; },
    send(data, host, port) {
      if (!this.enabled || host !== '255.255.255.255' || port !== 8733 || data.toString() !== 'TruongFlix/1 discover')
        throw new Error('Incorrect discovery request');
      this.replies = ${JSON.stringify(replies)};
      return {bytesSent:data.length, errorCode:0};
    },
    poll() {
      return (this.replies || []).splice(0).map(([fromHost, message]) => ({
        fromHost, fromPort:8733, data:new TextEncoder().encode(JSON.stringify(message))
      }));
    },
    close() {}
  };`));
}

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

// Only the external catalog is faked. The channel uses the actual server for
// profile checks, TV menus, playback, ratings, lyrics and the two-party room.
function movieCatalog(url) {
  const path = new URL(url).pathname;
  const movie = {
    id: 55,
    title: 'Odyssey',
    release_date: '2025-06-05',
    overview: 'On an unexplored world, a scientist makes a startling discovery.',
    poster_path: '/poster.jpg',
    genres: [{ id: 878, name: 'Science Fiction' }],
    vote_average: 8.8,
    imdb_id: 'tt1234567',
    runtime: 130,
    credits: { cast: [{ id: 1, name: 'Pilot', character: 'Crew' }], crew: [] },
  };
  if (path.endsWith('/movie/55')) return Response.json(movie);
  const results = path.includes('/search/') ? [] : [movie, { ...movie, title: 'Another world', id: 56 }];
  return Response.json({ results, total_pages: 1 });
}

function episodeCatalog(url) {
  const path = new URL(url).pathname;
  const series = {
    id: 77, name: 'Harbor', status: 'Returning Series', first_air_date: '2020-01-01', poster_path: '/tv.jpg',
    seasons: [{ season_number: 2, name: 'Two', episode_count: 2 }], genres: [],
    external_ids: { imdb_id: 'tt1234567' },
  };
  if (path.endsWith('/tv/77/season/2')) return Response.json({
    episodes: ['2099-12-27', null].map((air_date, i) => ({
      id: 201 + i, episode_number: i + 1, season_number: 2, name: 'Wave ' + (i + 1), air_date,
    })),
  });
  if (path.endsWith('/tv/77')) return Response.json(series);
  if (path.endsWith('/external_ids')) return Response.json(series.external_ids);
  return Response.json({ results: path.includes('/trending/tv/') ? [series] : [], total_pages: 1 });
}

async function featureFixture(page, origin, id) {
  const menuRequests = [],
    roomCalls = [];
  await page.route('https://image.tmdb.org/**', (route) => route.fulfill({ status: 404 }));
  await page.route(origin + '/api/tv', async (route) => {
    const { intent, profile, key } = route.request().postDataJSON();
    assert.equal(profile, 2);
    assert.ok(key && route.request().headers()['x-tf-token']);
    menuRequests.push(intent);
    return route.continue();
  });
  await page.route(origin + '/api/together/**', async (route) => {
    const req = route.request();
    const body = req.postDataJSON();
    roomCalls.push([new URL(req.url()).pathname.substring(14), body?.action, body?.position]);
    assert.ok(req.headers()['x-tf-token']);
    return route.continue();
  });
  async function createRoom(code) {
    let token = '';
    const post = async (path, body) => {
      const res = await fetch(origin + '/api/' + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-TF-Token': token },
        body: JSON.stringify(body),
      });
      assert.equal(res.status, 200);
      return res.json();
    };
    token = (await post('login', { code })).token;
    const room = await post('together/create', { profile: 1, type: 'episode', id, position: 43.5, playing: true });
    return (buffering) => post('together/poll', { code: room.code, membership: room.membership, buffering });
  }
  return { menuRequests, createRoom, roomCalls };
}
for (const [extended, scenario] of [
  [false, 'Roku remote signs in, filters shows, resumes an episode and saves before releasing playback'],
  [true, 'Roku filters and shuffles titles, autoplays, restores the device session and signs out'],
  ['menus', 'Roku searches the catalog, rates a title, follows lyrics and synchronizes a Watch Together room'],
  ['episodes', 'Roku streams a future episode, restores the picker and confirms an undated download'],
  ['home', 'Roku cycles featured titles and keeps focus when the viewer adds or removes one from My List'],
  ['servers', 'Roku connects to and switches between servers without sharing credentials'],
  ['pair', 'Roku signs in by phone, cancels on Back and recovers from expired pairing codes'],
  ['quality', 'Roku remembers quality for this TV and keeps subtitle offsets with the active title'],
  ['queue', 'Roku keeps the current video when another device replaces or clears Next under the cursor'],
  ['players', 'Roku receives same-profile commands and hands playback off only after confirmation'],
  ['slowMove', 'Roku releases late transfers and stops only the player whose acknowledgement expired'],
  ['admin', 'Roku owners inspect and stop a stream, rescan and save or remove skip markers'],
  ['configuration', 'Roku owners edit server settings with the management PIN and save one complete revision'],
  ['remux', 'Roku resumes and seeks an H.264 MKV remux, then falls back to conversion exactly once'],
])
  test(
    scenario,
    { timeout: 200_000 },
    async (t) => {
      const tmp = await mkdtemp(join(tmpdir(), 'tf-roku-'));
      let browser, server, db;
      t.after(async () => {
        // Both the host and the test inspect SQLite. Release all handles
        // before removing the fixture, including on Windows.
        try {
          await browser?.close();
        } finally {
          server?.closeAllConnections();
          await server?.close();
          db?.close();
          await rm(tmp, { recursive: true, force: true, maxRetries: 5 });
        }
      });
      const zip = process.env.ROKU_PACKAGE ? resolve(process.env.ROKU_PACKAGE) : join(tmp, 'channel.zip');
      if (!process.env.ROKU_PACKAGE)
        execFileSync('zip', ['-q', '-r', zip, 'manifest', 'components', 'source', 'images'], { cwd: '../roku' });
      const media = join(tmp, 'media');
      const data = join(tmp, 'data');
      await mkdir(media);
      execFileSync(
        'ffmpeg',
        [
          '-v',
          'error',
          '-f',
          'lavfi',
          '-i',
          ...(extended === 'quality'
            ? ['testsrc=size=854x480:rate=12', '-f', 'lavfi', '-i', 'sine=frequency=440', '-c:a', 'aac']
            : ['testsrc=size=320x180:rate=12']),
          '-t',
          '90',
          '-c:v',
          'libx264',
          '-pix_fmt',
          'yuv420p',
          '-preset',
          'ultrafast',
          '-g',
          '120',
          '-movflags',
          '+faststart',
          join(media, 'Orbit S01E01.mp4'),
        ],
        { timeout: 20000 }
      );
      if (extended === 'remux') {
        execFileSync('ffmpeg', [
          '-v', 'error', '-i', join(media, 'Orbit S01E01.mp4'), '-f', 'lavfi', '-i', 'sine=frequency=440',
          '-c:v', 'copy', '-c:a', 'aac', '-shortest', join(media, 'Aurora.mkv'),
        ], { timeout: 20000 });
      } else if (extended === 'quality') {
        const metadata = join(tmp, 'chapters.txt');
        await writeFile(metadata, [
          ';FFMETADATA1',
          '[CHAPTER]', 'TIMEBASE=1/1000', 'START=0', 'END=45000', 'title=First light',
          '[CHAPTER]', 'TIMEBASE=1/1000', 'START=45000', 'END=90000', 'title=The crossing', '',
        ].join('\n'));
        execFileSync('ffmpeg', [
          '-v', 'error', '-i', join(media, 'Orbit S01E01.mp4'), '-i', metadata,
          '-map', '0', '-map_chapters', '1', '-c', 'copy', join(media, 'Aurora.mp4'),
        ], { timeout: 20000 });
      } else await copyFile(join(media, 'Orbit S01E01.mp4'), join(media, 'Aurora.mp4'));
      const renderText = extended === 'quality' && execFileSync('ffmpeg', ['-hide_banner', '-filters']).includes(' subtitles ');
      if (renderText)
        await writeFile(join(media, 'Aurora.en.forced.srt'), '1\n00:00:00,500 --> 00:00:09,000\nHello.\n');
      if (extended) await copyFile(join(media, 'Orbit S01E01.mp4'), join(media, 'Orbit S01E02.mp4'));
      if (extended !== 'configuration') execFileSync(
        'ffmpeg',
        [
          '-v',
          'error',
          '-f',
          'lavfi',
          '-i',
          'sine=frequency=440:duration=13',
          '-c:a',
          'libmp3lame',
          '-metadata',
          'title=One',
          '-metadata',
          'artist=Piano',
          '-metadata',
          'album=Wave',
          join(media, 'One.mp3'),
        ],
        { timeout: 10000 }
      );
      await writeFile(
        join(media, 'One.lrc'),
        '[00:00.0]A long day\n[00:04.0]Meet me on the hill\n[00:09.0]One more while'
      );
      const profiles = [{ name: 'Guest' }, { name: 'Home', pin: '7531' }];
      const code = '385274';
      const catalog = extended === 'menus' || extended === 'episodes';
      const source = extended === 'episodes' ? join(tmp, 'Archive') : undefined;
      if (source) {
        for (const episode of ['1', '2']) {
          const folder = join(source, 'tv', '77', '2', episode);
          await mkdir(folder, { recursive: true });
          await copyFile(join(media, 'Orbit S01E01.mp4'), join(folder, '1080p.mp4'));
        }
      }
      server = await startServer({ intercept: true,
        code,
        profiles,
        port: 0,
        discovery: false,
        media,
        data,
        source,
        tmdbKey: catalog ? 'fixture' : '',
        fetcher: extended === 'episodes' ? episodeCatalog : movieCatalog,
      });
      db = new DatabaseSync(join(data, 'server.sqlite'));
      const trackId = extended === 'configuration' ? undefined : db.prepare("SELECT id FROM files WHERE path='One.mp3'").get().id;
      const { id } = db.prepare("SELECT id FROM files WHERE path='Orbit S01E01.mp4'").get();
      db.prepare('INSERT INTO progress VALUES(?,?,?,?,?)').run(2, id, 43.5, 90, Date.now());
      if (extended === 'queue') {
        const second = db.prepare("SELECT id FROM files WHERE path='Orbit S01E02.mp4'").get().id;
        db.prepare('INSERT INTO progress VALUES(?,?,?,?,?)').run(2, second, 20, 90, Date.now() - 1000);
      }
      if (!extended || extended === 'remux') {
        const movie = db.prepare("SELECT id FROM files WHERE path=?").get(extended ? 'Aurora.mkv' : 'Aurora.mp4');
        db.prepare('INSERT INTO progress VALUES(?,?,?,?,?)').run(2, movie.id, 43.5, 90, Date.now());
      }
      const prefs = {
        revision: '1',
        settings: { hidden: [], order: [], pins: [] },
        people: [],
        art: {},
        lists: [
          { id: 1, name: 'Movie night', members: [], rule: { filter: { kind: 'movie' }, sort: 'Title', desc: false } },
        ],
      };
      db.prepare('INSERT INTO preferences VALUES(?,?)').run(2, JSON.stringify(prefs));
      if (!extended)
        db.prepare("INSERT INTO state VALUES('sync',2,'',?)").run(
          JSON.stringify({ revision: '1', queueRevision: '0', data: { tvMode: 'Shelves', moviesMode: 'Shelves' } })
        );
      const origin = 'http://127.0.0.1:' + server.address().port;
      const engine = await readFile('node_modules/brs-engine/lib/brs.worker.js');
      const worker = extended === 'servers' ? withDiscovery(engine) : engine;
      const observers = Buffer.from(watchPaint + (extended === 'pair' ? watchPairImage : ''));
      const files = new Map([
        ['/', ['text/html', Buffer.from(harness)]],
        ['/app.zip', ['application/zip', await readFile(zip)]],
        ['/brs.api.js', ['text/javascript', await readFile('node_modules/brs-engine/lib/brs.api.js')]],
        ['/brs.worker.js', ['text/javascript', Buffer.concat([observers, worker])]],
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
          res.on('finish', () =>
            calls.push({ path: url.pathname, item: url.searchParams.get('item'), status: res.statusCode })
          );
        }
        handle(req, res);
      });

      browser = await chromium.launch({
        channel: 'chrome',
        headless: true,
        args: ['--autoplay-policy=no-user-gesture-required'],
      });
      const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      page.on('console', (msg) => {
        if (msg.type() === 'error' && !msg.text().startsWith('Failed to load resource')) errors.push(msg.text());
      });
      const features = catalog ? await featureFixture(page, origin, id) : null;
      let unsupportedSyncs = 0;
      if (extended === true) {
        await page.route(origin + '/api/players/sync', (route) => {
          unsupportedSyncs++;
          return route.fulfill({ status: 404 });
        });
      }
      const music = [];
      await page.route(origin + '/api/music/**', async (route) => {
        const request = route.request();
        const path = new URL(request.url()).pathname;
        const body = request.postDataJSON();
        music.push([path, body, !!request.headers()['x-tf-token']]);
        return route.continue();
      });
      // A desktop host may also offer OpenSubtitles. Keep provider traffic local.
      const starts = [];
      const subtitleRequests = [];
      let holdReplacement;
      if (!extended) {
        await page.route(origin + '/api/play', async (route) => {
          const request = route.request().postDataJSON();
          starts.push(request);
          // The simulated external provider returns a synthetic result ID. Only the
          // real provider may attach an actual track to the standalone server.
          const response = await route.fetch({ postData: { ...request, subtitleId: undefined } });
          const stream = await response.json();
          if (holdReplacement) await holdReplacement.promise;
          if (starts.length === 1) {
            stream.subtitleLanguage = 'en';
            stream.subtitleLanguages = [
              { name: 'English', code: 'en' },
              { name: 'German', code: 'de' },
            ];
          }
          return route.fulfill({ response, json: stream });
        });
        await page.route(origin + '/api/play/subtitles**', async (route) => {
          subtitleRequests.push(route.request().postDataJSON());
          return route.fulfill({
            json: { results: [{ fileId: 11, release: 'Orbit', hashMatch: true }], subtitleId: 44 },
          });
        });
      }
      let checks = 0;
      await page.route('https://github.com/iant4093/TruongFlix/releases/latest/download/tv-latest.json', (route) => {
        checks++;
        assert.equal(route.request().headers()['x-tf-token'], undefined);
        return route.fulfill({
          json: { version: '3.0.99999' },
          headers: { 'Access-Control-Allow-Origin': '*', 'Cross-Origin-Resource-Policy': 'cross-origin' },
        });
      });
      // The engine starts before the registry and discovery tasks finish.
      // Watch for the actual list before sending any remote input.
      await Promise.all([screen(extended === 'servers' ? screens.nearby : screens.noServers), page.goto(origin)]);
      page.setDefaultTimeout(10000);
      await page.waitForFunction(() => window.started, undefined, { timeout: 25000 });

      async function press(...keys) {
        for (const key of keys) {
          await page.evaluate((k) => brs.sendKeyPress(k, 70), key);
          await delay(key.startsWith('lit_') ? 205 : 275);
        }
      }
      async function screen(label, ...keys) {
        await Promise.all([
          page.waitForEvent('console', (msg) => msg.text() === 'Roku painted: ' + label)
            .catch((error) => assert.fail('Waiting for ' + label + ': ' + error.message + ' ' + JSON.stringify(errors))),
          press(...keys),
        ]);
      }
      async function type(value, nextScreen) {
        await press('select', 'up', ...[...value].map((c) => 'lit_' + c), 'down', 'down', 'down', 'down');
        if (nextScreen) return screen(nextScreen, 'select');
        await press('select');
        await delay(500);
      }
      async function response(path, status = 200) {
        for (let i = 0; i < 80 && !calls.some((call) => call.path === path); i++) await delay(100);
        const found = calls.find((call) => call.path === path);
        assert.equal(found?.status, status, JSON.stringify({ path, calls, errors }));
        await delay(450);
        return found;
      }
      const post = async (path, body, token = '') => {
        const result = await fetch(origin + '/api/' + path, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-TF-Token': token },
          body: JSON.stringify(body),
        });
        assert.equal(result.status, 200);
        return result.json();
      };
      async function savedServers() {
        return page.evaluate(() =>
          JSON.parse(Object.entries(localStorage).find(([k]) => k.endsWith('.TruongFlix.servers'))?.[1] || '[]')
        );
      }

      if (extended === 'servers') {
        const second = 'http://192.168.45.9:9931';
        const pendingCheck = Promise.withResolvers();
        await page.route('http://127.0.0.1:8732/**', async (route) => {
          await pendingCheck.promise;
          return route.fulfill({ status: 404 });
        });
        const secondSession = 'session-only-for-the-second-server';
        const secondCalls = [];
        await page.route(second + '/**', (route) => {
          const req = route.request();
          const headers = {
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Headers': '*',
            'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
            'Cross-Origin-Resource-Policy': 'cross-origin',
          };
          if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
          const path = new URL(req.url()).pathname;
          secondCalls.push(path);
          const protectedRoute = path === '/api/profiles' || path === '/api/logout';
          assert.equal(req.headers()['x-tf-token'], protectedRoute ? secondSession : undefined);
          // The verified name differs from the discovery hint. It cannot appear
          // until the screen accepts the metadata returned by this server.
          if (path === '/api/server/info') return route.fulfill({ headers, json: { ...study, name: screens.study } });
          if (path === '/api/login') return route.fulfill({ headers, json: { token: secondSession } });
          if (path === '/api/profiles') return route.fulfill({ headers, json: [{ id: 1, name: 'Office' }] });
          if (path === '/api/logout') return route.fulfill({ headers, json: { ok: true } });
          return route.fulfill({ status: 404, headers });
        });
        // Bad ports must leave the editor usable. A bare host gets the app port.
        await type('bad:70000');
        await type('127.0.0.1', screens.checking);
        // Back during the first server check must restore the address editor
        // even before any profile management screen has initialized.
        await screen(screens.returning, 'back');
        await Promise.all([screen(screens.bareAddress), pendingCheck.resolve()]);
        assert.deepEqual(await savedServers(), []);
        await Promise.all([screen(screens.nearby), page.reload()]);
        await page.waitForFunction(() => window.started, undefined, { timeout: 25000 });
        await page.route(origin + '/api/profiles', (route) => route.fulfill({ status: 503 }), { times: 1 });
        await type(origin, screens.server);
        await type(code, screens.offline);
        await response('/api/login');
        assert.deepEqual(await savedServers(), []);
        await screen(screens.viewers, 'select');
        await response('/api/profiles');
        assert.equal(calls.filter((call) => call.path === '/api/login').length, 1);
        const first = (await savedServers())[0];
        assert.equal(first.host, origin);
        assert.ok(first.token);
        assert.match(first.id, /^[a-f0-9]{32}$/);
        await screen(screens.nearby, 'down', 'down', 'down', 'down', 'select');
        assert.deepEqual(secondCalls, []);
        await screen(screens.study, 'down', 'down', 'down', 'select');
        assert.deepEqual(secondCalls, ['/api/server/info']);
        await type('867530', screens.office);
        assert.deepEqual((await savedServers()).map((entry) => entry.host), [second, origin]);
        calls.length = 0;
        // A saved sign-in can be rate limited while loading profiles. Its
        // retry action must be reachable without entering the code again.
        await page.route(origin + '/api/profiles', (route) => route.fulfill({ status: 429 }), { times: 1 });
        await screen(screens.offline, 'down', 'down', 'select', 'down', 'select', 'select');
        assert.equal((await savedServers())[0].host, second);
        await screen(screens.viewers, 'select');
        await response('/api/profiles');
        assert.deepEqual((await savedServers())[0], first);
        assert.ok(!calls.some((call) => call.path === '/api/login'));
        await Promise.all([
          page.waitForResponse((r) => r.url() === second + '/api/logout' && r.request().method() === 'POST'),
          press('down', 'down', 'down', 'down', 'select', 'down', 'select', 'down', 'select', 'down', 'select'),
        ]);
        assert.ok(secondCalls.includes('/api/logout'));
        assert.deepEqual(await savedServers(), [first]);
        // A different server has taken over the saved address.
        calls.length = 0;
        await page.route(origin + '/api/server/info', (route) => {
          assert.equal(route.request().headers()['x-tf-token'], undefined);
          return route.fulfill({ json: study });
        });
        await Promise.all([screen(screens.changed), page.reload()]);
        assert.ok(!calls.some((call) => call.path === '/api/profiles'));
        assert.deepEqual(await savedServers(), [first]);
        await page.waitForFunction(() => window.started);
        await delay(500);
        await screen(screens.nearby, 'down', 'down', 'select');
        await press('select', 'down', 'select', 'down', 'select');
        await delay(500);
        assert.equal((await savedServers()).length, 0);
        assert.ok(!calls.some((call) => call.path === '/api/logout'));
        assert.deepEqual(errors, []);
        return;
      }
      // Wait for the verified name. The channel ignores Select while checking the server.
      await type(origin.slice(7), screens.server);
      if (extended === 'pair') {
        const { token } = await post('login', { code });
        const { key } = await post('unlock', { profile: 2, pin: profiles[1].pin }, token);
        await page.route(origin + '/api/pair/**', (route) => {
          assert.equal(route.request().headers()['x-tf-token'], undefined);
          return route.continue();
        });
        async function startPair() {
          calls.length = 0;
          const [response, qr] = await Promise.all([
            page.waitForResponse(origin + '/api/pair/start'),
            page.waitForEvent('console', (msg) => msg.text().startsWith('Roku pairing target ')),
            screen(screens.pairing, 'down', 'select'),
          ]);
          const pair = await response.json();
          assert.equal(qr.text(), 'Roku pairing target ' + origin + '/#pair=' + pair.code);
          return pair;
        }
        await page.route(origin + '/api/pair/start', (route) => route.fulfill({ status: 404 }), { times: 1 });
        await screen(screens.unavailable, 'down', 'select');
        await startPair();
        await response('/api/pair/status');
        await press('back');
        await response('/api/pair/cancel');
        assert.deepEqual(await savedServers(), []);
        await page.route(origin + '/api/pair/status', (route) => route.fulfill({ status: 410 }), { times: 1 });
        await Promise.all([screen(screens.expired), startPair()]);
        const pair = await startPair();
        await post('pair/approve', { profile: 2, key, code: pair.code }, token);
        await response('/api/profiles');
        assert.ok(!calls.some((call) => call.path === '/api/library' || call.path === '/api/login'));
        const [device] = await savedServers();
        assert.ok(device.token && device.token !== token);
        const stored = await page.evaluate(() => JSON.stringify(localStorage));
        assert.ok(!stored.includes(pair.secret) && !stored.includes(pair.code));
        assert.deepEqual(errors, []);
        return;
      }
      await type(code, screens.viewers);
      await response('/api/profiles');
      if (extended === 'configuration') {
        const endpoint = origin + '/api/admin/settings';
        const token = (await savedServers())[0].token;
        await press('down', 'down');
        const [unlock] = await Promise.all([
          page.waitForResponse(origin + '/api/unlock'),
          type(profiles[1].pin, screens.profiles),
        ]);
        assert.equal(unlock.request().postDataJSON().manage, true);
        const auth = { profile: 2, key: (await unlock.json()).key };
        const requests = [];
        page.on('request', request => {
          if (request.url() === endpoint) requests.push(request.postDataJSON());
        });
        // An older host should leave the settings row focused for retry.
        await page.route(endpoint, route => route.fulfill({ status: 404 }), { times: 1 });
        await screen(screens.serverOld, 'down', 'down', 'down', 'down', 'select');
        const [first] = await Promise.all([page.waitForResponse(endpoint), screen(screens.serverSettings, 'select')]);
        const { settings: original, locked } = await first.json();
        assert.ok(locked.includes('discovery'));
        assert.deepEqual(requests, [auth, auth]);
        await screen(screens.serverLock, 'down', 'select');
        await press('down', 'select', 'back');
        assert.equal(requests.length, 2, 'Back must discard the draft without writing.');
        await screen(screens.serverSettings, 'select');
        await type('den');
        await press('down', 'select', 'down', 'select', 'down', 'select', 'down', 'select');
        await press('down', 'left', 'right', 'right', 'down', 'select', 'down', 'select', 'down', 'select', 'down', 'select');
        assert.deepEqual(requests, [auth, auth, auth], 'Only Save changes may submit edits.');
        const [write] = await Promise.all([page.waitForResponse(endpoint), screen(screens.serverSaved, 'down', 'select')]);
        const settings = { ...original, name: 'den', askAfter: 4 };
        for (const field of ['autoScan', 'detectIntros', 'skipIntro', 'downloads', 'approvals', 'paused', 'prepareNext']) {
          if (!locked.includes(field)) settings[field] = !original[field];
        }
        assert.deepEqual(requests.slice(3), [{ ...auth, expected: original, settings }]);
        assert.deepEqual((await write.json()).settings, settings);
        assert.deepEqual((await post('admin/settings', auth, token)).settings, settings);
        // A second owner's change must not be overwritten by an older draft.
        const [snapshot] = await Promise.all([page.waitForResponse(endpoint), screen(screens.serverAsk, 'select')]);
        assert.deepEqual((await snapshot.json()).settings, settings);
        await press('down', 'down', 'select');
        const newer = { ...settings, paused: !settings.paused };
        await post('admin/settings', { ...auth, expected: settings, settings: newer }, token);
        await screen(screens.serverConflict, ...Array(8).fill('down'), 'select');
        assert.deepEqual((await post('admin/settings', auth, token)).settings, newer);
        await page.route(endpoint, route => route.fulfill({ status: 403 }), { times: 1 });
        await screen(screens.serverPin, 'select');
        assert.ok(!calls.some(call => call.path === '/api/library'));
        assert.ok(!(await page.evaluate(() => JSON.stringify(localStorage))).includes(auth.key));
        assert.deepEqual(errors, []);
        return;
      }
      await press('down');
      await type('0000');
      await response('/api/unlock', 403);
      assert.equal(
        calls.some((c) => c.path === '/api/library'),
        false
      );
      if (extended === 'home') {
        // Keep the real signed-in library and mutations. The small fixture
        // has no online metadata, so give both titles local artwork.
        const edits = [];
        files.set('/art.png', ['image/png', await readFile('../roku/images/icon.png')]);
        await page.route(origin + '/api/library**', async route => {
          const response = await route.fetch();
          const data = await response.json();
          for (const item of data.all) {
            item.backdrop = '/art.png';
            item.genres = ['Action', 'Comedy'];
            item.overview = 'A very long synopsis. '.repeat(18);
          }
          data.featured = data.all.find(item => item.kind === 'movie');
          await route.fulfill({ response, json: data });
        });
        page.on('request', request => {
          if (request.url() === origin + '/api/mylist' && request.method() === 'POST') {
            const { kind, value, profile } = request.postDataJSON();
            edits.push({ kind, value, profile });
          }
        });
        await type(profiles[1].pin);
        await response('/api/library');
        await screen(screens.secondFeature, 'fwd');
        await screen(screens.firstFeature, 'rev');
        await screen(screens.addFeature, 'fwd', 'right', 'right');
        await screen(screens.removeFeature, 'select');
        await screen(screens.addFeature, 'select');
        assert.deepEqual(edits, [
          { kind:'tv', value:true, profile:2 },
          { kind:'tv', value:false, profile:2 },
        ]);
        assert.ok(!calls.some(call => call.path === '/api/play'));
        assert.deepEqual(errors, []);
        return;
      }
      const library = !extended && page.waitForResponse((r) => new URL(r.url()).pathname === '/api/library');
      await type(profiles[1].pin);
      await response('/api/library');
      if (library) {
        const home = await (await library).json();
        const watching = ({ rows }) => rows.find((r) => r.id === 'continue').keys.map((key) => key.split('-')[0]).sort();
        assert.deepEqual(watching(home), ['movie', 'tv']);
        assert.deepEqual(watching(home.sections.movies), ['movie']);
        assert.deepEqual(watching(home.sections.tv), ['tv']);
      }
      if (extended === 'remux') {
        const requests = [];
        await page.route(origin + '/api/play', (route) => {
          const body = route.request().postDataJSON();
          requests.push(body);
          // Model a Roku that can decode H.264/AAC but cannot open MKV.
          body.formats = body.formats.filter((format) => !format.startsWith('mkv:'));
          return route.continue({ postData: JSON.stringify(body) });
        });
        async function start(action) {
          const previous = await page.locator('video').evaluate((v) => v.currentSrc);
          const [reply] = await Promise.all([page.waitForResponse(origin + '/api/play'), action()]);
          assert.equal(reply.status(), 200);
          const stream = await reply.json();
          // The simulator uses one slot for decoder events. A seek's final
          // "playing" can overwrite an injected error before Roku sees it.
          // Wait for the replacement stream to play past the requested point.
          await page.waitForFunction(({ previous, offset }) => {
            const v = document.querySelector('video');
            return v.currentSrc !== previous && v.videoWidth > 0 && !v.paused && !v.seeking
              && v.readyState >= v.HAVE_FUTURE_DATA && v.currentTime >= offset + 0.1;
          }, { previous, offset: stream.start - stream.offset }, { timeout: 16000 });
          return stream;
        }
        const initial = await start(() => press('up', 'right', 'select', 'play'));
        assert.equal(initial.remux, 'copy');
        assert.equal(initial.start, 43.5);
        assert.ok(initial.offset > 39 && initial.offset < 41);
        const seek = await start(() => press('left'));
        assert.equal(seek.remux, 'copy');
        assert.ok(seek.start > 32 && seek.start < 37);
        assert.ok(seek.offset < seek.start);
        const fail = () => page.locator('video').evaluate((v) => v.dispatchEvent(new Event('error')));
        const retry = await start(fail);
        assert.equal(retry.remux, undefined);
        assert.equal(retry.mode, 'hls');
        assert.ok(Math.abs(retry.start - seek.start) < 3);
        calls.length = 0;
        await fail();
        await response('/api/stop');
        await delay(600);
        assert.deepEqual(requests.map((request) => request.forceConversion), [false, false, true]);
        assert.deepEqual(errors, []);
        return;
      }
      if (extended === 'queue') {
        const { token } = await post('login', { code });
        const { key } = await post('unlock', { profile: 2, pin: profiles[1].pin }, token);
        const second = db.prepare("SELECT id FROM files WHERE path='Orbit S01E02.mp4'").get().id;
        const setQueue = async queue => post('sync', { profile: 2, key, changes: { queue } }, token);
        const watching = req => req.url() === origin + '/api/tv' && req.postDataJSON()?.intent?.view === 'queue.observe';
        // Start listening as the other device writes. A poll can reach this
        // browser before the device that changed the queue gets its reply.
        const observed = change => page.waitForResponse(async res =>
          watching(res.request()) && (await res.json()).queueRevision === (await change).queueRevision, { timeout: 18000 });
        const applied = revision => page.waitForRequest(req =>
          watching(req) && req.postDataJSON().intent.queueRevision === revision, { timeout: 18000 });
        const initial = await setQueue(['episode-' + id]);
        await Promise.all([observed(initial), press('up', 'right', 'select', 'play')]);
        const playing = () => page.waitForFunction(() => {
          const video = document.querySelector('video');
          return !video.paused && video.videoWidth > 0;
        });
        await Promise.all([applied(initial.queueRevision), playing()]);
        const openNext = async label => {
          await screen(label, 'down');
          await press('down', 'down', 'down'); // Next, after Return, Queue and Settings
        };
        const resumeCurrent = async () => {
          await screen(screens.playingVideo, 'back');
          await playing();
          assert.ok(!calls.some(c => c.path === '/api/stop' || c.path === '/api/play'));
          assert.deepEqual(errors, []);
        };
        calls.length = 0;
        // Select immediately, before the next heartbeat knows the item changed.
        await openNext(screens.nextFirst);
        await setQueue(['episode-' + second]);
        await screen(screens.nextSecond, 'select');
        await resumeCurrent();
        // Also cover a response already in transit when Select reaches the TV.
        await openNext(screens.nextSecond);
        await observed(setQueue([]));
        await screen(screens.emptyQueue, 'select');
        await resumeCurrent();
        const queued = await observed(setQueue(['episode-' + second]));
        const { queue, queueRevision: revision } = await queued.json();
        assert.equal(queue[0].resume, 20);
        await applied(revision);
        await openNext(screens.nextSecond);
        // A late confirmation must not open a video after Back.
        const gate = Promise.withResolvers();
        const hold = async route => {
          if (watching(route.request())) await gate.promise;
          await route.continue();
        };
        await page.route(origin + '/api/tv', hold);
        try {
          await Promise.all([page.waitForRequest(watching), press('select')]);
          await resumeCurrent();
        } finally {
          gate.resolve();
          await page.unroute(origin + '/api/tv', hold);
        }
        await applied(revision);
        assert.ok(!calls.some(c => c.path === '/api/stop' || c.path === '/api/play'));
        await openNext(screens.nextSecond);
        await post('watched', {profile: 2, key, type: 'episode', id: second, watched: false}, token);
        const [opened] = await Promise.all([
          page.waitForResponse(origin + '/api/play').catch(error => assert.fail(JSON.stringify({ calls, errors, message: error.message }))),
          press('select'),
        ]);
        assert.equal(opened.request().postDataJSON().id, second);
        assert.equal((await opened.json()).start, 0);
        await press('back');
        await response('/api/stop');
        return;
      }
      if (extended === 'slowMove') {
        // Let the real host create streams. Shorten only the command window
        // so the tests do not depend on a 20-second network timeout.
        const sync = origin + '/api/players/sync';
        const command = name => ({ id: name, action: 'play', type: 'episode', mediaId: id, position: 15 });
        const ack = name => page.waitForRequest(req => req.url() === sync && req.postDataJSON().ack === name, { timeout: 12000 });
        const playingAck = async name => {
          const body = (await ack(name)).postDataJSON();
          assert.equal(body.failed, false, name + ' must reach the decoder');
          assert.equal(body.state?.id, id);
          assert.equal(body.state.paused, false);
        };
        let next;
        const reject = Promise.withResolvers();
        await page.route(sync, async route => {
          const { ack, receive } = route.request().postDataJSON();
          // During stream cleanup Roku can temporarily unregister. Like the
          // real server, only deliver a new command to a ready receiver.
          if (!receive) return route.fulfill({ json: {} });
          if (ack === 'replaced') await reject.promise;
          const json = ack ? { accepted: false } : next ?? {};
          if (!ack) next = undefined;
          return route.fulfill({ json });
        });
        const release = Promise.withResolvers();
        let token;
        await page.route(origin + '/api/play', async route => {
          const response = await route.fetch();
          token = (await response.json()).token;
          await release.promise;
          return route.fulfill({ response });
        }, { times: 1 });
        const video = page.locator('video');
        await video.evaluate(v => {
          v.dataset.starts = '0';
          v.addEventListener('playing', () => v.dataset.starts++);
        });
        next = { command: command('slow'), remainingMs: 2500 };
        const failure = (await ack('slow')).postDataJSON();
        assert.equal(failure.failed, true);
        assert.ok(token);
        const stop = page.waitForResponse(origin + '/api/stop');
        release.resolve();
        const stopped = await stop;
        assert.equal(stopped.request().postDataJSON().token, token);
        assert.equal(stopped.status(), 200);
        assert.equal(await video.evaluate(v => v.dataset.starts), '0');

        // The decoder started, but the acknowledgement reached the host late.
        calls.length = 0;
        next = { command: command('late') };
        await playingAck('late');
        await response('/api/stop');
        await response('/api/library');
        assert.ok(await video.evaluate(v => v.paused));

        // A late rejection for the previous title cannot stop a local selection.
        calls.length = 0;
        next = { command: command('replaced') };
        await playingAck('replaced');
        await press('back');
        await response('/api/library');
        calls.length = 0;
        const [local] = await Promise.all([page.waitForRequest(origin + '/api/play'), press('up', 'right', 'select', 'play')]);
        assert.equal(local.postDataJSON().type, 'movie');
        await page.waitForFunction(() => !document.querySelector('video').paused);
        const rejected = page.waitForResponse(res => res.url() === sync && res.request().postDataJSON().ack === 'replaced');
        reject.resolve();
        assert.equal((await (await rejected).json()).accepted, false);
        await delay(650);
        assert.ok(!await video.evaluate(v => v.paused));
        assert.ok(!calls.some(call => call.path === '/api/stop'));
        assert.deepEqual(errors, []);
        return;
      }
      if (extended === 'players') {
        const { token } = await post('login', { code });
        const { key } = await post('unlock', { profile: 2, pin: profiles[1].pin }, token);
        const other = (path, body = {}) => post('players/' + path, { profile: 2, key, ...body }, token);
        await response('/api/players/sync');
        assert.deepEqual((await post('players/list', { profile: 1 }, token)).players, []);
        const [receiver] = (await other('list')).players;
        assert.ok(receiver?.id);
        async function command(action, extra = {}) {
          const [ack, sent] = await Promise.all([
            page.waitForResponse((res) => res.url() === origin + '/api/players/sync' && !!res.request().postDataJSON().ack),
            other('send', { id: receiver.id, action, ...extra }),
          ]);
          const body = ack.request().postDataJSON();
          assert.equal(body.ack, sent.command);
          assert.equal((await other('result', sent)).status, 'ok');
          return body.state;
        }
        const playing = await command('play', { type: 'episode', mediaId: id, position: 15 });
        assert.equal(playing.id, id);
        assert.equal(playing.paused, false);
        await page.waitForFunction(() => {
          const v = document.querySelector('video');
          return !v.paused && v.videoWidth > 0 && v.currentTime > 13;
        });
        assert.equal((await command('pause')).paused, true);
        assert.ok(Math.abs((await command('seek', { position: 32 })).time - 32) < 1.5);
        assert.equal((await command('resume')).paused, false);
        calls.length = 0;
        assert.equal(await command('stop'), undefined);
        await response('/api/stop');
        await response('/api/library');

        let state;
        const sync = (body = {}) => other('sync', { name: 'Study', receive: true, state, ...body });
        await sync();
        await press('up', 'right', 'select', 'select');
        await response('/api/title');
        await screen(screens.otherPlayers, 'down', 'down', 'down', 'down', 'select');
        await screen(screens.playElsewhere, 'select');
        await press('select');
        await response('/api/players/send');
        const { command: out } = await sync();
        assert.equal(out.type, 'movie');
        state = { type: out.type, id: out.mediaId, title: 'Aurora', time: out.position, duration: 90, paused: false };
        await Promise.all([screen(screens.moved), sync({ ack: out.id })]);
        calls.length = 0;
        await screen(screens.otherPlayers, 'select');
        await press('select', 'down', 'select');
        await response('/api/players/send');
        const { command: pause } = await sync();
        assert.equal(pause.action, 'pause');
        state.paused = true;
        await Promise.all([screen(screens.otherPlayers), sync({ ack: pause.id })]);
        await press('back');

        calls.length = 0;
        await press('play');
        await response('/api/play');
        await page.waitForFunction(() => document.querySelector('video').currentTime > 1);
        await sync();
        async function move(...keys) {
          calls.length = 0;
          await screen(screens.otherPlayers, ...keys, 'select');
          await screen(screens.moving, 'select');
          await press('select');
          await response('/api/players/send');
          const { command } = await sync();
          assert.equal(command.action, 'play');
          assert.ok(command.position > 0);
          assert.ok(!calls.some((c) => c.path === '/api/stop'));
          return command;
        }
        const openMove = Array(11).fill('down');
        const failed = await move(...openMove);
        await Promise.all([screen(screens.unreachable), sync({ ack: failed.id, failed: true })]);
        assert.ok(!calls.some((c) => c.path === '/api/stop'));
        for (const delivered of [false, true, undefined]) {
          const release = Promise.withResolvers();
          await page.route(origin + '/api/players/result', async route => {
            await release.promise;
            return route.fulfill({ json: { status: 'expired', delivered } });
          }, { times: 1 });
          const expired = await move(...(delivered === false ? [] : openMove));
          const unavailable = screen(screens.unreachable);
          release.resolve();
          await unavailable;
          await sync({ ack: expired.id, failed: true });
          await screen(screens.options, 'back');
          await press('back');
          await delay(500);
          assert.equal(await page.locator('video').evaluate(v => v.paused), delivered !== false);
          if (delivered !== false) await press('play');
          await page.waitForFunction(() => !document.querySelector('video').paused);
          await sync();
        }
        const moved = await move(...openMove);
        await sync({ ack: moved.id, state: { ...state, time: moved.position, paused: false } });
        await response('/api/stop');
        await response('/api/library');
        await press('back');
        await screen(screens.receiveOff, ...Array(5).fill('down'), 'select');
        assert.equal((await savedServers())[0].receive, false);
        calls.length = 0;
        await press(...Array(4).fill('up'));
        await type(profiles[1].pin);
        await response('/api/library');
        await delay(3400);
        assert.deepEqual((await other('list')).players, []);
        assert.ok(!calls.some((call) => call.path === '/api/players/sync'));
        assert.deepEqual(errors, []);
        return;
      }
      if (extended === 'admin') {
        const guest = await post('login', { code });
        const other = await post('play', { profile: 1, type: 'episode', id }, guest.token);
        const down = Array(9).fill('down');
        await screen(screens.activity, 'info', ...down, 'select');
        await press('down', 'down', 'select', 'back');
        assert.ok(!calls.some((call) => call.path === '/api/admin/stop'));
        // Stop and scan both load a fresh activity list. Wait for the channel
        // to leave the stop dialog before navigating the new list.
        await screen(screens.idle, 'select', 'down', 'select');
        await response('/api/admin/stop');
        assert.ok(!(await fetch(origin + other.url)).ok);
        const { key } = await post('unlock', { profile: 2, pin: profiles[1].pin }, guest.token);
        const admin = { profile: 2, key };
        const waitForScan = async warnings => {
          for (let i = 0; i < 100; i++) {
            const status = await post('admin/status', admin, guest.token);
            if (!status.scanning && status.scanWarnings === warnings) return;
            await delay(100);
          }
          assert.fail('Server did not finish scanning with ' + warnings + ' warnings');
        };
        const disconnected = join(tmp, 'disconnected');
        await rename(media, disconnected);
        await post('admin/scan', admin, guest.token);
        await waitForScan(1);
        await screen(screens.missingMedia, 'select');
        await rename(disconnected, media);
        calls.length = 0;
        await Promise.all([page.waitForResponse(origin + '/api/admin/status'), press('down', 'select')]);
        await response('/api/admin/scan');
        await waitForScan(0);
        calls.length = 0;
        await press('back', 'back', 'up', 'right', 'select', 'play');
        await response('/api/play');
        await page.waitForFunction(() => document.querySelector('video').currentTime > 1);
        async function markers(...keys) {
          await screen(screens.markers, 'down', ...down, 'select');
          const [saved] = await Promise.all([page.waitForResponse(origin + '/api/admin/markers'), press(...keys)]);
          assert.equal(saved.status(), 200);
          await delay(500);
          return (await saved.json()).segments;
        }
        const [intro] = await markers('select', 'down', 'select', 'select');
        assert.equal(intro.kind, 'intro');
        assert.equal(intro.start, 0);
        assert.ok(intro.end > 0);
        assert.deepEqual(await markers('select', 'down', 'down', 'select', 'select'), []);
        const [credits] = await markers('down', 'select', 'select', 'select');
        assert.equal(credits.kind, 'credits');
        assert.equal(credits.end, 90);
        await press('back');
        await response('/api/stop');
        assert.deepEqual(errors, []);
        return;
      }
      if (extended === 'quality') {
        let stream;
        async function play(...keys) {
          const [reply] = await Promise.all([page.waitForResponse(origin + '/api/play'), press(...keys)]);
          assert.equal(reply.status(), 200);
          stream = await reply.json();
          await page.waitForFunction(() => {
            const v = document.querySelector('video');
            return v.videoWidth > 0 && v.readyState >= 2 && !v.paused;
          }, undefined, { timeout: 16000 });
          return reply.request().postDataJSON();
        }
        async function activeMarkers() {
          const elapsed = await page.locator('video').evaluate((v) => v.currentTime);
          const position = stream.offset + elapsed * (stream.renderedSpeed ?? 1);
          return stream.segments.filter(({ start, end }) => start <= position && position < end);
        }
        async function openSettings(label, checkBack = false) {
          await screen(screens.options, 'down');
          if (label === screens.quality) {
            await screen(screens.settings, 'down', 'down', 'select');
            if (checkBack) {
              // Back restores each opener. From Settings one Up must
              // reach Queue even when tracks or skip actions are present.
              assert.equal(stream.chapters.length, 2);
              await screen(screens.chapters, 'select');
              await screen(screens.settings, 'back');
              await screen(screens.speed, 'down', 'select');
              await screen(screens.settings, 'back');
              await screen(screens.timer, 'down', 'select');
              await screen(screens.settings, 'back');
              await screen(screens.quality, 'down', 'select');
              await screen(screens.settings, 'back');
              await screen(screens.options, 'back');
              await screen(screens.queueBack, 'up', 'select');
              await screen(screens.options, 'back');
              await screen(screens.settings, 'down', 'select');
            }
            const index = Number(!!stream.chapters?.length) + Number(stream.renderedSpeed != null) + 1;
            return screen(label, ...Array(index).fill('down'), 'select');
          }
          // Each active marker adds a Skip row before the tracks.
          let index = 4 + Number(!!stream.next) + stream.audioTracks.length;
          index += (await activeMarkers()).length;
          if (stream.subTracks.length) index += 1 + stream.subTracks.length;
          if (stream.subtitleLanguages) index++;
          if (label === screens.sync) index += Number(stream.mode === 'direct' || !!stream.remux);
          await screen(label, ...Array(index).fill('down'), 'select');
        }
        const movie = await play('up', 'right', 'select', 'play');
        assert.equal(movie.type, 'movie');
        if (renderText) assert.ok(stream.sid > 0);
        await openSettings(screens.quality, true);
        const medium = { res: '480', level: 'medium' };
        assert.deepEqual((await play('down', 'down', 'down', 'down', 'select')).quality, medium);
        assert.deepEqual(stream.quality, medium);
        await openSettings(screens.sync);
        const adjusted = await play('right', 'down', 'left', 'down', 'select');
        assert.equal(stream.audioDelay, 0.1);
        assert.equal(adjusted.subDelay, -0.1);
        assert.equal(stream.subDelay, renderText ? -0.1 : 0);
        calls.length = 0;
        await press('back');
        await response('/api/library');
        const episode = await play('up', 'right', 'select', 'play');
        assert.equal(episode.type, 'episode');
        assert.deepEqual(episode.quality, medium);
        assert.equal(stream.audioDelay, 0.1);
        assert.equal(episode.subDelay, undefined);
        // The packaged server can detect the identical episode audio as an
        // intro. Dismiss its prompt so the final Back exits playback.
        if ((await activeMarkers()).some(({ kind }) => kind === 'intro')) {
          await screen(screens.skipHint);
          await press('back');
        }
        await openSettings(screens.quality);
        assert.equal((await play('down', 'select')).quality, undefined);
        await openSettings(screens.sync);
        await play('down', 'down', 'down', 'select', 'select');
        assert.equal(stream.audioDelay, 0);
        assert.equal((await savedServers())[0].quality?.['2'], undefined);
        calls.length = 0;
        await press('back');
        await response('/api/stop');
        assert.deepEqual(errors, []);
        return;
      }
      if (extended === 'episodes') {
        const requests = () => features.menuRequests.filter(i => i.view === 'catalog.request');
        await screen(screens.discover, 'up', ...Array(8).fill('right'), 'select');
        await screen(screens.movies, 'down', 'select');
        await screen(screens.series, 'down', 'select');
        await screen(screens.seasonTwo, 'select');
        await screen(screens.later, 'select');
        await screen(screens.stream, 'select');
        assert.equal(requests().length, 0);
        await press('play');
        await page.waitForFunction(() => document.querySelector('video').currentTime > 0.4);
        await screen(screens.undated, 'back');
        await screen(screens.download, 'down', 'select');
        // Play on a download action and Cancel on its confirmation must both be harmless.
        await screen(screens.confirmEpisode, 'down', 'play', 'select');
        await screen(screens.download, 'select');
        assert.equal(requests().length, 1);
        await screen(screens.reviewEpisode, 'select', 'down', 'select');
        assert.deepEqual(requests().map(i => [i.id, i.season, i.episode, i.quality, !!i.stream, !!i.pack]), [
          [77, 2, 1, '1080p', true, false],
          [77, 2, 2, '1080p', false, false],
        ]);
        await screen(screens.savedEpisode, 'down', 'select', 'down', 'select');
        assert.deepEqual(features.menuRequests.filter(i => i.view === 'catalog.decision').map(i => i.accept), [true]);
        assert.deepEqual(errors, []);
        return;
      }
      if (extended === 'menus') {
        const { menuRequests, createRoom, roomCalls } = features;
        // The real focus path goes through the tabs, grid, title, rating and back.
        await screen(screens.discover, 'up', ...Array(8).fill('right'), 'select');
        await screen(screens.movies, 'select');
        await screen(screens.trending, 'down', 'select');
        await screen(screens.title, 'select');
        await screen(screens.ratings, 'down', 'down', 'select');
        // A remote's dedicated Play key must never submit a focused rating.
        await press('down', 'play', 'up');
        assert.ok(!menuRequests.some((intent) => intent.view === 'catalog.rate'));
        await screen(screens.rated, 'select');
        assert.deepEqual(menuRequests.filter((intent) => intent.view === 'catalog.rate').map((intent) => intent.value), [
          'love',
        ]);
        const rating = db.prepare("SELECT value FROM state WHERE area='ratings' AND owner=2 AND key='movie:55'").get();
        assert.equal(
          JSON.parse(rating?.value || 'null')?.value,
          'love',
          JSON.stringify({ menuRequests, calls, errors })
        );
        await press('back', 'back', 'back', 'back');
        await delay(500);
        await screen(screens.music, 'up', ...Array(7).fill('right'), 'select');
        await screen(screens.playing, 'select', 'select');
        await screen(screens.lyrics, 'up');
        assert.ok(
          menuRequests.some((v) => v.view === 'music.lyrics' && v.id === trackId),
          JSON.stringify({ music, menuRequests, errors })
        );
        await press('down', 'up', 'back', 'down', 'down', 'select');
        await press('back', 'back', 'info');
        await delay(500);
        assert.ok(
          music.some(([path, body]) => path === '/api/music/favourite' && body.id === trackId && body.value === true)
        );
        await press('back', 'back', 'back', 'back');
        await delay(550);
        const hold = await createRoom(code);
        await screen(screens.rooms, 'info', 'down', 'down', 'down', 'down', 'select');
        await press('down', 'down', 'select');
        await response('/api/play');
        const video = page.locator('video');
        // Joining and seeking can each play a frame before the room pauses for
        // buffering. Wait for both the channel's poll and the decoder to agree
        // before toggling playback or changing the other viewer's ready state.
        async function synced(playing, after, held = false) {
          await page.waitForResponse(async (response) => {
            if (!response.url().endsWith('/api/together/poll')) return false;
            const state = await response.json();
            return state.members.length === 2 && state.playing === playing && state.held === held && state.position > after;
          });
          await page.waitForFunction(
            ({ paused, after }) => {
              const v = document.querySelector('video');
              return v.paused === paused && v.currentTime > after && v.readyState >= 2 && v.videoWidth > 0;
            },
            { paused: !playing || held, after }
          );
          if (playing && !held) {
            const start = await video.evaluate((v) => v.currentTime);
            await page.waitForFunction((start) => document.querySelector('video').currentTime > start + 0.5, start);
          }
        }
        await synced(true, 44);
        await press('select');
        await synced(false, 44);
        await press('right');
        await synced(false, 52);
        await press('select');
        await synced(true, 52);
        await hold(true);
        await synced(true, 52, true);
        await hold(false);
        await synced(true, 52);
        await press('down');
        assert.equal(await video.evaluate((el) => el.paused), false);
        await press('back', 'back');
        await response('/api/stop');
        assert.ok(roomCalls.some((v) => v[0] === 'leave'));
        assert.ok(roomCalls.some((v) => v[1] === 'pause'));
        assert.ok(roomCalls.some((v) => v[1] === 'seek' && v[2] > 52));
        assert.ok(roomCalls.some((v) => v[1] === 'play'));
        assert.deepEqual(errors, []);
        return;
      }
      if (extended) {
        async function browse(...keys) {
          calls.length = 0;
          await press(...keys);
          await response('/api/shelves/browse');
        }
        await browse('info', 'select');
        await browse('down', 'down', 'select', 'down', 'select');
        await press('up', 'up', 'select');
        await browse('info', 'down', 'select');
        await browse('down', 'down', 'select', 'down', 'select');
        await press('back');
        await delay(550);
        await press('up', 'right', 'right', 'select');
        await delay(500);
        await press('select');
        assert.match((await response('/api/title')).item, /^tv-/);
        // Play must resume the episode even on the "Mark as watched" row.
        await press('down', 'down', 'select', 'select', 'select');
        await delay(400);
        await press('down', 'down', 'play');
        await response('/api/play');
        assert.ok(!calls.some((call) => call.path === '/api/watched'));
        await page.waitForFunction(() => {
          const v = document.querySelector('video');
          return v.currentTime > 44 && !v.paused && v.videoWidth > 0;
        });
        calls.length = 0;
        await page.locator('video').evaluate((v) => {
          v.currentTime = 85;
        });
        await response('/api/stop');
        await response('/api/play');
        assert.deepEqual(
          calls
            .filter((c) => ['/api/progress', '/api/stop', '/api/play'].includes(c.path))
            .slice(-3)
            .map((c) => c.path),
          ['/api/progress', '/api/stop', '/api/play']
        );
        assert.equal(db.prepare('SELECT seconds FROM progress WHERE profile=2 AND id=?').get(id).seconds, 90);
        await page.waitForFunction(() => {
          const v = document.querySelector('video');
          return v.currentTime < 10 && !v.paused && v.videoWidth > 0;
        });
        await press('back');
        await delay(1500);
        assert.equal(unsupportedSyncs, 1, 'An older server should be probed only once.');
        const stored = await page.evaluate(() =>
          Object.entries(localStorage).filter(([k]) => k.includes('.TruongFlix.'))
        );
        const credential = (await savedServers())[0]?.token;
        assert.ok(credential);
        assert.ok(stored.every(([, v]) => v !== code && v !== profiles[1].pin));
        calls.length = 0;
        // Upgrade a previous channel's single origin and device session.
        await page.evaluate(() => {
          const key = Object.keys(localStorage).find((k) => k.endsWith('.TruongFlix.servers'));
          const [entry] = JSON.parse(localStorage[key]);
          localStorage.setItem(key.replace(/servers$/, 'host'), entry.host);
          localStorage.setItem(key.replace(/servers$/, 'session'), entry.token);
          localStorage.removeItem(key);
        });
        await page.reload();
        await page.waitForFunction(() => window.started, undefined, { timeout: 25000 });
        await response('/api/profiles');
        assert.equal((await savedServers())[0].token, credential);
        assert.equal(
          calls.some((c) => c.path === '/api/login' || c.path === '/api/library'),
          false
        );
        await delay(900);
        // The management unlock cannot be reused to watch. Saving a viewer and
        // checking controller buttons both return to the original picker.
        await press('down', 'down');
        await type(profiles[1].pin);
        await response('/api/profiles/manage');
        await press('select');
        await delay(400);
        await screen(
          screens.profiles,
          'down',
          'down',
          'select',
          'down',
          'down',
          'select',
          'down',
          'down',
          'down',
          'down',
          'down',
          'down',
          'select'
        );
        await response('/api/profiles/update');
        const viewer = JSON.parse(db.prepare("SELECT value FROM state WHERE area='profile' AND owner=1").get().value);
        assert.equal(viewer.maturity, 'teen');
        assert.equal(viewer.daily_limit, 30);
        await fetch(origin + '/api/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'User-Agent': 'Android' },
          body: JSON.stringify({ code }),
        });
        await press('down', 'down', 'select');
        await response('/api/profiles/devices');
        calls.length = 0;
        await press('back', 'back');
        await response('/api/profiles');
        await screen(screens.button, 'down', 'down', 'down', 'select', 'right');
        await press('back');
        await delay(400);
        await press('down', 'down', 'down', 'down', 'down', 'down', 'select');
        await response('/api/logout');
        assert.equal((await savedServers())[0].token, '');
        assert.equal((await fetch(origin + '/api/profiles', { headers: { 'X-TF-Token': credential } })).status, 401);
        assert.equal(
          await page.evaluate(() => Object.keys(localStorage).some((k) => k.endsWith('.TruongFlix.session'))),
          false
        );
        assert.deepEqual(errors, []);
        return;
      }
      await press('up', 'right', 'right', 'select');
      await delay(450);
      // Recently Added exists in both Home and TV. Open the TV-only shelf.
      await screen(screens.recent, 'info', 'down', 'down', 'select');
      await press('down', 'select');
      await press('select');
      const show = (await response('/api/title')).item;
      assert.match(show, /^tv-/);
      // Back must restore each opener. Play starts the focused episode,
      // whereas OK on its menu opens the actions for the current viewer.
      await screen(screens.oneEpisode, 'down', 'down', 'select');
      await screen(screens.episodes, 'select');
      await screen(screens.episodeAction, 'select');
      await screen(screens.episodes, 'back');
      await screen(screens.oneEpisode, 'back');
      await screen(screens.resumeEpisode, 'back');
      await screen(screens.oneEpisode, 'select');
      await screen(screens.resumeEpisode, 'back');
      await press('up', 'up');
      await press('select');
      await response('/api/play');
      await page.waitForFunction(
        () => {
          const video = document.querySelector('video');
          return video.currentTime > 46 && !video.paused && video.videoWidth > 0;
        },
        undefined,
        { timeout: 16000 }
      );
      const video = page.locator('video');
      await response('/api/play/next');
      await press('select');
      await page.waitForFunction(() => document.querySelector('video').paused);
      const time = await video.evaluate((el) => el.currentTime);
      await press('right');
      await page.waitForFunction(
        (start) => {
          const el = document.querySelector('video');
          return el.paused && Math.abs(el.currentTime - start - 10) < 2;
        },
        time,
        { timeout: 8000 }
      );
      await response('/api/play/preview');
      await delay(600);
      assert.equal(await video.evaluate((el) => el.paused), true);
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
      const position = await video.evaluate((el) => el.currentTime);
      calls.length = 0;
      await screen(screens.subtitles, 'down', 'down', 'down', 'down', 'down', 'select', 'select');
      await press('select');
      await response('/api/play');
      assert.equal(subtitleRequests[0].language, 'en');
      assert.equal(subtitleRequests[1].fileId, 11);
      assert.equal(starts[1].subtitleId, 44);
      assert.ok(starts[0].formats.includes('mp4:h264:aac'));
      assert.ok(Math.abs(starts[1].start - position) < 2);
      await page.waitForFunction(
        (t) => {
          const el = document.querySelector('video');
          return el.videoWidth > 0 && el.paused && Math.abs(el.currentTime - t) < 2;
        },
        position,
        { timeout: 10000 }
      );
      const before = await video.evaluate((el) => el.currentTime);
      const restart = async () => {
        await response('/api/play');
        await page.waitForFunction(
          () => {
            const el = document.querySelector('video');
            return el.currentSrc.startsWith('blob:') && el.videoWidth > 0 && el.paused && el.currentTime < 2;
          },
          undefined,
          { timeout: 14000 }
        );
        // Loading a new playlist also briefly sets paused before autoplay.
        await delay(1800);
        assert.equal(await video.evaluate((el) => el.paused && el.currentTime < 2), true);
      };
      calls.length = 0;
      await press('down');
      await delay(350);
      // Move past Queue, Settings and Play from beginning to request compatible playback.
      await press('down', 'down', 'down', 'down', 'select');
      await restart();
      calls.length = 0;
      await press('left');
      await restart();
      calls.length = 0;
      // Back while the server is replacing a playlist must release both
      // streams and leave the remote in control of the library again.
      holdReplacement = Promise.withResolvers();
      await press('left');
      await response('/api/stop');
      await response('/api/play');
      assert.deepEqual(
        calls
          .filter((c) => ['/api/progress', '/api/stop'].includes(c.path))
          .slice(-2)
          .map((c) => [c.path, c.status]),
        [
          ['/api/progress', 200],
          ['/api/stop', 200],
        ]
      );
      const saved = db.prepare('SELECT seconds FROM progress WHERE profile=2 AND id=?').get(id);
      assert.ok(Math.abs(saved.seconds - (before - 10)) < 2, JSON.stringify(saved));
      calls.length = 0;
      await press('back');
      holdReplacement.resolve();
      await response('/api/stop');
      await response('/api/library');
      calls.length = 0;
      const [browse] = await Promise.all([page.waitForRequest(origin + '/api/shelves/browse'), press('info', 'select')]);
      await response('/api/shelves/browse');
      assert.deepEqual(browse.postDataJSON().keys, [show], 'Playback must restore the TV shelf, not the Home shelf');
      await press('back', 'up', 'right', 'select');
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
        for (let i = 0; i < ms / 100 && !music.some((entry) => entry[0] === path); i++) await delay(100);
        const event = music.find((entry) => entry[0] === path);
        assert.ok(event, JSON.stringify({ path, requested: music.map((entry) => entry[0]), errors }));
        assert.ok(event[2], 'missing session header');
        await delay(420);
        return event[1];
      }
      await musicCall('/api/music/library');
      await press('down', 'down', 'select', 'select', 'select');
      const track = await musicCall('/api/music/stream');
      assert.equal(track.id, trackId);
      assert.equal(track.profile, 2);
      await press('info');
      assert.equal((await musicCall('/api/music/favourite')).value, true);
      assert.equal((await musicCall('/api/music/played', 12000)).id, trackId);
      await press('back');
      const report = await musicCall('/api/music/listened');
      assert.ok(report.seconds >= 6 && report.seconds < 13);
      await press('back', 'back', 'back');
      assert.equal(checks, 1);
      assert.equal(
        await page.evaluate(
          () => Object.entries(localStorage).find(([key]) => key.endsWith('.TruongFlix.available'))?.[1]
        ),
        '3.0.99999'
      );
      assert.deepEqual(errors, []);
    }
  );
