import { useCallback, useMemo, useSyncExternalStore } from 'react';
import type { MediaItem } from '../types/media';
import { currentGuide, mergeNextEpisode, subscribeGuide } from '../services/airdates';

// A season lookup can correct the show badge after the library has loaded.
// Listening here avoids a request for every card in a shelf.
export function useNextAiring(item: MediaItem) {
  const id = item.kind === 'tv' && item.nextEpisode ? item.tmdbId : null;
  const subscribe = useCallback((notify: () => void) => id ? subscribeGuide(id, notify) : () => {}, [id]);
  const guide = useSyncExternalStore(subscribe, () => id ? currentGuide(id) : null);
  return useMemo(() => mergeNextEpisode(item.nextEpisode, guide), [item.nextEpisode, guide]);
}
