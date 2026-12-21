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

it('uses repeat evidence before branching out, and keeps deeper releases available in See all', () => {
  const releases = Array.from({ length: 8 }, (_, i) => album('A', 'Rock', String(i)));
  const related = album('C', 'Alternative');
  const pool = [...releases, related, album('D', 'Country'), album('E', 'Rock')];
  const one = listeningExamples([track('A', 'Rock', 1), track('A', 'Rock', 2)]);
  expect(musicPicks(one, pool, new Set())).not.toContain(related);
  const two = listeningExamples([track('A', 'Rock', 1), track('B', 'Rock', 2)]);
  const picks = musicPicks(two, pool, new Set(), pool.length, true);
  expect(picks).toContain(related);
  expect(new Set(picks.slice(0, 3).map(a => a.artist)).size).toBe(3);
  expect(picks.filter(a => a.artist === 'A')).toHaveLength(8);
  expect(picks.some(a => a.artist === 'D')).toBe(false);
});

it('keeps exploring broad after a single listen, excluding already owned albums and filler', async () => {
  const { explorationMix } = await import('../src/services/musicDiscovery');
  const rock = album('Rock band', 'Rock');
  const pool = [...Array.from({ length: 15 }, (_, i) => album('Pop ' + i, 'Pop')), rock,
    album('Echo', 'Pop', 'Karaoke night')];
  const owned = new Set([albumKey('Pop 3', 'Pop 3')]);
  const mix = explorationMix(listeningExamples([track('Rock band', 'Rock', 1)]), pool, owned);
  expect(mix.slice(0, 3)).toEqual(pool.slice(0, 3));
  expect(mix[5]).toBe(rock);
  expect(new Set(mix).size).toBe(15);
  expect(mix).not.toContain(pool[3]);
  expect(mix).not.toContain(pool.at(-1));
});

it('pages through bounded batches of public chart artists and normalizes localized chart genres', async () => {
  const { musicSources, moreMusic, validMusicSource } = await import('../src/services/musicCatalog');
  const candidates = Array.from({ length: 17 }, (_, i) => album(String(i + 1), 'Rock'));
  const sources = musicSources('rock', [...candidates, candidates[0], album('43', 'Pop')], 'de');
  expect(sources.slice(0, 3)).toEqual(['artists:1,2,3,4,5,6,7,8', 'artists:9,10,11,12,13,14,15,16', 'artists:17']);
  expect(sources).not.toContain('albums:de');
  expect(musicSources('discover', candidates, 'us')).toEqual(musicSources('picks', candidates, 'us'));
  expect(sources.every(validMusicSource)).toBe(true);
  for (const bad of ['artists:1,2,3,4,5,6,7,8,9', 'artists:1&limit=9', 'artists:0', 'albums:foo', 'songs:us:jp'])
    await expect(moreMusic(bad)).rejects.toThrow();
  expect(invoke).not.toHaveBeenCalled();
  vi.mocked(invoke).mockResolvedValueOnce({ results: [{ wrapperType: 'artist' },
    { wrapperType: 'collection', collectionId: 41, collectionName: 'Album', artistName: 'Artist' }] });
  expect((await moreMusic(sources[0])).albums.map(a => a.id)).toEqual(['41']);
  expect(invoke).toHaveBeenCalledWith('music_catalog', expect.objectContaining({
    url: 'https://itunes.apple.com/lookup?id=1,2,3,4,5,6,7,8&entity=album&limit=12&country=us',
  }));
  vi.mocked(invoke).mockResolvedValueOnce({ feed: { results: [{ id: '42', name: '春',
    genres: [{ genreId: '34', name: 'ミュージック' }, { genreId: '21', name: 'ロック' }] }] } });
  expect((await moreMusic('albums:jp')).albums[0].genres).toEqual(['Rock']);
});

it('requests larger searches only when expanded and never marks the expanded result as pageable', async () => {
  const { searchMusic } = await import('../src/services/musicCatalog');
  vi.mocked(invoke).mockImplementation(async (_, args) => {
    const url = new URL((args as { url: string }).url);
    if (url.searchParams.get('entity') !== 'album') return { results: [] };
    return { results: Array.from({ length: Number(url.searchParams.get('limit')) }, (_, i) =>
      ({ collectionId: i + 1, collectionName: 'Album ' + i, artistName: 'A' })) };
  });
  const preview = await searchMusic('A');
  expect(preview.albums).toHaveLength(50);
  expect(preview.hasMore).toBe(true);
  const expanded = await searchMusic('A', true);
  expect(expanded.albums).toHaveLength(200);
  expect(expanded.hasMore).toBe(false);
});
