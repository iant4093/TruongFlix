import type { Profile, MediaItem } from '../../types/media';
import { recommendationHistory, recommendationFeedback, listSavedBrowseTitles } from '../db';
import { cachedLogo } from '../catalogArtwork';
import { localDateKey } from '../airdates';
import { discover } from './feed';
import { rank, type Pool } from './rank';
import { trainingFor } from './profile';
import { ApiError } from '../remotecontrol';

// Rank only against the paired viewer's library and history. The host's active
// profile can be different. Only public card fields leave the server.
export async function serverDiscovery(profile: Profile, kind: 'movie' | 'tv', authorize: () => Profile,
  load: () => Promise<{ items: MediaItem[] }>) {
  const [history, feedback, saved, library] = await Promise.all([
    recommendationHistory(profile.id), recommendationFeedback(profile.id), listSavedBrowseTitles(profile.id), load(),
  ]);
  const { training, owned, suppressed } = trainingFor(kind, history, feedback, saved, library.items);
  let active = true;
  const valid = () => {
    if (!active) return false;
    try {
      const live = authorize();
      return live.id === profile.id && live.maturity === 'all';
    } catch { return false; }
  };
  let pools: Pool[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // A cold provider can take a long time. Prefer the best available snapshot
    // and let the client use its basic shelves when no pool is ready.
    await Promise.race([
      discover(profile.id, kind, training, valid, snapshot => { pools = snapshot; }),
      new Promise<void>(resolve => { timer = setTimeout(resolve, 5500); }),
    ]);
    if (!valid()) throw new ApiError(403, 'Access changed');
  } finally {
    active = false;
    clearTimeout(timer);
  }
  const rows = rank({ kind, seeds: training, owned, suppressed, pools, name: profile.name, today: localDateKey() });
  return rows.map(({ key, title, reasons, items }) => ({
    key, title, reasons,
    items: items.slice(0, 32).map(({ id, title, poster, backdrop, genres, overview, voteAverage, year, releaseDate }) => ({
      id, kind, title, poster, backdrop, genres, overview, voteAverage, year, releaseDate,
      logo: cachedLogo(kind + ':' + id)?.logo ?? null,
    })),
  }));
}
