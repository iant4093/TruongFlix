import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir, writeFile, symlink } from 'node:fs/promises';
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
