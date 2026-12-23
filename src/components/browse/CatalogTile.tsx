import { useRef, useState, type MouseEventHandler, type ReactNode } from 'react';
import { useSuggestionVisibility } from '../../hooks/useSuggestionVisibility';
import type { SearchResult } from '../../lib/tmdb';
import type { useHoverIntentCore } from '../common/HoverCard';

export function catalogMeta(item: SearchResult, upcoming?: string | null) {
  return [upcoming ? 'Coming ' + upcoming : item.year, item.genres?.[0], item.voteAverage > 0 && '★ ' + item.voteAverage.toFixed(1)]
    .filter(Boolean).join(' · ');
}

/** Try each source once. The desktop preview shares this state with its card. */
export function useCardArtwork(...sources: (string | null | undefined)[]) {
  const [failed, setFailed] = useState<string[]>([]);
  const src = sources.find(value => value && !failed.includes(value));
  return { src, onError: () => { if (src) setFailed(previous => [...previous, src]); } };
}

/** One interactive card surface for pointer, keyboard, controller and TV.
 * The desktop preview tracks the artwork bounds. Touch layouts put the
 * caption below that artwork inside the same accessible button. */
export default function CatalogTile({ item, open, menu, intent, expand, children, caption }: {
  item: SearchResult;
  open: () => void;
  menu: MouseEventHandler<HTMLButtonElement>;
  intent?: ReturnType<typeof useHoverIntentCore>;
  expand?: boolean;
  children: ReactNode;
  caption?: ReactNode;
}) {
  const button = useRef<HTMLButtonElement>(null);
  useSuggestionVisibility(intent?.ref ?? button, item.id);
  return <button ref={button} type="button" data-context-card="" data-tv-card-host={intent ? '' : undefined}
    onContextMenu={menu} onClick={open} onFocus={expand ? intent?.onFocus : undefined} onBlur={intent?.onBlur}
    aria-label={intent ? 'View ' + item.title : item.title}
    className={intent ? 'relative block w-full min-w-0 text-left' :
      'nf-press group w-full min-w-0 rounded-md text-left focus-visible:outline-2 focus-visible:outline-offset-2'}>
    <div ref={intent?.ref} onPointerMove={expand ? intent?.onPointerMove : undefined} onPointerLeave={intent?.onPointerLeave}
      data-tv-card="" className={intent
        ? 'relative aspect-video w-full overflow-hidden rounded-sm bg-[#232323] ' + (expand ? '' : 'nf-poster')
        : 'relative aspect-video overflow-hidden rounded-md bg-white/[.06] transition-shadow group-hover:ring-2 group-hover:ring-white/80'}>
      {children}
    </div>
    {caption}
  </button>;
}
