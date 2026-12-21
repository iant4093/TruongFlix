import { contextActions, copyText } from '../../lib/contextActions';
import { listAction, watchTrailer } from '../common/ContextMenu';
import { useSuggestionVisibility } from '../../hooks/useSuggestionVisibility';
import { canDownload } from '../../lib/downloadAccess';
import { localDateKey } from '../../services/airdates';
import { usePublicScores, warmScores } from '../../hooks/usePublicScores';
import useCatalogRatings from '../../hooks/useCatalogRatings';
import { formatRuntime } from '../../store/selectors';
import ImdbRating from '../common/ImdbRating';
import CriticScores from '../common/CriticScores';
import MaturityRating from '../common/MaturityRating';
import { memo, useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence } from 'framer-motion';
import { Check, Download, Info, Play, Plus } from 'lucide-react';
import { getCatalogDetail, resize, type SearchResult } from '../../services/tmdb';
import { playItem } from '../../services/player';
import { useLibraryStore } from '../../store/useLibraryStore';
import useCatalogLogo from '../../hooks/useCatalogLogo';
import type { CatalogDetail, BrowseEpisodeSelection } from '../../types/browse';
import type { TorrentMode, MediaItem } from '../../types/media';
import { FadeImage } from '../common/Artwork';
import { GenreDots, HoverButton, HoverCardFrame, MoreInfoButton, useHoverIntentCore } from '../common/HoverCard';
import { CardTitleOverlay } from '../home/MediaCard';

export interface CatalogCardActions {
  onQuick?: (item: SearchResult, mode: TorrentMode) => void;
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
  }, () => !!useLibraryStore.getState().hover, () => {
    warmScores(item.kind, item.id);
    // Share the detail request with both the preview and a subsequent click.
    void getCatalogDetail(item).catch(() => {});
  });
  useSuggestionVisibility(intent.ref, item.id);
  const logo = useCatalogLogo(item, owned?.logo, intent.ref);
  const [failed, setFailed] = useState<string[]>([]);
  const image = [resize(owned?.backdrop, 'w780'), resize(item.backdrop, 'w780'), item.poster]
    .find(src => src && !failed.includes(src));
  const open = () => { close(); actions.onOpen(item, selection); };
  const artwork = (preview = false) => <>
    {image && <FadeImage eager={preview} key={image} src={image} onError={() => setFailed(previous => [...previous, image])}
      alt="" className="absolute inset-0 h-full w-full" />}
    <CardTitleOverlay preview={preview} key={item.title} item={{ title: item.title, logo }} />
  </>;
  const allowed = useLibraryStore(s => canDownload(s.activeProfile, item.kind));
  const quick = !inLibrary && actions.onQuick && !selection && (!item.releaseDate || item.releaseDate <= localDateKey());
  const start = (mode: TorrentMode) => { close(); actions.onQuick?.(item, mode); };
  const playable = owned && inLibrary && !selection;
  const menu = (event: React.MouseEvent) => {
    const label = selection ? item.title + ' · S' + selection.season + ' E' + selection.episode : item.title;
    contextActions(event, label, [
      playable && { label: 'Play', icon: Play, onSelect: () => playItem(owned) },
      quick && { label: item.kind === 'tv' ? 'Play first episode' : 'Play', icon: Play, onSelect: () => start('stream') },
      { label: selection ? 'Episode details' : 'More info', icon: Info, onSelect: open },
      !selection && watchTrailer(item),
      quick && allowed && { label: item.kind === 'tv' ? 'Download first episode' : 'Download', icon: Download, onSelect: () => start('download') },
      'divider',
      actions.onSave && listAction(saved, () => actions.onSave?.(item, selection)),
      copyText(label),
    ]);
  };
  const hover = useLibraryStore(s => s.hover && 'catalog' in s.hover && s.hover.catalog === token ? s.hover.rect : null);
  return <>
    <button type="button" onClick={open} data-context-card="" onContextMenu={menu} onFocus={expand ? intent.onFocus : undefined} onBlur={intent.onBlur}
      data-tv-card-host="" className="relative block w-full min-w-0 text-left" aria-label={`View ${item.title}`}>
      <div ref={intent.ref} onPointerMove={expand ? intent.onPointerMove : undefined} onPointerLeave={intent.onPointerLeave}
        data-tv-card="" className={`relative aspect-video w-full overflow-hidden rounded-sm bg-[#232323] ${expand ? '' : 'nf-poster'}`}>
        {artwork()}
      </div>
      {badge &&
        <span className="absolute right-1.5 top-1.5 rounded bg-black/75 px-1.5 py-0.5 text-[11px] font-semibold">{badge}</span>}
    </button>
    {mounted && createPortal(<AnimatePresence onExitComplete={() => setMounted(false)}>
      {hover && <HoverCardFrame onContextMenu={menu} rect={hover} onClose={close} onMediaClick={open} media={artwork(true)} label={item.title}
        actions={<>
          {playable ? <HoverButton primary caption="Play" label="Play" onClick={() => { close(); void playItem(owned); }}>
            <Play className="ml-0.5 h-4 w-4 fill-black" strokeWidth={0} />
          </HoverButton> : quick ? <>
            <HoverButton primary caption="Play" label={item.kind === 'tv' ? 'Play first episode' : 'Play'} onClick={() => start('stream')}>
              <Play className="ml-0.5 h-4 w-4 fill-black" strokeWidth={0} />
            </HoverButton>
            {allowed && <HoverButton label={item.kind === 'tv' ? 'Download first episode' : 'Download'} onClick={() => start('download')}>
              <Download className="h-4 w-4" />
            </HoverButton>}
          </> : <HoverButton primary caption="Details" label="View title" onClick={open}><Info className="h-5 w-5" /></HoverButton>}
          <HoverButton label={saved ? 'Remove from My List' : 'Add to My List'} pressed={saved} disabled={!actions.onSave}
            onClick={() => actions.onSave?.(item, selection)}>
            {saved ? <Check className="h-4 w-4" /> : <Plus className="h-4 w-4" />}
          </HoverButton>
          {(playable || quick) && <MoreInfoButton onClick={open} />}
        </>}>
        <p className="truncate text-sm font-semibold">{item.title}</p>
        <PreviewInfo key={item.kind + item.id} item={item} owned={owned} meta={meta} />
        {inLibrary && <p className="text-xs text-nf-secondary">In Library</p>}
      </HoverCardFrame>}
    </AnimatePresence>, document.getElementById('app-shell') ?? document.body)}
  </>;
});

function PreviewInfo({ item, owned, meta }: { item: SearchResult; owned?: MediaItem; meta: string }) {
  const [detail, setDetail] = useState<CatalogDetail>();
  const scores = usePublicScores(item.kind, item.id);
  const { imdbRating, rtScore, metacritic } = useCatalogRatings(detail?.imdbId, owned);
  useEffect(() => {
    let active = true;
    void getCatalogDetail(item).then(value => { if (active) setDetail(value); }).catch(() => {});
    return () => { active = false; };
  }, [item]);
  const genres = detail?.genres ?? item.genres ?? [];
  return <>
    <div className="flex min-h-5 flex-wrap items-center gap-2 text-xs font-medium">
      {imdbRating != null ? <ImdbRating rating={imdbRating} /> : item.voteAverage > 0 && <span>TMDB {item.voteAverage.toFixed(1)}</span>}
      <CriticScores rt={rtScore ?? scores?.rt ?? null} metacritic={metacritic ?? scores?.metacritic ?? null} letterboxd={scores?.letterboxd} />
    </div>
    <div className="flex items-center gap-2 text-xs text-nf-secondary">
      {item.year}
      {detail?.certification && <MaturityRating rating={detail.certification} />}
      {detail?.runtime ? formatRuntime(detail.runtime) : null}
      {!item.year && !genres.length && !detail && meta}
    </div>
    <GenreDots genres={genres.slice(0, 3)} />
  </>;
}
