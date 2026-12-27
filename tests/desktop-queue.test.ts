import { afterEach, expect, it } from 'vitest';
import { desktopQueue, pageSize, type QueuePage } from '../src/remote/desktopQueue';
import { nextFromQueue, replaceQueue, useVideoQueue } from '../src/lib/videoQueue';
import type { RemoteStream } from '../src/remote/types';
import type { QueueItem } from '../src/lib/library';

afterEach(() => useVideoQueue.setState({ tracks: [] }, true));

it('keeps actual targets in the server viewer and limits the native player to edits of the displayed page', () => {
  const queue: QueueItem[] = Array.from({ length: pageSize * 3 }, (_, i) => ({
    type: 'episode',
    id: i + 1,
    label: 'Episode ' + (i + 1),
    resume: 40,
    key: 'server-only',
  }));
  replaceQueue(7, queue);
  const stream = { details: { Playback: 'Direct', Audio: '5.1' } } as RemoteStream;
  let page!: QueuePage;
  const editor = desktopQueue(7, stream, queue, (p) => {
    page = p;
  });
  editor.send();
  expect(page.tracks).toHaveLength(pageSize);
  expect(page.details.Audio).toBe('5.1');
  expect(page.next).toBe('Episode 1');
  expect(JSON.stringify(page)).not.toContain('server-only');
  const order = page.tracks.map((t) => t.key);
  [order[0], order[1]] = [order[1], order[0]];
  editor.edit({ revision: page.revision, order });
  expect(stream.next).toMatchObject({ id: 2, resume: -1 });
  expect(stream.next?.queue?.[0].id).toBe(1);
  const { revision } = page;
  editor.edit({ revision, offset: pageSize });
  editor.edit({ revision, clear: true });
  expect(page.conflict).toBe(true);
  expect(page.tracks[0].key).toBe('episode-' + (pageSize + 1));
  editor.edit({ revision: page.revision, order });
  expect(page.conflict).toBe(true);
  editor.edit({ revision: page.revision, order: page.tracks.slice(1).map((t) => t.key) });
  expect(page.tracks[0].key).toBe('episode-' + (pageSize + 2));
  expect(editor.current()).toHaveLength(queue.length - 1);
  expect(editor.current()?.at(-1)).toBe(queue.at(-1));
  expect(page.next).toBe('Episode 2');
  editor.edit({ revision: page.revision, clear: true });
  expect(stream.next).toBeNull();
  expect(useVideoQueue.getState().tracks).toEqual([]);
  editor.close();
  replaceQueue(8, queue);
  editor.edit({ revision: page.revision, clear: true });
  expect(useVideoQueue.getState().tracks).toBe(queue);
});

it('asks the host for current progress without overriding an explicit episode restart', () => {
  const movie = { type: 'movie' as const, id: 1, label: 'Queued', resume: 70 };
  const episode = { ...movie, type: 'episode' as const, resume: 0 };
  expect(nextFromQueue([movie, episode])).toMatchObject({ resume: -1, queue: [episode] });
  expect(nextFromQueue([episode])?.resume).toBe(0);
  expect(movie.resume).toBe(70);
});

it('keeps automatic next episodes until an explicit queue takes over', () => {
  replaceQueue(2, []);
  const stream = { next: { id: 2, label: 'Automatic' } } as RemoteStream;
  let page!: QueuePage;
  const editor = desktopQueue(2, stream, undefined, (p) => {
    page = p;
  });
  editor.send();
  expect(page.next).toBe('Automatic');
  replaceQueue(2, [{ type: 'movie', id: 6, label: 'Queued', resume: 0 }]);
  expect(page.next).toBe('Queued');
  editor.close();
  replaceQueue(2, []);
  expect(page.next).toBe('Queued');
});
