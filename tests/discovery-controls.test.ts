import { expect, it } from 'vitest';
import { titleMatches } from '../src/lib/titleMatches';
import { canCancelDownload } from '../src/services/torrents';
import { torrentItem } from './fixtures';

it('promotes a clear match and keeps remakes and less likely results recoverable', () => {
  const movie = { kind: 'movie' as const, id: 1, title: 'Example', votes: 3000, year: 2007, backdrop: '/wide', poster: null, overview: '', voteAverage: 7 };
  const remake = { ...movie, id: 2, votes: 230 };
  const extra = { ...movie, id: 3, title: 'Making of Example', votes: 2 };
  expect(titleMatches(' example ', [extra, remake, movie])).toEqual({ best: movie, related: [remake], other: [extra] });
  expect(titleMatches('Making of Example', [extra])).toEqual({ best: null, related: [extra], other: [] });
});

it('keeps completed episodes, games and finished downloads out of simple cancellation', () => {
  const item = torrentItem();
  expect(canCancelDownload(item)).toBe(true);
  expect(canCancelDownload({ ...item, finished: true })).toBe(false);
  expect(canCancelDownload({ ...item, purpose: 'game' })).toBe(false);
  const file = item.files[0];
  expect(canCancelDownload({ ...item, files: [file, { ...file, downloaded_bytes: file.size }] })).toBe(false);
});

it('reuses public artwork after a reload and keeps a good logo during temporary failures', async () => {
  const { vi } = await import('vitest');
  vi.useFakeTimers();
  try {
    const key = 'movie:171';
    const logo = 'https://image.tmdb.org/t/p/w500/item.png';
    const first = await import('../src/services/catalogArtwork');
    first.rememberLogo(key, logo);
    vi.advanceTimersByTime(1000);
    vi.resetModules();
    const second = await import('../src/services/catalogArtwork');
    expect(second.cachedLogo(key)?.logo).toBe(logo);
    expect(second.rememberLogo(key, null, true)).toBe(logo);
    expect(second.cachedLogo('tv:171')).toBeUndefined();
  } finally {
    localStorage.removeItem('tf:catalog-logos:v1');
    vi.useRealTimers();
  }
});
