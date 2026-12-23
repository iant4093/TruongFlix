import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => undefined), convertFileSrc: (s: string) => s }));
const events = vi.hoisted(() => new Map<string, Set<(e: { payload: unknown }) => void>>());
vi.mock('@tauri-apps/api/event', () => ({
  listen: async (name: string, cb: (e: { payload: unknown }) => void) => {
    if (!events.has(name)) events.set(name, new Set());
    events.get(name)!.add(cb);
    return () => events.get(name)?.delete(cb);
  },
}));
const emit = (name: string, payload: unknown) => events.get(name)?.forEach((cb) => cb({ payload }));

import {
  albumFrom,
  artistsFrom,
  chartCountry,
  feedAlbums,
  feedSongAlbums,
  genresIn,
  inGenre,
  labelFrom,
  recentFrom,
  releaseFrom,
  sizedCover,
  uniqueAlbums,
  type CatalogAlbum,
} from '../src/services/musicCatalog';
import { useMusicDownloads } from '../src/services/musicDownloads';
import { useLibraryStore } from '../src/store/useLibraryStore';
import MusicBrowse, { SongRow } from '../src/components/browse/music/MusicBrowse';
import RemoteMusicBrowse from '../src/remote/RemoteMusicBrowse';
import { consumeBack } from '../src/remote/backStack';
import type { RemoteProfile } from '../src/remote/types';
import MusicAlbumDialog from '../src/components/browse/music/MusicAlbumDialog';
import MusicDownloadsDialog from '../src/components/browse/music/MusicDownloadsDialog';
import { albumQuery } from '../src/components/browse/music/SoulseekSearchDialog';
import type { CatalogRelease } from '../src/services/musicCatalog';

const album = (id: string, extra: Partial<CatalogAlbum> = {}): CatalogAlbum => ({ id, title: `Album ${id}`, artist: `Artist ${id}`, artistId: `a${id}`, cover: null, year: 2026, type: 'Album', ...extra });

beforeEach(() => {
  vi.mocked(invoke).mockReset();
  useLibraryStore.setState(useLibraryStore.getInitialState(), true);
  useLibraryStore.setState({ activeProfile: { id: 1, role: 'admin', maturity: 'all' } as import('../src/types/media').Profile });
  useMusicDownloads.setState({ status: { state: 'offline', username: '', message: '' }, jobs: {} });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('reads the most-played charts in order, with square artwork, EPs told apart and genres kept', () => {
  const albums = feedAlbums({
    feed: {
      results: [
        { id: '1', name: 'Dandelion', artistName: 'Ella Langley', artistId: '9', artworkUrl100: 'https://is1-ssl.mzstatic.com/a/1.jpg/100x100bb.jpg', releaseDate: '2026-10-31', genres: [{ name: 'Country' }, { name: 'Music' }], contentAdvisoryRating: 'Explict' },
        { id: '2', name: 'PERFECT STORM - EP', artistName: 'TXT', artistId: '8', artworkUrl100: null, releaseDate: '2026-11-16', genres: [{ name: 'K-Pop' }] },
      ],
    },
  });
  expect(albums.map((a) => [a.id, a.title, a.type, a.explicit, a.genres])).toEqual([
    ['1', 'Dandelion', 'Album', true, ['Country']],
    ['2', 'PERFECT STORM', 'EP', false, ['K-Pop']],
  ]);
  expect(albums[0].cover).toBe('https://is1-ssl.mzstatic.com/a/1.jpg/600x600bb.jpg');
  expect(feedAlbums(null)).toEqual([]);
});

it('songs on the chart point to their albums', () => {
  expect(feedSongAlbums({ feed: { results: [{ url: 'https://music.apple.com/us/album/choosin-texas/1844932149?i=1844932150', genres: [{ name: 'Country' }] }, { url: 'nope' }] } })).toEqual([
    { id: '1844932149', genres: ['Country'] },
  ]);
});

it('artwork and artist photos are asked for at the size shown', () => {
  expect(sizedCover('https://is1-ssl.mzstatic.com/x.jpg/100x100bb.jpg', 400)).toBe('https://is1-ssl.mzstatic.com/x.jpg/400x400bb.jpg');
  // Artist photos are wide; a square crop of the middle.
  expect(sizedCover('https://is1-ssl.mzstatic.com/AMCArtistImages/x.png/1200x630cw.png', 300)).toBe('https://is1-ssl.mzstatic.com/AMCArtistImages/x.png/300x300cc.jpg');
  expect(sizedCover(null, 100)).toBeNull();
});

it('clean and explicit releases of the same album appear once, as the explicit one', () => {
  const list = uniqueAlbums([album('clean', { title: 'X', artist: 'Y' }), album('other'), album('explicit', { title: 'X', artist: 'Y', explicit: true })]);
  expect(list.map((a) => a.id)).toEqual(['explicit', 'other']);
});

it('keeps distinct albums and artists written in non-Latin scripts', () => {
  const albums = [
    album('a', { title: '春', artist: '青空' }),
    album('b', { title: '夏', artist: '青空' }),
    album('c', { title: '春', artist: '月光' }),
  ];
  expect(uniqueAlbums(albums)).toEqual(albums);
});

it('genres show only when enough charting music fills them', () => {
  const pool = [
    ...Array.from({ length: 6 }, (_, i) => album(`h${i}`, { genres: ['Hip-Hop/Rap'] })),
    ...Array.from({ length: 2 }, (_, i) => album(`j${i}`, { genres: ['Jazz'] })),
    album('c', { genres: ['Contemporary Country'] }),
  ];
  expect(genresIn(pool).map((g) => g.key)).toEqual(['hiphop']);
  expect(inGenre(pool[8], 'country')).toBe(true);
});

it('new releases are charting albums and EPs from the last six weeks', () => {
  const today = new Date('2026-11-25T12:00:00Z');
  const recent = recentFrom([album('new', { released: '2026-11-20' }), album('old', { released: '2026-09-01' }), album('single', { released: '2026-11-21', type: 'Single' }), album('va', { released: '2026-11-22', artist: 'Various Artists' })], today);
  expect(recent.map((a) => a.id)).toEqual(['new']);
});

it('chart artists are named once, by their first credited artist', () => {
  const a = (artist: string, artistId: string | null = artist) => album(artist, { artist, artistId });
  expect(artistsFrom([a('Ella Langley'), a('Drake & 21 Savage', 'drake'), a('Various Artists'), a('ella langley'), a('No Id', null)]).map((x) => x.name)).toEqual(['Ella Langley', 'Drake']);
  expect(chartCountry('en-GB')).toBe('gb');
  expect(chartCountry('en')).toBe('us');
});

const LOOKUP = {
  results: [
    { wrapperType: 'collection', collectionId: 1097861387, collectionName: 'OK Computer', artistName: 'Radiohead', artistId: 657515, artworkUrl100: 'https://is1-ssl.mzstatic.com/ok.jpg/100x100bb.jpg', releaseDate: '1997-05-21T07:00:00Z', primaryGenreName: 'Alternative', copyright: '℗ 1997 XL Recordings Ltd', trackCount: 3, collectionExplicitness: 'notExplicit' },
    { wrapperType: 'track', kind: 'song', trackName: 'Paranoid Android', trackNumber: 2, discNumber: 1, trackTimeMillis: 387213, artistName: 'Radiohead' },
    { wrapperType: 'track', kind: 'song', trackName: 'Airbag', trackNumber: 1, discNumber: 1, trackTimeMillis: 287880, artistName: 'Radiohead' },
    { wrapperType: 'track', kind: 'song', trackName: 'Bonus', trackNumber: 1, discNumber: 2, trackTimeMillis: 100000, artistName: 'Radiohead feat. Guest' },
  ],
};

it('an album lookup gives its exact tracklist, in disc and track order', () => {
  const release = releaseFrom(LOOKUP);
  expect(release.id).toBe('itunes:1097861387');
  expect(release.tracks.map((t) => [t.disc, t.position, t.title, t.lengthMs])).toEqual([
    [1, 1, 'Airbag', 287880],
    [1, 2, 'Paranoid Android', 387213],
    [2, 1, 'Bonus', 100000],
  ]);
  expect(release.label).toBe('XL Recordings Ltd');
  expect(release.genres).toEqual(['Alternative']);
  expect(labelFrom('© 2016, 2017 Big Label')).toBe('Big Label');
  expect(albumFrom({ collectionId: 5, collectionName: 'Hit - Single', trackCount: 1 })?.type).toBe('Single');
  expect(() => releaseFrom({ results: [] })).toThrow();
});

it('Download sends this exact tracklist, then shows the progress', async () => {
  useLibraryStore.setState((s) => ({
    settings: { ...s.settings, music_directories: ['C:/Music'], soulseek_username: 'me', soulseek_password: 'pw', soulseek_quality: 'lossless' },
  }));
  vi.mocked(invoke).mockImplementation(async (cmd: string, args?: unknown) => {
    const a = (args ?? {}) as Record<string, unknown>;
    if (cmd === 'music_catalog') return LOOKUP;
    if (cmd === 'slsk_status') return { state: 'offline', username: '', message: '' };
    if (cmd === 'slsk_jobs') return [];
    if (cmd === 'slsk_connect') return { state: 'online', username: 'me', message: '' };
    if (cmd === 'live_artwork') return 'C:/cache/cover.img';
    if (cmd === 'slsk_download_album') {
      const request = a.request as { id: string; releaseId: string; coverUrl: string; album: string; albumArtist: string; tracks: unknown[] };
      return { id: request.id, releaseId: request.releaseId, cover: request.coverUrl, album: request.album, artist: request.albumArtist, state: 'searching', message: '', bytes: 0, total: 0, filesDone: 0, filesTotal: request.tracks.length, source: null, path: null };
    }
    return undefined;
  });
  render(<MusicAlbumDialog album={{ id: '1097861387', title: 'OK Computer', artist: 'Radiohead', artistId: '657515', cover: null, year: 1997, type: 'Album' }} onClose={() => {}} onArtist={() => {}} />);
  expect(await screen.findByText('Paranoid Android')).toBeTruthy();
  // One release, one tracklist: no edition picker.
  expect(screen.queryByLabelText('Album edition')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /^Download$/ }));
  await screen.findByText('Searching Soulseek…');

  const connect = vi.mocked(invoke).mock.calls.find(([cmd]) => cmd === 'slsk_connect')![1] as Record<string, unknown>;
  // Nothing is shared unless asked.
  expect(connect).toMatchObject({ username: 'me', password: 'pw', shared: [] });
  const request = (vi.mocked(invoke).mock.calls.find(([cmd]) => cmd === 'slsk_download_album')![1] as { request: Record<string, unknown> }).request;
  expect(request).toMatchObject({
    releaseId: 'itunes:1097861387',
    album: 'OK Computer',
    albumArtist: 'Radiohead',
    quality: 'lossless',
    destination: 'C:/Music',
    coverPath: 'C:/cache/cover.img',
    genre: 'Alternative',
    date: '1997-05-21',
    tracks: [
      { title: 'Airbag', position: 1, disc: 1, lengthMs: 287880, artist: 'Radiohead' },
      { title: 'Paranoid Android', position: 2, disc: 1, lengthMs: 387213, artist: 'Radiohead' },
      { title: 'Bonus', position: 1, disc: 2, lengthMs: 100000, artist: 'Radiohead feat. Guest' },
    ],
  });
  // Store data never claims to be a MusicBrainz id.
  expect(request).not.toHaveProperty('releaseMbid');

  const id = String(request.id);
  act(() => {
    useMusicDownloads.setState((s) => ({
      jobs: { [id]: { ...s.jobs[id], state: 'downloading', bytes: 50, total: 100, filesDone: 1, source: { user: 'sharer', format: 'flac' } } },
    }));
  });
  expect(screen.getByText('Downloading 1/3')).toBeTruthy();
  expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('50');
  fireEvent.click(screen.getByRole('button', { name: /Cancel/ }));
  expect(vi.mocked(invoke).mock.calls.some(([cmd, a]) => cmd === 'slsk_cancel' && (a as { id: string }).id === id)).toBe(true);
});

it('downloads just one track with its album tags and respects music permissions', async () => {
  useLibraryStore.setState(s => ({
    settings: { ...s.settings, music_directories: ['C:/Music'], soulseek_username: 'me', soulseek_password: 'pw', soulseek_quality: 'mp3' },
  }));
  vi.mocked(invoke).mockImplementation(async (cmd, args) => {
    if (cmd === 'music_catalog') return LOOKUP;
    if (cmd === 'slsk_connect') return { state: 'online', username: 'me', message: '' };
    if (cmd === 'slsk_status') return { state: 'online', username: 'me', message: '' };
    if (cmd === 'slsk_jobs') return [];
    if (cmd === 'slsk_download_song') {
      const { request } = args as { request: { id: string; title: string; artist: string } };
      return { id: request.id, kind: 'song', album: request.title, artist: request.artist, state: 'searching' };
    }
  });
  render(<MusicAlbumDialog album={album('1097861387')} onClose={() => {}} onArtist={() => {}} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Download Bonus' }));
  await screen.findByRole('button', { name: 'Cancel download of Bonus' });
  const request = vi.mocked(invoke).mock.calls.find(([cmd]) => cmd === 'slsk_download_song')![1];
  expect(request).toMatchObject({ request: {
    title: 'Bonus', album: 'OK Computer', albumArtist: 'Radiohead', artists: ['Radiohead', 'Guest'],
    disc: 2, track: 1, lengthMs: 100000, quality: 'mp3', destination: 'C:/Music',
  } });
  expect(vi.mocked(invoke).mock.calls.some(([cmd]) => cmd === 'slsk_download_album')).toBe(false);
  act(() => useLibraryStore.setState(s => ({ activeProfile: { ...s.activeProfile!, role: 'user', download_mask: 1 } })));
  expect(screen.queryByRole('button', { name: 'Download Airbag' })).toBeNull();
});

it('the Downloads panel opens while albums are downloading (it used to re-render forever)', () => {
  useMusicDownloads.setState({
    jobs: {
      j1: { id: 'j1', releaseId: 'itunes:1', cover: null, album: 'OK Computer', artist: 'Radiohead', state: 'downloading', message: '', bytes: 10, total: 100, filesDone: 1, filesTotal: 12, source: { user: 'sharer', format: 'flac' }, path: null },
      j2: { id: 'j2', releaseId: 'itunes:2', cover: null, album: 'Kid A', artist: 'Radiohead', state: 'done', message: '', bytes: 100, total: 100, filesDone: 10, filesTotal: 10, source: null, path: 'C:/Music/Radiohead/Kid A (2000)' },
    },
  });
  render(<MusicDownloadsDialog onClose={() => {}} />);
  expect(screen.getByText('OK Computer')).toBeTruthy();
  expect(screen.getByText('In your library')).toBeTruthy();
  act(() => useMusicDownloads.setState((s) => ({ jobs: { ...s.jobs, j1: { ...s.jobs.j1, bytes: 50 } } })));
  expect(screen.getByText(/50\.0 MB|0\.1 MB|MB of/)).toBeTruthy();
});

it('without an account, the album page points to Settings instead of downloading', async () => {
  vi.mocked(invoke).mockImplementation(async (cmd: string) => (cmd === 'music_catalog' ? LOOKUP : undefined));
  render(<MusicAlbumDialog album={{ id: '1097861387', title: 'OK Computer', artist: 'Radiohead', artistId: null, cover: null, year: 1997, type: 'Album' }} onClose={() => {}} onArtist={() => {}} />);
  expect(await screen.findByRole('button', { name: /Set up downloads/ })).toBeTruthy();
  expect(screen.queryByRole('button', { name: /^Download$/ })).toBeNull();
});

const folder = (user: string, dir: string, ext: string, matched: number, extra: { bitrate?: number; bitDepth?: number; freeSlot?: boolean } = {}) => ({
  user,
  folder: dir,
  format: ext,
  files: ['01 - Airbag', '02 - Paranoid Android', '01 - Bonus'].slice(0, matched).map((name) => ({ path: `${dir}/${name}.${ext}`, size: 30_000_000, bitrate: extra.bitrate ?? null, duration: 200, bitDepth: extra.bitDepth ?? null })),
  size: matched * 30_000_000,
  freeSlot: extra.freeSlot ?? true,
  speed: 1_000_000,
  matched,
});

it('Choose a copy searches Soulseek, says how many songs each folder has, and downloads a complete one as this album', async () => {
  useLibraryStore.setState((s) => ({
    settings: { ...s.settings, music_directories: ['C:/Music'], soulseek_username: 'me', soulseek_password: 'pw', soulseek_quality: 'lossless' },
  }));
  vi.mocked(invoke).mockImplementation(async (cmd: string, args?: unknown) => {
    if (cmd === 'music_catalog') return LOOKUP;
    if (cmd === 'slsk_status') return { state: 'online', username: 'me', message: '' };
    if (cmd === 'slsk_jobs') return [];
    if (cmd === 'slsk_connect') return { state: 'online', username: 'me', message: '' };
    if (cmd === 'live_artwork') return 'C:/cache/cover.img';
    if (cmd === 'slsk_download_album') {
      const request = (args as { request: { id: string; releaseId: string; album: string; albumArtist: string; tracks: unknown[] } }).request;
      return { id: request.id, releaseId: request.releaseId, cover: null, album: request.album, artist: request.albumArtist, state: 'queued', message: '', bytes: 0, total: 0, filesDone: 0, filesTotal: request.tracks.length, source: null, path: null };
    }
    return undefined;
  });
  render(<MusicAlbumDialog album={{ id: '1097861387', title: 'OK Computer', artist: 'Radiohead', artistId: '657515', cover: null, year: 1997, type: 'Album' }} onClose={() => {}} onArtist={() => {}} />);
  fireEvent.click(await screen.findByRole('button', { name: /Choose a copy/ }));
  await screen.findByRole('dialog', { name: 'Search Soulseek' });
  await vi.waitFor(() => expect(vi.mocked(invoke).mock.calls.some(([cmd]) => cmd === 'slsk_search')).toBe(true));
  const search = vi.mocked(invoke).mock.calls.find(([cmd]) => cmd === 'slsk_search')![1] as { id: string; query: string; tracks: unknown[] };
  // The album's own words, and its tracklist so each folder can be checked against it.
  expect(search.query).toBe('Radiohead OK Computer');
  expect(search.tracks).toHaveLength(3);
  expect(screen.getByRole('textbox', { name: 'Search Soulseek' })).toHaveProperty('value', 'Radiohead OK Computer');

  act(() =>
    emit('slsk-search', {
      id: search.id,
      folders: [folder('flacfan', 'Music/Radiohead - OK Computer', 'flac', 3, { bitDepth: 24 }), folder('mp3guy', 'mp3/OK Computer', 'mp3', 2, { bitrate: 320, freeSlot: false })],
      people: 2,
      done: true,
      blocked: null,
    }),
  );
  expect(screen.getByText('2 folders from 2 people')).toBeTruthy();
  expect(screen.getByText('3 of 3 songs')).toBeTruthy();
  expect(screen.getByText('2 of 3 songs')).toBeTruthy();
  expect(screen.getByText('FLAC 24-bit')).toBeTruthy();
  expect(screen.getByText('MP3 320')).toBeTruthy();
  // An incomplete folder can only be downloaded as it is.
  expect(screen.getAllByRole('button', { name: /Download album/ })).toHaveLength(1);
  expect(screen.getByRole('button', { name: /Download as is/ })).toBeTruthy();
  // The format filter hides the others.
  fireEvent.click(screen.getByRole('button', { name: 'MP3' }));
  expect(screen.queryByText('FLAC 24-bit')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'All formats' }));

  fireEvent.click(screen.getByRole('button', { name: /Download album/ }));
  await vi.waitFor(() => expect(vi.mocked(invoke).mock.calls.some(([cmd]) => cmd === 'slsk_download_album')).toBe(true));
  const request = (vi.mocked(invoke).mock.calls.find(([cmd]) => cmd === 'slsk_download_album')![1] as { request: Record<string, unknown> }).request;
  expect(request).toMatchObject({
    album: 'OK Computer',
    // A copy picked by hand is taken in whatever format it's in.
    quality: 'any',
    copy: { user: 'flacfan', folder: 'Music/Radiohead - OK Computer' },
  });
  expect((request.copy as { files: unknown[] }).files).toHaveLength(3);
  await vi.waitFor(() => expect(screen.queryByRole('dialog', { name: 'Search Soulseek' })).toBeNull());
});

it('searches for an album by its artist and plain title', () => {
  const release = (title: string, artist: string) => ({ title, artist }) as CatalogRelease;
  expect(albumQuery(release('Starboy', 'The Weeknd'))).toBe('The Weeknd Starboy');
  expect(albumQuery(release('Grand Theft Auto VI: The Album', 'Various Artists'))).toBe('Grand Theft Auto VI The Album');
  expect(albumQuery(release('SOS (Deluxe) - EP', 'SZA'))).toBe('SZA SOS');
  expect(albumQuery(release('Midnights (3am Edition)', 'Taylor Swift'))).toBe('Taylor Swift Midnights');
});

it('an empty search naming the artist can be tried again without the name', async () => {
  const { withoutArtist } = await import('../src/components/browse/music/SoulseekSearchDialog');
  expect(withoutArtist('The Weeknd Beauty Behind the Madness', ['The Weeknd'])).toBe('Beauty Behind the Madness');
  expect(withoutArtist('Frank Ocean Nights', ['Frank Ocean'])).toBe('Nights');
  expect(withoutArtist('Lady Gaga Poker Face', ['Lady Gaga', 'Colby O’Donis'])).toBe('Poker Face');
  // Nothing to drop, or too little left to search.
  expect(withoutArtist('Beauty Behind the Madness', ['The Weeknd'])).toBeNull();
  expect(withoutArtist('SZA SOS', ['SZA'])).toBeNull();
});

it('queues just the chart song by track id without opening its album', async () => {
  const onAlbum = vi.fn();
  useLibraryStore.setState(s => ({ settings: { ...s.settings, music_directories: ['C:/Music'], soulseek_username: 'me', soulseek_password: 'pw' } }));
  vi.mocked(invoke).mockImplementation(async cmd => {
    if (cmd === 'music_catalog') return { results: LOOKUP.results.map(r => ({ ...r, trackId: r.trackName === 'Airbag' ? 123 : 456 })) };
    if (cmd === 'slsk_connect' || cmd === 'slsk_status') return { state: 'online', username: 'me', message: '' };
    if (cmd === 'slsk_jobs') return [];
    if (cmd === 'slsk_download_song') return { id: 'job', kind: 'song', album: 'Airbag', artist: 'Radiohead', state: 'searching' };
  });
  render(<SongRow activeMusic={new Set()} song={{ id: '123', rank: 1, title: 'Airbag', artist: 'Radiohead', cover: null, albumId: '1097861387' }} onAlbum={onAlbum} />);
  const btn = screen.getByRole('button', { name: 'Download Airbag' });
  await act(async () => fireEvent.click(btn));
  expect(onAlbum).not.toHaveBeenCalled();
  expect(vi.mocked(invoke).mock.calls.find(([cmd]) => cmd === 'slsk_download_song')?.[1]).toMatchObject({ request: { title: 'Airbag', track: 1, disc: 1 } });
  act(() => useLibraryStore.setState(s => ({ activeProfile: { ...s.activeProfile!, role: 'user', download_mask: 1 } })));
  expect(screen.queryByRole('button', { name: 'Download Airbag' })).toBeNull();
});

it('restores the focused song after using the album’s artist link and pressing Back', async () => {
  const { artist, browse } = pairedMusicSearch();
  const pop = () => consumeBack();
  window.addEventListener('popstate', pop);
  document.documentElement.classList.add('tv-focus');
  vi.stubGlobal('scrollTo', vi.fn());
  try {
    render(browse('Sunrise'));
    const song = await screen.findByRole('button', { name: /Sunrise/ });
    song.focus();
    fireEvent.click(song);
    fireEvent.click(await screen.findByRole('button', { name: artist.name }));
    await screen.findByRole('heading', { name: artist.name });
    await waitFor(() => expect(history.state?.tf).toBe('overlay'));
    history.back();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: /Sunrise/ })));
    expect(screen.queryByRole('dialog')).toBeNull();
  } finally {
    window.removeEventListener('popstate', pop);
    document.documentElement.classList.remove('tv-focus');
  }
});

it.each(['desktop', 'paired'])('uses profile-scoped music search and release details in the %s UI', async host => {
  const id = host === 'desktop' ? '6011' : '6012';
  const record = album(id);
  const queries: Record<string, unknown>[] = [];
  const answer = (request: Record<string, unknown>) => {
    queries.push(request);
    if (request.view === 'search') return { albums: [record], songs: [], artists: [] };
    if (request.view === 'album') return { ...releaseFrom(LOOKUP), id: 'itunes:' + id, title: record.title };
    throw new Error('Unexpected catalog view');
  };
  vi.stubGlobal('__TAURI_INTERNALS__', {});
  vi.mocked(invoke).mockImplementation(async (cmd, args) => {
    if (cmd === 'slsk_status') return { state: 'offline' };
    if (cmd === 'slsk_jobs') return [];
    if (cmd === 'library_request' && args && 'path' in args && args.path === '/music/catalog')
      return answer(args.input as Record<string, unknown>);
    return null;
  });
  const query = 'music ' + host;
  if (host === 'desktop') {
    render(<MusicBrowse searchQuery={query} />);
  } else {
    vi.stubGlobal('fetch', async (path: string) => {
      const url = new URL(path, 'http://host');
      if (url.pathname === '/api/music/downloads') return Response.json({ jobs: [], country: 'us', enabled: false });
      if (url.pathname === '/api/music/catalog') return Response.json(answer(Object.fromEntries(url.searchParams)));
      throw new Error('Unexpected path ' + path);
    });
    render(<RemoteMusicBrowse who={{ id: 12, key: 'grant', profile: { id: 12 } as RemoteProfile }}
      query={query} toLibrary={vi.fn()} />);
  }
  fireEvent.click(await screen.findByText(record.title));
  expect(await screen.findByText('Airbag')).toBeTruthy();
  const viewer = host === 'desktop' ? { profile: 1 } : { profile: '12', key: 'grant' };
  expect(queries).toMatchObject([{ ...viewer, view: 'search', q: query }, { ...viewer, view: 'album', id }]);
  expect(vi.mocked(invoke).mock.calls.some(([cmd]) => cmd === 'music_catalog')).toBe(false);
});

function pairedMusicSearch() {
  const artist = { id: '7019', name: 'Clouds', genre: 'Pop' };
  const record = album('7018', { title: 'Blue skies', artist: artist.name, artistId: artist.id });
  const song = { id: '7020', title: 'Sunrise', artist: artist.name, album: record, lengthMs: 120000 };
  vi.stubGlobal('fetch', async (path: string) => {
    const { pathname, searchParams } = new URL(path, 'http://host');
    if (pathname === '/api/music/downloads') return Response.json({ jobs: [], country: 'us', enabled: false });
    if (pathname !== '/api/music/catalog') throw new Error('Unexpected path ' + path);
    switch (searchParams.get('view')) {
      case 'album': return Response.json({ ...releaseFrom(LOOKUP), ...record, id: 'itunes:' + record.id });
      case 'artist': return Response.json({ artist, albums: [], popular: [], eps: [], singles: [] });
      case 'photo': return Response.json(null);
      case 'search': return Response.json(searchParams.get('q') === artist.name
        ? { artists: [artist], albums: [], songs: [] } : { artists: [], albums: [record], songs: [song] });
      default: throw new Error('Unexpected music request');
    }
  });
  const who = { id: 13, key: 'grant', profile: { id: 13 } as RemoteProfile };
  const browse = (query: string) => <RemoteMusicBrowse who={who} query={query} toLibrary={vi.fn()} />;
  return { artist, record, browse };
}

it('returns to music results when the viewer edits a search from an artist page', async () => {
  const { artist, record, browse } = pairedMusicSearch();
  const { rerender } = render(browse(artist.name));
  fireEvent.click(await screen.findByRole('button', { name: artist.name }));
  expect(await screen.findByRole('heading', { name: artist.name })).toBeTruthy();
  rerender(browse('Blue'));
  expect(await screen.findByText(record.title)).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Back to music' })).toBeNull();
});

it('keeps browser desktop preview on the preview catalog when no native host is present', async () => {
  vi.stubGlobal('__TAURI_INTERNALS__', {});
  vi.stubGlobal('__TF_DESKTOP_MOCK__', true);
  vi.mocked(invoke).mockImplementation(async cmd => cmd === 'music_catalog' ? LOOKUP : null);
  render(<MusicBrowse searchQuery="preview search" />);
  expect(await screen.findByText('OK Computer')).toBeTruthy();
  expect(vi.mocked(invoke).mock.calls.some(([cmd]) => cmd === 'library_request')).toBe(false);
});
