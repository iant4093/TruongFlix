import { afterEach, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { albumKey, chartCountry, chartPool, recentFrom, topAlbums, topSongs, type CatalogAlbum } from '../src/services/musicCatalog';
import { listeningExamples, musicPicks, suggestible } from '../src/services/musicDiscovery';
import type { MusicTrack } from '../src/music/types';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
afterEach(() => vi.resetAllMocks());
const album = (artist: string, genre: string, title = artist): CatalogAlbum => ({
  artist, artistId: artist, title, id: title, genres: [genre], year: 2024, cover: null, type: 'Album',
});
const track = (artist: string, genre: string, albumId: number, plays = 2) =>
  ({ artist, genre, albumId, plays, favourite: false, year: 2024, lastPlayed: Date.now() } as MusicTrack);

it('learns per listener from plays and favorites, skips owned albums and limits each artist', () => {
  const tracks = [track('A', 'Rock', 1), track('B', 'Pop', 2, 0)];
  const pool = [album('C', 'Pop'), album('D', 'Indie Rock'), album('A', 'Rock'), album('A', 'Rock', 'Two'),
    album('A', 'Rock', 'Three'), album('A', 'Rock', 'Four'), album('E', 'Rock')];
  const picks = musicPicks(listeningExamples(tracks), pool, new Set([albumKey('A', 'A')]));
  expect(picks[0].artist).toBe('A');
  expect(picks.filter(a => a.artist === 'A')).toHaveLength(2);
  expect(picks.map(a => a.title)).not.toContain('A');
  expect(picks.map(a => a.title)).not.toContain('C');
  const favourites = listeningExamples([{ ...tracks[1], favourite: true }]);
  expect(musicPicks(favourites, pool, new Set())).toEqual([pool[0]]);
  expect(musicPicks([], pool, new Set())).toEqual([]);
});

it('bounds training, downweights old plays and keeps filler and future releases out of suggestions', () => {
  const tracks = Array.from({ length: 4000 }, (_, i) => ({ ...track('artist' + i, 'Rock', i), lastPlayed: 1 }));
  const examples = listeningExamples([...tracks, track('Recent', 'Rock', 5000)]);
  expect(examples).toHaveLength(512);
  expect(examples[0].artist).toBe('Recent');
  expect(suggestible(album('X', 'Pop', 'AI-generated hits'))).toBe(false);
  expect(suggestible(album('Y', 'Rock', 'Tribute to a band'))).toBe(false);
  expect(recentFrom([{ ...album('Z', 'Jazz'), released: '2027-01-01' }], new Date('2026-12-02'))).toEqual([]);
});

it('keeps chart positions and routes the song to its album, not its track ID', async () => {
  expect(chartCountry('zh-Hant-TW')).toBe('tw');
  vi.mocked(invoke).mockResolvedValueOnce({ feed: { results: [{}, { name: 'Song', artistName: 'Band', id: '99', url: 'https://music.apple.com/us/album/a/34?i=99' }] } });
  expect(await topSongs()).toMatchObject([{ rank: 2, albumId: '34', title: 'Song' }]);
  vi.mocked(invoke).mockResolvedValueOnce({ feed: { results: [{ id: '1', name: 'One' }, { id: '2', name: 'One' }, { id: '3', name: 'Three' }] } });
  expect((await topAlbums()).map(a => a.chartRank)).toEqual([1, 3]);
  vi.mocked(invoke).mockRejectedValueOnce(new Error('Unavailable'));
  await expect(topAlbums()).rejects.toThrow('album chart');
  expect(invoke).toHaveBeenCalledTimes(3);
});

it('gives the local market priority and caps repeated song placements for an album', async () => {
  vi.mocked(invoke).mockImplementation(async (_, args) => {
    const { url } = args as { url: string };
    if (url.includes('/us/')) return { feed: { results: url.endsWith('songs.json') ? [] : [{ id: '1', name: 'Local' }] } };
    if (!url.includes('/gb/')) return {};
    return { feed: { results: url.endsWith('songs.json') ? Array(80).fill({ url: 'https://music.apple.com/gb/album/a/2?i=1' }) : [{ id: '2', name: 'Other' }] } };
  });
  expect((await chartPool()).map(a => a.id)).toEqual(['1', '2']);
});

it('keeps re-recorded albums distinct when checking library ownership', () => {
  expect(albumKey("Red (Taylor’s Version)", 'Artist')).not.toBe(albumKey('Red', 'Artist'));
});
