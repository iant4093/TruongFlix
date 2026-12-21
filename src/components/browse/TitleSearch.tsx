import { contextActions, copyText } from '../../lib/contextActions';
import { listAction, watchTrailer } from '../common/ContextMenu';
import { Info, UserRound } from 'lucide-react';
import { titleMatches } from '../../lib/titleMatches';
import { useEffect, useMemo, useState } from 'react';
import { useLibraryStore } from '../../store/useLibraryStore';
import { useLibrarySearch } from '../home/Browse';
import MediaCard from '../home/MediaCard';
import useCatalogFeed from '../../hooks/useCatalogFeed';
import useMyList, { titleKey } from '../../hooks/useMyList';
import { searchPeople, type SearchResult } from '../../services/tmdb';
import CatalogCard from './CatalogCard';
import CatalogTitle from './CatalogTitle';
import SourceSettings from './SourceSettings';
import PosterGrid from '../common/PosterGrid';
import { isAdmin } from '../../services/profilelock';

export default function TitleSearch({ query, profileId }: { query: string; profileId: number }) {
  const api = useLibraryStore(s => s.settings.tmdb_api_key);
  const [people, setPeople] = useState<Awaited<ReturnType<typeof searchPeople>>>([]);
  useEffect(() => {
    setPeople([]);
    if (!api || query.trim().length < 2) return;
    let alive = true;
    const timer = setTimeout(() => {
      void searchPeople(query).then(rows => { if (alive) setPeople(rows); }).catch(() => {});
    }, 400);
    return () => { alive = false; clearTimeout(timer); };
  }, [query, api]);
  const matches = useLibrarySearch(query);
  const library = useLibraryStore(s => s.items);
  const admin = useLibraryStore(s => isAdmin(s.activeProfile));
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
  const [expanded, setExpanded] = useState('');
  const showOther = expanded === query;
  const result = useMemo(() => titleMatches(query, [
    ...(!movies.stale ? movies.items : []), ...(!shows.stale ? shows.items : []),
  ]), [movies.items, movies.stale, shows.items, shows.stale, query]);
  const { best } = result;
  const bestCopy = best && owned.get(titleKey(best));
  const localHits = bestCopy ? local.filter(i => i !== bestCopy) : local;
  const remote = result.related.filter(i => !owned.has(titleKey(i)));
  const other = result.other.filter(i => !owned.has(titleKey(i)));
  const heading = 'mb-4 text-xl font-semibold tracking-tight';
  const feeds = [movies, shows];
  const loading = !!api && feeds.some(f => f.loading);
  const renderCard = (item: SearchResult) => <CatalogCard item={item} inLibrary={false} saved={isSaved(item)} actions={actions}
    meta={[item.year, item.genres?.[0]].filter(Boolean).join(' · ')} />;
  const grid = (items: SearchResult[]) => <PosterGrid landscape items={items} itemKey={titleKey} renderItem={item =>
    <div>{renderCard(item)}<p className="mt-2 truncate text-xs text-white/60">
      {[item.kind === 'movie' ? 'Movie' : 'TV show', item.year, item.genres?.[0]].filter(Boolean).join(' · ')}
    </p></div>} />;
  return <div className="space-y-8 px-[4%] pb-20 pt-6">
    {best && <section key={titleKey(best)} className="tf-enter">
      <h2 className={heading}>Top match</h2>
      <div className="flex max-w-5xl items-center gap-7" data-context-title={bestCopy?.key}
        data-context-card="" onContextMenu={bestCopy ? undefined : event => contextActions(event, best.title, [
          { label: 'More info', icon: Info, onSelect: () => select(best) },
          watchTrailer(best),
          actions.onSave && listAction(isSaved(best), () => actions.onSave?.(best)),
          copyText(best.title),
        ])}>
        <div className="w-[38%] max-w-[380px] shrink-0">{bestCopy ? <MediaCard item={bestCopy} /> : renderCard(best)}</div>
        <div className="min-w-0">
          <h3 className="line-clamp-2 text-2xl font-bold tracking-tight">{best.title}</h3>
          <p className="mt-1 text-sm text-nf-secondary">{[bestCopy && 'In Library', best.kind === 'movie' ? 'Movie' : 'TV show', best.year, best.genres?.[0]].filter(Boolean).join(' · ')}</p>
          {best.overview && <p className="mt-3 line-clamp-2 text-sm leading-relaxed text-white/80">{best.overview}</p>}
          <button type="button" className="nf-btn-ghost mt-4" onClick={() => bestCopy ? useLibraryStore.getState().openDetail(bestCopy.key) : select(best)}>View details</button>
        </div>
      </div>
    </section>}
    {!!people.length && <section aria-label="People">
      <h2 className={heading}>People</h2>
      <div className="grid grid-cols-4 gap-4 lg:grid-cols-8">
        {people.map(person => <button key={person.id} type="button" className="group min-w-0 rounded-lg"
          data-context-card="" onContextMenu={event => contextActions(event, person.name, [
            { label: 'View filmography', icon: UserRound, onSelect: () => useLibraryStore.getState().openActor(person) },
            copyText(person.name, 'Copy name'),
          ])}
          onClick={() => useLibraryStore.getState().openActor(person)}>
          <span className="mx-auto grid aspect-square w-4/5 max-w-28 place-items-center overflow-hidden rounded-full bg-white/10 text-2xl transition-shadow group-hover:ring-2 group-hover:ring-white">
            {person.profile ? <img src={person.profile} alt="" className="h-full w-full object-cover object-top" /> : person.name[0]}
          </span>
          <span className="mt-2 block text-sm font-semibold">{person.name}</span>
          <span className="text-xs text-nf-muted">{person.department}</span>
        </button>)}
      </div>
    </section>}
    {!!localHits.length && <section><h2 className={heading}>In Library</h2>
      <PosterGrid landscape items={localHits} itemKey={i => i.key} renderItem={i => <MediaCard item={i} />} /></section>}
    {!!api && !!remote.length && <section><h2 className={heading}>{best ? 'Related titles' : 'Movies & TV'}</h2>{grid(remote)}</section>}
    {!!other.length && <section>
      <button type="button" aria-expanded={showOther} className="mb-4 text-sm font-semibold text-white/65 hover:text-white"
        onClick={() => setExpanded(showOther ? '' : query)}>{showOther ? 'Hide' : 'Show'} {other.length} other {other.length === 1 ? 'result' : 'results'}</button>
      {showOther && grid(other)}
    </section>}
    {!!api && feeds.map((feed, index) => feed.error ?
      <div key={index} role="alert" className="text-sm text-nf-secondary">{feed.error} <button onClick={feed.retry} className="nf-btn-ghost">Retry</button></div>
      : !feed.stale && feed.page > 0 && feed.page < feed.pages && <button key={index} className="nf-btn-ghost mr-2" disabled={feed.loading} onClick={feed.loadMore}>More {index ? 'TV shows' : 'movies'}</button>)}
    {loading && <p role="status" className="text-nf-secondary">Searching…</p>}
    {!loading && !people.length && !local.length && (!api || feeds.every(f => !f.items.length && !f.error)) &&
      <p className="py-12 text-center text-nf-secondary">No matching titles for “{query}”.</p>}
    {selected && <CatalogTitle item={selected} suspended={setup} onSource={() => setSetup(true)} onClose={() => select(null)}
      save={{ isSaved: selection => isSaved(selected, selection), pending: !savedTitles || saving,
        onToggle: (item, selection) => void toggleSave(item, selection) }} />}
    {admin && setup && <SourceSettings onClose={() => setSetup(false)} />}
  </div>;
}
