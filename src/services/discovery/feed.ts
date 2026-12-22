import { createFeed } from './createFeed';
import { readDiscoveryCache, writeDiscoveryCache, enrichDiscoveryHistory } from '../db';
import { getCatalogDetail } from '../tmdb';
import { preview } from './category';

export const discover = createFeed({
  readDiscoveryCache: key => readDiscoveryCache(key),
  writeDiscoveryCache: (key, items) => writeDiscoveryCache(key, items),
  enrichDiscoveryHistory: (id, item) => enrichDiscoveryHistory(id, item),
  getCatalogDetail: item => getCatalogDetail(item),
  preview,
});
