import { memo, useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence } from 'framer-motion';
import { Check, Info, Play, Plus } from 'lucide-react';
import { resize, type SearchResult } from '../../services/tmdb';
import { playItem } from '../../services/player';
import { useLibraryStore } from '../../store/useLibraryStore';
import useCatalogLogo from '../../hooks/useCatalogLogo';
import type { BrowseEpisodeSelection } from '../../types/browse';
import type { MediaItem } from '../../types/media';
import { FadeImage } from '../common/Artwork';
import { HoverButton, HoverCardFrame, MoreInfoButton, useHoverIntentCore } from '../common/HoverCard';
import { CardTitleOverlay } from '../home/MediaCard';

export interface CatalogCardActions {
  onOpen: (item: SearchResult, selection?: BrowseEpisodeSelection) => void;
  onSave?: (item: SearchResult, selection?: BrowseEpisodeSelection) => void;
}

export default memo(function CatalogCard({ item, selection, owned, inLibrary, meta, badge, saved, actions, expand = false }: {
  item: SearchResult;
  selection?: BrowseEpisodeSelection;
  expand?: boolean;
  owned?: MediaItem;
  inLibrary: boolean;
  meta: string;
  badge?: string;
  saved: boolean;
  actions: CatalogCardActions;
}) {
  const [token] = useState(() => Symbol());
  const [mounted, setMounted] = useState(false);
  const close = useCallback(() => {
    const state = useLibraryStore.getState();
    if (state.hover && 'catalog' in state.hover && state.hover.catalog === token) state.setHover(null);
  }, [token]);
  useEffect(() => close, [close]);
  const intent = useHoverIntentCore(rect => {
    setMounted(true);
    useLibraryStore.getState().setHover({ catalog: token, rect });
  }, () => !!useLibraryStore.getState().hover);
  const logo = useCatalogLogo(item, owned?.logo, intent.ref);
  const [failed, setFailed] = useState<string[]>([]);
  const image = [resize(owned?.backdrop, 'w780'), resize(item.backdrop, 'w780'), item.poster]
    .find(src => src && !failed.includes(src));
  const open = () => { close(); actions.onOpen(item, selection); };
  const artwork = <>
    {image && <FadeImage key={image} src={image} onError={() => setFailed(previous => [...previous, image])}
      alt="" className="absolute inset-0 h-full w-full" />}
    <CardTitleOverlay key={item.title} item={{ title: item.title, logo }} />
  </>;
  const playable = owned && inLibrary && !selection;
  const hover = useLibraryStore(s => s.hover && 'catalog' in s.hover && s.hover.catalog === token ? s.hover.rect : null);
  return <>
    <button type="button" onClick={open} onFocus={expand ? intent.onFocus : undefined} onBlur={intent.onBlur}
      data-tv-card-host="" className="relative block w-full min-w-0 text-left" aria-label={`View ${item.title}`}>
      <div ref={intent.ref} onPointerMove={expand ? intent.onPointerMove : undefined} onPointerLeave={intent.onPointerLeave}
        data-tv-card="" className={`relative aspect-video w-full overflow-hidden rounded-sm bg-[#232323] ${expand ? '' : 'nf-poster'}`}>
        {artwork}
      </div>
      {badge &&
        <span className="absolute right-1.5 top-1.5 rounded bg-black/75 px-1.5 py-0.5 text-[11px] font-semibold">{badge}</span>}
    </button>
    {mounted && createPortal(<AnimatePresence onExitComplete={() => setMounted(false)}>
      {hover && <HoverCardFrame rect={hover} onClose={close} onMediaClick={open} media={artwork} label={item.title}
        actions={<>
          {playable ? <HoverButton primary caption="Play" label="Play" onClick={() => { close(); void playItem(owned); }}>
            <Play className="ml-0.5 h-4 w-4 fill-black" strokeWidth={0} />
          </HoverButton> : <HoverButton primary caption="Details" label="View title" onClick={open}><Info className="h-5 w-5" /></HoverButton>}
          <HoverButton label={saved ? 'Remove from My List' : 'Add to My List'} pressed={saved} disabled={!actions.onSave}
            onClick={() => actions.onSave?.(item, selection)}>
            {saved ? <Check className="h-4 w-4" /> : <Plus className="h-4 w-4" />}
          </HoverButton>
          {playable && <MoreInfoButton onClick={open} />}
        </>}>
        <p className="truncate text-sm font-semibold">{item.title}</p>
        {meta && <p className="text-xs text-nf-secondary">{meta}</p>}
        {inLibrary && <p className="text-xs text-nf-secondary">In Library</p>}
      </HoverCardFrame>}
    </AnimatePresence>, document.getElementById('app-shell') ?? document.body)}
  </>;
});
