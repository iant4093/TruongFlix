import { useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { useProfileChoices } from '../src/lib/profileStore';
import CatalogPage, { useCatalogAlbums } from '../src/components/browse/music/CatalogPage';
import { AlbumView } from '../src/components/browse/music/AlbumView';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MusicCatalogClient, type CatalogClient } from '../src/components/browse/music/CatalogClient';
import { MusicStream } from '../src/components/browse/music/MusicStream';
import { ChartRow, Home, SearchResults } from '../src/components/browse/music/CatalogViews';
import { albumKey, type CatalogAlbum, type MusicBatch } from '../src/services/musicCatalog';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const album = (id: string, artist = 'Band ' + id, title = 'Record ' + id): CatalogAlbum => ({
  id, artist, title, artistId: id, genres: ['Rock'], type: 'Album', cover: null, year: 2020,
});
const batch = (...albums: CatalogAlbum[]): MusicBatch => ({ albums, songs: [] });
const tiles = (list: CatalogAlbum[]) => list.map(a => <span key={a.id}>{a.title}</span>);
const pool = [album('1'), album('2')];
const props = {
  blocked: new Set(['hidden']), owned: new Set([albumKey('Record 4', 'Band 4')]),
  publicPool: pool, shown: pool, tiles, bubbles: () => [], songs: () => [],
  examples: [{ artist: 'Private artist', year: 2022, genre: 'Rock', weight: 2 }],
};

function mockScroll() {
  let next: IntersectionObserverCallback | undefined;
  vi.stubGlobal('IntersectionObserver', class {
    constructor(readonly callback: IntersectionObserverCallback) {}
    observe(node: Element) { if (node.textContent === 'Show more') next = this.callback; }
    disconnect() { if (next === this.callback) next = undefined; }
  });
  return () => act(() => {
    const cb = next!;
    cb([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver);
    cb([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver);
  });
}

it('scrolls through cached tiles before fetching, appends once and keeps personal data out of requests', async () => {
  const scroll = mockScroll();
  const moreMusic = vi.fn(async () => batch(album('1'), album('12', 'Band 2', 'Record 2 (Clean)'),
    album('3', 'Hidden'), album('4'), album('5', 'Artist', 'Karaoke Night'), album('6')));
  const items = tiles(Array.from({ length: 60 }, (_, i) => album(String(100 + i))));
  render(<MusicCatalogClient.Provider value={{ moreMusic, chartCountry: () => 'us' } as CatalogClient}>
    <MusicStream page="discover" initial={items} {...props} />
  </MusicCatalogClient.Provider>);
  expect(screen.queryByText('Record 159')).toBeNull();
  scroll();
  expect(screen.getByText('Record 159')).toBeTruthy();
  expect(moreMusic).not.toHaveBeenCalled();
  scroll();
  await screen.findByText('Record 6');
  expect(moreMusic.mock.calls).toEqual([['artists:1,2']]);
  expect(screen.getAllByText(/^Record /)).toHaveLength(61);
  expect(screen.getByText('Record 159').nextElementSibling).toBe(screen.getByText('Record 6'));
  expect(screen.queryByText('Karaoke Night')).toBeNull();
});

it('retries the same page without losing earlier music and stops automatic requests after sparse batches', async () => {
  const moreMusic = vi.fn().mockResolvedValueOnce(batch(album('9'))).mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValue(batch({ ...album('10'), genres: ['Pop'] }));
  const view = render(<MusicCatalogClient.Provider value={{ moreMusic, chartCountry: () => 'gb' } as CatalogClient}>
    <MusicStream page="rock" {...props} />
  </MusicCatalogClient.Provider>);
  fireEvent.click(screen.getByText('Show more'));
  await screen.findByText('Record 9');
  fireEvent.click(screen.getByText('Show more'));
  await screen.findByRole('alert');
  expect(screen.getByText('Record 9')).toBeTruthy();
  fireEvent.click(screen.getByText('Retry'));
  await screen.findByText('Show more');
  expect(moreMusic.mock.calls.slice(1)).toEqual([['albums:de'], ['albums:de']]);
  expect(screen.queryByText('Record 10')).toBeNull();
  const observe = vi.fn();
  vi.stubGlobal('IntersectionObserver', class { observe = observe; disconnect() {} });
  for (let i = 0; i < 2; i++) {
    fireEvent.click(screen.getByText('Show more'));
    await screen.findByText('Show more');
  }
  expect(observe).toHaveBeenCalledTimes(1);
  expect(screen.getByText(/No new music/)).toBeTruthy();
  fireEvent.click(screen.getByText('Show more'));
  await screen.findByText('Show more');
  expect(observe).toHaveBeenCalledTimes(2);
  expect(view.getByText('Record 9')).toBeTruthy();
});

it('does not append a late delivery to another collection', async () => {
  let finish!: (answer: MusicBatch) => void;
  const moreMusic = vi.fn(() => new Promise<MusicBatch>(resolve => { finish = resolve; }));
  const collection = (page: string) => <MusicCatalogClient.Provider value={{ moreMusic, chartCountry: () => 'ca' } as CatalogClient}>
    <MusicStream key={page} page={page} {...props} />
  </MusicCatalogClient.Provider>;
  const view = render(collection('picks'));
  fireEvent.click(screen.getByText('Show more'));
  await waitFor(() => expect(moreMusic).toHaveBeenCalledTimes(1));
  view.rerender(collection('new'));
  await act(async () => { finish(batch(album('42'))); });
  expect(screen.queryByText('Record 42')).toBeNull();
  expect(screen.getByText('Show more')).toBeTruthy();
});

it('only expands a full search near its end and removes alternate editions from the continuation', async () => {
  const searchMusic = vi.fn(async (_query: string, expanded = false) => ({
    albums: expanded ? [album('12', 'Band 1', 'Record 1 (Clean)'), album('7')] : [album('1')],
    songs: [], artists: [], hasMore: !expanded,
  }));
  render(<MusicCatalogClient.Provider value={{ searchMusic } as CatalogClient}>
    <SearchResults query="sample" onAlbum={vi.fn()} onArtist={vi.fn()} tileState={() => ({ owned: false })} />
  </MusicCatalogClient.Provider>);
  await screen.findByText('Record 1');
  expect(searchMusic).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByText('Show more'));
  await screen.findByText('Record 7');
  expect(searchMusic).toHaveBeenLastCalledWith('sample', true);
  expect(screen.queryByText(/Clean/)).toBeNull();
  expect(screen.getByText('Record 1')).toBeTruthy();
  expect(screen.queryByText('Show more')).toBeNull();
});

it('labels international additions separately and keeps the national chart and song identity intact', async () => {
  const local = { id: '1', title: 'Original', artist: 'A', albumId: '22', rank: 1, cover: null };
  const foreign = { ...local, id: '3', title: 'Fresh', albumId: '55', market: 'gb' };
  const moreMusic = vi.fn(async () => ({ albums: [], songs: [
    { ...local, id: '2', market: 'gb' }, foreign, { ...local, id: '4', artist: 'Hidden' },
  ] }));
  render(<MusicCatalogClient.Provider value={{ moreMusic, chartCountry: () => 'us' } as CatalogClient}>
    <MusicStream page="songs" {...props} hits={[local]} songs={songs => songs.map(s => <span key={s.id}>
      {s.market} {s.title} {s.albumId}
    </span>)} />
  </MusicCatalogClient.Provider>);
  fireEvent.click(screen.getByText('Show more'));
  await screen.findByText('Around the world');
  expect(screen.getByText('gb Fresh 55')).toBeTruthy();
  expect(screen.queryByText(/Original/)).toBeNull();
  expect(moreMusic).toHaveBeenCalledWith('songs:gb');
});

it('keeps chart positions, track links and album state when a top artist is hidden', async () => {
  const rows = [1, 2, 3, 4].map(chartRank => ({ ...album(String(chartRank)), chartRank }));
  const songs = rows.map(a => ({ ...a, title: 'Song ' + a.id, albumId: 'album-' + a.id, rank: a.chartRank }));
  const client = { chartCountry: () => 'us', topSongs: async () => songs, topAlbums: async () => rows } as CatalogClient;
  const onAlbum = vi.fn();
  const chart = (page: string) => <MusicCatalogClient.Provider value={client}>
    <Home page={page} onAlbum={onAlbum} onMore={vi.fn()} onArtist={vi.fn()} activeMusic={new Set()}
      blocked={new Set(['band 2'])} owned={new Set()} tileState={a => ({ owned: a.id === '1' })}
      SongRow={props => <ChartRow {...props} downloading={false} pending={false} />} />
  </MusicCatalogClient.Provider>;
  const view = render(chart('songs'));
  fireEvent.click(await screen.findByText('Song 1'));
  expect(onAlbum).toHaveBeenLastCalledWith(expect.objectContaining({ selectedTrackId: '1', id: 'album-1' }));
  expect(screen.queryByText('Song 2')).toBeNull();
  expect(screen.getByText('Song 3').closest('button')?.textContent).toContain('3Song 3');
  expect(screen.getAllByText('Song 4')).toHaveLength(1);
  view.rerender(chart('albums'));
  fireEvent.click(await screen.findByText('Record 1'));
  expect(onAlbum).toHaveBeenLastCalledWith(rows[0]);
  expect(screen.getByTitle('In your library')).toBeTruthy();
  expect(screen.queryByText('Record 2')).toBeNull();
  expect(screen.getByText('Record 3').closest('button')?.textContent).toContain('3Record 3');
  expect(screen.getAllByText('Record 4')).toHaveLength(1);
});

function SavedReleases({ profile, browser }: { profile: number; browser: boolean }) {
  const [selected, select] = useState<CatalogAlbum>();
  const { owned, activeMusic, saved, toggleAlbum } = useCatalogAlbums(profile, [], () => { throw Error('Save failed'); });
  return <>
    <CatalogPage browser={browser} page="saved" query="" saved={saved} onChart={vi.fn()} SongRow={() => null}
      onAlbum={select} onArtist={vi.fn()} onMore={vi.fn()} owned={owned} activeMusic={activeMusic}
      blocked={new Set()} tileState={() => ({ owned: false })} />
    {selected && <AlbumView album={selected} onClose={() => select(undefined)} onArtist={vi.fn()}
      saved={saved.some(a => a.id === selected.id)} onSave={toggleAlbum} actions={() => null} tracks={() => null} />}
  </>;
}

it.each([false, true])('preserves legacy saved albums and only edits the current viewer’s list (browser %s)', async browser => {
  const key = (id: number) => 'music:saved-albums:' + id;
  const edit = vi.fn();
  const client = { albumDetail: async (id: string) => ({ ...album(id), tracks: [] }) } as CatalogClient;
  const page = (profile: number) => <MusicCatalogClient.Provider value={client}>
    <SavedReleases profile={profile} browser={browser} />
  </MusicCatalogClient.Provider>;
  localStorage.setItem(key(31), JSON.stringify([null, {}, album('811')]));
  localStorage.setItem(key(32), JSON.stringify([album('812')]));
  try {
    const view = render(page(31));
    expect(screen.getByText('Record 811')).toBeTruthy();
    act(() => useProfileChoices.setState({ owner: 31, choices: { albums: [album('813')] }, edit }));
    expect(screen.getByText('Record 813')).toBeTruthy();
    expect(screen.queryByText('Record 811')).toBeNull();
    view.rerender(page(32));
    expect(screen.queryByText('Record 813')).toBeNull();
    fireEvent.click(screen.getByText('Record 812'));
    const toggle = await screen.findByRole('button', { name: 'Saved' });
    fireEvent.click(toggle);
    expect(edit).not.toHaveBeenCalled();
    expect(JSON.parse(localStorage.getItem(key(32))!)).toEqual([album('812')]);
    act(() => useProfileChoices.setState({ owner: 32, choices: {} }));
    fireEvent.click(toggle);
    expect(edit).toHaveBeenCalledExactlyOnceWith({ albums: [] });
    expect(localStorage.getItem(key(32))).toBe('[]');
    expect(screen.getByRole('button', { name: 'Save album' })).toBeTruthy();
    expect(localStorage.getItem(key(31))).toContain('Record 811');
  } finally {
    cleanup();
    useProfileChoices.setState({ owner: undefined, choices: {}, edit: undefined });
    localStorage.removeItem(key(31));
    localStorage.removeItem(key(32));
  }
});
