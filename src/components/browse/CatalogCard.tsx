import { memo, useState } from 'react';
import { Bookmark, Check } from 'lucide-react';
import type { SearchResult } from '../../services/tmdb';
import type { BrowseEpisodeSelection } from '../../types/browse';
import type { MediaItem } from '../../types/media';
import { FadeImage } from '../common/Artwork';

export interface CatalogCardActions {
  onOpen: (item: SearchResult, selection?: BrowseEpisodeSelection) => void;
}

export default memo(function CatalogCard({ item, selection, owned, inLibrary, meta, saved, actions }: {
  item: SearchResult;
  selection?: BrowseEpisodeSelection;
  owned?: MediaItem;
  inLibrary: boolean;
  meta: string;
  saved: boolean;
  actions: CatalogCardActions;
}) {
  const [failed, setFailed] = useState<string[]>([]);
  const wide = owned?.backdrop || item.backdrop;
  const image = wide && !failed.includes(wide) ? wide : item.poster;
  return <button type="button" onClick={() => actions.onOpen(item, selection)}
    data-tv-card-host="" className="group block w-full min-w-0 text-left" aria-label={`View ${item.title}`}>
    <div data-tv-card="" className="nf-poster relative aspect-video overflow-hidden rounded-md bg-gradient-to-br from-neutral-700 to-neutral-900">
      {image && !failed.includes(image) && <FadeImage key={image} src={image} onError={() => setFailed(previous => [...previous, image])} alt={item.title}
        className="absolute inset-0 h-full w-full motion-safe:group-hover:scale-[1.035] motion-safe:transition-transform" />}
      <div className="absolute inset-0 bg-gradient-to-t from-black/90 via-black/15 to-transparent" />
      {saved && <span className="absolute right-2 top-2 rounded bg-black/65 p-1.5" title="In My List"><Bookmark className="h-3.5 w-3.5 fill-current" /></span>}
      {inLibrary && <span className="absolute left-2 top-2 inline-flex items-center gap-1 rounded bg-black/70 px-2 py-1 text-[11px] font-semibold"><Check className="h-3 w-3" />In Library</span>}
      <div className="absolute inset-x-0 bottom-0 p-[6%]">
        <h3 className="line-clamp-2 text-[clamp(14px,1.18vw,22px)] font-bold leading-tight tracking-tight text-white">{item.title}</h3>
        {meta && <p className="mt-1 truncate text-[clamp(11px,.85vw,15px)] font-medium text-white/75">{meta}</p>}
      </div>
    </div>
  </button>;
});
