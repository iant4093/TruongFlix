import { createTmdb } from '../lib/tmdb';
import { rememberLogo } from './catalogArtwork';
import { getDb, saveSeasonCache } from './db';

export * from '../lib/tmdb';

export const {
  setApiKey,
  validateApiKey,
  findMovie,
  getMovieDetails,
  getTrailerCandidates,
  getMovieExtras,
  getSeriesExtras,
  getCollection,
  searchPeople,
  getPerson,
  getWikidataId,
  getImdbId,
  findSeries,
  getSeriesDetails,
  getSeasonEpisodes,
  searchTitles,
  getCatalog,
  getRecommendations,
  getPersonTitles,
  getCatalogLogo,
  getCatalogDetail,
  getCatalogSeason,
  artworkOptions,
} = createTmdb({
  saveSeasonCache: (...args) => saveSeasonCache(...args),
  rememberLogo: (key, logo) => rememberLogo(key, logo),
  async studios(key, studios) {
    await (await getDb()).execute('INSERT OR REPLACE INTO library_studios (item, studios) VALUES ($1,$2)', [
      key, JSON.stringify(studios),
    ]);
  },
});
