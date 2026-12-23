import { createContext } from 'react';
import type { mediaClient } from '../../../lib/mediaClient';
import { albumDetail, albumsByName, artistDetail, artistPhoto, chartPool, moreMusic, searchMusic, topAlbums, topSongs, chartCountry } from '../../../services/musicCatalog';

const desktop = { albumDetail, albumsByName, artistDetail, artistPhoto, chartPool, moreMusic, searchMusic, topAlbums, topSongs, chartCountry };
export type CatalogClient = typeof desktop & { cachedCover?: (url: string) => Promise<string> };
/** A local Tauri request and a paired HTTP request use the same catalog views. */
export function hostMusicCatalog(media: Pick<ReturnType<typeof mediaClient>, 'get'>, country: string): CatalogClient {
  const read = <T,>(view: string, id?: string, q?: string) => media.get<T>('/music/catalog', { view, id, q });
  return {
    chartCountry: () => country, topSongs: () => read('songs'), topAlbums: () => read('albums'),
    chartPool: () => read('pool'), moreMusic: source => read('more', undefined, source),
    searchMusic: (q, expanded) => read(expanded ? 'search-more' : 'search', undefined, q),
    artistDetail: artist => read('artist', artist.id, artist.name), artistPhoto: id => read('photo', id),
    albumDetail: id => read('album', id), albumsByName: q => read('artist-albums', undefined, q),
  };
}

// Plain-browser desktop preview and standalone widgets use the app's IPC mock.
export const MusicCatalogClient = createContext<CatalogClient>({
  ...desktop, cachedCover: url => import('../../../services/live').then(({ liveArtwork }) => liveArtwork(url)),
});
