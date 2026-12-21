import { it, expect } from 'vitest';
import { parseNfo } from '../src/services/companions';
import { inside, permitsVideo } from '../src/lib/videoAccess';
import { appendQueue, replaceQueue, useVideoQueue } from '../src/lib/videoQueue';
import { defaults, showResume, type Entry } from '../src/lib/library';
import { due } from '../src/services/maintenance';
import type { Profile } from '../src/types/media';

it('imports NFO text and tags without accepting DTDs or arbitrary artwork URLs', () => {
  expect(
    parseNfo(
      '<movie><title>A &amp; B</title><year>2024</year><plot>Plot</plot><genre>Fun</genre><genre>Drama</genre><tag>Short</tag><poster>https://example.com</poster></movie>'
    )
  ).toEqual({ title: 'A & B', year: 2024, overview: 'Plot', genres: ['Fun', 'Drama'], tags: ['Short'] });
  expect(() => parseNfo('<!DOCTYPE a><movie/>')).toThrow();
});
it('matches folder boundaries and fails closed on invalid access settings', () => {
  expect(inside('/Movies 2/a', '/Movies')).toBe(false);
  expect(inside('/Movies/one/a', '/Movies/')).toBe(true);
  expect(inside('C:\\Films\\a.mp4', 'c:\\films')).toBe(true);
  expect(permitsVideo({ video_access: 'invalid' } as Profile, '/Movies/a')).toBe(false);
  expect(permitsVideo({ video_access: '[]' } as Profile, '/Movies/a')).toBe(false);
});
it('moves an existing next movie ahead without dropping an episode with the same row ID', () => {
  const a = { id: 2, type: 'episode' as const, label: 'A', resume: 0 };
  const b = { ...a, type: 'movie' as const, label: 'B' };
  replaceQueue(1, [a, b]);
  appendQueue(1, [b], true);
  expect(useVideoQueue.getState().tracks).toEqual([b, a]);
  appendQueue(2, [a]);
  expect(useVideoQueue.getState().tracks).toEqual([a]);
});
it('applies hidden titles and resume cutoffs without changing saved progress', () => {
  const item = {
    kind: 'movie',
    key: 'movie-3',
    tmdbId: 99,
    lastWatchedAt: '2025-12-01T00:00:00Z',
    progress: 0.4,
  } as Entry;
  const now = Date.parse('2025-12-30T00:00:00Z');
  expect(showResume(item, { ...defaults, resumeDays: 14 }, now)).toBe(false);
  expect(showResume(item, { ...defaults, resumeDays: 30 }, now)).toBe(true);
  expect(showResume(item, { ...defaults, dismissed: ['movie:99'] }, now)).toBe(false);
  expect(item.progress).toBe(0.4);
  expect(due(0, 0, now)).toBe(false);
  expect(due(24, now - 86400000, now)).toBe(true);
});
