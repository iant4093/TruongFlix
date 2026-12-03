import { describe, expect, it } from 'vitest';
import { missingFileMatcher, pairMoved } from '../src/lib/relink';

describe('pairMoved', () => {
  it('pairs a basename rename by its unique filesystem identity', () => {
    const previous = { path: '/movies/old.mkv', size: 5, identity: 'volume-file-birth' };
    const renamed = { ...previous, path: '/movies/new.mkv' };
    expect(pairMoved([previous], [renamed])).toEqual([{ from: previous.path, to: renamed.path }]);
    expect(pairMoved([previous], [renamed, { ...renamed, path: '/other/hard-link.mkv' }])).toEqual([]);
  });
  it('pairs a vanished file with a verified copy under the same name', () => {
    const original = { path: 'D:\\Movies\\Heat (1995).mkv', size: 100, fingerprint: 'film' };
    const copy = { ...original, path: 'E:\\Films\\Heat (1995).mkv' };
    expect(pairMoved([original], [copy])).toEqual([
      { from: 'D:\\Movies\\Heat (1995).mkv', to: 'E:\\Films\\Heat (1995).mkv' },
    ]);
    expect(pairMoved([original], [{ ...copy, fingerprint: 'different' }])).toEqual([]);
  });

  it('ignores different sizes, unknown sizes and ambiguous matches', () => {
    const file = (folder: string, size: number) => ({ path: `/${folder}/x.mkv`, size, fingerprint: 'file' });
    expect(pairMoved([file('a', 100)], [file('b', 101)])).toEqual([]);
    expect(pairMoved([file('a', 0)], [file('b', 0)])).toEqual([]);
    expect(pairMoved([file('a', 5)], [file('b', 5), file('c', 5)])).toEqual([]);
    expect(pairMoved([file('a', 5), file('b', 5)], [file('c', 5)])).toEqual([]);
  });
});

it('removes a verified exact-path match from an otherwise ambiguous copy bucket', () => {
  const first = { file_path: '/a/episode.mkv', file_size: 5, fingerprint: 'same-content' };
  const second = { ...first, file_path: '/b/episode.mkv' };
  const { find } = missingFileMatcher([first, second]);
  const moved = { ...first, file_path: '/c/episode.mkv' };
  expect(find(moved)).toBeUndefined();
  expect(find(first)).toBe(first);
  expect(find(moved)).toBe(second);
});

it('keeps the checkpoint available for the original when another file takes its path', () => {
  const original = { file_path: '/a/episode.mkv', file_size: 5, fingerprint: 'original' };
  const { find } = missingFileMatcher([original]);
  expect(find({ ...original, fingerprint: 'replacement' })).toBeUndefined();
  expect(find({ ...original, fingerprint: null })).toBeUndefined();
  expect(find(original)).toBe(original);
});
