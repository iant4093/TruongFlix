import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

async function keys(tmdb: string, subs: string) {
  vi.stubEnv('VITE_TMDB_API_KEY', tmdb);
  vi.stubEnv('VITE_OPENSUBTITLES_API_KEY', subs);
  vi.resetModules();
  return import('../src/services/builtInKeys');
}

it('the built-in keys are used until the user enters their own', async () => {
  const { withBuiltInKeys } = await keys('built-tmdb', 'built-subs');
  expect(withBuiltInKeys({ tmdb_api_key: '', opensubtitles_api_key: ' ' })).toEqual({ tmdb_api_key: 'built-tmdb', opensubtitles_api_key: 'built-subs' });
  expect(withBuiltInKeys({ tmdb_api_key: 'mine', opensubtitles_api_key: 'my-subs' })).toEqual({ tmdb_api_key: 'mine', opensubtitles_api_key: 'my-subs' });
});

it('only a key of the user’s own is ever saved or shown', async () => {
  const { ownKey, usingBuiltIn } = await keys('built-tmdb', 'built-subs');
  expect(ownKey('tmdb_api_key', 'built-tmdb')).toBe('');
  expect(ownKey('opensubtitles_api_key', 'built-subs')).toBe('');
  expect(ownKey('tmdb_api_key', 'mine')).toBe('mine');
  // Other settings pass through untouched.
  expect(ownKey('media_directories', ['C:/Movies'])).toEqual(['C:/Movies']);
  expect(ownKey('subtitle_language', 'built-tmdb')).toBe('built-tmdb');
  expect(usingBuiltIn('tmdb_api_key', 'built-tmdb')).toBe(true);
  expect(usingBuiltIn('tmdb_api_key', 'mine')).toBe(false);
});

it('a build without keys behaves as before: the user’s key or none', async () => {
  const { withBuiltInKeys, ownKey } = await keys('', '');
  expect(withBuiltInKeys({ tmdb_api_key: '', opensubtitles_api_key: '' })).toEqual({ tmdb_api_key: '', opensubtitles_api_key: '' });
  expect(ownKey('tmdb_api_key', '')).toBe('');
});
