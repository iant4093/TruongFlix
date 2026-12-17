import { memo, useState } from 'react';
import { Bookmark, Play } from 'lucide-react';
import type { SearchResult } from '../../services/tmdb';
import type { BrowseEpisodeSelection } from '../../types/browse';
import type { MediaItem } from '../../types/media';
import Artwork, { FadeImage } from '../common/Artwork';

export interface CatalogCardActions {
  onOpen: (item: SearchResult, selection?: BrowseEpisodeSelection) => void;
  onPlay: (owned: MediaItem) => void;
}

export default memo(function CatalogCard({ item, selection, owned, inLibrary, meta, resume, saved, actions }: {
  item: SearchResult;
  selection?: BrowseEpisodeSelection;
  owned?: MediaItem;
  inLibrary: boolean;
  meta: string;
  /** Library title ready to play (saved view), with whether it resumes. */
  resume?: 'Play' | 'Resume';
  saved: boolean;
  actions: CatalogCardActions;
}) {
  const [failedPoster, setFailedPoster] = useState<string | null>(null);
  return (
    <div className="min-w-0">
      <button type="button" onClick={() => actions.onOpen(item, selection)}
        data-tv-card-host="" className="group w-full min-w-0 text-left" aria-label={`View ${item.title}`}>
        <div data-tv-card="" className="nf-poster relative aspect-[2/3] overflow-hidden rounded-md bg-[#232323]">
          {item.poster && item.poster !== failedPoster
            ? <FadeImage key={item.poster} src={item.poster} onError={() => setFailedPoster(item.poster)} alt={item.title} className="h-full w-full" />
            : <Artwork src={item.backdrop} alt={item.title} fallbackTitle={item.title} className="h-full w-full" />}
          {saved && <span className="absolute right-2 top-2 rounded bg-black/75 p-1.5" title="On your Watchlist"><Bookmark className="h-3.5 w-3.5 fill-current" /></span>}
          {inLibrary && <span className="absolute bottom-2 left-2 rounded bg-black/85 px-2 py-1 text-[10px] font-semibold">In your library</span>}
        </div>
        <h3 className="mt-3 truncate text-sm font-semibold">{item.title}</h3>
        <p className="mt-1 truncate text-xs text-white/60">{meta}</p>
      </button>
      {resume && owned && <button type="button" className="mt-2 inline-flex items-center gap-1.5 rounded bg-white/10 px-2.5 py-1.5 text-xs font-medium hover:bg-white/20"
        aria-label={`${resume} ${item.title}`} onClick={() => actions.onPlay(owned)}><Play aria-hidden="true" className="h-3 w-3 fill-current" />{resume}</button>}
    </div>
  );
});
