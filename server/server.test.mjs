import { test } from 'node:test';
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { execFileSync, spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { chmod, cp, copyFile, mkdtemp, rename, rm, mkdir, writeFile, symlink, readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { executable, startServer } from './test-host.mjs';
import { desktopExport } from './test-backup.mjs';
import { checkSharedHost } from '../tests/shared-host.mjs';

const ffmpegAvailable = !spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).error;
const fixture = (...args) => execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-y', ...args], { timeout: 20000 });

test('Only one running server can use a data folder, including a second port or path alias', async (t) => {
  const server = await libraryServer(t, async (media) => writeFile(join(media, 'Only.mp4'), 'movie'));
  const owner = (await server.login()).as(1);
  const { media, data } = server;
  const settings = { media, data, port: 0, code: '043743' };
  const second = await startServer({ ...settings, data: data + '-other' });
  try {
    assert.notEqual(second.address().port, 0);
    const duplicate = async () => {
      const other = await startServer({ ...settings, data: data + '/.' });
      await other.close();
    };
    await assert.rejects(duplicate(), /already using this data folder/);
    assert.equal((await owner.get('library')).all.length, 1);
    await server.close();
    const previous = 'a'.repeat(40);
    const owned = join(data, 'playback-' + previous);
    const unregistered = join(data, 'playback-' + 'b'.repeat(40));
    await mkdir(owned);
    await mkdir(unregistered);
    const db = new DatabaseSync(join(data, 'server.sqlite'));
    try {
      db.prepare('INSERT INTO state(area,owner,key,value) VALUES(?,?,?,?)')
        .run('workspace', 0, previous, JSON.stringify({ leased: true }));
    } finally {
      db.close();
    }
    await server.restart();
    assert.equal(existsSync(owned), false);
    assert.equal(existsSync(unregistered), true);
    assert.equal((await owner.get('library')).all.length, 1);
  } finally {
    await second.close();
  }
});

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

test(
  'Moved movies retain progress and lists without passing them to replacements or another folder grant',
  { skip: !ffmpegAvailable },
  async (t) => {
    const server = await libraryServer(
      t,
      async (media) => {
        const source = join(media, 'Movies');
        await mkdir(source);
        fixture(
          '-f',
          'lavfi',
          '-i',
          'color=blue:size=160x90:rate=1',
          '-t',
          '120',
          '-c:v',
          'libx264',
          join(source, 'Main.mp4')
        );
        await writeFile(join(source, 'Main.nfo'), '<movie><title>Harbor</title><tmdbid>4242</tmdbid></movie>');
      },
      { profiles: [{ name: 'Owner' }, { name: 'Movies only', folders: ['Movies'] }] }
    );
    const device = await server.login(),
      owner = device.as(1),
      guest = device.as(2);
    const original = (await owner.get('library')).all[0];
    const item = original.key;
    const play = (await owner.get('title', { item })).play;
    const target = { type: 'movie', id: play.id, native: true };
    const { token } = await owner.post('play', target);
    await owner.post('progress', { ...target, token, time: 42, duration: 120, watched: 2 });
    await owner.post('stop', { token });
    await owner.post('mylist', { kind: 'movie', id: play.id, value: true });
    await rename(join(server.media, 'Movies'), join(server.media, 'Classics'));
    await owner.post('admin/scan');
    await until(
      () => guest.get('library'),
      (l) => l.all.length === 0
    );
    await guest.get('title', { item }, 404);
    assert.equal((await owner.get('title', { item })).play.resume, 42);
    await server.close();
    const reused = join(server.media, 'Movies');
    await mkdir(reused);
    fixture(
      '-f',
      'lavfi',
      '-i',
      'color=red:size=160x90:rate=1',
      '-t',
      '120',
      '-c:v',
      'libx264',
      join(reused, 'Main.mp4')
    );
    await writeFile(join(reused, 'Main.nfo'), '<movie><title>Orbit</title><tmdbid>7281</tmdbid></movie>');
    await server.restart();
    const lib = await owner.get('library');
    const moved = lib.all.find((t) => t.tmdbId === 4242);
    const other = lib.all.find((t) => t.tmdbId === 7281);
    assert.equal(moved.key, item);
    assert.equal(moved.myList, true);
    assert.deepEqual(
      lib.rows[0].items.map((t) => t.key),
      [item]
    );
    assert.equal((await owner.get('title', { item })).play.resume, 42);
    assert.notEqual(other.key, item);
    assert.equal(other.myList, false);
    assert.equal((await owner.get('title', { item: other.key })).play.resume, 0);
    assert.deepEqual(
      (await guest.get('library')).all.map((t) => t.key),
      [other.key]
    );
    assert.equal((await owner.get('activity')).rows[0].key, item);
  }
);

test('Verified moves keep playback edits, downloaded captions, optimized files and existing offline receipts', {
  skip: !ffmpegAvailable,
}, async (t) => {
  const movie = (path, color) => fixture('-f', 'lavfi', '-i', 'color=' + color + ':size=160x90:rate=3',
    '-f', 'lavfi', '-i', 'sine=frequency=330', '-t', '30', '-c:v', 'libx264', '-c:a', 'aac', path);
  const nfo = '<movie><title>Harbor</title><tmdbid>4242</tmdbid></movie>';
  const server = await libraryServer(t, async (media) => {
    movie(join(media, 'Harbor.mp4'), 'blue');
    await writeFile(join(media, 'movie.nfo'), nfo);
  }, {
    subtitleKey: 'fixture',
    fetcher: async (url) => {
      const { pathname } = new URL(url);
      if (pathname === '/api/v1/subtitles') return Response.json({ data: [
        { attributes: { release: 'Harbor', language: 'es', moviehash_match: true, files: [{ file_id: 45 }] } },
      ] });
      if (pathname === '/api/v1/download') return Response.json({ link: 'https://download.opensubtitles.com/sub.srt' });
      if (pathname === '/sub.srt') return new Response('1\n00:00:00,000 --> 00:00:05,000\nHello\n');
      return new Response(null, { status: 404 });
    },
  });
  const owner = (await server.login()).as(1);
  const item = (await owner.get('library')).all[0].key;
  const target = { type: 'movie', id: (await owner.get('title', { item })).play.id, native: true };
  const { token } = await owner.post('play', target);
  const { results } = await owner.post('play/subtitles', { token, language: 'es' });
  await owner.post('play/subtitles/select', { token, fileId: results[0].fileId });
  await owner.post('stop', { token });
  const { mediaVersion, sourceVersion } = await owner.post('download', target);
  const saved = { ...target, mediaVersion, sourceVersion };
  const { segments } = await owner.post('admin/markers', { ...target, segments: [{ kind: 'intro', start: 1, end: 8 }] });
  await owner.post('shelves/files', { item, height: 480 });
  const [optimized] = await until(() => owner.post('shelves/files', { item }), (v) => v.length > 0);
  const verify = async () => {
    const stream = await owner.post('play', target);
    assert.deepEqual(stream.segments, segments);
    assert.equal(stream.subTracks[0].lang, 'es');
    assert.deepEqual((await owner.get('shelves/index')).facts['movie:4242'].subtitles, ['es']);
    assert.equal(stream.mediaVersion, mediaVersion);
    await owner.post('stop', { token: stream.token });
    const offline = await owner.post('offline/start', saved);
    await owner.post('stop', { token: offline.token });
    const [variant] = await owner.post('shelves/files', { item, height: 480 });
    assert.equal(variant.alternate, optimized.alternate);
    assert.equal((await readdir(join(server.data, 'optimized'))).length, 1);
  };
  await verify();
  await server.close();
  const renamed = join(server.media, 'Moved.mp4');
  await rename(join(server.media, 'Harbor.mp4'), renamed);
  await server.restart();
  await verify();
  await server.close();
  await rename(renamed, renamed + '.original');
  await copyFile(renamed + '.original', renamed);
  await server.restart();
  await verify();
  await owner.post('progress', { ...saved, at: Date.now(), time: 14, duration: 30 });
  await server.close();
  movie(renamed, 'red');
  await server.restart();
  assert.equal((await owner.get('title', { item })).play.resume, 14);
  await owner.post('offline/start', saved, 409);
  const replacement = await owner.post('play', target);
  assert.deepEqual(replacement.segments, []);
  assert.deepEqual(replacement.subTracks, []);
  assert.deepEqual((await owner.get('shelves/index')).facts['movie:4242'].subtitles, []);
  assert.deepEqual(await owner.post('shelves/files', { item }), []);
});

test('Temporary outages retain offline progress and defer automatic copies until a complete scan', {
  skip: !ffmpegAvailable,
}, async (t) => {
  const options = { fetcher: movieProvider(), tmdbKey: 'fixture' };
  const server = await libraryServer(t, async (media, dir) => {
    options.source = join(dir, 'Archive');
    const folder = join(options.source, 'movie', '672');
    await mkdir(folder, { recursive: true });
    fixture('-f', 'lavfi', '-i', 'color=size=320x180:rate=3', '-t', '120', '-c:v', 'libx264', join(media, 'Original.mp4'));
    await writeFile(join(media, 'Original.nfo'), '<movie><tmdbid>672</tmdbid></movie>');
    await copyFile(join(media, 'Original.mp4'), join(folder, '1080p.mp4'));
  }, options);
  const owner = (await server.login()).as(1);
  const item = (await owner.get('library')).all[0].key;
  const target = (await owner.get('title', { item })).play;
  const { mediaVersion, sourceVersion } = await owner.post('download', target);
  const report = { ...target, mediaVersion, sourceVersion, at: Date.now(), time: 41, duration: 120 };
  const follow = { id: 672, kind: 'movie', action: 'follow', download: true, quality: '1080p' };
  await owner.post('catalog/following', { change: follow });
  const rule = async () => (await owner.get('catalog/following')).rules[0];
  const { nextCheck } = await until(rule, r => r.status === 'In Library');
  await server.close();
  await rename(server.media, server.media + '-unplugged');
  // Docker and Unix mounts may leave an empty directory behind.
  if (process.platform !== 'win32') await mkdir(server.media);
  await server.setClock(nextCheck + 1000);
  await server.restart();
  await until(rule, r => r.status === 'Waiting for media folders');
  assert.equal((await owner.post('admin/status')).scanWarnings, 1);
  const blocked = await owner.post('progress', report, 503);
  assert.equal(blocked.error, 'Waiting for the media folder.');
  await owner.post('offline/start', report, 503);
  assert.deepEqual((await owner.get('library')).all, []);
  if (process.platform !== 'win32') await rm(server.media, { recursive: true });
  await rename(server.media + '-unplugged', server.media);
  await server.setClock(nextCheck + 61_000);
  await owner.post('admin/scan');
  await until(rule, r => r.status === 'In Library');
  await owner.post('progress', report);
  assert.equal((await owner.get('title', { item })).play.resume, 41);
  assert.equal((await owner.post('admin/status')).videoCount, 1);
  assert.deepEqual(await readdir(join(server.data, 'downloads')).catch(() => []), []);
});

test('Optimization respects reserved storage and reclaims only idle, server-created copies', {
  skip: !ffmpegAvailable,
}, async (t) => {
  const server = await libraryServer(t, async (media) => {
    fixture('-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=5', '-t', '12', '-c:v', 'libx264', join(media, 'Film.mp4'));
  });
  const folder = join(server.data, 'optimized');
  const original = join(server.media, 'Film.mp4');
  const bytes = await readFile(original);
  const owner = (await server.login()).as(1);
  const item = (await owner.get('library')).all[0].key;
  const target = (await owner.get('title', { item })).play;
  await server.restart({ reserveBytes: Number.MAX_SAFE_INTEGER });
  const denied = await owner.post('shelves/files', { item, height: 480 }, 409);
  assert.match(denied.error, /free space/);
  assert.deepEqual(await readdir(folder), []);
  await server.restart();
  const optimize = async height => {
    await owner.post('shelves/files', { item, height });
    const ready = await until(() => owner.post('shelves/files', { item }), files => files.some(f => f.label.endsWith(height+'p')));
    return ready.find(f => f.label.endsWith(height+'p')).alternate;
  };
  const used = await optimize(480);
  const idle = await optimize(720);
  const path = id => join(folder, id + '.mp4');
  const other = path('d'.repeat(64));
  await writeFile(other, 'personal');
  const at = Date.now();
  const days = d => server.setClock(at + d * 86400_000);
  await days(29);
  const viewer = (await server.login()).as(1);
  const stream = await viewer.post('play', { ...target, native: true, alternate: used });
  await viewer.post('stop', { token: stream.token });
  await days(31);
  await server.restart();
  assert.equal(existsSync(path(used)), true);
  assert.equal(existsSync(path(idle)), false);
  // Edit between the sample windows, preserving the file length.
  const changed = await readFile(path(used));
  assert.ok(changed.length > 3 * 16384);
  changed[16384] ^= 1;
  await writeFile(path(used), changed);
  await days(62);
  await server.restart();
  assert.deepEqual(await readFile(path(used)), changed);
  assert.equal(await readFile(other, 'utf8'), 'personal');
  assert.deepEqual(await readFile(original), bytes);
});

test('An offline media root or archive can return without replacing the library or restarting again', async (t) => {
  const options = {};
  const server = await libraryServer(
    t,
    async (media, dir) => {
      options.source = join(dir, 'Archive');
      await writeFile(join(media, 'Harbor.mp4'), 'sample');
      await writeFile(join(media, 'Harbor.nfo'), '<movie><title>Harbor</title><tmdbid>4242</tmdbid></movie>');
    },
    options
  );
  const owner = (await server.login()).as(1);
  const first = (await owner.get('library')).all[0];
  const selection = { kind: 'movie', id: 4242 };
  assert.equal((await owner.get('catalog/title', selection)).configured, false);
  await owner.post('mylist', { kind: 'movie', id: Number(first.key.split('-')[1]), value: true });
  await server.close();
  await rename(server.media, server.media + '-offline');
  await server.restart();
  assert.equal((await owner.post('admin/status')).scanWarnings, 1);
  assert.deepEqual((await owner.get('library')).all, []);
  assert.ok(!existsSync(server.media));
  await rename(server.media + '-offline', server.media);
  await mkdir(options.source);
  await owner.post('admin/scan');
  await until(
    () => owner.post('admin/status'),
    (s) => s.videoCount === 1 && !s.scanning && !s.scanWarnings
  );
  const restored = (await owner.get('library')).all[0];
  assert.equal(restored.key, first.key);
  assert.equal(restored.myList, true);
  assert.equal((await owner.get('catalog/title', selection)).configured, true);
});

test(
  'An unreadable subfolder does not block rescanning healthy siblings or restarting',
  {
    skip: process.platform === 'win32' || process.getuid?.() === 0,
  },
  async (t) => {
    const server = await libraryServer(t, async (media) => {
      await mkdir(join(media, 'Private'));
      await writeFile(join(media, 'Private', 'Hidden.mp4'), 'copy');
      await writeFile(join(media, 'First.mp4'), 'one');
    });
    const owner = (await server.login()).as(1);
    const original = (await owner.get('library')).all.find((t) => t.title === 'Hidden');
    const blocked = join(server.media, 'Private');
    await chmod(blocked, 0);
    try {
      await mkdir(join(server.media, 'New'));
      await writeFile(join(server.media, 'New', 'Hidden.mp4'), 'copy');
      await owner.post('admin/scan');
      await until(
        () => owner.post('admin/status'),
        (s) => s.scanWarnings === 1 && !s.scanning
      );
      await server.restart();
      const available = (await owner.get('library')).all;
      assert.equal(available.length, 2);
      assert.ok(available.every((t) => t.key !== original.key));
      assert.equal((await owner.post('admin/status')).scanWarnings, 1);
    } finally {
      await chmod(blocked, 0o700);
    }
    await owner.post('admin/scan');
    await until(
      () => owner.post('admin/status'),
      (s) => s.videoCount === 3 && !s.scanning && !s.scanWarnings
    );
    assert.ok((await owner.get('library')).all.some((t) => t.key === original.key));
  }
);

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
  return { media, data, login, close, restart, setClock: (ms) => server.setClock(ms), resource: (path, init) => fetch(origin + path, init) };
}

test('A desktop export imports once, retaining profile boundaries, history, collections and music', async (t) => {
  let run;
  const server = await libraryServer(t, async (media, dir) => {
    const backup = join(dir, 'Home theatre.truongflix-backup');
    const config = join(dir, 'settings.json');
    const data = join(dir, 'data');
    await writeFile(config, JSON.stringify({ TF_CODE: '043743', TF_DATA: data, TF_MEDIA: media }));
    for (const name of ['Films', 'Shows', 'Music']) await mkdir(join(media, name));
    await writeFile(join(media, 'Films', 'Café.mp4'), 'film');
    await writeFile(join(media, 'Films', 'Long cut.mp4'), 'longer');
    await writeFile(join(media, 'Films', 'Changed.mp4'), 'different bytes');
    await writeFile(join(media, 'Shows', 'Orbit S01E01.mkv'), 'show');
    await writeFile(join(media, 'Music', 'Radio.mp3'), 'song');
    await writeFile(join(media, 'Twin.mp4'), 'twin');
    run = (...flags) => spawnSync(executable, ['--config', config, '--import-desktop', backup, ...flags],
      { encoding: 'utf8', timeout: 30000 });
    const source = desktopExport(backup);
    assert.match(run().stderr, /desktop backup/);
    source.exec('PRAGMA application_id=0x54524658; PRAGMA user_version=9');
    assert.match(run().stderr, /desktop backup/);
    source.exec('PRAGMA user_version=2');
    source.exec("ALTER TABLE watch_log ADD COLUMN excluded_seconds REAL DEFAULT 0; UPDATE watch_log SET excluded_seconds=35 WHERE hidden=0");
    source.prepare('INSERT INTO movies VALUES(94, ?, 6, 501)').run('D:\\Films\\Long cut.mp4');
    source.prepare('UPDATE user_collections SET data=? WHERE id=11').run(JSON.stringify({
      name: 'Sunday', description: '', members: ['movie:501', 'movie-90', 'tv:801', 'movie-92'], cover: 'movie:501',
    }));
    source.exec("INSERT INTO profile_state VALUES (2,'movie',90,80,0,0,0,'2026-10-03 11:00:00')");
    source.prepare('UPDATE profiles SET video_access=? WHERE id=2').run('["Missing"]');
    assert.match(run().stderr, /folder restriction/);
    assert.equal(existsSync(join(data, 'server.sqlite')), false);
    source.prepare('UPDATE profiles SET video_access=? WHERE id=2').run(JSON.stringify(['D:\\Films']));
    source.close();
    const bytes = await readFile(backup);
    const preview = run('--dry-run');
    assert.equal(preview.status, 0, preview.stderr);
    assert.match(preview.stdout, /Preview only.*2 profiles, 4 matched files, 3 skipped files/);
    assert.equal(existsSync(join(data, 'server.sqlite')), false);
    const imported = run();
    assert.equal(imported.status, 0, imported.stderr);
    assert.match(imported.stdout, /3 playback records, 2 My List entries/);
    assert.match(run().stderr, /existing server was left untouched/);
    assert.deepEqual(await readFile(backup), bytes);
    const db = new DatabaseSync(join(data, 'server.sqlite'), { readOnly: true });
    assert.equal(db.prepare("SELECT count(*) AS n FROM state WHERE value LIKE '%fixture-private-key%'").get().n, 0);
    db.close();
  });
  assert.match(run().stderr, /already using this data folder/);
  const device = await server.login();
  const [owner, viewer] = await device.request('profiles');
  assert.equal(owner.name, 'Owner');
  assert.equal(owner.locked, true);
  assert.equal(viewer.name, 'Family');
  await device.as(owner.id).get('library', {}, 403);
  await device.request('unlock', { profile: owner.id, pin: '3333' }, 403);
  const unlock = async () => device.as(owner.id, (await device.request('unlock', { profile: owner.id, pin: '0123' })).key);
  const me = await unlock();
  const family = device.as(viewer.id);
  assert.equal((await family.get('library')).all.length, 3);
  assert.equal((await family.get('activity')).count, 0);
  const { all } = await me.get('library');
  const movie = all.find((m) => m.kind === 'movie' && m.myList);
  const series = all.find((m) => m.kind === 'tv');
  assert.ok(series.myList);
  assert.equal((await me.get('title', { item: movie.key })).play.resume, 48);
  assert.equal((await family.get('title', { item: movie.key })).play.resume, 80);
  assert.equal((await me.get('title', { item: series.key })).episodes[0].watched, true);
  assert.equal((await me.get('activity')).count, 1);
  assert.equal((await me.get('activity')).total, 10);
  assert.equal((await me.get('sync')).choices.speed, 1.25);
  assert.equal((await me.get('sync')).queue.length, 2);
  const { groups } = await me.get('shelves/collections');
  const secondCut = all.find(m => m.title === 'Long cut');
  const expected = [movie.key, secondCut.key, series.key];
  assert.deepEqual(groups, [{ title: 'Sunday', keys: expected }]);
  const [collection] = (await me.get('shelves')).lists;
  assert.deepEqual(collection.members, expected);
  assert.equal(collection.cover, movie.key);
  assert.equal((await me.get('title', { item: secondCut.key })).play.resume, 0);
  const library = await me.get('music/library');
  assert.equal(library.tracks[0].favourite, true);
  assert.equal(library.tracks[0].plays, 2);
  assert.deepEqual(library.pins, [{kind:'playlist',id:8}]);
  assert.deepEqual(library.playlists[0].trackIds, [library.tracks[0].id]);
  await server.restart();
  assert.equal((await (await unlock()).get('title', { item: movie.key })).play.resume, 48);
});

test('Completing background media analysis refreshes an already open library', { skip: !ffmpegAvailable }, async (t) => {
  const server = await libraryServer(t, async (media) => {
    const source = join(media, 'Example 01.mp4');
    fixture('-f', 'lavfi', '-i', 'color=size=160x90:rate=1', '-t', '120', '-c:v', 'libx264', source);
    for (let i = 2; i <= 18; i++) await copyFile(source, join(media, `Example ${i}.mp4`));
  });
  const owner = (await server.login()).as(1);
  const { revision } = await owner.get('shelves');
  const first = (await owner.get('library')).all;
  const status = await until(() => owner.post('admin/status'), (s) => !s.analyzing);
  assert.equal(status.analyzing, false);
  if (first.some((movie) => !movie.runtime)) {
    assert.ok(await owner.get('shelves', { since: revision }));
  }
  const facts = Object.values((await owner.get('shelves/index')).facts);
  assert.equal(facts.length, 18);
  assert.ok(facts.every((movie) => Math.round(movie.minutes) === 2));
});

test(
  'Playback and My List refresh only the active profile while shared metadata reaches everyone',
  {
    skip: !ffmpegAvailable,
  },
  async (t) => {
    const server = await libraryServer(
      t,
      async (media) => {
        fixture(
          '-f',
          'lavfi',
          '-i',
          'color=blue:size=160x90:rate=1',
          '-t',
          '120',
          '-c:v',
          'libx264',
          join(media, 'Hill.mp4')
        );
      },
      { profiles: [{ name: 'Owner' }, { name: 'Guest' }] }
    );
    const owner = (await server.login()).as(1);
    const secondDevice = (await server.login()).as(1);
    const guest = (await server.login()).as(2);
    await until(() => owner.post('admin/status'), (s) => !s.analyzing);
    const [first, idle, { all }] = await Promise.all([
      owner.get('shelves'),
      guest.get('shelves'),
      secondDevice.get('library'),
    ]);
    const item = all[0].key;
    const { id } = (await owner.get('title', { item })).play;
    const target = { type: 'movie', id, native: true };
    const { token } = await owner.post('play', target);
    await owner.post('progress', { ...target, token, time: 42, duration: 120, watched: 3 });
    await owner.post('stop', { token });
    const playing = await secondDevice.get('shelves', { since: first.revision });
    assert.notEqual(playing.artVersion, first.artVersion);
    assert.equal((await secondDevice.get('title', { item })).play.resume, 42);
    assert.equal((await guest.get('title', { item })).play.resume, 0);
    assert.equal(await guest.get('shelves', { since: idle.revision }), null);
    await owner.post('shelves/change', { change: { action: 'reset', key: item } });
    const reset = await secondDevice.get('title', { item });
    assert.equal(reset.play.resume, 0);
    assert.ok(!reset.item.hint);
    await owner.post('mylist', { kind: 'movie', id, value: true });
    await owner.post('watched', { type: 'movie', id, watched: true });
    assert.equal((await secondDevice.get('library')).all[0].myList, true);
    assert.equal((await secondDevice.get('library')).all[0].watched, true);
    assert.equal(await guest.get('shelves', { since: idle.revision }), null);
    const change = { action: 'edit', keys: [item], patch: { title: 'Hilltop' } };
    await owner.post('shelves/change', { change });
    assert.notEqual((await guest.get('shelves', { since: idle.revision })).artVersion, idle.artVersion);
    const refreshed = (await guest.get('library')).all[0];
    assert.equal(refreshed.title, 'Hilltop');
    assert.equal(refreshed.myList, false);
    assert.equal(refreshed.watched, false);
  }
);

test('The packaged web player installs from the server root and reopens the same offline library', {
  // The first source-only CI job runs before Vite. The packaged server jobs
  // exercise the real distribution on Windows, macOS and Linux.
  skip: !process.env.TF_TEST_DIST && !existsSync(new URL('../dist/remote.html', import.meta.url)),
}, async (t) => {
  const server = await libraryServer(t, async () => {});
  const file = async (path, mime) => {
    const response = await server.resource(path);
    assert.equal(response.status, 200, path);
    assert.equal(response.headers.get('content-type').split(';')[0], mime, path);
    return response;
  };
  const page = await (await file('/', 'text/html')).text();
  assert.match(page, /rel="manifest" href="\/manifest.webmanifest"/);
  assert.match(page, /rel="apple-touch-icon"[^>]+href="\/apple-touch-icon.png"/);
  assert.equal(await (await file('/offline', 'text/html')).text(), page);
  assert.equal(await (await file('/remote.html', 'text/html')).text(), page);
  await file('/offline-worker.js', 'text/javascript');
  const manifest = await (await file('/manifest.webmanifest', 'application/manifest+json')).json();
  assert.equal(manifest.name, 'TruongFlix');
  assert.equal(manifest.display, 'standalone');
  for (const field of ['id', 'scope', 'start_url']) assert.equal(manifest[field], '/');
  assert.ok(manifest.icons.some(icon => icon.purpose === 'maskable'));
  for (const size of ['192x192', '512x512']) {
    assert.ok(manifest.icons.some(icon => icon.sizes === size && !icon.purpose));
  }
  for (const icon of [...manifest.icons, { src: '/apple-touch-icon.png', sizes: '180x180' }]) {
    const png = Buffer.from(await (await file(icon.src, 'image/png')).arrayBuffer());
    assert.equal(png.toString('ascii', 1, 4), 'PNG');
    assert.equal(`${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`, icon.sizes);
  }
  for (const path of ['/index.html', '/unknown.webmanifest', '/private.png']) {
    assert.equal((await server.resource(path)).status, 404, path);
  }
});

test('Public server info keeps an independent ID across restarts and a change of access code', async (t) => {
  const server = await libraryServer(t, async () => {}, {
    name: '  Living\n Room  🎞 ',
    profiles: [{ name: 'Private profile', pin: '1542' }],
  });
  const response = await server.resource('/api/server/info');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const info = await response.json();
  assert.match(info.id, /^[a-f0-9]{32}$/);
  assert.deepEqual(info, {
    type: 'truongflix',
    version: 1,
    id: info.id,
    name: 'Living Room 🎞',
    port: Number(new URL(response.url).port),
  });
  assert.equal((await server.resource('/api/server/info', { method: 'POST' })).status, 405);
  assert.equal((await server.resource('/api/profiles')).status, 401);
  assert.equal((await server.resource('/api/server/info', { headers: { Origin: 'https://example.org' } })).status, 403);
  await server.restart({ name: '🍿'.repeat(90), code: '456789' });
  const next = await (await server.resource('/api/server/info')).json();
  assert.equal(next.id, info.id);
  assert.equal(next.name, '🍿'.repeat(64));
  const other = await libraryServer(t, async () => {});
  const fresh = await (await other.resource('/api/server/info')).json();
  assert.notEqual(fresh.id, info.id);
  assert.equal(fresh.name, 'TruongFlix Server');
});

// Datagram and interface tests run against the native listener in src/discovery.rs.
function pairingClient(server) {
  return async (operation, body = {}, status = 200) => {
    const response = await server.resource('/api/pair/' + operation, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'Roku/DVP' },
      body: JSON.stringify(body),
    });
    assert.equal(response.status, status, operation);
    return response.json();
  };
}

test('TV compatibility sign-in replaces only that installation, including after a restart or phone pairing', async t => {
  const server = await libraryServer(t, async () => {});
  const owner = await server.login();
  const installation = 'a'.repeat(32);
  const send = async (path, body, status = 200) => {
    const r = await server.resource('/api/' + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'TruongFlix Fire TV' },
      body: JSON.stringify(body),
    });
    assert.equal(r.status, status);
    return r.json();
  };
  const check = async (token, status) => {
    const r = await server.resource('/api/profiles', { headers: { 'X-TF-Token': token } });
    assert.equal(r.status, status);
    await r.json();
  };
  const access = { code: '043743', installation };
  const first = await send('login', access);
  const other = await send('login', { ...access, installation: 'b'.repeat(32) });
  await server.restart();
  await send('login', { ...access, code: '444444' }, 401);
  await check(first.token, 200);
  const second = await send('login', access);
  await check(first.token, 401);
  const pair = await send('pair/start', {});
  await owner.as(1).post('pair/approve', { code: pair.code });
  const third = await send('pair/status', { secret: pair.secret, installation });
  await check(second.token, 401);
  await check(third.token, 200);
  await check(other.token, 200);
});

test('TV pairing requires an unlocked administrator and issues one ordinary, revocable device session', async (t) => {
  const server = await libraryServer(t, async () => {}, {
    profiles: [{ name: 'Owner', pin: '1542' }, { name: 'Child', maturity: 'kids' }],
  });
  const pair = pairingClient(server);
  const { code, secret, expiresIn } = await pair('start', { device: 'Spoofed name' });
  assert.match(code, /^\d{6}$/);
  assert.notEqual(code, '043743');
  assert.match(secret, /^[0-9a-f]{32}$/);
  assert.equal(expiresIn, 120);
  await pair('inspect', { code, profile: 1 }, 401);
  await pair('approve', { code, profile: 1 }, 401);
  await pair('status', { code }, 410);
  const holder = await server.login();
  const { key } = await holder.request('unlock', { profile: 1, pin: '1542' });
  const other = await server.login();
  await other.as(1, key).post('pair/approve', { code }, 403);
  await holder.as(2).post('pair/inspect', { code }, 403);
  await holder.as(2).post('pair/approve', { code }, 403);
  const owner = holder.as(1, key);
  assert.deepEqual(await owner.post('pair/inspect', { code }), { device: 'Roku' });
  assert.deepEqual(await pair('status', { secret }), { pending: true });
  assert.deepEqual(await owner.post('pair/approve', { code }), { ok: true });
  await owner.post('pair/approve', { code }, 410);
  const { token } = await pair('status', { secret });
  assert.match(token, /^[0-9a-f]{40}$/);
  await pair('status', { secret }, 410);
  const tv = (path) => server.resource('/api/' + path, { headers: { 'X-TF-Token': token } });
  assert.equal((await tv('profiles')).status, 200);
  assert.equal((await tv('library?profile=1')).status, 403);
  assert.equal((await tv('library?profile=1&key=' + key)).status, 403);
  assert.equal((await tv('library?profile=2')).status, 200);
  await server.restart();
  assert.equal((await tv('profiles')).status, 200);
  const signedIn = await server.login();
  const manage = await signedIn.request('unlock', { profile: 1, pin: '1542', manage: true });
  const admin = signedIn.as(1, manage.key);
  const devices = await admin.get('profiles/devices');
  await admin.post('profiles/revoke', { device: devices.find((d) => d.device === 'Roku').id });
  assert.equal((await tv('profiles')).status, 401);
});

test('TV pairing clears expired, cancelled and revoked approvals before issuing a token', async (t) => {
  const server = await libraryServer(t, async () => {}, { profiles: [{ name: 'Owner', pin: '8384' }] });
  const pair = pairingClient(server);
  const holder = await server.login();
  const { key } = await holder.request('unlock', { profile: 1, pin: '8384', manage: true });
  const admin = holder.as(1, key);
  let now = Date.now();
  await server.setClock(now);
  const expired = await pair('start');
  await admin.post('pair/approve', { code: expired.code });
  await server.setClock(now + 120000);
  await pair('status', { secret: expired.secret }, 410);
  await admin.post('pair/inspect', { code: expired.code }, 410);
  const cancelled = await pair('start');
  await admin.post('pair/approve', { code: cancelled.code });
  assert.deepEqual(await pair('cancel', { secret: cancelled.secret }), { ok: true });
  await pair('status', { secret: cancelled.secret }, 410);
  const revoked = await pair('start');
  await admin.post('pair/approve', { code: revoked.code });
  await holder.request('logout', {});
  await pair('status', { secret: revoked.secret }, 410);
  const pending = await pair('start');
  await server.restart();
  await pair('status', { secret: pending.secret }, 410);
});

test('TV pairing limits starts and approval guesses, and honors the access-code lockout', async (t) => {
  const server = await libraryServer(t, async () => {});
  const pair = pairingClient(server);
  const holder = await server.login();
  const admin = holder.as(1);
  const wrong = { code: '043743' }; // Never offered as a pairing code.
  let now = Date.now();
  await server.setClock(now);
  const pending = await Promise.all(Array.from({ length: 6 }, () => pair('start')));
  assert.equal(new Set(pending.map((r) => r.code)).size, 6);
  await pair('start', {}, 429);
  const { code, secret } = pending[0];
  for (let i = 0; i < 12; i++) await admin.post('pair/inspect', wrong, 410);
  await admin.post('pair/approve', { code }, 429);
  now += 60001;
  await server.setClock(now);
  for (let i = 0; i < 8; i++) await holder.request('login', { code: '111111' }, 401);
  await pair('start', {}, 429);
  await pair('status', { secret }, 429);
  await admin.post('pair/approve', { code }, 429);
  now += 60001;
  await server.setClock(now);
  await pair('status', { secret }, 410);
  const fresh = await pair('start');
  await admin.post('pair/approve', { code: fresh.code });
  assert.ok((await pair('status', { secret: fresh.secret })).token);
});

test('Desktop and standalone servers honor the same owner, TV and playback contract', async t => {
  const server = await libraryServer(t, async media => {
    await copyFile(new URL('../.github/scripts/fixtures/client.mp4', import.meta.url), join(media, 'Waves.mp4'));
  }, { profiles: [{ name: 'Owner', pin: '7204' }] });
  const { request } = await server.login();
  await checkSharedHost((path, body, expected) => request(path.slice(1), body, expected), ffmpegAvailable && (async path => {
    const reply = await server.resource(path);
    assert.equal(reply.status, 200);
    if (path.endsWith('.m3u8')) return reply.text();
    const bytes = new Uint8Array(await reply.arrayBuffer());
    return { length: bytes.length, first: bytes[0] };
  }));
});

test('Admin stream controls require an owner grant and stop exactly one stream without exposing credentials', async (t) => {
  const server = await libraryServer(t, async (media) => {
    await writeFile(join(media, 'Aurora.mp4'), 'video');
    await writeFile(join(media, 'Song.mp3'), 'music');
  }, { profiles: [{ name: 'Owner', pin: '2468' }, { name: 'Family' }] });
  const holder = await server.login();
  const device = await server.login();
  const family = device.as(2);
  const { key } = await holder.request('unlock', { profile: 1, pin: '2468' });
  const owner = holder.as(1, key);
  for (const endpoint of ['admin/status', 'admin/stop', 'admin/scan', 'admin/markers']) {
    await holder.as(1).post(endpoint, {}, 403);
    await device.as(1, key).post(endpoint, {}, 403);
    await family.post(endpoint, {}, 403);
    await owner.get(endpoint, {}, 404);
  }
  const { all } = await family.get('library');
  const { play } = await family.get('title', { item: all[0].key });
  const target = { type: 'movie', id: play.id };
  const video = await family.post('play', target);
  const download = await family.post('download', target);
  await family.post('progress', { ...target, token: video.token, duration: 120, time: 30 });
  const dashboard = await owner.post('admin/status');
  assert.equal(dashboard.videoCount, 1);
  assert.equal(dashboard.scanning, false);
  assert.ok(dashboard.used <= dashboard.total && dashboard.total > 0);
  assert.ok(dashboard.cpu == null || (dashboard.cpu >= 0 && dashboard.cpu <= 100));
  assert.ok(dashboard.sent > 0);
  const { streams } = dashboard;
  assert.equal(streams.length, 2);
  const current = streams.find((s) => s.kind === 'play');
  assert.equal(current.profile, 'Family');
  assert.equal(current.title, 'Aurora');
  assert.equal(current.progress, 0.25);
  assert.equal(current.converted, false);
  assert.match(current.id, /^[0-9a-f]{32}$/);
  for (const privateData of [key, video.token, download.token, server.media, server.data, '127.0.0.1'])
    assert.equal(JSON.stringify(dashboard).includes(privateData), false);
  assert.equal((await server.resource('/stream/' + current.id + '/file')).status, 404);
  await owner.post('admin/stop', { id: video.token }, 404);
  await family.post('admin/stop', { id: current.id }, 403);
  assert.equal((await server.resource(video.url)).status, 200);
  assert.deepEqual(await owner.post('admin/stop', { id: current.id }), { ok: true });
  assert.equal((await server.resource(video.url)).status, 404);
  await family.post('progress', { ...target, token: video.token, duration: 120, time: 45 }, 403);
  assert.equal((await server.resource(download.url)).status, 200);
  const updated = await owner.post('admin/status');
  assert.ok(updated.sent > dashboard.sent);
  assert.deepEqual(updated.streams, streams.filter((s) => s.kind === 'download'));
  await device.request('logout', {});
  assert.deepEqual((await owner.post('admin/status')).streams, []);
  await writeFile(join(server.media, 'New.mp4'), 'video');
  assert.deepEqual(await owner.post('admin/scan'), { ok: true });
  await until(() => owner.post('admin/status'), (status) => status.videoCount === 2);
  await owner.post('admin/markers', { ...target, segments: [] }, 400);
});

test('Admin markers validate the actual video duration and preserve edits and explicit deletions',
  { skip: !ffmpegAvailable }, async (t) => {
    const server = await libraryServer(t, async (media, dir) => {
      const chapters = join(dir, 'chapters.txt');
      await writeFile(chapters,
        ';FFMETADATA1\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=6000\ntitle=Intro\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=6000\nEND=20000\ntitle=Story\n');
      fixture(
        '-f', 'lavfi', '-i', 'color=black:size=160x96:rate=2:duration=20', '-i', chapters,
        '-map', '0:v', '-map_chapters', '1', '-c:v', 'libx264', '-preset', 'ultrafast',
        join(media, 'Story S01E01.mkv')
      );
    });
    let admin = (await server.login()).as(1);
    const { all } = await admin.get('library');
    const { play } = await admin.get('title', { item: all[0].key });
    const target = { type: 'episode', id: play.id };
    const read = async () => (await admin.post('play', { ...target, native: true })).segments;
    assert.equal((await read())[0].source, 'chapter');
    const intro = { kind: 'intro', start: 2, end: 7 };
    const credits = { kind: 'credits', start: 19, end: 20 };
    const save = (segments, status) => admin.post('admin/markers', { ...target, segments }, status);
    await admin.post('admin/markers', { ...target, type: 'movie', segments: [] }, 404);
    await admin.post('admin/markers', { ...target, id: 99999, segments: [] }, 404);
    for (const value of [
      null, [null], [intro, intro], [{ ...intro, kind: 'other' }], [{ ...intro, start: '2' }],
      [{ ...intro, start: -1 }], [{ ...intro, end: 2 }], [{ ...credits, end: 21 }],
      [intro, { kind: 'recap', start: 1, end: 3 }],
    ]) await save(value, 400);
    const expected = [intro, credits].map((s) => ({ ...s, source: 'manual' }));
    assert.deepEqual(await save([{ ...credits, end: 20.0001 }, intro]), { segments: expected });
    await admin.post('admin/scan');
    await until(() => admin.post('admin/status'), (status) => !status.scanning);
    assert.deepEqual(await read(), expected);
    await server.restart();
    admin = (await server.login()).as(1);
    assert.deepEqual(await read(), expected);
    assert.deepEqual(await save([]), { segments: [] });
    await server.restart();
    admin = (await server.login()).as(1);
    assert.deepEqual(await read(), []);
  }
);

test('Playback handoff keeps normal grants, confirms a real start and withdraws busy or disconnected players', async (t) => {
  const server = await libraryServer(t, (media) => writeFile(join(media, 'Moon.mp4'), 'video'), {
    profiles: [{ name: 'Owner', pin: '2468' }, { name: 'Other' }],
  });
  const laptop = await server.login();
  const tv = await server.login();
  assert.equal((await tv.request('profiles'))[0].players, true);
  const own = await laptop.request('unlock', { profile: 1, pin: '2468' });
  const remote = await tv.request('unlock', { profile: 1, pin: '2468' });
  const sender = laptop.as(1, own.key);
  const receiver = tv.as(1, remote.key);
  const list = async () => (await sender.post('players/list')).players;
  const sync = (body = {}) => receiver.post('players/sync', { receive: true, name: 'Den', ...body });
  await tv.as(1, own.key).post('players/sync', { receive: true }, 403);
  await sender.get('players/list', {}, 404);
  await sync();
  const [{ id }] = await list();
  assert.deepEqual(await laptop.as(2).post('players/list'), { players: [] });
  await laptop.as(2).post('players/send', { id, action: 'play', type: 'movie', mediaId: 1 }, 404);
  const { all } = await sender.get('library');
  const { play } = await sender.get('title', { item: all[0].key });
  const target = { type: 'movie', id: play.id };
  const source = await sender.post('play', target);
  const start = { action: 'play', type: 'movie', mediaId: play.id, position: 42 };
  const { command } = await sender.post('players/send', { ...start, id });
  await sender.post('players/send', { ...start, id }, 409);
  const firstPoll = await sync();
  assert.deepEqual(firstPoll.command, { ...start, id: command });
  assert.ok(firstPoll.remainingMs > 0 && firstPoll.remainingMs <= 20_000);
  const destination = await receiver.post('play', { ...target, start: 42 });
  assert.equal(destination.start, 42);
  await receiver.post('players/result', { command }, 404);
  const state = { ...target, title: 'Moon', time: 42, duration: 120, paused: false };
  assert.deepEqual(await sender.post('players/result', { command }), { status: 'pending' });
  await sync({ state, ack: command });
  assert.deepEqual(await sender.post('players/result', { command }), { status: 'ok' });
  assert.equal((await server.resource(source.url)).status, 200);
  await laptop.request('stop', { token: source.token });
  assert.equal((await server.resource(destination.url)).status, 200);
  const pause = await sender.post('players/send', { id, action: 'pause' });
  const room = await receiver.post('together/create', target);
  assert.deepEqual(await sync({ state, ack: pause.command }), { accepted: false });
  assert.deepEqual(await list(), []);
  assert.deepEqual(await sender.post('players/result', pause), { status: 'expired' });
  await receiver.post('together/leave', { code: room.code, membership: room.membership });
  await sync({ state });
  assert.equal((await list()).length, 1);
  await tv.request('logout', {});
  assert.deepEqual(await list(), []);
});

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

// A white 40×16 rectangle from 1.5 to 2.5 seconds in a Blu-ray PGS stream.
// Generate it here so the test needs neither a downloaded clip nor subtitle tools.
function bitmapCue() {
  const bytes = [];
  const packet = (time, type, data = []) => {
    const stamp = Buffer.alloc(4);
    stamp.writeUInt32BE(time * 90000);
    bytes.push(80, 71, ...stamp, ...stamp, type, 0, data.length, ...data);
  };
  const frame = [0, 160, 0, 96, 0x10];
  packet(1.5, 0x16, [...frame, 0, 0, 0x80, 0, 0, 1, 0, 0, 0, 0, 0, 50, 0, 40]);
  packet(1.5, 0x17, [1, 0, 0, 50, 0, 40, 0, 40, 0, 16]);
  packet(1.5, 0x14, [0, 0, 1, 235, 128, 128, 255, 0, 16, 128, 128, 0]);
  const rows = Array(16).fill([0, 0x80 | 40, 1, 0, 0]).flat();
  packet(1.5, 0x15, [0, 0, 0, 0xc0, 0, 0, 4 + rows.length, 0, 40, 0, 16, ...rows]);
  packet(1.5, 0x80);
  packet(2.5, 0x16, [...frame, 0, 1, 0, 0, 0, 0]);
  packet(2.5, 0x80);
  return Buffer.from(bytes);
}

test('Playback timing moves actual audio, bitmap and text cues on the media clock across seeks and speed changes',
  { skip: !ffmpegAvailable }, async (t) => {
    const server = await libraryServer(t, async (media, dir) => {
      const sup = join(dir, 'cue.sup');
      await writeFile(sup, bitmapCue());
      fixture(
        '-f', 'lavfi', '-i', 'color=black:size=160x96:rate=10:duration=8',
        '-f', 'lavfi', '-i', "sine=frequency=670:sample_rate=48000:duration=8,volume=0:enable='lt(t,1.5)+gte(t,2.5)'",
        '-copyts', '-i', sup, '-map', '0:v', '-map', '1:a', '-map', '2:s',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', '-c:s', 'copy', join(media, 'Sync.mkv')
      );
      await writeFile(join(media, 'Sync.en.srt'), '1\n00:00:01,500 --> 00:00:02,500\nSYNC\n');
    });
    const device = await server.login();
    const owner = device.as(1);
    const { all } = await owner.get('library');
    const { play } = await owner.get('title', { item: all[0].key });
    const target = { id: play.id, type: 'movie', formats: ['mkv:h264:aac', 'mp4:h264:aac'] };
    const direct = await owner.post('play', { ...target, sid: 0, audioDelay: '2', subDelay: 1 });
    assert.equal(direct.mode, 'direct');
    assert.equal(direct.audioDelay, 0);
    assert.equal(direct.subDelay, 0);
    const audioOnly = await owner.post('play', { ...target, sid: 0, audioDelay: 0.5 });
    assert.equal(audioOnly.mode, 'hls');
    async function timing(url, expected, captions = true) {
      const manifest = await (await server.resource(url)).text();
      const segment = new URL(manifest.match(/^\d+\.ts$/m)[0], 'http://localhost' + url).pathname;
      const input = Buffer.from(await (await server.resource(segment)).arrayBuffer());
      const decode = (...args) => execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-i', 'pipe:0', ...args, 'pipe:1'],
        { input, timeout: 15000, maxBuffer: 3000000 });
      const pcm = decode('-vn', '-ac', '1', '-ar', '8000', '-f', 's16le');
      const frames = decode('-an', '-vf', 'fps=10,scale=160:96,format=gray', '-f', 'rawvideo');
      const sound = new Int16Array(pcm.buffer, pcm.byteOffset, pcm.length / 2).findIndex((n) => Math.abs(n) > 300);
      const caption = frames.findIndex((n) => n > 75);
      assert.ok(sound >= 0 && Math.abs(sound / 8000 - expected) < 0.16, 'tone starts at ' + sound / 8000);
      if (captions) assert.ok(caption >= 0 && Math.abs(caption / 153600 - expected) < 0.25, 'caption starts at ' + caption / 153600);
      else assert.equal(caption, -1);
    }
    await timing(audioOnly.url, 2, false);
    const recovered = await owner.post('play', {
      ...target, sid: 0, start: 1, forceConversion: true, audioPreroll: true, prevToken: audioOnly.token,
    });
    assert.equal(recovered.mode, 'hls');
    assert.equal(recovered.offset, 1);
    await timing(recovered.url, 0.5, false);
    const filters = execFileSync('ffmpeg', ['-hide_banner', '-filters'], { encoding: 'utf8' });
    for (const sid of /\s+subtitles\s/.test(filters) ? [1, 2] : [1]) {
      const later = await owner.post('play', { ...target, sid, audioDelay: 1, subDelay: 1, serverSpeed: 2 });
      assert.equal(later.mode, 'hls');
      await timing(later.url, 1.25);
      const moved = await device.request('seek', { token: later.token, time: 2.25 });
      await timing(moved.url, 0.125);
      const earlier = await owner.post('play', { ...target, sid, audioDelay: -0.75, subDelay: -0.75 });
      await timing(earlier.url, 0.75);
    }
  }
);

test('Remux preserves video, selects the right audio and seeks on the original keyframe clock',
  { skip: !ffmpegAvailable }, async (t) => {
    let file;
    const server = await libraryServer(t, async (media) => {
      file = join(media, 'Bridge.mkv');
      fixture(
        '-f', 'lavfi', '-i', 'testsrc2=size=864x128:rate=24:duration=15',
        '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=15',
        '-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=48000:duration=15',
        '-map', '0:v', '-map', '1:a', '-map', '2:a', '-c:v', 'libx264', '-preset', 'veryfast',
        '-g', '240', '-sc_threshold', '0', '-force_key_frames', '0,6,11',
        '-c:a:0', 'aac', '-disposition:a:0', 'default', '-c:a:1', 'ac3', '-disposition:a:1', '0', file
      );
    });
    const device = await server.login();
    const owner = device.as(1);
    const { all } = await owner.get('library');
    const { play } = await owner.get('title', { item: all[0].key });
    const target = { type: 'movie', id: play.id, sid: 0, formats: ['mp4:h264:aac'] };
    const start = (extra = {}) => owner.post('play', { ...target, ...extra });
    const original = await start({ formats: ['mkv:h264:aac', ...target.formats] });
    assert.equal(original.mode, 'direct');
    const stream = await start();
    assert.equal(stream.mode, 'hls');
    assert.equal(stream.remux, 'copy');
    assert.equal(stream.quality.res, 'original');
    assert.equal(stream.qualities[0].asIs, false);
    assert.equal(stream.details.Playback, 'Remux · HLS');
    assert.equal(stream.offset, 0);
    assert.equal(stream.aid, 1);
    assert.equal((await owner.post('admin/status')).streams[0].converted, false);
    async function checkMedia(url, sourceTime, frequency) {
      const manifest = await until(async () => (await server.resource(url)).text(), (m) => m.includes('#EXT-X-ENDLIST'));
      const segment = new URL(manifest.match(/^\d+\.ts$/m)[0], 'http://localhost' + url).pathname;
      // A decoder seeking only one frame can close stdin before the full TS
      // segment is written. Read a temporary file just like a media player.
      const sample = join(server.data, 'sample.ts');
      await writeFile(sample, Buffer.from(await (await server.resource(segment)).arrayBuffer()));
      const hash = ['-an', '-frames:v', '1', '-f', 'hash', '-hash', 'sha256', 'pipe:1'];
      const decode = (...args) => fixture('-i', sample, ...args);
      assert.deepEqual(decode(...hash), fixture('-ss', String(sourceTime), '-i', file, ...hash));
      const pcm = decode('-vn', '-t', '1', '-ac', '1', '-ar', '8000', '-f', 's16le', 'pipe:1');
      const samples = new Int16Array(pcm.buffer, pcm.byteOffset, pcm.length / 2);
      const cycles = samples.filter((v, i) => v > 0 && samples[i - 1] <= 0).length;
      assert.ok(Math.abs(cycles - frequency) < 30, 'unexpected audio tone: ' + cycles + ' Hz');
      assert.match(execFileSync('ffprobe', [
        '-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', sample,
      ], { timeout: 15000, encoding: 'utf8' }), /aac/);
      return manifest;
    }
    const manifest = await checkMedia(stream.url, 0, 440);
    assert.match(manifest, /#EXTINF:6\.0+,/);
    assert.match(manifest, /#EXTINF:5\.0+,/);
    const moved = await device.request('seek', { token: stream.token, time: 13.25 });
    assert.ok(Math.abs(moved.offset - 11) < 0.1, 'actual keyframe at ' + moved.offset);
    assert.equal((await server.resource(stream.url)).status, 404);
    await checkMedia(moved.url, 11, 440);
    const alternate = await start({ aid: 2, start: 7.375 });
    assert.equal(alternate.remux, 'audio');
    assert.equal(alternate.aid, 2);
    assert.equal(alternate.start, 7.375);
    assert.ok(Math.abs(alternate.offset - 6) < 0.1, 'actual keyframe at ' + alternate.offset);
    assert.equal((await owner.post('admin/status')).streams[0].method, 'Audio conversion · HLS');
    await checkMedia(alternate.url, 6, 880);
    for (const extra of [
      { native: true, forceConversion: true }, { noBFrames: true }, { audioDelay: 1 }, { serverSpeed: 1.5 },
      { quality: { res: '480', level: 'low' } },
    ]) {
      const converted = await start({ ...extra, start: 12.5 });
      assert.equal(converted.mode, 'hls');
      assert.equal(converted.native, undefined);
      assert.equal(converted.remux, undefined);
      assert.equal(converted.offset, 12.5);
    }
    // The scan cache may outlive ffprobe. A failed timestamp check must
    // switch to conversion once and keep using it on subsequent seeks.
    if (process.platform !== 'win32') {
      const path = process.env.PATH;
      const ffmpeg = path.split(delimiter).map((dir) => join(dir, 'ffmpeg')).find(existsSync);
      const bin = join(server.data, 'bin');
      await mkdir(bin);
      await symlink(ffmpeg, join(bin, 'ffmpeg'));
      let fallback;
      try {
        process.env.PATH = bin;
        await server.restart();
        fallback = await start({ start: 12.5 });
      } finally {
        process.env.PATH = path;
      }
      assert.equal(fallback.remux, undefined);
      assert.equal(fallback.details.Reason, 'Remux unavailable');
      assert.equal((await device.request('seek', { token: fallback.token, time: 13 })).offset, 13);
    }
  }
);

test('Seeking into converted video finds audio in the same segment even when source packets are grouped by track',
  { skip: !ffmpegAvailable }, async (t) => {
    const server = await libraryServer(t, async (media) => {
      const file = join(media, 'Interleave.ts');
      fixture('-f', 'lavfi', '-i', 'testsrc2=size=128x96:rate=12:duration=24',
        '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo:d=24',
        '-c:v', 'libx264', '-g', '48', '-bf', '0', '-preset', 'ultrafast', '-c:a', 'aac',
        '-mpegts_start_pid', '256', '-f', 'mpegts', file);
      // Keep the opening stream headers, then move the audio packets (PID 257)
      // ahead of video without changing timestamps or the order within a track.
      const bytes = await readFile(file);
      const audio = [], video = [];
      const header = 150 * 188;
      for (let i = header; i < bytes.length; i += 188) {
        const pid = bytes.readUInt16BE(i + 1) & 0x1fff;
        (pid === 257 ? audio : video).push(bytes.subarray(i, i + 188));
      }
      await writeFile(file, Buffer.concat([bytes.subarray(0, header), ...audio, ...video]));
    });
    const owner = (await server.login()).as(1);
    const { all } = await owner.get('library');
    const { play } = await owner.get('title', { item: all[0].key });
    const stream = await owner.post('play', {
      type: 'movie', id: play.id, start: 9.64, desktopVod: true, forceConversion: true,
    });
    assert.equal(stream.start, 9.64);
    for (const name of ['000000.ts', '000002.ts']) {
      const response = await server.resource(stream.url.replace('index.m3u8', name));
      assert.equal(response.status, 200);
      const pcm = execFileSync('ffmpeg', ['-v', 'error', '-i', 'pipe:0', '-vn', '-ac', '1', '-ar', '8000',
        '-f', 's16le', 'pipe:1'], { input: Buffer.from(await response.arrayBuffer()), timeout: 15000 });
      const seconds = pcm.length / 16000;
      assert.ok(Math.abs(seconds - 4) < 0.1, name + ' has ' + seconds + 's of audio');
    }
  }
);

test('Connected desktop keeps its original while preparing a seekable, bounded conversion',
  { skip: !ffmpegAvailable }, async (t) => {
    const server = await libraryServer(t, async (media) => {
      fixture('-f', 'lavfi', '-i', 'testsrc2=size=128x96:rate=10:duration=144.5',
        '-an', '-c:v', 'libx264', '-preset', 'ultrafast', join(media, 'Voyage.mp4'));
    });
    const device = await server.login();
    const owner = device.as(1);
    const { all } = await owner.get('library');
    const { play } = await owner.get('title', { item: all[0].key });
    const target = { type: 'movie', id: play.id, sid: 0, formats: ['mp4:h264:aac'] };
    const original = await owner.post('play', { ...target, native: true });
    const settings = { ...target, pairedToken: original.token, start: 71, desktopVod: true,
      forceConversion: true, quality: { res: '480', level: 'low' } };
    await (await server.login()).as(1).post('play', settings, 403);
    for (const refused of [{prevToken:original.token}, {pairedToken:''}, {pairedToken:{}}])
      await owner.post('play', { ...settings, ...refused }, 403);
    await owner.post('play', { ...target, casting:true }, 403);
    const converted = await owner.post('play', settings);
    assert.equal(converted.offset, 0);
    assert.equal(converted.growing, false);
    assert.equal(converted.start, 71);
    const playlist = await (await server.resource(converted.url)).text();
    assert.match(playlist, /#EXT-X-PLAYLIST-TYPE:VOD/);
    assert.match(playlist, /000036\.ts\n#EXT-X-ENDLIST/);
    assert.equal((await server.resource(original.url, { method:'HEAD' })).status, 200);
    const segment = (name) => server.resource(converted.url.replace('index.m3u8', name));
    for (const bad of ['0.ts', '000037.ts', '999999.ts']) assert.equal((await segment(bad)).status, 404);
    async function timestamp(name) {
      const response = await segment(name);
      assert.equal(response.status, 200);
      const sample = join(server.data, 'window.ts');
      await writeFile(sample, Buffer.from(await response.arrayBuffer()));
      return Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=start_time',
        '-of', 'default=nw=1:nk=1', sample], { encoding:'utf8', timeout: 15000 }));
    }
    const origin = await timestamp('000000.ts');
    for (const [name, time] of [['000035.ts', 140], ['000036.ts', 144], ['000001.ts', 4], ['000002.ts', 8]]) {
      const start = await timestamp(name);
      assert.ok(Math.abs(start - origin - time) < 0.15, 'wrong clock for ' + name + ' at ' + start + ' from ' + origin);
    }
    await device.request('stop', {token: converted.token});
    assert.equal((await segment('000001.ts')).status, 404);
    assert.equal((await server.resource(original.url, { method:'HEAD' })).status, 200);
    const cast = await owner.post('play', { ...target, native:true, casting:true, pairedToken:original.token });
    await owner.post('play', { ...settings, pairedToken:cast.token }, 403);
    assert.equal((await server.resource(cast.url, { method:'HEAD' })).status, 200);
    await device.request('stop', {token: original.token});
    assert.equal((await server.resource(cast.url, { method:'HEAD' })).status, 404);
    await owner.post('play', settings, 403);
  }
);

test('Native playback keeps originals and their text sidecars scoped to the authorized title and stream', async (t) => {
  const srt = '1\n00:00:03,000 --> 00:00:06,000\nFirst caption\n';
  const server = await libraryServer(t, async (media) => {
    await writeFile(join(media, 'Aurora.mkv'), 'unconverted video');
    await writeFile(join(media, 'Aurora.en.srt'), srt);
    await writeFile(join(media, 'Aurora.ja.sub'), Buffer.from([0, 255]));
    await writeFile(join(media, 'Aurora.fr.ass'), Buffer.from([0, 255]));
    await writeFile(join(media, 'Other.en.srt'), 'private');
  }, { profiles: [{ name: 'Owner' }, { name: 'Restricted', folders: ['Kids'] }] });
  const device = await server.login();
  const owner = device.as(1);
  const { all } = await owner.get('library');
  const { play } = await owner.get('title', { item: all[0].key });
  const target = { id: play.id, type: 'movie', native: true, formats: [] };
  await device.as(2).post('play', target, 404);
  const stream = await owner.post('play', target);
  assert.equal(stream.native, true);
  assert.equal(stream.mode, 'direct');
  assert.equal(stream.quality.res, 'original');
  assert.equal((await (await server.resource(stream.url)).text()), 'unconverted video');
  assert.ok(!JSON.stringify(stream).includes(server.media));
  const caption = stream.subTracks.find((s) => s.lang === 'en');
  assert.equal(caption.url, '/stream/' + stream.token + '/sub-' + caption.id + '.srt');
  assert.equal((await (await server.resource(caption.url)).text()), srt);
  const bytes = await server.resource(caption.url, { headers: { Range: 'bytes=0-3' } });
  assert.equal(bytes.status, 206);
  assert.equal(await bytes.text(), srt.slice(0, 4));
  assert.equal(stream.subTracks.find((s) => s.lang === 'ja').url, undefined);
  assert.equal((await server.resource(stream.subTracks.find((s) => s.lang === 'fr').url)).status, 404);
  assert.equal((await server.resource('/stream/' + stream.token + '/sub-99.srt')).status, 404);
  await owner.post('progress', { ...target, token: stream.token, duration: 200, time: 52 });
  const next = await owner.post('play', { ...target, sid: caption.id, subDelay: 42 });
  assert.equal(next.start, 52);
  assert.equal(next.subDelay, 10);
  assert.equal(next.sid, caption.id);
  assert.equal((await server.resource(caption.url)).status, 404);
  const url = next.subTracks.find((s) => s.selected).url;
  await writeFile(join(server.media, 'Aurora.en.srt'), 'replaced');
  assert.equal((await server.resource(url)).status, 404);
  await device.request('stop', { token: next.token });
  assert.equal((await server.resource(next.url)).status, 404);
});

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
          if (pathname === '/api/v1/subtitles' && searchParams.get('tmdb_id') === '125') {
            const language = searchParams.get('languages');
            return Response.json({
              data: [
                {
                  attributes: { release: 'Journey', moviehash_match: true, language, files: [{ file_id: language === 'fr' ? 46 : 45 }] },
                },
              ],
            });
          }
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
    for (const totalWatched of [6, 8]) {
      await owner.post('progress', { ...update, totalWatched });
      assert.equal((await owner.get('activity')).total, 2);
      assert.equal((await owner.get('wrapped')).stats.seconds, 2);
      await owner.post('activity/hide', { id: target.id, type: 'movie', day: log.rows[0].day });
    }

    const hits = await owner.post('play/subtitles', { token, language: 'es' });
    assert.equal(hits.results[0].fileId, 45);
    await owner.post('play/subtitles/select', { token, fileId: 46 }, 409);
    const { subtitleId } = await owner.post('play/subtitles/select', { token, fileId: 45 });
    const original = await owner.post('play', { ...target, native: true, aid: 2, subtitleId, audioDelay: -42 });
    assert.equal(original.native, true);
    assert.equal(original.mode, 'direct');
    assert.equal(original.aid, 2);
    assert.equal(original.audioDelay, -10);
    assert.equal(original.sid, 2);
    const downloaded = original.subTracks.find((s) => s.selected).url;
    assert.equal(await (await server.resource(downloaded)).text(), srt);
    // Another viewer adds a caption before this viewer changes quality.
    // Clients using just the original sid must still get Spanish.
    const other = await server.login();
    const viewer = other.as(1);
    const second = await viewer.post('play', { ...target, native: true });
    await viewer.post('play/subtitles', { token: second.token, language: 'fr' });
    await viewer.post('play/subtitles/select', { token: second.token, fileId: 46 });
    await other.request('stop', { token: second.token });
    const reload = await owner.post('play', { ...target, native: true, pairedToken: original.token, sid: original.sid });
    assert.equal(reload.subTracks.find((s) => s.selected).lang, 'es');
    assert.notEqual(reload.subTracks.find((s) => s.lang === 'fr').id, original.sid);
    await device.request('stop', { token: reload.token });
    assert.equal((await server.resource(downloaded)).status, 200);
    const converted = await owner.post('play', {
      ...target,
      start: 2,
      prevToken: original.token,
      aid: 2,
      ...(canRender && { subtitleId }),
      serverSpeed: 1.5,
    });
    assert.equal((await server.resource(stream.url)).status, 404);
    assert.equal((await server.resource(downloaded)).status, 404);
    assert.equal(converted.native, undefined);
    assert.equal(converted.audioDelay, 0);
    assert.equal(converted.subTracks.some((s) => s.url), false);
    assert.equal(converted.mode, 'hls');
    assert.equal(converted.offset, 2);
    assert.equal(converted.renderedSpeed, 1.5);
    assert.equal(converted.audioTracks[1].selected, true);
    if (canRender) assert.equal(converted.subTracks.find((s) => s.selected).lang, 'es');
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
    const delayed = { ...saved, at: Date.now() - 60000, time: 19, duration: 38 };
    await owner.post('shelves/change', { change: { action: 'reset', key: item } });
    await owner.post('progress', delayed);
    assert.equal((await owner.get('title', { item })).play.resume, 0);
    await owner.post('watched', { ...target, watched: true });
    await owner.post('shelves/change', { change: { action: 'reset', key: item } });
    assert.equal((await owner.get('title', { item })).item.watched, true);
    await owner.post('watched', { ...target, watched: false });
    await owner.post('progress', delayed);
    const cleared = await owner.get('title', { item });
    assert.equal(cleared.item.watched, false);
    assert.equal(cleared.play.resume, 0);
    assert.equal(cleared.item.lastWatchedAt, null);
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
    const version = await owner.post('play', { ...target, alternate: optimized.alternate, native: true });
    assert.equal(version.native, true);
    await owner.post('play', { ...target, alternate: extra.alternate, native:true, pairedToken:version.token }, 403);
    const bonus = await owner.post('play', { ...target, alternate: extra.alternate, native:true });
    assert.equal(bonus.native, true);
    assert.equal(bonus.next, null);
    assert.equal(bonus.mediaVersion, undefined);
    assert.ok(version.mediaVersion); // optimized copies still update the movie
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

test('Changing embedded music tags preserves the recording and playlist across restarts', { skip: !ffmpegAvailable }, async t => {
  const formats = ['flac', 'wav', 'mp3', 'm4a', 'ogg', 'opus'];
  const write = (media, genre, tone = 440) => {
    for (const ext of formats) {
      const opus = ext === 'opus';
      const ogg = ext === 'ogg';
      const options = opus || ogg ? ['-ac', '2', '-strict', '-2', '-c:a', opus ? 'opus' : 'vorbis'] : [];
      fixture('-f', 'lavfi', '-i', 'sine=frequency=' + tone + ':duration=3', ...options,
        '-metadata', 'title=Tone ' + ext, '-metadata', 'genre=' + genre, join(media, 'Tone ' + ext + '.' + ext));
    }
  };
  const server = await libraryServer(t, async media => write(media, 'Demo'));
  const me = (await server.login()).as(1);
  const tracks = (await me.get('music/library')).tracks;
  assert.equal(tracks.length, formats.length);
  const ids = tracks.map(t => t.id);
  await me.post('music/playlists/create', { name: 'Test', trackIds: ids });
  await server.close();
  write(server.media, 'Other collection');
  await server.restart();
  const updated = await (await server.login()).as(1).get('music/library');
  assert.equal(updated.tracks.length, tracks.length);
  for (const track of updated.tracks) assert.ok(ids.includes(track.id), track.title);
  assert.ok(updated.tracks.some(track => track.genre === 'Other collection'));
  assert.deepEqual(updated.playlists[0].trackIds, ids);
  await server.close();
  write(server.media, 'Other collection', 550);
  await server.restart();
  const replaced = await (await server.login()).as(1).get('music/library');
  assert.equal(replaced.tracks.length, tracks.length);
  for (const track of replaced.tracks) assert.ok(!ids.includes(track.id), track.title);
});

test('Editing or appending to a playlist preserves every copy on an unavailable drive', async (t) => {
  const server = await libraryServer(t, async media => {
    for (const name of ['Apple', 'Banana', 'Cherry']) await writeFile(join(media, name + '.flac'), name);
  });
  const me = (await server.login()).as(1);
  const music = () => me.get('music/library');
  const { tracks } = await music();
  const [a, b, c] = ['Apple', 'Banana', 'Cherry'].map(name => tracks.find(t => t.title === name).id);
  const { id } = await me.post('music/playlists/create', { name: 'Fruit', trackIds: [a, b, b, c] });
  const saved = join(server.media, 'Banana.flac');
  await rename(saved, saved + '.offline');
  await me.post('admin/scan');
  await until(music, lib => lib.tracks.length === 2);
  const edited = await me.post('music/playlists/tracks', { id, expected: [a, c], trackIds: [c, a] });
  assert.deepEqual(edited.trackIds, [c, a]);
  const added = await me.post('music/playlists/add', { id, trackIds: [a] });
  assert.deepEqual(added.trackIds, [c, a, a]);
  await me.post('music/playlists/tracks', { id, trackIds: Array(9999).fill(a) }, 400);
  await me.post('music/playlists/add', { id, trackIds: [b] }, 400);
  await rename(saved + '.offline', saved);
  await server.restart();
  const lib = await (await server.login()).as(1).get('music/library');
  assert.deepEqual(lib.playlists[0].trackIds, [c, b, b, a, a]);
});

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
  await server.setClock(later);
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
  assert.deepEqual(viewers.map((p) => p.pin), ['keep', 'keep', '']);
  // A generated timestamp can contain the same four digits in its fractional seconds.
  for (const { created_at, ...fields } of viewers) {
    assert.ok(Number.isFinite(Date.parse(created_at)));
    assert.ok(!JSON.stringify(fields).includes('9632'));
  }
  assert.equal(viewers[2].name, 'Family');
  const unlocked = tv.as(2, (await tv.request('unlock', { profile: 2, pin: '9632' })).key);
  const second = await unlocked.post('play', play);
  await writeFile(join(server.media, 'Autumn.mp4'), 'autumn');
  assert.deepEqual(await admin.post('profiles/scan'), { ok: true, scanWarnings: 0 });
  assert.equal((await unlocked.get('library')).all.length, 2);
  await rename(server.media, server.media + '-away');
  assert.deepEqual(await admin.post('profiles/scan'), { ok: true, scanWarnings: 1 });
  await rename(server.media + '-away', server.media);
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

test('One manual movie reset clears every matched edition for just that viewer', async t => {
  const server = await libraryServer(t, async media => {
    for (const name of ['Film', 'Alternate']) {
      await writeFile(join(media, name + '.mp4'), name);
      await writeFile(join(media, name + '.nfo'), '<movie><tmdbid>672</tmdbid></movie>');
    }
  }, { profiles: [{ name: 'First' }, { name: 'Second' }] });
  const device = await server.login(), first = device.as(1), second = device.as(2);
  const item = (await first.get('library')).all[0].key;
  const versions = (await first.get('title', { item })).versions;
  assert.equal(versions.length, 2);
  for (const {id} of versions) {
    await first.post('watched', { type: 'movie', id, watched: true });
    await second.post('watched', { type: 'movie', id, watched: true });
  }
  await first.post('watched', { type: 'movie', id: versions[0].id, watched: false });
  const title = await first.get('title', { item });
  assert.equal(title.item.watched, false);
  assert.equal(title.item.lastWatchedAt, null);
  assert.ok(title.versions.every(v => !v.watched && !v.progress));
  assert.equal((await second.get('title', { item })).item.watched, true);
});

test('My List stays saved when the first local copy arrives and can be removed from either view', async t => {
  const server = await libraryServer(t, async () => {}, {
    profiles: [{ name: 'Owner' }, { name: 'Other' }], tmdbKey: 'fixture', fetcher: movieProvider([]),
  });
  const device = await server.login();
  const me = device.as(1);
  const ref = { kind: 'movie', id: 672 };
  await me.post('catalog/saved', { ...ref, value: true });
  assert.equal((await me.get('library')).all.length, 0);
  await writeFile(join(server.media, 'Meadow.mp4'), 'movie');
  await writeFile(join(server.media, 'Meadow.nfo'), '<movie><tmdbid>672</tmdbid></movie>');
  await me.post('admin/scan');
  const library = await until(() => me.get('library'), lib => lib.all[0]?.tmdbId === 672);
  assert.equal(library.all[0].myList, true);
  assert.equal((await device.as(2).get('library')).all[0].myList, false);
  await server.restart();
  const [item] = (await me.get('library')).all;
  assert.equal(item.myList, true);
  const local = { kind: 'movie', id: Number(item.key.split('-')[1]) };
  await me.post('mylist', { ...local, value: false });
  assert.equal((await me.get('library')).all[0].myList, false);
  assert.deepEqual(await me.get('catalog/saved'), []);
  await me.post('mylist', { ...local, value: true });
  await me.post('catalog/saved', { ...ref, value: false });
  assert.equal((await me.get('library')).all[0].myList, false);
});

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
    const target = (await owner.get('title', { item: imported.key })).play;
    const { segments } = await owner.post('admin/markers', { ...target, segments: [{ kind: 'intro', start: 0, end: 2 }] });
    const { mediaVersion, sourceVersion } = await owner.post('download', target);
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

    // Restore the whole stopped data volume at its original path, without the archive.
    await server.close();
    const original = server.data + '-original';
    await rename(server.data, original);
    await cp(original, server.data, { recursive: true, preserveTimestamps: true });
    await server.restart({ source: null });
    assert.equal((await owner.get('library')).all[0].key, imported.key);
    const restored = await owner.post('play', playback);
    assert.deepEqual(restored.segments, segments);
    assert.equal(restored.mediaVersion, mediaVersion);
    const offline = await owner.post('offline/start', { ...target, mediaVersion, sourceVersion });
    await owner.post('stop', { token: offline.token });
    assert.equal((await server.resource(restored.url, { method: 'HEAD' })).status, 200);
    await owner.post('stop', { token: restored.token });
    await server.close();
    const downloads = join(server.data, 'downloads');
    const [name] = await readdir(downloads);
    const file = join(downloads, name);
    const replacement = Buffer.alloc((await readFile(file)).length, 33);
    await writeFile(file, replacement);
    await server.restart({ source: null });
    assert.deepEqual((await owner.get('library')).all, [], 'an unrelated same-size file must stay unlisted');
    assert.deepEqual(await readFile(file), replacement);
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

async function followedSeries(t, numbers, files, available, archive) {
  const options = {
    tmdbKey: 'test',
    fetcher: async (url, init) => {
      const { hostname, pathname: path } = new URL(url);
      if (hostname === 'archive.example') return archive(path, init);
      if (path.endsWith('/tv/41')) return Response.json({
        id: 41, name: 'Orion', status: 'Ended', genres: [], number_of_seasons: 1,
        seasons: [{ season_number: 1, episode_count: numbers.at(-1), name: 'One' }],
      });
      if (path.endsWith('/season/1')) return Response.json({ episodes: numbers.map(n => ({
        id: 100 + n, episode_number: n, season_number: 1, runtime: 1,
        name: 'Day ' + n, air_date: '2024-04-01',
      })) });
      return Response.json({});
    },
  };
  const server = await libraryServer(t, async (media, dir) => {
    const folder = join(media, 'Orion');
    await mkdir(folder);
    await writeFile(join(folder, 'tvshow.nfo'), '<tvshow><uniqueid type="tmdb">41</uniqueid></tvshow>');
    for (const code of files) await writeFile(join(folder, 'Orion ' + code + '.mp4'), code);
    if (archive) {
      options.profiles = [{ name: 'Owner', pin: '2916' }];
      options.source = 'https://archive.example/media/';
      return;
    }
    options.source = join(dir, 'Archive');
    await mkdir(options.source);
    for (const n of available) {
      const src = join(options.source, 'tv', '41', '1', String(n));
      await mkdir(src, { recursive: true });
      await copyFile(new URL('../.github/scripts/fixtures/client.mp4', import.meta.url), join(src, '1080p.mp4'));
    }
  }, options);
  const device = await server.login();
  const key = archive && (await device.request('unlock', { profile: 1, pin: '2916' })).key;
  const me = device.as(1, key);
  const change = { kind: 'tv', id: 41, action: 'follow', download: true, quality: '1080p', backfill: true };
  await me.post('catalog/following', { change });
  const rule = async () => (await me.get('catalog/following')).rules[0];
  return { server, me, rule };
}

test('Following recognizes every episode in a combined file without importing a duplicate', async (t) => {
  const { me, rule } = await followedSeries(t, [4, 5], ['S01E04E05'], [5]);
  await until(rule, r => r.status === 'In Library');
  assert.equal((await me.get('title', { item: 'tv:41' })).episodes.length, 1);
});

test('An unavailable pair cannot starve the remaining automatic downloads across a restart', async (t) => {
  const { me, rule, server } = await followedSeries(t, [1, 2, 3, 4, 5], [], [3, 5]);
  const first = await until(rule, r => r.status === 'Adding to Library' && r.skipped === 2);
  assert.equal(first.nextCheck - first.check, 60_000);
  await server.close();
  await server.restart();
  const tick = async r => {
    await server.setClock(r.nextCheck + 1000);
    await me.post('admin/scan');
    return until(rule, fresh => fresh.check > r.check && fresh.status !== 'Preparing download', 5000);
  };
  const second = await tick(first);
  assert.equal(second.status, 'Adding to Library');
  assert.equal(second.skipped, 3);
  const last = await tick(second);
  assert.equal(last.status, 'Waiting for a matching copy');
  assert.equal(last.skipped, 3);
  assert.ok(last.nextCheck - last.check > 60_000);
  assert.deepEqual((await me.get('title', { item: 'tv:41' })).episodes.map(e => e.episode), [3, 5]);
});

for (const stage of ['HEAD', 'GET']) {
  test('Following respects Pause during ' + stage + ' and restarts immediately on Resume', async (t) => {
    const clip = await readFile(new URL('../.github/scripts/fixtures/client.mp4', import.meta.url));
    const release = Promise.withResolvers();
    const requests = [];
    const { server, rule } = await followedSeries(t, [1, 2], [], [], async (path, init) => {
      if (!path.endsWith('1080p.mp4')) return new Response(null, { status: 404 });
      const number = Number(path.split('/').at(-2));
      requests.push([number, init.method]);
      if (number === 1 && init.method === stage) {
        await release.promise;
      }
      return new Response(init.method === 'HEAD' ? null : clip, { headers: { 'Content-Length': String(clip.length) } });
    });
    const pause = async paused => {
      const device = await server.login();
      const { key } = await device.request('unlock', { profile: 1, pin: '2916', manage: true });
      const owner = device.as(1, key);
      const { settings } = await owner.post('admin/settings');
      await owner.post('admin/settings', { expected: settings, settings: { ...settings, paused } });
    };
    try {
      await until(() => requests, list => list.some(([, method]) => method === stage), 5000);
      await pause(true);
    } finally {
      release.resolve();
    }
    await until(rule, r => r.status === 'Downloads paused', 5000);
    assert.deepEqual(requests, stage === 'GET' ? [[1, 'HEAD'], [1, 'GET']] : [[1, 'HEAD']]);
    await pause(false);
    await until(rule, r => r.status === 'In Library', 5000);
    assert.deepEqual(requests.filter(([, method]) => method === 'GET'), [[1, 'GET'], [2, 'GET']]);
  });
}

test('Continue Watching resumes the regular season after specials without looping to earlier episodes', async t => {
  const server = await libraryServer(t, async media => {
    for (const code of ['S00E01', 'S01E01', 'S01E02', 'S01E03'])
      await writeFile(join(media, 'Orion ' + code + '.mp4'), code);
  });
  const me = (await server.login()).as(1);
  const item = (await me.get('library')).all[0].key;
  const title = () => me.get('title', {item});
  const {episodes} = await title();
  const finish = i => me.post('watched', {type:'episode', id: episodes[i].id, watched:true});
  const watching = async () => (await me.get('library')).rows.find(r => r.title === 'Continue Watching')?.items ?? [];
  await finish(0);
  assert.deepEqual(await watching(), []);
  await finish(2);
  await finish(0);
  assert.equal((await title()).play.id, episodes[3].id);
  assert.match((await watching())[0].hint, /S1:E3/);
  await finish(3);
  await finish(0);
  assert.deepEqual(await watching(), []);
  assert.equal((await title()).play.id, episodes[1].id);
});

test('Autoplay respects gaps, specials, combined episodes and disappearing local copies', async (t) => {
  const server = await libraryServer(t, async (media) => {
    for (const code of ['S00E01', 'S01E01', 'S01E03', 'S01E04E05', 'S01E06', 'S02E01'])
      await writeFile(join(media, 'Orion ' + code + '.mp4'), code);
  });
  const me = (await server.login()).as(1);
  const item = (await me.get('library')).all[0].key;
  const { episodes } = await me.get('title', { item });
  assert.equal(episodes.length, 6);
  const open = (i) => me.post('play', { type: 'episode', id: episodes[i].id, native: true });
  assert.equal((await open(0)).next, null);
  const gap = await open(1);
  assert.equal(gap.next, null);
  assert.equal((await me.post('play/next', { token: gap.token })).ready, undefined);
  assert.equal((await open(2)).next.id, episodes[3].id);
  assert.equal((await open(3)).next.id, episodes[4].id);
  const last = await open(4);
  assert.equal(last.next.id, episodes[5].id);
  const cast = await me.post('play', { type: 'episode', id: episodes[4].id, casting: true, native: true, pairedToken: last.token });
  assert.equal(cast.keepEpisodes, false);
  await me.post('play/next', { token: cast.token }, 403);
  await me.post('play/keep', { token: cast.token }, 403);
  await rm(join(server.media, 'Orion S02E01.mp4'));
  assert.equal((await me.post('play/next', { token: last.token })).ready, undefined);
});

test('Slow guide requests leave other shows responsive, coalesce by show and respect rate limits', async (t) => {
  let startSeason, finishSeason;
  const reading = new Promise((resolve) => {
    startSeason = resolve;
  });
  const releaseSeason = new Promise((resolve) => {
    finishSeason = resolve;
  });
  let startSlow, finishSlow;
  const started = new Promise((resolve) => {
    startSlow = resolve;
  });
  const blocked = new Promise((resolve) => {
    finishSlow = resolve;
  });
  const requests = [];
  const server = await libraryServer(t, async () => {}, {
    tmdbKey: 'test',
    fetcher: async (url) => {
      const { pathname, searchParams } = new URL(url);
      const show = /\/tv\/(\d+)$/.exec(pathname);
      if (show)
        return Response.json({
          id: Number(show[1]),
          name: 'Harbor',
          status: 'Returning Series',
          genres: [],
          seasons: [{ season_number: 2, name: 'Two', episode_count: 1 }],
        });
      if (pathname.endsWith('/tv/87/season/2')) {
        startSeason();
        await releaseSeason;
      }
      if (pathname.endsWith('/season/2'))
        return Response.json({
          episodes: [{ id: 201, episode_number: 1, season_number: 2, air_date: '2099-12-27', name: 'Wave' }],
        });
      const external = /\/tv\/(\d+)\/external_ids$/.exec(pathname);
      if (external) return Response.json({ imdb_id: 'tt' + external[1] });
      if (pathname.endsWith('/lookup/shows')) {
        const id = Number(searchParams.get('imdb').slice(2));
        requests.push(id);
        if (id === 80) return new Response(null, { status: 429 });
        return Response.json({ id });
      }
      if (pathname.endsWith('/shows/77/episodes')) {
        startSlow();
        await blocked;
      }
      return Response.json([{ season: 2, number: 1, airdate: '2099-12-25' }]);
    },
  });
  const me = (await server.login()).as(1);
  const date = async (id) => (await me.get('catalog/title', { kind: 'tv', id, season: 2 })).episodes[0].air_date;
  assert.equal(await date(78), '2099-12-25');
  const slow = Promise.all([date(77), date(77)]);
  let cached, fresh;
  try {
    await Promise.race([started, slow.then(() => assert.fail('Expected a guide lookup'))]);
    const timeout = delay(3500, null, { ref: false });
    cached = await Promise.race([date(78), timeout]);
    fresh = await Promise.race([date(79), timeout]);
  } finally {
    finishSlow();
  }
  assert.deepEqual(await slow, ['2099-12-25', '2099-12-25']);
  assert.equal(cached, '2099-12-25', 'cached date should be available while another show waits');
  assert.equal(fresh, '2099-12-25', 'a different show can use the next provider slot');
  assert.deepEqual(requests, [78, 77, 79]);
  assert.equal(await date(80), '2099-12-27');
  assert.equal(await date(81), '2099-12-27');
  assert.equal(await date(78), '2099-12-25');
  assert.deepEqual(requests, [78, 77, 79, 80]);
  // Shows 87 and 78 used to share a single TMDB request lock.
  const pendingSeason = date(87);
  try {
    await Promise.race([reading, pendingSeason.then(() => assert.fail('Expected a season lookup'))]);
    cached = await Promise.race([date(78), delay(3500, null, { ref: false })]);
  } finally {
    finishSeason();
  }
  assert.equal(await pendingSeason, '2099-12-27');
  assert.equal(cached, '2099-12-25');
});

test('Streaming dates survive a restart and an outage, then refresh independently for each show', async t => {
  let release = '2099-12-25';
  let lookups = 0;
  const server = await libraryServer(t, async () => {}, {
    tmdbKey: 'test',
    fetcher: async url => {
      const path = new URL(url).pathname;
      const show = /\/tv\/(\d+)$/.exec(path);
      if (show) return Response.json({
        id: Number(show[1]), name: 'Harbor', status: 'Returning Series', genres: [],
        seasons: [{ season_number: 2, name: 'Two', episode_count: 1 }],
      });
      if (path.endsWith('/season/2')) return Response.json({
        episodes: [{ id: 201, episode_number: 1, season_number: 2, air_date: '2099-12-27', name: 'Wave' }],
      });
      if (path.endsWith('/external_ids')) return Response.json({ imdb_id: 'tt33043892' });
      if (path.endsWith('/lookup/shows')) return Response.json({ id: 78665 });
      if (path.endsWith('/shows/78665/episodes')) {
        lookups++;
        return release ? Response.json([{ season: 2, number: 1, airdate: release }]) : new Response('', { status: 503 });
      }
      return Response.json({});
    },
  });
  const base = Date.now();
  await server.setClock(base);
  let me = (await server.login()).as(1);
  const date = async (id = 77) => (await me.get('catalog/title', { kind: 'tv', id, season: 2 })).episodes[0].air_date;
  assert.equal(await date(), '2099-12-25');
  await server.restart();
  me = (await server.login()).as(1);
  assert.equal(await date(), '2099-12-25');
  assert.equal(lookups, 1);
  await server.setClock(base + 7 * 3600_000);
  release = null;
  assert.equal(await date(), '2099-12-25');
  release = '2099-12-26';
  assert.equal(await date(), '2099-12-25');
  assert.equal(lookups, 2);
  assert.equal(await date(78), '2099-12-26');
  await server.setClock(base + 8 * 3600_000);
  assert.equal(await date(), '2099-12-26');
  release = null;
  await server.setClock(base + 8 * 86400_000);
  me = (await server.login()).as(1);
  assert.equal(await date(), '2099-12-27');
});

test('Viewers can explicitly stream and save listed episodes before a broadcast date without enabling early packs', async (t) => {
  const options = {
    tmdbKey: 'test',
    fetcher: async (url) => {
      const path = new URL(url).pathname;
      if (path.endsWith('/tv/77')) return Response.json({
        id: 77, name: 'Harbor', status: 'Ended', genres: [], first_air_date: '2020-01-01',
        seasons: [{ season_number: 2, name: 'Two', episode_count: 2 }],
      });
      if (path.endsWith('/season/2')) return Response.json({
        episodes: ['2099-12-27', null].map((air_date, i) => ({
          id: 201 + i, episode_number: i + 1, season_number: 2, air_date, name: 'Wave ' + (i + 1),
        })),
      });
      return Response.json({});
    },
  };
  const server = await libraryServer(t, async (_, dir) => {
    options.source = join(dir, 'Source');
    for (const episode of ['1', '2']) {
      const folder = join(options.source, 'tv', '77', '2', episode);
      await mkdir(folder, { recursive: true });
      await copyFile(new URL('../.github/scripts/fixtures/client.mp4', import.meta.url), join(folder, '1080p.mp4'));
    }
  }, options);
  const me = (await server.login()).as(1);
  const pick = { kind: 'tv', id: 77, season: 2, quality: '1080p' };
  const listing = await me.get('catalog/title', pick);
  assert.deepEqual(listing.episodes.map(e => e.air_date), ['2099-12-27', null]);
  assert.equal(listing.complete, false);
  await me.post('catalog/request', { ...pick, fullSeason: true }, 409);
  await me.post('catalog/request', { ...pick, episode: 3 }, 409);
  const selected = await me.post('catalog/stream', { ...pick, episode: 1, request: 'early-episode' });
  const playing = await me.post('play', selected);
  assert.equal((await me.post('play/next', { token: playing.token })).ready, undefined);
  const { job } = await me.post('catalog/request', { ...pick, episode: 2 });
  assert.ok(job.confirm);
  await me.post('catalog/decision', { request: job.id, accept: true });
  const status = await until(() => me.get('catalog/status'), result => result.job?.done);
  assert.equal(status.job.message, 'Added to Library');
});

test('A guide confirms local season boundaries and reports unaired episodes without a download provider', async (t) => {
  const server = await libraryServer(t, async (media) => {
    const folder = join(media, 'Orion');
    await mkdir(folder);
    await writeFile(join(folder, 'tvshow.nfo'), '<tvshow><uniqueid type="tmdb">41</uniqueid></tvshow>');
    for (const code of ['S01E01', 'S02E01', 'S03E01'])
      await writeFile(join(folder, 'Orion ' + code + '.mp4'), code);
  }, {
    tmdbKey: 'test',
    fetcher: async (url) => {
      const path = new URL(url).pathname;
      if (path.endsWith('/tv/41')) return Response.json({
        id: 41, name: 'Orion', status: 'Ended', genres: [], number_of_seasons: 3,
        seasons: [1, 2, 3].map((n) => ({ season_number: n, episode_count: n === 2 ? 2 : 1, name: 'Season ' + n })),
      });
      const season = Number(path.split('/').pop());
      return Response.json({ episodes: [1, 2].map((n) => ({
        id: 100 * season + n, episode_number: n, season_number: season, runtime: 1,
        name: 'Day ' + n, air_date: '2098-01-01',
      })) });
    },
  });
  const me = (await server.login()).as(1);
  const item = (await me.get('library')).all[0].key;
  const { episodes } = await me.get('title', { item });
  assert.equal(episodes.length, 3);
  const next = async (i) => {
    const stream = await me.post('play', { type: 'episode', id: episodes[i].id, native: true });
    assert.equal(stream.next, null);
    return me.post('play/next', { token: stream.token });
  };
  assert.equal((await next(0)).ready.id, episodes[1].id);
  assert.equal((await next(1)).upcoming, true);
  assert.equal((await next(2)).message, 'Series complete');
});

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
    const alternate = await me.post('play/next', { token: stream.token, quality: '4K' });
    assert.equal(alternate.alternative, '1080p');
    assert.equal(alternate.retry, true);
    const next = await me.post('play/next', { token: stream.token, quality: 'Auto' });
    assert.ok(next.ready.id !== selected.id);
    assert.match(next.ready.label, /E2/);
    const declined = await me.post('catalog/request', { ...pick, fullSeason: true });
    await me.post('catalog/decision', { request: declined.job.id, accept: false });
    const temporary = await me.post('play', selected);
    assert.equal(temporary.keepEpisodes, true, 'Declining a season must not save earlier streams');
    const other = (await server.login()).as(1);
    const cached = { type: 'episode', id: next.ready.id };
    const onTv = await other.post('play', cached);
    assert.equal(onTv.keepEpisodes, true);
    await other.post('play/keep', { token: temporary.token }, 403);
    await me.post('play/keep', { token: temporary.token });
    assert.equal((await me.post('play', selected)).keepEpisodes, false);
    assert.equal((await other.post('play', cached)).keepEpisodes, true,
      'Keeping a run must skip a prepared episode played only by another device');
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

test('Short and localized season folders inherit the show metadata and artwork', async t => {
  const server = await libraryServer(t, async media => {
    const show = join(media, 'North');
    for (const [i, season] of ['S01', 'Season.02', 'Saison 3', 'Temporada 4', 'Staffel_05'].entries()) {
      await mkdir(join(show, season), {recursive:true});
      await writeFile(join(show, season, 'S0' + (i+1) + 'E01.mkv'), 'episode ' + i);
    }
    await writeFile(join(show, 'tvshow.nfo'), '<tvshow><title>North Star</title><tmdbid>42</tmdbid></tvshow>');
    await writeFile(join(show, 'poster.png'), 'local art');
  });
  const owner = (await server.login()).as(1);
  const {all} = await owner.get('library');
  assert.deepEqual(all.map(i => i.title), ['North Star']);
  assert.equal(all[0].seasonCount, 5);
  assert.equal(await (await server.resource(all[0].poster)).text(), 'local art');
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
    skip: !ffmpegAvailable,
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
    }, { profiles: [{ name: 'Owner', pin: '2916' }, { name: 'Viewer' }] });
    const db = new DatabaseSync(join(server.data, 'server.sqlite'));
    t.after(() => db.close());
    const entries = () => db.prepare("SELECT rowid,value FROM state WHERE area='intros' ORDER BY key").all();
    const records = await until(entries, (rows) => rows.length === 2, 30000);
    async function detection(enabled) {
      const device = await server.login();
      const { key } = await device.request('unlock', { profile: 1, pin: '2916', manage: true });
      const owner = device.as(1, key);
      const { settings } = await owner.post('admin/settings');
      await owner.post('admin/settings', { expected: settings, settings: { ...settings, detectIntros: enabled } });
    }
    async function check() {
      const viewer = (await server.login()).as(2);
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
    await detection(false);
    await server.restart({ detectIntros: false });
    const viewer = (await server.login()).as(2);
    const { all } = await viewer.get('library');
    const { play } = await viewer.get('title', { item: all[0].key });
    const { segments } = await viewer.post('play', play);
    assert.deepEqual(segments, []);

    // A fresh pair enters the library while analysis is disabled. Enabling
    // it should restore the old pair and analyze the new one without a scan.
    for (const i of [1, 2])
      await copyFile(join(server.media, 'Cloud S01E0' + i + '.mp4'), join(server.media, 'Sky S01E0' + i + '.mp4'));
    await server.restart();
    const reader = (await server.login()).as(2);
    assert.deepEqual((await reader.post('play', play)).segments, []);
    assert.deepEqual(entries(), records);
    await writeFile(join(server.media, 'Outside the index.mp4'), 'unindexed');
    await detection(true);
    const analyzed = await until(entries, (rows) => rows.length === 4, 30000);
    assert.deepEqual(analyzed.slice(0, 2), records);
    const titles = (await reader.get('library')).all;
    assert.equal(titles.length, 2);
    for (const title of titles) {
      const { play } = await reader.get('title', { item: title.key });
      const { segments } = await reader.post('play', play);
      assert.ok(segments.some((s) => s.source === 'audio'));
    }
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

test('Owner server settings survive restarts, preserve environment overrides and refuse stale changes', async t => {
  const server = await libraryServer(t, media => writeFile(join(media,'Example.mp4'),'sample'), {
    profiles: [{ name:'Owner', pin:'2916' }, { name:'Viewer' }],
    tmdbKey: 'secret-key', subtitleKey: 'private-key',
  });
  const settings = async () => {
    const device = await server.login();
    const { key } = await device.request('unlock',{profile:1,pin:'2916',manage:true});
    const owner = device.as(1,key);
    return {device,key,owner,config:await owner.post('admin/settings')};
  };
  const {device,owner,config,key} = await settings();
  const viewer = device.as(1,(await device.request('unlock',{profile:1,pin:'2916'})).key);
  await viewer.post('admin/settings', {},403);
  await device.as(2).post('admin/settings', {},403);
  await (await server.login()).as(1,key).post('admin/settings', {},403);
  assert.doesNotMatch(JSON.stringify(config), /private-key|secret-key|2916|043743|media\b|\/tmp/);
  const expected = config.settings;
  assert.equal(expected.autoScan,false);
  assert.equal(expected.askAfter,3);
  assert.equal(expected.discovery,true);
  for(const patch of [{subtitles:true},{source:'/private'},{discovery:'yes'},{askAfter:1},{name:'a'.repeat(65)}])
    await owner.post('admin/settings',{expected,settings:{...expected,...patch}},400);
  const update = { ...expected,name:'Theater',autoScan:true,skipIntro:true,discovery:false,detectIntros:false,downloads:false,
    askAfter:4,approvals:true,paused:true,prepareNext:false };
  const response = await owner.post('admin/settings',{expected,settings:update});
  assert.deepEqual(response.settings,update);
  await owner.post('admin/settings',{expected,settings:update},409);
  const info = async () => (await (await server.resource('/api/server/info')).json());
  const id=(await info()).id;
  assert.equal((await info()).name,'Theater');
  const library = await viewer.get('library');
  const { play } = await viewer.get('title', {item:library.all[0].key});
  const stream = await viewer.post('play',{type:play.type,id:play.id,native:true});
  assert.equal(stream.askAfter,4);
  assert.equal(stream.skipIntro,true);
  assert.equal(stream.subtitleLanguages,undefined);
  await server.restart({name:'Office',discovery:true,approvals:false,detectIntros:true});
  const forced = await settings();
  assert.equal((await info()).id,id);
  assert.equal((await info()).name,'Office');
  assert.deepEqual(forced.config.locked.sort(),['approvals','detectIntros','discovery','name']);
  assert.equal(forced.config.settings.paused,true);
  await forced.owner.post('admin/settings',{expected:forced.config.settings,settings:update},403);
  await forced.owner.post('admin/settings',{expected:forced.config.settings,settings:{...forced.config.settings,askAfter:2}});
  await server.restart();
  const restored = await settings();
  assert.deepEqual(restored.config.settings,{...update,askAfter:2});
  assert.equal((await info()).name,'Theater');
  await server.setClock(Date.now()+6*60*1000);
  await restored.owner.post('admin/settings',{},403);
});
