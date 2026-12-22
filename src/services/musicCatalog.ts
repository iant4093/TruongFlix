import { invoke } from '@tauri-apps/api/core';
import { createMusicCatalog } from '../lib/musicCatalog';

export * from '../lib/musicCatalog';

export const {
  catalog,
  sizedCover,
  chartCountry,
  splitArtists,
  albumKey,
  uniqueAlbums,
  idFromLink,
  feedAlbums,
  feedSongAlbums,
  topAlbums,
  topSongs,
  validMusicSource,
  moreMusic,
  musicSources,
  chartPool,
  GENRES,
  inGenre,
  genresIn,
  recentFrom,
  artistsFrom,
  albumFrom,
  searchMusic,
  labelFrom,
  releaseFrom,
  albumDetail,
  artistDetail,
  artistPhoto,
  albumsByName,
} = createMusicCatalog(
  (url, background) => invoke('music_catalog', { url, background }),
  (id, country) => invoke('music_artist_photo', { id, country }),
);
