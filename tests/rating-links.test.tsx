import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { open } from '@tauri-apps/plugin-shell';
import CriticScores from '../src/components/common/CriticScores';
import { ratingUrl } from '../src/lib/ratingLinks';

vi.mock('@tauri-apps/plugin-shell', () => ({ open: vi.fn(async () => {}) }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.clearAllMocks(); });
const movie = { kind: 'movie' as const, tmdbId: 12, title: 'A & B' };
const ids = { rtSlug: 'a_b_2023', metacriticSlug: 'a-b', letterboxdSlug: 'a-b-2023' };

it('opens exact movie pages in the system browser without triggering a title action', () => {
  vi.stubGlobal('__TAURI_INTERNALS__', {});
  const parent = vi.fn();
  render(<div onClick={parent}><CriticScores item={movie} ids={ids} rt={0} metacritic={68} letterboxd={3.7} /></div>);
  const links = screen.getAllByRole('link');
  for (const link of links) fireEvent.click(link);
  expect(parent).not.toHaveBeenCalled();
  expect(vi.mocked(open).mock.calls.map(([url]) => url)).toEqual([
    'https://www.rottentomatoes.com/m/a_b_2023', 'https://www.metacritic.com/movie/a-b/',
    'https://letterboxd.com/film/a-b-2023/',
  ]);
});

it('uses browser links for shows, and falls back to encoded searches when exact identifiers are absent', () => {
  const show = { ...movie, kind: 'tv' as const };
  render(<CriticScores item={show} ids={ids} rt={91} metacritic={68} />);
  const rt = screen.getByRole('link', { name: /View on Rotten Tomatoes/ });
  expect(rt.getAttribute('href')).toBe('https://www.rottentomatoes.com/tv/a_b_2023');
  expect(rt.getAttribute('target')).toBe('_blank');
  expect(rt.getAttribute('rel')).toContain('noopener');
  expect(screen.getByTitle('Metacritic: 68/100').getAttribute('href')).toBe('https://www.metacritic.com/tv/a-b/');
  expect(ratingUrl('rt', show, { rtSlug: '//wrong.example' })).toBe('https://www.rottentomatoes.com/search?search=A%20%26%20B');
  expect(ratingUrl('metacritic', movie, { metacriticSlug: '../wrong' })).toBe('https://www.metacritic.com/search/A%20%26%20B/');
  expect(ratingUrl('letterboxd', show)).toBeUndefined();
  expect(ratingUrl('letterboxd', movie)).toBe('https://letterboxd.com/tmdb/12/');
  expect(ratingUrl('tmdb', show)).toBe('https://www.themoviedb.org/tv/12');
});
