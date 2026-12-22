import { test } from 'node:test';
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { execFileSync, spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { copyFile, mkdtemp, rm, mkdir, writeFile, symlink, readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startServer } from './server.mjs';

test('Server enforces folder grants on direct IDs and streams, supports ranges and saves progress', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tf-test-'));
  const media = join(dir, 'media');
  await mkdir(join(media, 'Kids'), { recursive: true });
  await writeFile(join(media, 'Hidden.mp4'), 'private');
  await writeFile(join(media, 'Kids', 'Show S01E01.mp4'), 'videofile');
  await writeFile(join(media, 'Kids', 'Show S01E02.mp4'), 'next');
  await symlink(join(media, 'Hidden.mp4'), join(media, 'Kids', 'Secret.mp4'));
  const server = await startServer({
    media,
    data: join(dir, 'data'),
    profiles: [
      { name: 'Kids', folders: ['Kids'] },
      { name: 'Owner', pin: '1542' },
    ],
    code: '123456',
    port: 0,
  });
  t.after(async () => {
    await new Promise((done) => server.close(done));
    await rm(dir, { recursive: true, force: true });
  });
  const host = 'http://127.0.0.1:' + server.address().port;
  let token = '';
  const api = (route, body) =>
    fetch(host + '/api/' + route, {
      method: body ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json', 'X-TF-Token': token },
      body: JSON.stringify(body),
    });
  assert.equal((await api('profiles')).status, 401);
  token = (await (await api('login', { code: '123456' })).json()).token;
  assert.equal((await api('library?profile=2')).status, 403);
  const { key } = await (await api('unlock', { profile: 2, pin: '1542' })).json();
  const owner = await (await api('library?profile=2&key=' + key)).json();
  const hidden = owner.all.find((i) => i.kind === 'movie').key;
  assert.equal((await api('play', { profile: 1, id: Number(hidden.split('-')[1]), type: 'movie' })).status, 404);
  const kids = await (await api('library?profile=1')).json();
  assert.equal(kids.all.length, 1);
  const title = await (await api('title?profile=1&item=' + kids.all[0].key)).json();
  assert.equal(title.episodes.length, 2);
  const { facts } = await (await api('shelves/index?profile=1')).json();
  assert.deepEqual(Object.keys(facts), [kids.all[0].key]);
  assert.equal(facts[kids.all[0].key].episodes, 2);
  const list = { name: 'Weekend', members: [hidden, kids.all[0].key, 'episode-' + title.episodes[0].id], version: 0 };
  await api('shelves/change', { profile: 1, change: { action: 'save', list } });
  assert.equal((await api('shelves/collections?profile=2')).status, 403);
  const rows = await (await api('shelves/collections?profile=1')).json();
  assert.deepEqual(rows.groups, [{ title: 'Weekend', keys: list.members.slice(1) }]);
  assert.equal(rows.clips[0].episodeRef, title.episodes[0].id);
  const data = { ...title.play, profile: 1 };
  const stream = await (await api('play', data)).json();
  assert.equal(stream.next.id, title.episodes[1].id);
  const bytes = await fetch(host + stream.url, { headers: { Range: 'bytes=2-4' } });
  assert.equal(bytes.status, 206);
  assert.equal(await bytes.text(), 'deo');
  await api('progress', { ...data, token: stream.token, time: 45, duration: 120 });
  assert.equal((await (await api('title?profile=1&item=' + kids.all[0].key)).json()).play.resume, 45);
  await api('stop', { token: stream.token });
  assert.equal((await fetch(host + stream.url)).status, 404);
});

test('Video facts follow the file across restarts while remaining time stays private to each profile', async (t) => {
  if (spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).error?.code === 'ENOENT') {
    return t.skip('FFmpeg is required for the video fixture');
  }
  const dir = await mkdtemp(join(tmpdir(), 'tf-stats-'));
  const media = join(dir, 'media');
  const data = join(dir, 'data');
  const episode = join(media, 'Orbit S01E01.mkv');
  const movie = join(media, 'Aurora.mkv');
  let server, db;
  const close = async () => {
    if (server?.listening) await new Promise((done) => server.close(done));
  };
  t.after(async () => {
    db?.close();
    await close();
    await rm(dir, { recursive: true, force: true });
  });
  const makeVideo = (seconds, size) =>
    execFileSync(
      'ffmpeg',
      [
        '-v',
        'error',
        '-y',
        '-f',
        'lavfi',
        '-i',
        'color=black:size=' + size + ':rate=1',
        '-f',
        'lavfi',
        '-i',
        'anullsrc=channel_layout=stereo:sample_rate=16000',
        '-t',
        String(seconds),
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-c:a',
        'aac',
        '-metadata:s:a:0',
        'language=eng',
        episode,
      ],
      { timeout: 20000 }
    );
  await mkdir(media);
  makeVideo(90, '1280x720');
  await copyFile(episode, movie);
  async function open() {
    server = await startServer({
      media,
      data,
      port: 0,
      code: '123456',
      profiles: [{ name: 'Home' }, { name: 'Guest' }],
    });
    const host = 'http://127.0.0.1:' + server.address().port + '/api/';
    const { token } = await (
      await fetch(host + 'login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: '123456' }),
      })
    ).json();
    return async (path) => {
      const res = await fetch(host + path, { headers: { 'X-TF-Token': token } });
      assert.equal(res.status, 200);
      return res.json();
    };
  }
  async function indexed(api) {
    for (let i = 0; i < 100; i++) {
      const { facts } = await api('shelves/index?profile=1');
      if (Object.values(facts).every((f) => f.video)) return facts;
      await delay(50);
    }
    assert.fail('Timed out waiting for the media index');
  }
  const api = await open();
  const { all } = await api('library?profile=1');
  const show = all.find((i) => i.kind === 'tv').key;
  const film = all.find((i) => i.kind === 'movie').key;
  const facts = await indexed(api);
  assert.equal(facts[show].episodes, 1);
  assert.equal(facts[film].episodes, undefined);
  assert.equal(facts[film].resolution, '720p');
  assert.equal(facts[film].video, 'H.264');
  assert.deepEqual(facts[film].audio, ['eng']);
  assert.deepEqual(facts[film].sound, ['AAC']);
  assert.equal(Math.round(facts[show].minutes), 2);
  assert.equal(Math.round(facts[show].left), 2);
  // Two 90-second videos add up to three minutes across the library.
  assert.equal(Math.round(facts[show].minutes + facts[film].minutes), 3);
  const { play } = await api('title?profile=1&item=' + show);
  db = new DatabaseSync(join(data, 'server.sqlite'));
  db.prepare('INSERT INTO progress VALUES(?,?,?,?,?)').run(1, play.id, 60, 90, Date.now());
  const progress = (await api('shelves/index?profile=1')).facts[show];
  assert.equal(Math.round(progress.left), 1);
  assert.equal(progress.partial, true);
  assert.equal(Math.round((await api('shelves/index?profile=2')).facts[show].left), 2);
  const { episodes } = await api('title?profile=1&item=' + show);
  assert.equal(episodes[0].runtime, 2);
  assert.ok(Math.abs(episodes[0].progress - 2 / 3) < 0.01);
  await close();
  db.exec(`CREATE TABLE writes(id INTEGER);
    CREATE TRIGGER observe AFTER INSERT ON media_info BEGIN INSERT INTO writes VALUES(new.id); END;`);
  makeVideo(180, '320x180');
  const refreshed = await indexed(await open());
  assert.equal(refreshed[show].resolution, 'SD');
  assert.equal(Math.round(refreshed[show].minutes), 3);
  assert.equal(Math.round(refreshed[show].left), 2);
  assert.equal(Math.round(refreshed[film].minutes), 2);
  assert.deepEqual(
    db
      .prepare('SELECT id FROM writes')
      .all()
      .map((r) => r.id),
    [play.id]
  );
});

const ffmpegAvailable = !spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).error;
const fixture = (...args) => execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-y', ...args], { timeout: 20000 });

async function libraryServer(t, files, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'tf-library-'));
  const media = join(dir, 'media'),
    data = join(dir, 'data');
  const errors = [];
  let server, origin;
  async function close() {
    if (server?.listening)
      await new Promise((done) => {
        server.close(done);
        server.closeAllConnections();
      });
  }
  t.after(async () => {
    await close();
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
    assert.deepEqual(errors, []);
  });
  await mkdir(media);
  await files(media, dir);
  async function restart(extra = {}) {
    await close();
    server = await startServer({
      port: 0,
      media,
      data,
      code: '043743',
      scanMinutes: 0,
      onError: (e) => errors.push(e),
      ...options,
      ...extra,
    });
    origin = 'http://127.0.0.1:' + server.address().port;
  }
  await restart();
  async function login(code = '043743') {
    let token = '';
    const request = async (path, body, status = 200) => {
      const r = await fetch(origin + '/api/' + path, {
        method: body ? 'POST' : 'GET',
        headers: { 'Content-Type': 'application/json', 'X-TF-Token': token },
        body: body ? JSON.stringify(body) : undefined,
      });
      const dto = await r.json();
      assert.equal(r.status, status, path + ': ' + (dto?.error || 'unexpected status'));
      return dto;
    };
    token = (await request('login', { code })).token;
    return {
      request,
      as(profile, key) {
        const access = { profile, ...(key && { key }) };
        return {
          get: (path, query = {}, status = 200) =>
            request(path + '?' + new URLSearchParams({ ...query, ...access }), null, status),
          post: (path, body = {}, status = 200) => request(path, { ...body, ...access }, status),
        };
      },
    };
  }
  return { media, data, login, restart, resource: (path, init) => fetch(origin + path, init) };
}

test('Shared collections, metadata, queue updates and parties respect each device and profile', async (t) => {
  const server = await libraryServer(
    t,
    async (media) => {
      await mkdir(join(media, 'Family'));
      await writeFile(join(media, 'Family', 'Orbit S01E01.mp4'), 'episode');
      await writeFile(join(media, 'Family', 'Orbit S01E02.mp4'), 'second');
      await writeFile(
        join(media, 'Family', 'tvshow.nfo'),
        '<tvshow><title>Orbit &amp; Friends</title><mpaa>TV-G</mpaa><genre>Family</genre><actor><name>Star</name><role>Host</role></actor></tvshow>'
      );
      await writeFile(
        join(media, 'Family', 'Orbit S01E02.nfo'),
        '<episodedetails><title>Launch</title></episodedetails>'
      );
      await writeFile(join(media, 'Family', 'poster.jpg'), 'poster');
      await writeFile(join(media, 'Secret.mp4'), 'hidden');
      await writeFile(join(media, 'Secret.nfo'), '<movie><title>Hidden Garden</title><mpaa>R</mpaa></movie>');
    },
    {
      profiles: [
        { name: 'Owner', pin: '4839' },
        { name: 'Kids', folders: ['Family'], maturity: 'kids' },
        { name: 'Sibling', maturity: 'kids' },
      ],
    }
  );
  const phone = await server.login(),
    tv = await server.login();
  const { key } = await phone.request('unlock', { profile: 1, pin: '4839' });
  const owner = phone.as(1, key),
    child = tv.as(2);
  await tv.as(1, key).get('library', {}, 403);
  const rows = await owner.get('library', { tv: 1 });
  assert.equal(rows.menus, true);
  assert.equal(rows.all.length, 2);
  const movie = rows.all.find((t) => t.kind === 'movie');
  const { all } = await child.get('library');
  assert.equal(all.length, 1);
  assert.equal((await tv.as(3).get('library')).all.length, 1);
  const item = all[0].key;
  assert.equal(all[0].title, 'Orbit & Friends');
  assert.equal(await (await server.resource(all[0].poster)).text(), 'poster');
  await child.get('title', { item: movie.key }, 404);
  const show = await child.get('title', { item });
  assert.match(JSON.stringify(show), /Launch/);
  assert.match(JSON.stringify(show), /Star/);
  const episode = 'episode-' + show.play.id;
  const saved = await owner.post('shelves/change', {
    change: { action: 'save', list: { name: 'Weekend', members: [movie.key, episode], shared: true, version: 0 } },
  });
  const shared = await child.get('shelves');
  assert.deepEqual(shared.lists[0].members, [episode]);
  assert.equal(shared.clips[0].episodeRef, show.play.id);
  await owner.post('shelves/change', { change: { action: 'save', list: { ...saved.lists[0], version: 0 } } }, 409);
  const original = await child.get('sync');
  const choices = await child.post('sync', {
    changes: { speed: 1.25, skipIntro: true, queue: [episode] },
    expectedQueueRevision: original.queueRevision,
  });
  assert.equal(choices.queue[0].id, show.play.id);
  const other = phone.as(2);
  assert.equal((await other.get('sync')).choices.speed, 1.25);
  await other.post('sync', { changes: { queue: [] }, expectedQueueRevision: original.queueRevision }, 409);
  assert.equal(await child.get('sync', { since: choices.revision }), null);
  assert.deepEqual((await owner.get('sync')).queue, []);
  const secret = await owner.get('title', { item: movie.key });
  const privateRoom = await owner.post('together/create', secret.play);
  assert.deepEqual(await child.get('together/rooms'), []);
  await child.post('together/join', { code: privateRoom.code }, 403);
  const room = await owner.post('together/create', { ...show.play, position: 15, playing: false });
  assert.equal((await child.get('together/rooms'))[0].code, room.code);
  const guest = await child.post('together/join', { code: room.code });
  assert.equal(guest.members.length, 2);
  assert.equal(guest.position, 15);
  await child.post('together/report', { code: room.code, membership: guest.membership, action: 'seek', position: 29 });
  const update = await owner.post('together/poll', { code: room.code, membership: room.membership });
  assert.equal(update.position, 29);
  await tv.request('logout', {});
  assert.equal((await owner.post('together/poll', { code: room.code })).members.length, 1);
  await tv.request('profiles', null, 401);
  await server.restart();
  assert.equal((await phone.request('profiles')).length, 3);
  await owner.get('library', {}, 403);
  assert.equal((await other.get('sync')).queue[0].id, show.play.id);
  await server.restart({ code: '484843' });
  await phone.request('profiles', null, 401);
});

async function until(read, ok, limit = 15000) {
  const end = Date.now() + limit;
  do {
    const state = await read();
    if (ok(state)) return state;
    await delay(80);
  } while (Date.now() < end);
  assert.fail('Timed out waiting for server state');
}

test(
  'Real tracks, chapters, previews, HLS, offline copies, history and optimized versions use the same title',
  { skip: !ffmpegAvailable },
  async (t) => {
    const srt = '1\n00:00:03,000 --> 00:00:06,000\nHello there!\n';
    const filters = execFileSync('ffmpeg', ['-hide_banner', '-filters'], { encoding: 'utf8' });
    const canRender = /\s+subtitles\s/.test(filters);
    const server = await libraryServer(
      t,
      async (media, dir) => {
        const chapters = join(dir, 'chapters.txt');
        await writeFile(
          chapters,
          ';FFMETADATA1\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=9000\ntitle=Intro\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=9000\nEND=38000\ntitle=Morning\n'
        );
        const file = join(media, "A Day's Journey.mp4");
        fixture(
          '-f',
          'lavfi',
          '-i',
          'testsrc2=size=320x180:rate=12',
          '-f',
          'lavfi',
          '-i',
          'sine=frequency=440',
          '-f',
          'lavfi',
          '-i',
          'sine=frequency=600',
          '-i',
          chapters,
          '-map',
          '0:v',
          '-map',
          '1:a',
          '-map',
          '2:a',
          '-map_chapters',
          '3',
          '-metadata:s:a:0',
          'language=eng',
          '-metadata:s:a:1',
          'language=spa',
          '-t',
          '38',
          '-c:v',
          'libx264',
          '-preset',
          'ultrafast',
          '-c:a',
          'aac',
          file
        );
        await writeFile(
          join(media, "A Day's Journey.nfo"),
          '<movie><title>Journey</title><genre>Adventure</genre><tmdbid>125</tmdbid></movie>'
        );
        await writeFile(join(media, "A Day's Journey.en.srt"), srt);
        await mkdir(join(media, 'Extras'));
        await copyFile(file, join(media, 'Extras', 'Trailer.mp4'));
      },
      {
        profiles: [{ name: 'Owner' }, { name: 'Guest', download_mask: 0 }],
        subtitleKey: 'test',
        fetcher: async (url) => {
          const { pathname, searchParams } = new URL(url);
          if (pathname === '/api/v1/subtitles' && searchParams.get('tmdb_id') === '125')
            return Response.json({
              data: [
                {
                  attributes: { release: 'Journey', moviehash_match: true, language: 'es', files: [{ file_id: 45 }] },
                },
              ],
            });
          if (pathname === '/api/v1/download')
            return Response.json({ link: 'https://download.opensubtitles.com/sub.srt' });
          if (pathname === '/sub.srt') return new Response(srt);
          return new Response(null, { status: 404 });
        },
      }
    );
    const device = await server.login(),
      owner = device.as(1),
      guest = device.as(2);
    const { all } = await owner.get('library');
    assert.equal(all.length, 1);
    const item = all[0].key;
    const { play } = await owner.get('title', { item });
    const target = { id: play.id, type: 'movie', formats: ['mp4:h264:aac'] };
    const stream = await owner.post('play', target);
    assert.equal(stream.mode, 'direct');
    assert.deepEqual(
      stream.chapters.map((c) => c.title),
      ['Intro', 'Morning']
    );
    assert.deepEqual(
      stream.audioTracks.map((c) => c.lang),
      ['eng', 'spa']
    );
    assert.equal(stream.subTracks.length, 1);
    const token = stream.token;
    const preview = await owner.post('play/preview', { token, time: 7.3 });
    assert.equal(preview.time, 5);
    assert.equal(Buffer.from(preview.jpeg, 'base64').readUInt16BE(), 0xffd8);
    await guest.post('play/preview', { token, time: 10 }, 403);
    const update = { ...target, token, time: 15, duration: 38, totalWatched: 4 };
    await owner.post('progress', update);
    await owner.post('progress', update);
    const log = await owner.get('activity', { q: 'journey' });
    assert.equal(log.total, 4);
    assert.equal((await guest.get('activity')).count, 0);
    const wrapped = await owner.get('wrapped');
    assert.equal(wrapped.stats.seconds, 4);
    assert.equal(wrapped.stats.topGenres[0].name, 'Action & Adventure');
    await owner.post('activity/hide', { id: target.id, type: 'movie', day: log.rows[0].day });
    assert.equal((await owner.get('activity')).count, 0);

    const hits = await owner.post('play/subtitles', { token, language: 'es' });
    assert.equal(hits.results[0].fileId, 45);
    await owner.post('play/subtitles/select', { token, fileId: 46 }, 409);
    const { subtitleId } = await owner.post('play/subtitles/select', { token, fileId: 45 });
    const converted = await owner.post('play', {
      ...target,
      start: 2,
      prevToken: token,
      aid: 2,
      ...(canRender && { subtitleId }),
      serverSpeed: 1.5,
    });
    assert.equal((await server.resource(stream.url)).status, 404);
    assert.equal(converted.mode, 'hls');
    assert.equal(converted.offset, 2);
    assert.equal(converted.renderedSpeed, 1.5);
    assert.equal(converted.audioTracks[1].selected, true);
    if (canRender) assert.equal(converted.subTracks[1].selected, true);
    const manifest = await (await server.resource(converted.url)).text();
    assert.match(manifest, /#EXTM3U/);
    const segment = new URL(manifest.match(/^\d+\.ts$/m)[0], 'http://localhost' + converted.url).pathname;
    assert.ok((await (await server.resource(segment)).arrayBuffer()).byteLength > 1000);
    const moved = await device.request('seek', { token: converted.token, time: 16 });
    assert.equal(moved.offset, 16);
    assert.notEqual(moved.url, converted.url);
    assert.equal((await server.resource(segment)).status, 404);
    assert.match(await (await server.resource(moved.url)).text(), /#EXTM3U/);
    await device.request('stop', { token: converted.token });
    assert.equal((await server.resource(moved.url)).status, 404);
    const download = await owner.post('download', target);
    assert.equal(download.mode, 'file');
    assert.equal((await server.resource(download.url, { headers: { Range: 'bytes=-10' } })).status, 206);
    const saved = { ...target, mediaVersion: download.mediaVersion, sourceVersion: download.sourceVersion };
    const offline = await owner.post('offline/start', saved);
    await owner.post('progress', {
      ...saved,
      token: offline.token,
      offline: true,
      time: 24,
      duration: 38,
      totalWatched: 3,
    });
    await owner.post('progress', { ...saved, at: Date.now() - 60000, time: 6, duration: 38 });
    await owner.post('offline/start', { ...saved, sourceVersion: 'old' }, 409);
    assert.equal((await owner.get('title', { item })).play.resume, 24);
    await guest.post('shelves/files', { item, height: 480 }, 403);
    const extra = (await owner.post('shelves/files', { item, height: 480 }))[0];
    assert.equal(extra.extra, true);
    const trailer = await owner.post('catalog/trailer', { kind: 'movie', id: 125 });
    assert.equal((await server.resource(trailer.videoUrl, { method: 'HEAD' })).status, 200);
    const versions = await until(
      () => owner.post('shelves/files', { item }),
      (v) => v.length === 2
    );
    const optimized = versions.find((v) => !v.extra);
    assert.match(optimized.label, /480p/);
    assert.equal((await owner.post('play', { ...target, alternate: optimized.alternate })).mode, 'direct');
    await device.request('logout', {});
    assert.equal((await server.resource(trailer.videoUrl)).status, 404);
  }
);

test(
  'Tagged music, synced lyrics, private covers, lossless conversion, playlists and listening stats survive a restart',
  { skip: !ffmpegAvailable },
  async (t) => {
    const server = await libraryServer(
      t,
      async (media) => {
        const album = join(media, 'Music');
        await mkdir(album);
        fixture(
          '-f',
          'lavfi',
          '-i',
          'sine=frequency=610:duration=62',
          '-metadata',
          'title=Sunrise',
          '-metadata',
          'album=Sky',
          '-metadata',
          'artist=Clouds',
          '-metadata',
          'genre=Jazz',
          '-metadata',
          'track=2',
          '-c:a',
          'flac',
          join(album, 'Track.flac')
        );
        await writeFile(join(album, 'Track.lrc'), '[00:01.00]Sunrise\n[00:15.00]Here comes morning');
        fixture(
          '-f',
          'lavfi',
          '-i',
          'color=blue:size=32x32',
          '-frames:v',
          '1',
          '-update',
          '1',
          join(album, 'cover.jpg')
        );
      },
      { profiles: [{ name: 'Home' }, { name: 'Guest', folders: [] }] }
    );
    const device = await server.login(),
      me = device.as(1),
      guest = device.as(2);
    const lib = await me.get('music/library');
    assert.equal(lib.tracks.length, 1);
    const { id, art, title, albumId } = lib.tracks[0];
    assert.equal(title, 'Sunrise');
    assert.equal(lib.albums[0].artist, 'Clouds');
    assert.equal(lib.albums[0].id, albumId);
    assert.equal((await guest.get('music/library')).tracks.length, 0);
    await guest.post('music/stream', { id }, 404);
    const lyrics = await me.get('music/lyrics', { id });
    assert.equal(lyrics.synced, true);
    assert.match(lyrics.text, /morning/);
    const image = await server.resource('/music-art/' + art);
    assert.equal(image.status, 200);
    const original = await me.post('music/stream', { id, codecs: ['flac'] });
    assert.equal(original.transcoded, false);
    const lossless = await me.post('music/stream', { id, codecs: ['alac'] });
    assert.equal(lossless.transcoded, true);
    for (let i = 0; i < 6; i++) await me.post('music/stream', { id, codecs: ['flac'], keep: [lossless.url] });
    assert.equal((await server.resource(original.url)).status, 404);
    const bytes = await server.resource(lossless.url, { headers: { Range: 'bytes=0-4095' } });
    assert.equal(bytes.status, 206);
    assert.ok(Buffer.from(await bytes.arrayBuffer()).includes('alac'));
    const created = await me.post('music/playlists/create', { name: 'First light', trackIds: [id] });
    const playlist = { id: created.id };
    await me.post('music/playlists/description', { ...playlist, description: 'For early mornings' });
    await me.post('music/playlists/tracks', { ...playlist, trackIds: [], expected: [] }, 409);
    await guest.post('music/playlists/add', { ...playlist, trackIds: [id] }, 404);
    const payload = Buffer.from(await image.arrayBuffer()).toString('base64');
    const { cover } = await me.post('music/playlists/cover', { ...playlist, image: payload });
    assert.match(cover, /^private\//);
    assert.equal((await server.resource('/music-art/' + cover)).status, 200);
    await me.post('music/pin', { kind: 'playlist', ...playlist, value: true });
    await me.post('music/favourite', { id, value: true });
    await me.post('music/played', { id });
    await me.post('music/listened', { id, seconds: 61 });
    assert.equal((await me.get('wrapped')).musicStats.seconds, 61);
    assert.equal((await guest.get('wrapped')).musicStats, null);
    await device.request('logout', {});
    assert.equal((await server.resource(lossless.url)).status, 404);
    assert.equal((await server.resource('/music-art/' + cover)).status, 404);
    await server.restart();
    const again = (await server.login()).as(1);
    const restored = await again.get('music/library');
    assert.equal(restored.tracks[0].favourite, true);
    assert.equal(restored.tracks[0].plays, 1);
    assert.deepEqual(restored.pins, [{ kind: 'playlist', id: created.id }]);
    assert.equal(restored.playlists[0].description, 'For early mornings');
    const path = '/music-art/' + restored.playlists[0].cover;
    assert.equal((await server.resource(path)).status, 200);
    await again.post('music/playlists/delete', playlist);
    assert.equal((await server.resource(path)).status, 404);
  }
);

test('Music reports finish only the current device’s play, even after a restart or a delayed retry', {
  skip: !ffmpegAvailable,
}, async (t) => {
  const server = await libraryServer(t, async (media) => {
    fixture('-f', 'lavfi', '-i', 'sine=frequency=440:duration=90', '-c:a', 'flac', join(media, 'Song.flac'));
  });
  const tv = (await server.login()).as(1);
  const phone = (await server.login()).as(1);
  const [{ id }] = (await tv.get('music/library')).tracks;
  const seconds = async () => (await tv.get('wrapped')).musicStats?.seconds;

  await tv.post('music/played', { id });
  await phone.post('music/listened', { id, seconds: 17 });
  assert.equal(await seconds(), 90); // Unreported plays default to the song's length.
  await phone.post('music/played', { id });
  await tv.post('music/listened', { id, seconds: 0 });
  await tv.post('music/listened', { id, seconds: 42.34 });
  assert.equal(await seconds(), 132.3);
  await server.restart();
  await tv.post('music/listened', { id, seconds: 65 });
  await phone.post('music/listened', { id, seconds: 37.7 });
  assert.equal(await seconds(), 80);
  await phone.post('music/listened', { id, seconds: 12 });
  assert.equal(await seconds(), 80);

  await tv.post('music/played', { id });
  await tv.post('music/listened', { id, seconds: 160 });
  assert.equal(await seconds(), 170);
  assert.equal((await tv.get('music/library')).tracks[0].plays, 3);

  await phone.post('music/played', { id });
  const later = Date.now() + 6 * 3600000;
  t.mock.method(Date, 'now', () => later);
  await phone.post('music/listened', { id, seconds: 25 });
  assert.equal(await seconds(), 260);
});

test('Only an admin management unlock can scan, edit viewers or revoke a device and stop its streams', async (t) => {
  const server = await libraryServer(t, (media) => writeFile(join(media, 'Spring.mp4'), 'spring'), {
    profiles: [{ name: 'Admin', pin: '1249' }, { name: 'Viewer' }],
  });
  const holder = await server.login(),
    tv = await server.login();
  const ordinary = holder.as(1, (await holder.request('unlock', { profile: 1, pin: '1249' })).key);
  const key = (await holder.request('unlock', { profile: 1, pin: '1249', manage: true })).key;
  const admin = holder.as(1, key);
  await ordinary.get('profiles/devices', {}, 403);
  await ordinary.post('profiles/scan', {}, 403);
  await tv.as(1, key).get('profiles/devices', {}, 403);
  await admin.get('library', {}, 403);
  const devices = await admin.get('profiles/devices');
  assert.equal(devices.length, 2);
  assert.deepEqual(Object.keys(devices[0]).sort(), ['current', 'device', 'id', 'lastSeenMs']);
  await admin.post('profiles/revoke', { device: devices.find((d) => d.current).id }, 404);
  const viewer = tv.as(2);
  const { all } = await viewer.get('library');
  const { play } = await viewer.get('title', { item: all[0].key });
  const stream = await viewer.post('play', play);
  const input = (await admin.get('profiles/manage')).find((p) => p.id === 2);
  await admin.post('profiles/update', { target: 2, input: { ...input, pin: '9632' } });
  await viewer.get('library', {}, 403);
  assert.equal((await server.resource(stream.url)).status, 404);
  await admin.post('profiles/create', { input: { ...input, name: 'Family' } });
  const viewers = await admin.get('profiles/manage');
  assert.equal(viewers[1].pin, 'keep');
  assert.ok(!JSON.stringify(viewers).includes('9632'));
  assert.equal(viewers[2].name, 'Family');
  const unlocked = tv.as(2, (await tv.request('unlock', { profile: 2, pin: '9632' })).key);
  const second = await unlocked.post('play', play);
  await writeFile(join(server.media, 'Autumn.mp4'), 'autumn');
  await admin.post('profiles/scan');
  assert.equal((await unlocked.get('library')).all.length, 2);
  await admin.post('profiles/revoke', { device: devices.find((d) => !d.current).id });
  assert.equal((await server.resource(second.url)).status, 404);
  await tv.request('profiles', null, 401);
  await server.restart();
  assert.equal((await holder.request('profiles')).length, 3);
  await holder.as(2).get('library', {}, 403);
  await tv.request('profiles', null, 401);
});

function movieProvider(requests = []) {
  const movie = {
    id: 672,
    title: 'The Meadow',
    poster_path: '/meadow.jpg',
    backdrop_path: '/wide.jpg',
    release_date: '2019-01-01',
    vote_average: 8.2,
    original_language: 'en',
    genres: [{ id: 18, name: 'Drama' }],
    runtime: 94,
    overview: 'Summer in the valley',
    imdb_id: 'tt0000672',
    images: { posters: [{ file_path: '/summer.jpg' }], backdrops: [{ file_path: '/sun.jpg' }], logos: [] },
    release_dates: {
      results: [
        {
          iso_3166_1: 'US',
          release_dates: [
            { type: 3, certification: 'PG' },
            { type: 4, release_date: '2019-02-01' },
          ],
        },
      ],
    },
    production_companies: [{ name: 'Sky Studio' }],
    credits: { cast: [{ name: 'Robin', character: 'Alex', id: 44 }], crew: [] },
  };
  return async (url) => {
    const { hostname, pathname } = new URL(url);
    requests.push(pathname);
    if (hostname === 'www.omdbapi.com') return Response.json({ Response: 'True', imdbRating: '7.7', Metascore: '74' });
    if (hostname === 'www.wikidata.org')
      return Response.json({
        entities: {
          Q44: {
            claims: {
              P444: [
                {
                  mainsnak: { datavalue: { value: '88%' } },
                  qualifiers: { P447: [{ datavalue: { value: { id: 'Q105584' } } }] },
                },
              ],
              P6127: [{ mainsnak: { datavalue: { value: 'the-meadow' } } }],
            },
          },
        },
      });
    if (hostname === 'letterboxd.com')
      return new Response(
        '<a href="https://www.themoviedb.org/movie/672"></a><script type="application/ld+json">{"@type":"Movie","aggregateRating":{"ratingValue":4.2,"bestRating":5}}</script>'
      );
    if (pathname.endsWith('/external_ids')) return Response.json({ wikidata_id: 'Q44', imdb_id: movie.imdb_id });
    if (pathname.endsWith('/images')) return Response.json(movie.images);
    if (pathname.endsWith('/movie/672')) return Response.json(movie);
    if (/\/movie\/\d+$/.test(pathname))
      return Response.json({ ...movie, id: Number(pathname.split('/').pop()), title: 'Moonlight' });
    const results = Array.from({ length: 35 }, (_, i) => ({
      ...movie,
      id: 672 + i,
      title: i ? 'Meadow ' + i : movie.title,
      genre_ids: [18],
      vote_count: 500 + i,
      popularity: 1200 - i,
    }));
    return Response.json({ results, total_pages: 2 });
  };
}

test('Catalog matches, artwork, ratings, recommendations and edits use provider data without exposing keys', async (t) => {
  const calls = [];
  const server = await libraryServer(
    t,
    async (media) => {
      await writeFile(join(media, 'Unsorted.mp4'), 'movie');
      await writeFile(
        join(media, 'Unsorted.nfo'),
        '<movie><uniqueid type="tmdb">672</uniqueid><ratings><rating name="imdb" max="10"><value>7.9</value></rating></ratings></movie>'
      );
    },
    {
      profiles: [{ name: 'Owner' }, { name: 'Second' }, { name: 'Kids', maturity: 'kids' }],
      tmdbKey: 'private-api-key',
      omdbKey: 'private-omdb-key',
      fetcher: movieProvider(calls),
    }
  );
  const device = await server.login(),
    me = device.as(1),
    second = device.as(2),
    kids = device.as(3);
  const { all } = await until(
    () => me.get('library'),
    (x) => x.all[0].title === 'The Meadow',
    5000
  );
  const item = all[0].key;
  assert.equal(all[0].imdbRating, 7.9);
  assert.equal(all[0].certification, 'PG');
  const title = await me.get('title', { item });
  assert.equal(title.people[0].name, 'Robin');
  assert.ok(!JSON.stringify(title).includes('private-api-key'));
  const ref = { kind: 'movie', id: 672 };
  const scores = await me.get('scores', ref);
  assert.deepEqual([scores.imdb, scores.rt, scores.metacritic, scores.letterboxd], [7.7, 88, 74, 4.2]);
  await me.get('scores', ref);
  assert.equal(calls.filter((v) => v.endsWith('Q44.json')).length, 1);
  await kids.get('scores', ref, 404);
  await kids.get('catalog', ref, 403);
  const artwork = await me.get('shelves/artwork', { item });
  assert.ok(artwork.poster.some((p) => p.endsWith('summer.jpg')));
  await second.get('shelves/artwork', { item }, 403);
  const change = { action: 'edit', keys: [item], patch: { title: 'New name', tags: ['Weekends'] } };
  await second.post('shelves/change', { change }, 403);
  await me.post('shelves/change', { change });
  assert.equal((await second.get('title', { item })).item.title, 'New name');
  await me.post('catalog/saved', { ...ref, value: true });
  assert.equal((await me.get('library')).all[0].myList, true);
  assert.deepEqual(await second.get('catalog/saved'), []);
  await me.post('catalog/ratings', { ...ref, value: 'love' });
  assert.equal((await me.get('catalog/ratings'))[0].value, 'love');
  assert.equal((await second.get('catalog/ratings')).length, 0);
  const following = await me.post('catalog/following', { change: { ...ref, action: 'follow' } });
  assert.equal(following.rules.length, 1);
  assert.equal((await second.get('catalog/following')).rules.length, 0);
  assert.ok((await me.get('catalog', { kind: 'movie', q: 'meadow' })).items.length);
  const discovery = await me.get('catalog/discover', { kind: 'movie' });
  assert.ok(discovery.length > 0);
  const cursor = discovery[0].cursor;
  await second.get('catalog/discover/more', { kind: 'movie', step: 1, cursor }, 410);
  const more = await me.get('catalog/discover/more', { kind: 'movie', step: 1, cursor });
  assert.ok(Array.isArray(more.rows));
});

test(
  'Server downloads require confirmation, respect permission and free space, and keep copies outside the media tree',
  { skip: !ffmpegAvailable },
  async (t) => {
    const options = {
      tmdbKey: 'test',
      fetcher: movieProvider(),
      profiles: [
        { name: 'Parent' },
        { name: 'Viewer', download_mask: 0 },
        { name: 'Restricted', folders: ['Private'] },
      ],
    };
    const server = await libraryServer(
      t,
      async (media, dir) => {
        options.source = join(dir, 'Archive');
        const source = join(options.source, 'movie', '672');
        await mkdir(source, { recursive: true });
        fixture(
          '-f',
          'lavfi',
          '-i',
          'color=size=320x180:rate=8',
          '-t',
          '4',
          '-c:v',
          'libx264',
          '-pix_fmt',
          'yuv420p',
          join(source, '1080p.mp4')
        );
        await symlink(join(source, '1080p.mp4'), join(source, '4K.mp4'));
      },
      options
    );
    const device = await server.login(),
      owner = device.as(1),
      other = (await server.login()).as(1);
    const selection = { id: 672, kind: 'movie', quality: '1080p' };
    assert.equal((await owner.get('catalog/title', selection)).configured, true);
    await device.as(2).post('catalog/request', selection, 403);
    await device.as(3).post('catalog/request', selection, 403);
    await owner.post('catalog/request', { ...selection, id: '../672' }, 400);
    await owner.post('catalog/request', { ...selection, quality: '4K' }, 404);
    const { job } = await owner.post('catalog/request', selection);
    assert.ok(job.confirm && job.copy.bytes > 0);
    await other.post('catalog/decision', { request: job.id, accept: true }, 409);
    await owner.post('catalog/decision', { request: job.id, accept: false });
    assert.equal((await owner.get('library')).all.length, 0);
    const next = await owner.post('catalog/request', selection);
    await owner.post('catalog/decision', { request: next.job.id, accept: true });
    const status = await until(
      () => owner.get('catalog/status'),
      (s) => s.job?.done,
      4000
    );
    assert.equal(status.job.message, 'Added to Library');
    assert.equal(status.transfers[0].percent, 100);
    assert.equal((await device.as(2).get('catalog/status')).transfers.length, 0);
    const imported = (await owner.get('library')).all[0];
    assert.equal(imported.title, 'The Meadow');
    assert.deepEqual(imported.libraries, ['Downloads']);
    assert.equal((await device.as(3).get('library')).all.length, 0);
    const playback = await owner.post('catalog/stream', { ...selection, request: 'stream123' });
    const { url } = await owner.post('play', playback);
    assert.equal((await server.resource(url, { method: 'HEAD' })).status, 200);
    assert.deepEqual(await readdir(server.media), []);
    await server.restart({ reserveBytes: Number.MAX_SAFE_INTEGER });
    assert.equal((await owner.get('library')).all[0].key, imported.key);
    const path = join(options.source, 'movie');
    await mkdir(join(path, '673'));
    await copyFile(join(path, '672', '1080p.mp4'), join(path, '673', '1080p.mp4'));
    await owner.post('catalog/stream', { ...selection, id: 673, request: 'second' }, 409);
    assert.equal((await owner.get('library')).all.length, 1);
  }
);

test(
  'Catalog music downloads take a store ID, validate each track and can be cancelled in progress',
  { skip: !ffmpegAvailable },
  async (t) => {
    const options = {
      profiles: [{ name: 'Parent' }, { name: 'Guest', download_mask: 3 }],
      source: 'https://archive.example/media/',
      sourceToken: 'source-key',
    };
    const paths = [];
    let stalled;
    const server = await libraryServer(
      t,
      async (media, dir) => {
        const file = join(dir, 'preview.flac');
        fixture('-f', 'lavfi', '-i', 'sine=frequency=440:duration=3', '-c:a', 'flac', file);
        const track = await readFile(file);
        options.fetcher = async (url, init) => {
          const { hostname, pathname } = new URL(url);
          if (hostname === 'itunes.apple.com')
            return Response.json({
              results: [
                {
                  wrapperType: 'collection',
                  collectionId: 422,
                  collectionName: 'Sky',
                  artistName: 'Piano',
                  trackCount: 2,
                },
                ...[1, 2].map((n) => ({
                  wrapperType: 'track',
                  kind: 'song',
                  trackId: 810 + n,
                  trackName: 'Song ' + n,
                  artistName: 'Piano',
                  trackNumber: n,
                })),
              ],
            });
          paths.push([hostname, pathname, init.headers.Authorization, init.redirect]);
          if (!pathname.endsWith('.flac')) return new Response(null, { status: 404 });
          const headers = { 'Content-Length': String(track.length) };
          if (init.method === 'HEAD') return new Response(null, { headers });
          if (pathname.endsWith('812.flac') && !stalled) {
            stalled = init.signal;
            return new Response(
              new ReadableStream({
                start(controller) {
                  controller.enqueue(track.subarray(0, 10));
                  init.signal.addEventListener('abort', () => controller.error(new Error('Cancelled')));
                },
              }),
              { headers }
            );
          }
          return new Response(track, { headers });
        };
      },
      options
    );
    const device = await server.login(),
      owner = device.as(1),
      guest = device.as(2);
    const body = { id: '422', quality: 'lossless' };
    await guest.post('music/download', body, 403);
    await owner.post('music/download', { ...body, track: 'not-a-track' }, 400);
    await owner.post('music/download', { ...body, track: '777' }, 404);
    const job = await owner.post('music/download', body);
    await until(
      () => owner.get('music/downloads'),
      () => !!stalled
    );
    await guest.post('music/cancel', { id: job.id }, 404);
    await owner.post('music/cancel', { id: job.id });
    await until(
      () => owner.get('music/downloads'),
      (s) => s.jobs[0]?.state === 'cancelled',
      3000
    );
    assert.equal((await owner.get('music/library')).tracks.length, 0);
    assert.equal(stalled.aborted, true);
    await owner.post('music/download', body);
    const { jobs } = await until(
      () => owner.get('music/downloads'),
      (s) => s.jobs[0]?.state === 'done',
      4000
    );
    assert.equal(jobs[0].filesDone, 2);
    assert.ok(jobs[0].total > 0);
    const lib = await owner.get('music/library');
    assert.equal(lib.albums[0].title, 'Sky');
    assert.equal(lib.tracks.length, 2);
    assert.equal(lib.tracks[0].artist, 'Piano');
    for (const [host, path, header, redirect] of paths) {
      assert.equal(host, 'archive.example');
      assert.match(path, /^\/media\/music\/422\/81[12]\.flac$/);
      assert.equal(header, 'Bearer source-key');
      assert.equal(redirect, 'error');
    }
  }
);

test(
  'Following grants only the current requested title, never general download permission',
  { skip: !ffmpegAvailable },
  async (t) => {
    const options = {
      tmdbKey: 'test',
      fetcher: movieProvider(),
      approvals: true,
      profiles: [
        { name: 'Parent', pin: '1432' },
        { name: 'Viewer', download_mask: 0 },
      ],
    };
    const server = await libraryServer(
      t,
      async (media, dir) => {
        options.source = join(dir, 'Archive');
        const source = join(options.source, 'movie', '672');
        await mkdir(source, { recursive: true });
        fixture(
          '-f',
          'lavfi',
          '-i',
          'color=size=320x180:rate=8',
          '-t',
          '4',
          '-c:v',
          'libx264',
          '-pix_fmt',
          'yuv420p',
          join(source, '1080p.mp4')
        );
      },
      options
    );
    const client = await server.login(),
      guest = client.as(2);
    const { key } = await client.request('unlock', { profile: 1, pin: '1432' });
    const admin = client.as(1, key);
    const title = { kind: 'movie', id: 672 };
    const follow = { ...title, action: 'follow', download: true, quality: '1080p' };
    const pending = await guest.post('catalog/following', { change: follow });
    assert.equal(pending.rules[0].mode, 'request');
    assert.deepEqual(pending.can, []);
    assert.equal(pending.approvals, true);
    const { requests } = await admin.get('catalog/following');
    assert.equal(requests[0].requester, 'Viewer');
    const approve = { ...title, owner: 2, action: 'approve', revision: requests[0].revision };
    await guest.post('catalog/following', { change: approve }, 403);
    await guest.post('catalog/following', { change: follow });
    await admin.post('catalog/following', { change: approve }, 409);
    approve.revision = (await admin.get('catalog/following')).requests[0].revision;
    await admin.post('catalog/following', { change: approve });
    await until(
      () => guest.get('catalog/following'),
      (v) => v.rules[0].status === 'In Library',
      4000
    );
    assert.equal((await guest.get('library')).all[0].title, 'The Meadow');
    assert.equal((await admin.get('catalog/following')).requests.length, 0);
    await guest.post('catalog/request', { ...title, id: 673, quality: '1080p' }, 403);
    await guest.post('catalog/following', { change: { ...title, action: 'unfollow' } });
    assert.equal((await guest.get('catalog/following')).rules.length, 0);
  }
);

test(
  'An episode stream can prepare the next episode, keep copies, and complete a season without duplicates',
  { skip: !ffmpegAvailable },
  async (t) => {
    const options = {
      tmdbKey: 'test',
      fetcher: async (url) => {
        if (new URL(url).pathname.endsWith('/season/1'))
          return Response.json({
            episodes: [1, 2, 3].map((n) => ({
              id: 100 + n,
              episode_number: n,
              season_number: 1,
              name: 'Day ' + n,
              runtime: 1,
              air_date: '2024-04-01',
            })),
          });
        return Response.json({
          id: 55,
          name: 'Journey',
          first_air_date: '2024-04-01',
          genres: [],
          status: 'Ended',
          seasons: [{ season_number: 1, episode_count: 3, name: 'Week one' }],
        });
      },
    };
    const server = await libraryServer(
      t,
      async (media, dir) => {
        options.source = join(dir, 'Source');
        const base = join(options.source, 'tv', '55', '1');
        for (const episode of ['1', '2', '3']) {
          const folder = join(base, episode);
          await mkdir(folder, { recursive: true });
          fixture(
            '-f',
            'lavfi',
            '-i',
            'color=size=320x180:rate=8',
            '-t',
            '4',
            '-c:v',
            'libx264',
            '-pix_fmt',
            'yuv420p',
            join(folder, '1080p.mp4')
          );
        }
      },
      options
    );
    const me = (await server.login()).as(1);
    const pick = { kind: 'tv', id: 55, season: 1, quality: '1080p' };
    await me.post('catalog/request', { ...pick, episode: 4 }, 409);
    const selected = await me.post('catalog/stream', { ...pick, episode: 1, request: 'stream123' });
    const stream = await me.post('play', selected);
    assert.equal(stream.keepEpisodes, true);
    const next = await me.post('play/next', { token: stream.token });
    assert.ok(next.ready.id !== selected.id);
    assert.match(next.ready.label, /E2/);
    const declined = await me.post('catalog/request', { ...pick, fullSeason: true });
    await me.post('catalog/decision', { request: declined.job.id, accept: false });
    const temporary = await me.post('play', selected);
    assert.equal(temporary.keepEpisodes, true, 'Declining a season must not save earlier streams');
    await me.post('play/keep', { token: temporary.token });
    const { job } = await me.post('catalog/request', { ...pick, fullSeason: true });
    assert.equal(job.copy.skipped, 2);
    assert.equal(job.copy.episodes, 1);
    await me.post('catalog/decision', { request: job.id, accept: true });
    await until(
      () => me.get('catalog/status'),
      (s) => s.job?.done
    );
    await server.restart();
    const { all } = await me.get('library');
    assert.equal(all.length, 1);
    const title = await me.get('title', { item: all[0].key });
    assert.equal(title.episodes.length, 3);
    const resumed = await me.post('play', selected);
    assert.equal(resumed.keepEpisodes, false);
    assert.equal(resumed.next.id, next.ready.id);
  }
);

test('Trailer grants relay only the selected catalog video, honor ranges and expire on logout', async (t) => {
  const calls = [],
    lookups = [];
  const title = { kind: 'movie', id: 410 };
  let bad = false;
  const server = await libraryServer(t, async () => {}, {
    profiles: [{ name: 'Family' }, { name: 'Young', maturity: 'kids' }],
    tmdbKey: 'test',
    fetcher: async (value, options) => {
      const url = new URL(value);
      if (url.pathname.endsWith('/videos'))
        return Response.json({
          results: [
            { site: 'YouTube', type: 'Trailer', key: '../unsafe' },
            { site: 'YouTube', type: 'Trailer', key: 'aXn8lK_82m0', official: true, iso_639_1: 'en' },
          ],
        });
      calls.push({ url, options });
      return new Response('abc', {
        status: 206,
        headers: { 'Content-Length': '3', 'Content-Range': 'bytes 1-3/15', 'Accept-Ranges': 'bytes' },
      });
    },
    trailerResolver: async (key, progressive) => {
      lookups.push(key);
      const video = {
        url: bad ? 'https://invalid.example/video' : 'https://rr1.googlevideo.com/video?secret=trailer',
        vcodec: 'avc1.42E01E',
        acodec: 'none',
        ext: 'mp4',
        height: 720,
      };
      const audio = { url: 'https://rr1.googlevideo.com/audio', ext: 'm4a', acodec: 'mp4a.40.2' };
      return progressive ? { ...video, acodec: audio.acodec } : { requested_formats: [video, audio] };
    },
  });
  const device = await server.login();
  const viewer = device.as(1);
  await device.as(2).post('catalog/trailer', title, 403);
  const pair = await viewer.post('catalog/trailer', title);
  assert.ok(pair.audioUrl);
  assert.equal(pair.videoCodec, 'avc1.42E01E');
  assert.equal(JSON.stringify(pair).includes('secret='), false);
  for (const url of [pair.videoUrl, pair.audioUrl]) {
    const result = await server.resource(url, { headers: { Range: 'bytes=1-3', 'X-TF-Token': 'not-forwarded' } });
    assert.equal(result.status, 206);
    assert.equal(result.headers.get('content-range'), 'bytes 1-3/15');
    assert.equal(await result.text(), 'abc');
  }
  assert.deepEqual(
    calls.map((c) => c.url.pathname),
    ['/video', '/audio']
  );
  assert.deepEqual(calls[0].options.headers, { Range: 'bytes=1-3' });
  assert.equal(calls[0].options.redirect, 'error');
  assert.equal((await server.resource(pair.videoUrl + '/invalid')).status, 404);
  assert.equal((await server.resource(pair.videoUrl, { headers: { Range: 'bytes=1-2,4-6' } })).status, 416);
  const other = await viewer.post('catalog/trailer', title);
  assert.notEqual(other.videoUrl, pair.videoUrl);
  assert.deepEqual(lookups, ['aXn8lK_82m0']);
  const fallback = await viewer.post('catalog/trailer', { ...title, progressive: true });
  assert.equal(fallback.audioUrl, null);
  assert.equal((await server.resource(fallback.videoUrl.replace('/video', '/audio'))).status, 404);
  bad = true;
  await viewer.post('catalog/trailer', { ...title, refresh: true }, 404);
  await device.request('logout', {});
  assert.equal((await server.resource(pair.videoUrl)).status, 404);
  assert.equal(calls.length, 2);
});

test('Season folders, episode filenames, specials and combined releases are grouped as on desktop', async (t) => {
  const server = await libraryServer(t, async (media) => {
    for (const rel of [
      'North/Season 1/S01E01.mkv',
      'North/Season 02/North.2x02.Flight.mp4',
      'North/Season 02/03 - Arrival.mp4',
      'North/Season 02/North.S02E04E05.mkv',
      'North/Specials/S00E01.mkv',
      'South/Season 02/S02E01.mkv',
    ]) {
      const [show, season, file] = rel.split('/');
      await mkdir(join(media, 'TV', show, season), { recursive: true });
      await writeFile(join(media, 'TV', show, season, file), 'media');
    }
    await writeFile(
      join(media, 'TV', 'North', 'Season 02', '03 - Arrival.nfo'),
      '<episodedetails><title>Arrival</title></episodedetails>'
    );
    await writeFile(join(media, 'TV', 'North', 'clearlogo.png'), 'series logo');
    await writeFile(join(media, 'TV', 'North', 'Season 02', '03 - Arrival-thumb.jpg'), 'episode still');
    await writeFile(join(media, 'Orion S01E01.mp4'), 'media');
    await writeFile(join(media, 'Orion-poster.jpg'), 'flat poster');
    await writeFile(join(media, 'Orion-fanart.jpg'), 'flat backdrop');
    await writeFile(join(media, 'Dune.2021.1080p.BluRay.mp4'), 'film');
  });
  const me = (await server.login()).as(1);
  const { all } = await me.get('library');
  assert.deepEqual(all.map((i) => i.title).sort(), ['Dune', 'North', 'Orion', 'South']);
  const orion = all.find((i) => i.title === 'Orion');
  assert.equal(await (await server.resource(orion.poster)).text(), 'flat poster');
  assert.equal(await (await server.resource(orion.backdrop)).text(), 'flat backdrop');
  assert.equal(await (await server.resource(all.find((i) => i.title === 'North').logo)).text(), 'series logo');
  assert.equal(all.find((i) => i.kind === 'movie').year, 2021);
  const { episodes } = await me.get('title', { item: all.find((i) => i.title === 'North').key });
  assert.deepEqual(
    episodes.map((e) => [e.season, e.episode]),
    [
      [0, 1],
      [1, 1],
      [2, 2],
      [2, 3],
      [2, 4],
    ]
  );
  assert.deepEqual(
    episodes.slice(2).map((e) => e.title),
    ['Flight', 'Arrival', 'Episodes 4–5']
  );
  assert.equal(await (await server.resource(episodes[3].still)).text(), 'episode still');
});

test('Daily broadcasts use the host season and episode numbers and a new air date refreshes cached metadata', async (t) => {
  const seasons = [];
  let folder;
  const server = await libraryServer(
    t,
    async (media) => {
      folder = join(media, 'Daily Theater');
      await mkdir(folder);
      await writeFile(join(folder, 'tvshow.nfo'), '<tvshow><uniqueid type="tmdb">41</uniqueid></tvshow>');
      await writeFile(join(folder, 'Daily.Theater.2025.03.03.mp4'), 'video');
    },
    {
      tmdbKey: 'test',
      fetcher: async (url) => {
        const path = new URL(url).pathname;
        if (path.endsWith('/tv/41'))
          return Response.json({
            id: 41,
            name: 'Daily Theater',
            number_of_seasons: 4,
            genres: [],
            status: 'Returning Series',
          });
        const season = Number(path.split('/').pop());
        seasons.push(season);
        return Response.json({
          episodes: [
            {
              id: 40 + season,
              season_number: season,
              episode_number: 7,
              name: 'Premier ' + season,
              air_date: season === 4 ? '2025-03-03' : '2024-09-09',
              runtime: 20,
            },
          ],
        });
      },
    }
  );
  const read = async () => {
    const viewer = (await server.login()).as(1);
    const { all } = await viewer.get('library');
    const detail = () => viewer.get('title', { item: all[0].key });
    const result = await until(detail, (v) => v.episodes.every((e) => e.season < 5));
    return result.episodes.map((e) => [e.season, e.episode, e.title]);
  };
  assert.deepEqual(await read(), [[4, 7, 'Premier 4']]);
  assert.deepEqual(seasons, [4]);
  await writeFile(join(folder, 'Daily.Theater.2024.09.09.mp4'), 'video');
  await server.restart();
  assert.deepEqual(await read(), [
    [3, 7, 'Premier 3'],
    [4, 7, 'Premier 4'],
  ]);
  assert.deepEqual(seasons, [4, 4, 3]);
});

test(
  'The packaged audio worker finds the same opening after different recaps and reuses it on restart',
  {
    skip: !ffmpegAvailable || !existsSync(new URL('./audio.wasm', import.meta.url)),
  },
  async (t) => {
    const rate = 22050;
    function melody(seconds, seed) {
      const pcm = Buffer.alloc(rate * seconds * 2);
      let pitch = 0;
      for (let i = 0; i < rate * seconds; i++) {
        if (i % 4096 === 0) {
          seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
          pitch = 320 + (seed % 1300);
        }
        pcm.writeInt16LE(Math.round(12000 * Math.sin((2 * Math.PI * pitch * i) / rate)), 2 * i);
      }
      return pcm;
    }
    const starts = [5, 13];
    const server = await libraryServer(t, async (media, dir) => {
      for (const [i, start] of starts.entries()) {
        const path = join(dir, 'audio.pcm');
        await writeFile(path, Buffer.concat([melody(start, i + 1), melody(28, 777), melody(20, i + 10)]));
        fixture(
          '-f',
          'lavfi',
          '-i',
          'color=size=160x90:rate=8',
          '-f',
          's16le',
          '-ar',
          String(rate),
          '-ac',
          '1',
          '-i',
          path,
          '-c:v',
          'libx264',
          '-preset',
          'ultrafast',
          '-c:a',
          'aac',
          '-shortest',
          join(media, 'Cloud S01E0' + (i + 1) + '.mp4')
        );
      }
    });
    const db = new DatabaseSync(join(server.data, 'server.sqlite'));
    t.after(() => db.close());
    const entries = () => db.prepare("SELECT rowid,value FROM state WHERE area='intros' ORDER BY key").all();
    const records = await until(entries, (rows) => rows.length === 2, 30000);
    async function check() {
      const viewer = (await server.login()).as(1);
      const { all } = await viewer.get('library');
      const { episodes } = await viewer.get('title', { item: all[0].key });
      assert.equal(episodes.length, 2);
      for (const [i, ep] of episodes.entries()) {
        const stream = await viewer.post('play', { type: 'episode', id: ep.id, formats: ['mp4:h264:aac'] });
        const intro = stream.segments.find((s) => s.kind === 'intro');
        assert.equal(intro?.source, 'audio');
        assert.ok(Math.abs(intro.start - starts[i]) < 1.5, JSON.stringify(intro));
        assert.ok(Math.abs(intro.end - starts[i] - 28) < 1.5, JSON.stringify(intro));
      }
    }
    await check();
    await server.restart();
    await check();
    assert.deepEqual(entries(), records);
    await server.restart({ detectIntros: false });
    const viewer = (await server.login()).as(1);
    const { all } = await viewer.get('library');
    const { play } = await viewer.get('title', { item: all[0].key });
    const { segments } = await viewer.post('play', play);
    assert.deepEqual(segments, []);
  }
);

test(
  'HDR conversions produce playable segments and color-correct timeline previews',
  { skip: !ffmpegAvailable },
  async (t) => {
    const filters = execFileSync('ffmpeg', ['-hide_banner', '-filters'], { encoding: 'utf8' });
    if (!/\s+zscale\s/.test(filters) || !/\s+tonemap\s/.test(filters)) return t.skip('FFmpeg lacks HDR filters');
    const server = await libraryServer(t, async (media) => {
      fixture(
        '-f',
        'lavfi',
        '-i',
        'testsrc2=size=320x180:rate=12',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=410',
        '-t',
        '12',
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-pix_fmt',
        'yuv420p10le',
        '-color_primaries',
        'bt2020',
        '-color_trc',
        'smpte2084',
        '-colorspace',
        'bt2020nc',
        '-c:a',
        'aac',
        join(media, 'Glacier.mp4')
      );
    });
    const user = await server.login();
    const owner = user.as(1);
    const { all } = await owner.get('library');
    const { play } = await owner.get('title', { item: all[0].key });
    const stream = await owner.post('play', { id: play.id, type: 'movie', formats: ['mp4:h264:aac'] });
    assert.equal(stream.mode, 'hls');
    assert.match(await (await server.resource(stream.url)).text(), /#EXTM3U/);
    const preview = await owner.post('play/preview', { token: stream.token, time: 6 });
    assert.equal(Buffer.from(preview.jpeg, 'base64').readUInt16BE(), 0xffd8);
    await user.request('stop', { token: stream.token });
  }
);

test('Only abandoned, registered playback workspaces are reclaimed when scans are disabled', async (t) => {
  const service = await libraryServer(t, async () => {});
  const db = new DatabaseSync(join(service.data, 'server.sqlite'));
  const register = db.prepare("INSERT INTO state VALUES('workspace',0,?,?)");
  const old = '1'.repeat(40),
    recent = '2'.repeat(40),
    unknown = '3'.repeat(40);
  for (const key of [old, recent, unknown]) {
    const path = join(service.data, 'playback-' + key);
    await mkdir(path);
    await writeFile(join(path, 'clip.ts'), 'temporary');
  }
  register.run(old, JSON.stringify(Date.now() - 49 * 3600000));
  register.run(recent, JSON.stringify(Date.now()));
  db.close();
  await service.restart();
  assert.equal(existsSync(join(service.data, 'playback-' + old)), false);
  for (const key of [recent, unknown])
    assert.equal(await readFile(join(service.data, 'playback-' + key, 'clip.ts'), 'utf8'), 'temporary');
});

test('Upgrading an existing share preserves collection membership, episode clips, progress and access rules', async (t) => {
  const upgraded = await libraryServer(
    t,
    async (media, root) => {
      const data = join(root, 'data');
      await mkdir(data);
      await mkdir(join(media, 'TV', 'Sunset', 'Season 2'), { recursive: true });
      const db = new DatabaseSync(join(data, 'server.sqlite'));
      db.exec(
        'CREATE TABLE files(id INTEGER PRIMARY KEY, path TEXT UNIQUE); CREATE TABLE preferences(profile INTEGER PRIMARY KEY,value TEXT); CREATE TABLE progress(profile INTEGER,id INTEGER,seconds REAL,duration REAL,stamp INTEGER, PRIMARY KEY(profile,id))'
      );
      const before = [
        'Film.mp4',
        '/movie:1',
        'Moon.2x08.mp4',
        '/movie:3',
        'Night.2018.S01E01.mp4',
        '/tv::night',
        join('TV', 'Sunset', 'Season 2', '02 - Flight.mp4'),
        '/movie:7',
        join('TV', 'Sunset', 'Season 2', 'S02E01.mp4'),
        '/tv:TV:season 2',
      ];
      for (const [i, f] of before.entries()) {
        db.prepare('INSERT INTO files VALUES(?,?)').run(i + 1, f);
        if (!f.startsWith('/')) await writeFile(join(media, f), 'video');
      }
      db.prepare('INSERT INTO progress VALUES(1,3,43,200,?)').run(Date.now());
      const list = {
        id: 1234,
        version: 1,
        name: 'Movie night',
        owner: 1,
        members: ['movie-1', 'movie-3', 'tv-6', 'movie-7', 'tv-10'],
        cover: 'tv-6',
        shared: true,
      };
      db.prepare('INSERT INTO preferences VALUES(1,?)').run(
        JSON.stringify({ lists: [list], settings: { order: [], hidden: [], pins: [1234] }, art: {}, people: [] })
      );
      db.close();
    },
    { profiles: [{ name: 'Home' }, { name: 'Guest', folders: ['TV'] }] }
  );
  for (let pass = 0; pass < 2; pass++) {
    if (pass) await upgraded.restart();
    const device = await upgraded.login();
    const me = device.as(1);
    const { all } = await me.get('library');
    const item = (name) => all.find((t) => t.title === name);
    const old = await me.get('shelves');
    assert.deepEqual(old.lists[0].members, [
      item('Film').key,
      'episode-3',
      item('Night').key,
      'episode-7',
      item('Sunset').key,
    ]);
    assert.equal(old.lists[0].cover, item('Night').key);
    assert.deepEqual(old.settings.pins, [1234]);
    const guest = await device.as(2).get('shelves');
    assert.deepEqual(guest.lists[0].members, ['episode-7', item('Sunset').key]);
    assert.equal(guest.lists[0].cover, undefined);
    assert.equal((await me.get('title', { item: item('Moon').key })).play.resume, 43);
  }
});
