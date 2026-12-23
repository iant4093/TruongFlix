import { Check, ChevronDown, EyeOff, Heart, ThumbsDown, ThumbsUp } from 'lucide-react';
import TitleMenu, { titleMenuItem } from '../common/TitleMenu';
import type { Feedback } from '../../types/recommendations';

export const ratingLabels: Record<Feedback, string> = { love: 'Loved', like: 'Liked', dislike: 'Disliked', hide: 'Not interested' };

const choices = [
  ['love', Heart, 'Love'], ['like', ThumbsUp, 'Like'], ['dislike', ThumbsDown, 'Dislike'], ['hide', EyeOff, 'Not interested'],
] as const;

export default function RatingMenu({ value, busy, rate, compact = false }: {
  value?: Feedback | null; busy: boolean; rate: (value: Feedback) => void; compact?: boolean;
}) {
  const Current = choices.find(([choice]) => choice === value)?.[1] ?? ThumbsUp;
  const label = value ? ratingLabels[value] : 'Rate';
  return <TitleMenu label={value ? `Change rating (${label})` : 'Rate this title'} disabled={busy || value === undefined}
    className={compact ? `nf-circle-btn h-11 w-11 ${value ? '!bg-white/25 !text-white' : ''}`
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
