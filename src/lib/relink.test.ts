import { describe, expect, it } from 'vitest';
import { missingFileMatcher, pairMoved } from './relink';

describe('pairMoved', () => {
  it('pairs a basename rename by its unique filesystem identity', () => {
    const previous = { path: '/movies/old.mkv', size: 5, identity: 'volume-file-birth' };
    const renamed = { ...previous, path: '/movies/new.mkv' };
    expect(pairMoved([previous], [renamed])).toEqual([{ from: previous.path, to: renamed.path }]);
    expect(pairMoved([previous], [renamed, { ...renamed, path: '/other/hard-link.mkv' }])).toEqual([]);
  });
  it('pairs a vanished file with a new file of the same name and size', () => {
    expect(pairMoved([{ path: 'D:\\Movies\\Heat (1995).mkv', size: 100 }], [{ path: 'E:\\Films\\Heat (1995).mkv', size: 100 }])).toEqual([
      { from: 'D:\\Movies\\Heat (1995).mkv', to: 'E:\\Films\\Heat (1995).mkv' },
    ]);
  });

  it('ignores different sizes, unknown sizes and ambiguous matches', () => {
    expect(pairMoved([{ path: '/a/x.mkv', size: 100 }], [{ path: '/b/x.mkv', size: 101 }])).toEqual([]);
    expect(pairMoved([{ path: '/a/x.mkv', size: 0 }], [{ path: '/b/x.mkv', size: 0 }])).toEqual([]);
    expect(pairMoved([{ path: '/a/x.mkv', size: 5 }], [{ path: '/b/x.mkv', size: 5 }, { path: '/c/x.mkv', size: 5 }])).toEqual([]);
    expect(pairMoved([{ path: '/a/x.mkv', size: 5 }, { path: '/b/x.mkv', size: 5 }], [{ path: '/c/x.mkv', size: 5 }])).toEqual([]);
  });
});

it('removes an exact-path match from an otherwise ambiguous name-and-size bucket', () => {
  const first = { file_path: '/a/episode.mkv', file_size: 5 };
  const second = { file_path: '/b/episode.mkv', file_size: 5 };
  const find = missingFileMatcher([first, second]);
  const moved = { file_path: '/c/episode.mkv', file_size: 5 };
  expect(find(moved)).toBeUndefined();
  expect(find(first)).toBe(first);
  expect(find(moved)).toBe(second);
});
