import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { execFileSync, spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { copyFile, mkdtemp, rm, mkdir, writeFile, symlink } from 'node:fs/promises';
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
