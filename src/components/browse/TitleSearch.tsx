import { useMemo, useState } from 'react';
import { useLibraryStore } from '../../store/useLibraryStore';
import { useLibrarySearch } from '../home/Browse';
import MediaCard from '../home/MediaCard';
import useCatalogFeed from '../../hooks/useCatalogFeed';
import useMyList, { titleKey } from '../../hooks/useMyList';
import type { SearchResult } from '../../services/tmdb';
import CatalogCard from './CatalogCard';
import CatalogTitle from './CatalogTitle';
import SourceSettings from './SourceSettings';
import PosterGrid from '../common/PosterGrid';
import { isAdmin } from '../../services/profilelock';

export default function TitleSearch({ query, profileId }: { query: string; profileId: number }) {
  const matches = useLibrarySearch(query);
  const library = useLibraryStore(s => s.items);
  const admin = useLibraryStore(s => isAdmin(s.activeProfile));
  const api = useLibraryStore(s => s.settings.tmdb_api_key);
  const { savedTitles, isSaved, saving, toggleSave } = useMyList(profileId);
  const [selected, select] = useState<SearchResult | null>(null);
  const [setup, setSetup] = useState(false);
  const actions = useMemo(() => ({ onOpen: (item: SearchResult) => select(item),
    onSave: savedTitles && !saving ? toggleSave : undefined }), [savedTitles, saving, toggleSave]);
  const movies = useCatalogFeed('movie', 'trending', query, api, profileId, !!api);
  const shows = useCatalogFeed('tv', 'trending', query, api, profileId, !!api);
  const owned = useMemo(() => new Map(library.filter(i => i.tmdbId).map(i => [i.kind + ':' + i.tmdbId, i])), [library]);
  const local = useMemo(() => {
    const byKey = new Map(matches.map(i => [i.key, i]));
    for (const page of [movies, shows]) if (!page.stale) for (const item of page.items) {
      const copy = owned.get(titleKey(item));
      if (copy) byKey.set(copy.key, copy);
    }
    return [...byKey.values()];
  }, [matches, movies.items, shows.items, movies.stale, shows.stale, owned]);
  const heading = 'nf-row-title mb-3';
  const feeds = [movies, shows];
  const loading = !!api && feeds.some(f => f.loading);
  return <div className="space-y-9 px-[4%] pb-20 pt-7">
    {!!local.length && <section><h2 className={heading}>In Library</h2>
      <PosterGrid landscape items={local} itemKey={i => i.key} renderItem={i => <MediaCard item={i} />} /></section>}
    {!!api && feeds.map((feed, index) => {
      const items = feed.stale ? [] : feed.items.filter(i => !owned.has(titleKey(i)));
      const more = feed.page > 0 && feed.page < feed.pages;
      if (!items.length && !feed.error && !more) return null;
      return <section key={index}>
        <h2 className={heading}>{index ? 'TV shows' : 'Movies'}</h2>
        <PosterGrid landscape items={items} itemKey={titleKey} renderItem={item =>
          <CatalogCard item={item} inLibrary={false} saved={isSaved(item)} actions={actions}
            meta={[item.year, item.genres?.[0]].filter(Boolean).join(' · ')} />} />
        {feed.error ? <div role="alert" className="mt-4 text-sm text-nf-secondary">{feed.error} <button onClick={feed.retry} className="nf-btn-ghost">Retry</button></div>
          : more && <button className="nf-btn-ghost mt-5" disabled={feed.loading} onClick={feed.loadMore}>More {index ? 'TV shows' : 'movies'}</button>}
      </section>;
    })}
    {loading && <p role="status" className="text-nf-secondary">Searching…</p>}
    {!loading && !local.length && (!api || feeds.every(f => !f.items.length && !f.error)) &&
      <p className="py-12 text-center text-nf-secondary">No matching titles for “{query}”.</p>}
    {selected && <CatalogTitle item={selected} suspended={setup} onSource={() => setSetup(true)} onClose={() => select(null)}
      save={{ isSaved: selection => isSaved(selected, selection), pending: !savedTitles || saving,
        onToggle: (item, selection) => void toggleSave(item, selection) }} />}
    {admin && setup && <SourceSettings onClose={() => setSetup(false)} />}
  </div>;
}
