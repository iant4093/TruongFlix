import { useEffect, useState } from 'react';
import RatingMenu from '../common/RatingMenu';
import { titleFeedback, setRecommendationFeedback } from '../../services/db';
import { keyOf } from '../../services/discovery/rank';
import { useLibraryStore } from '../../store/useLibraryStore';
import { invalidateDiscovery } from '../../hooks/useDiscovery';
import type { Feedback } from '../../types/recommendations';
import type { SearchResult } from '../../services/tmdb';

const writes = new Map<string, Promise<unknown>>();
export default function TasteButtons({ item, compact = false }: { item: SearchResult; compact?: boolean }) {
  const profile = useLibraryStore(s => s.activeProfile);
  if (!item.id || profile?.maturity !== 'all') return null;
  return <Rating key={profile.id + ':' + keyOf(item)} profileId={profile.id} item={item} compact={compact} />;
}

function Rating({ profileId, item, compact }: { profileId: number; item: SearchResult; compact: boolean }) {
  const [value, setValue] = useState<Feedback | null>();
  const [busy, setBusy] = useState(false);
  const { kind, id } = item;
  const key = profileId + ':' + keyOf(item);
  useEffect(() => {
    let alive = true;
    void Promise.resolve(writes.get(key)).catch(() => {}).then(() => titleFeedback(profileId, kind, id)).then(rating => {
      if (alive) setValue(rating ?? null);
    }).catch(() => { if (alive) setValue(null); });
    return () => { alive = false; };
  }, [profileId, kind, id, key]);
  async function rate(choice: Feedback) {
    const profile = useLibraryStore.getState().activeProfile;
    if (busy || !profile || profileId !== profile.id || writes.has(key)) return;
    setBusy(true);
    const next = value === choice ? null : choice;
    try {
      const write = setRecommendationFeedback(profileId, item, next);
      writes.set(key, write);
      await write;
      setValue(next);
      invalidateDiscovery(profile);
    } catch { useLibraryStore.getState().toast('Could not save your rating. Try again.', 'error'); }
    finally { writes.delete(key); setBusy(false); }
  }
  return <RatingMenu value={value} busy={busy} rate={rate} compact={compact} />;
}
