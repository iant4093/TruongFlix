import { createContext } from 'react';
import { albumDetail, albumsByName, artistDetail, artistPhoto, chartPool, moreMusic, searchMusic, topAlbums, topSongs, chartCountry } from '../../../services/musicCatalog';

const desktop = { albumDetail, albumsByName, artistDetail, artistPhoto, chartPool, moreMusic, searchMusic, topAlbums, topSongs, chartCountry };
export type CatalogClient = typeof desktop & { cachedCover?: (url: string) => Promise<string> };
export const MusicCatalogClient = createContext<CatalogClient>({
  ...desktop, cachedCover: url => import('../../../services/live').then(({ liveArtwork }) => liveArtwork(url)),
});
