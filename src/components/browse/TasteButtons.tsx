import { useEffect, useState } from 'react';
import { Check, ChevronDown, EyeOff, Heart, ThumbsDown, ThumbsUp } from 'lucide-react';
import TitleMenu, { titleMenuItem } from '../common/TitleMenu';
import { titleFeedback, setRecommendationFeedback } from '../../services/db';
import { keyOf } from '../../services/discovery/rank';
import { useLibraryStore } from '../../store/useLibraryStore';
import { invalidateDiscovery } from '../../hooks/useDiscovery';
import type { Feedback } from '../../types/recommendations';
import type { SearchResult } from '../../services/tmdb';

const writes = new Map<string, Promise<unknown>>();
const choices = [
  ['love', Heart, 'Love'], ['like', ThumbsUp, 'Like'], ['dislike', ThumbsDown, 'Dislike'], ['hide', EyeOff, 'Not interested'],
] as const;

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
  const Current = choices.find(([choice]) => choice === value)?.[1] ?? ThumbsUp;
  const label = value ? { love: 'Loved', like: 'Liked', dislike: 'Disliked', hide: 'Not interested' }[value] : 'Rate';
  return <TitleMenu label={value ? `Change rating (${label})` : 'Rate this title'} disabled={busy || value === undefined}
    className={compact ? `nf-circle-btn h-11 w-11 ${value ? '!border-white !bg-white !text-black' : ''}`
      : 'inline-flex h-8 items-center gap-1.5 rounded-full bg-white/10 px-3 text-xs font-semibold text-white hover:bg-white/20'}
    trigger={<><Current aria-hidden className={compact ? 'h-5 w-5' : 'h-4 w-4'} fill={value && value !== 'hide' ? 'currentColor' : 'none'} />
      {!compact && <>{label}<ChevronDown className="h-3.5 w-3.5" aria-hidden /></>}</>}>
    {choices.map(([choice, Icon, name]) => (
      <button type="button" key={choice} role="menuitemcheckbox" aria-checked={choice === value}
        disabled={busy || value === undefined} onClick={() => void rate(choice)} className={titleMenuItem}>
        <Icon aria-hidden className="h-4 w-4" fill={choice === value && choice !== 'hide' ? 'currentColor' : 'none'} />
        {name}
        {choice === value && <Check aria-hidden className="ml-auto h-4 w-4" />}
      </button>
    ))}
    {value && <button type="button" role="menuitem" disabled={busy} onClick={() => void rate(value)}
      className={`${titleMenuItem} border-t border-white/10 text-nf-secondary`}>Remove rating</button>}
  </TitleMenu>;
}
