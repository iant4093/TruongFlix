import { useEffect, useState } from 'react';
import { EyeOff, Heart, ThumbsDown, ThumbsUp } from 'lucide-react';
import { titleFeedback, setRecommendationFeedback } from '../../services/db';
import { keyOf } from '../../services/discovery/rank';
import { useLibraryStore } from '../../store/useLibraryStore';
import { tasteChanged } from '../../hooks/useDiscovery';
import type { Feedback } from '../../types/recommendations';
import type { SearchResult } from '../../services/tmdb';

const choices = [
  ['love', Heart, 'Love'], ['like', ThumbsUp, 'Like'], ['dislike', ThumbsDown, 'Dislike'], ['hide', EyeOff, 'Not interested'],
] as const;

export default function TasteButtons({ item }: { item: SearchResult }) {
  const profile = useLibraryStore(s => s.activeProfile);
  if (!item.id || profile?.maturity !== 'all') return null;
  return <Rating key={profile.id + ':' + keyOf(item)} profileId={profile.id} item={item} />;
}

function Rating({ profileId, item }: { profileId: number; item: SearchResult }) {
  const [value, setValue] = useState<Feedback | null>();
  const [busy, setBusy] = useState(false);
  const { kind, id } = item;
  useEffect(() => {
    let alive = true;
    void Promise.resolve(titleFeedback(profileId, kind, id)).then(rating => {
      if (alive) setValue(rating ?? null);
    }).catch(() => { if (alive) setValue(null); });
    return () => { alive = false; };
  }, [profileId, kind, id]);
  async function rate(choice: Feedback) {
    if (busy || profileId !== useLibraryStore.getState().activeProfile?.id) return;
    setBusy(true);
    const next = value === choice ? null : choice;
    try {
      await setRecommendationFeedback(profileId, item, next);
      setValue(next);
      window.dispatchEvent(new Event(tasteChanged));
    } catch { useLibraryStore.getState().toast('Could not save your rating. Try again.', 'error'); }
    finally { setBusy(false); }
  }
  return <div role="group" aria-label="Personalize recommendations" className="flex flex-wrap items-center gap-2">
    {choices.map(([choice, Icon, label]) => (
      <button type="button" key={choice} aria-label={label} aria-pressed={choice === value} title={choice === value ? 'Remove rating' : label}
        disabled={busy || value === undefined} onClick={() => void rate(choice)}
        className="inline-flex h-9 items-center gap-1.5 rounded-full border border-white/25 px-3 text-xs font-semibold text-white/80 transition-colors hover:border-white aria-pressed:border-white aria-pressed:bg-white aria-pressed:text-black">
        <Icon aria-hidden className="h-4 w-4" fill={choice === value && choice !== 'hide' ? 'currentColor' : 'none'} />{label}
      </button>
    ))}
  </div>;
}
