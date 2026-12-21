import {useLibrary} from '../../components/library/Provider';
import {showResume} from '../../lib/library';
import { SuggestionVisibility, useHomeObserver } from '../../hooks/useSuggestionVisibility';
import Dropdown from '../common/Dropdown';
import { ListSections } from '../common/Following';
import { localFollowing, asSearch } from '../../services/automation';
import type { TorrentMode } from '../../types/media';
import { titleMatches } from '../../lib/titleMatches';
import MoreHomeRows, { HomeRow } from './MoreHomeRows';
import TitlePager from './TitlePager';
import { useScoreFilter } from '../../hooks/usePublicScores';
import { useEffect, useMemo, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { Bookmark, Film, RefreshCw } from 'lucide-react';
import { useLibraryStore } from '../../store/useLibraryStore';
import { recommendationFeedback } from '../../services/db';
import type { CatalogFilters, CatalogList, SearchResult } from '../../services/tmdb';
import type { BrowseEntry, SavedBrowseTitle } from '../../types/browse';
import useCatalogFeed from '../../hooks/useCatalogFeed';
import { cancelSourceBrowser } from '../../services/browse';
import ExploreFilters from './ExploreFilters';
import { Slider, useItemsPerRow } from '../home/MediaRow';
import { tasteChanged, useDiscovery } from '../../hooks/useDiscovery';
import SourceSettings from './SourceSettings';
import { BrowseTabs, BrowseSearch } from './BrowseNav';
import CategoryPage, { prefetchShelf } from './CategoryPage';
import PosterGrid from '../common/PosterGrid';
import useRowCategory, { useCategoryLocation } from '../../hooks/useRowCategory';
import { LoadingState, RestrictedProfileNotice } from '../common/States';
import CatalogTitle from './CatalogTitle';
import DiscoverHero from './DiscoverHero';
import CatalogCard, { type CatalogCardActions } from './CatalogCard';
import { BillboardSkeleton, PosterGridSkeleton, RowSkeleton, SkeletonStatus } from '../common/Skeleton';
import { SectionMemory, useSection, useSectionState } from '../../lib/sectionMemory';
import { fade } from '../../lib/motion';
import type { FeedbackSignal } from '../../types/recommendations';
import MusicBrowse from './music/MusicBrowse';

const EMPTY: SavedBrowseTitle[] = [];
const GRID = 'grid grid-cols-2 gap-x-4 gap-y-7 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 2xl:grid-cols-6';
import useMyList, { titleKey } from '../../hooks/useMyList';
import { continueWatching } from '../../store/selectors';
import MediaRow from '../home/MediaRow';
import MediaCard from '../home/MediaCard';
import { isAdmin } from '../../services/profilelock';
type View = 'discover' | 'explore' | 'saved' | 'ratings';
function upcomingDate(value?: string | null) {
  if (!value || value <= new Date().toISOString().slice(0, 10)) return null;
  const date = new Date(`${value}T12:00:00Z`);
  return Number.isFinite(date.getTime())
    ? date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' })
    : null;
}

export default function Discover() {
  const profile = useLibraryStore((s) => s.activeProfile);
  const profileGate = useLibraryStore((s) => s.profileGate);
  if (profileGate) return null;
  if (profile?.maturity !== 'all') return <RestrictedProfileNotice title="Browse" action="browse titles and torrent sources" />;
  return <BrowseCatalog key={profile.id} profileId={profile.id} />;
}

type ListFilter = 'all' | 'movie' | 'tv' | 'local' | 'music';

function FollowedDialog({ item, profileId, close }: { item: SearchResult; profileId: number; close: () => void }) {
  const { savedTitles, isSaved, saving, toggleSave } = useMyList(profileId);
  const [sourceOpen, setSourceOpen] = useState(false);
  const admin = useLibraryStore(s => isAdmin(s.activeProfile));
  useEffect(() => () => cancelSourceBrowser(), []);
  return <>
    <CatalogTitle item={item} suspended={sourceOpen} onClose={close} onSource={() => setSourceOpen(true)}
      save={{ isSaved: selection => isSaved(item, selection), pending: savedTitles === null || saving,
        onToggle: (title, selection) => void toggleSave(title, selection) }} />
    {admin && sourceOpen && <SourceSettings onClose={() => setSourceOpen(false)} />}
  </>;
}

function BrowseCatalog({ profileId }: { profileId: number }) {
  const kind = useLibraryStore(s => s.browseKind);
  const view = useLibraryStore(s => s.view);
  const [followed, showFollowed] = useState<SearchResult>();
  const [filter, setFilter] = useSectionState<ListFilter>('listFilter', 'all');
  const memory = useSection();
  if (view !== 'browse' && view !== 'mylist') return null;
  if (view === 'mylist') return <section className="px-[4%] pt-24">
    <ListSections client={localFollowing} open={r => showFollowed(asSearch(r))}
      filter={<Dropdown<ListFilter> ariaLabel="Filter My List" align="right" value={filter} onChange={setFilter} options={[
        { value: 'all', label: 'All titles' }, { value: 'movie', label: 'Movies' }, { value: 'tv', label: 'TV shows' },
        { value: 'local', label: 'In Library' }, { value: 'music', label: 'Albums' },
      ]} />}>
      <div className="-mx-[4.35%]">
        {filter === 'music' ? <MusicBrowse savedOnly /> : <VideoCatalog profileId={profileId} kind="movie" listFilter={filter} />}
      </div>
    </ListSections>
    {followed && <FollowedDialog item={followed} profileId={profileId} close={() => showFollowed(undefined)} />}
  </section>;
  const page = <motion.div key={kind} className="tf-section">
    {kind === 'music' ? <MusicBrowse /> : <VideoCatalog profileId={profileId} kind={kind} />}
  </motion.div>;
  return <div className="catalog-page pt-[116px] xl:pt-[68px]">
    {memory ? <SectionMemory key={kind} section={`browse:${profileId}:${kind}`}>{page}</SectionMemory> : page}
  </div>;
}

function VideoCatalog({ profileId, kind, listFilter }: { profileId: number; kind: 'movie' | 'tv'; listFilter?: ListFilter }) {
  const admin = useLibraryStore(s => isAdmin(s.activeProfile));
  const settings = useLibraryStore((s) => s.settings);
  const items = useLibraryStore((s) => s.items);
  // Which feed titles are already in the library, looked up by TMDB id (not a search per card).
  const ownedByTmdb = useMemo(() => new Map(items.filter((i) => i.tmdbId != null).map((i) => [`${i.kind}:${i.tmdbId}`, i])), [items]);
  const episodes = useLibraryStore((s) => s.episodesBySeries);
  const blocked = useLibraryStore((s) => s.blockedDownloads);
  const browseEntry = useLibraryStore((s) => s.browseEntry);
  // Coming back to Browse returns to the same list, search and view.
  const [list, setList] = useSectionState<CatalogList>('list', 'trending');
  const [query, setQuery] = useSectionState('query', '');
  const [choice, setView] = useSectionState<View>('videoView', 'discover');
  const view = listFilter ? 'saved' : choice;
  const [savedRetry, setSavedRetry] = useState(0);
  const ratings = view === 'ratings';
  const savedOnly = view === 'saved';
  const collection = ratings || savedOnly;
  const [feedback, setFeedback] = useState<FeedbackSignal[]>([]);
  const [ratingsError, setRatingsError] = useState('');
  useEffect(() => {
    if (!ratings) return;
    let active = true;
    let version = 0;
    const load = async () => {
      const current = ++version;
      setRatingsError('');
      try {
        const entries = await recommendationFeedback(profileId);
        if (active && current === version) setFeedback(entries);
      } catch {
        if (active && current === version) setRatingsError('Could not load your ratings.');
      }
    };
    void load();
    window.addEventListener(tasteChanged, load);
    return () => { active = false; window.removeEventListener(tasteChanged, load); };
  }, [ratings, profileId, savedRetry]);
  const labels = useMemo(() => new Map(feedback.map(({ item, value }) => [titleKey(item),
    { love: 'Loved', like: 'Liked', dislike: 'Disliked', hide: 'Not interested' }[value]])), [feedback]);
  const searching = !!query.trim();
  const home = view === 'discover' && !searching;
  const [filters, setFilters] = useSectionState<CatalogFilters>('filters', {});
  const perPage = useItemsPerRow();
  const prefs=useLibrary()?.prefs.settings;
  const resume = useMemo(() => home ? continueWatching(items, episodes, blocked).filter(({item})=>!prefs||showResume(item,prefs)).map(entry => ({ item: entry.item, entry })) : [], [home, items, episodes, blocked,prefs]);
  const { savedTitles, isSaved, saving, savedError, toggleSave } = useMyList(profileId, savedRetry);
  const [selected, setSelected] = useState<(BrowseEntry & { quick?: TorrentMode }) | null>(null);
  const [sourceOpen, setSourceOpen] = useState(false);
  const canDiscover = !!settings.tmdb_api_key;
  const [score, setScore] = useSectionState('criticFilter', '');
  const scoring = settings.public_scores && view === 'explore' && !!score;
  const ratingFilter = view === 'explore' && (scoring || !!filters.rating);
  const feed = useCatalogFeed(kind, list, collection ? '' : query, settings.tmdb_api_key, profileId, !collection && !home,
    view === 'explore' && Object.keys(filters).length ? filters : undefined, ratingFilter);
  const location = useCategoryLocation();
  const discovery = useDiscovery(kind, home && canDiscover, savedTitles ?? (savedError ? EMPTY : null), !!location[0]);
  const category = useRowCategory('browse', !canDiscover ? [] : discovery.loading ? null : discovery.rows, location, !!selected || sourceOpen, row => row.key);
  const picks = discovery.rows[0]?.items ?? [];
  const normalizedQuery = query.trim().toLocaleLowerCase();
  // Keep explicit searches, saved titles and ratings accessible even if the
  // provider has no art. For Explore, skip unfinished catalogue entries.
  const explore = useMemo(() => searching ? feed.items : feed.items.filter(item =>
    (item.poster || item.backdrop) && item.title.trim() && item.title !== 'Untitled' && item.year), [feed.items, searching]);
  const { matches: scored, checking, missing, checked } = useScoreFilter(explore, scoring ? score : '', ownedByTmdb, feed.stale || !!selected || sourceOpen);
  const [expandedSearch, expandSearch] = useState('');
  const ranked = view === 'explore' && searching && !feed.stale ? titleMatches(query, scored) : null;
  const collapsed = !ratingFilter && !!ranked?.other.length && expandedSearch !== normalizedQuery;
  const results = ranked?.best ? [ranked.best, ...ranked.related, ...(collapsed ? [] : ranked.other)] : scored;
  const matches = (title: string) => title.toLocaleLowerCase().includes(normalizedQuery);
  const saved = (savedTitles ?? []).filter(i => matches(i.title) && (listFilter === 'all' || listFilter === i.kind ||
    (listFilter === 'local' && ownedByTmdb.has(titleKey(i)))));
  const other = savedOnly ? items.filter(i => i.myList && matches(i.title) && (listFilter === 'all' || listFilter === 'local' || listFilter === i.kind)
    && (!i.tmdbId || !isSaved({ id: i.tmdbId, kind: i.kind } as SearchResult))) : [];
  const data: SavedBrowseTitle[] = ratings ? feedback.map(f => f.item).filter(i => matches(i.title))
    : savedOnly ? saved : home ? picks : results;
  const loading = ratings ? false : savedOnly ? savedTitles === null && !savedError : home ? discovery.loading : feed.loading;
  const stale = !home && !collection && feed.stale;
  const error = ratings ? ratingsError : savedOnly ? savedError : home ? discovery.failed ? 'Could not refresh recommendations.' : '' : feed.error;
  // Start the next page while the last few checks finish if even all
  // positive answers would leave the grid sparse. The same four lanes
  // resume outstanding lookups first.
  const pendingRatings = scoring ? explore.length - checked : 0;
  const pagingReady = !stale && !loading && !error && !selected && !sourceOpen &&
    (!checking || (explore.length >= 12 && pendingRatings <= 3 && scored.length + pendingRatings < 12));
  useEffect(() => { setSelected(null); }, [kind, list, query, view]);
  useEffect(() => {
    if (!browseEntry || browseEntry.item.kind !== kind) return;
    setSelected(browseEntry);
    useLibraryStore.getState().clearBrowseEntry();
  }, [browseEntry, kind]);
  useEffect(() => () => cancelSourceBrowser(), []);

  const visibleFeed = collection || canDiscover;
  const pagingError = !!error && !home && !collection && feed.page > 0;
  const errorNotice = visibleFeed && error && <div role="alert" className="my-6 flex items-center gap-3 rounded border border-white/15 bg-white/5 p-4 text-sm text-white/70">
    <span>{!collection && data.length ? (feed.page ? 'Could not load more titles. ' : 'Showing cached titles. ') : ''}{error}</span>
    <button className="nf-btn-ghost ml-auto" onClick={collection ? () => setSavedRetry(value => value + 1) : home ? discovery.retry : feed.retry}>
      <RefreshCw className="h-4 w-4" />Retry
    </button>
  </div>;
  // Reuse the current kind's loaded billboard so tabs keep their position.
  // Opening Explore directly should never require loading recommendations.
  const discoverFeatured = !savedOnly && canDiscover ? picks.filter(item => item.backdrop).slice(0, 5) : [];
  const featured = searching ? [] : discoverFeatured;
  const heroLoading = !featured.length && home && canDiscover && loading && !data.length;
  const hasHero = featured.length > 0 || heroLoading;
  const heroKey = featured.map(titleKey).join(',');
  const selectedRow = home && selected ? discovery.rows.find(row => row.items.some(item => titleKey(item) === titleKey(selected.item))) : undefined;
  const firstLoad = visibleFeed && loading && !data.length && !other.length;
  const cardActions = useMemo<CatalogCardActions>(() => ({
    onQuick: (item, quick) => setSelected({ item, quick }),
    onOpen: (item, episode) => setSelected({ item, episode }),
    onSave: savedTitles && !saving ? toggleSave : undefined,
  }), [savedTitles, saving, toggleSave]);
  const poster = (item: SearchResult, expand = false) => {
    const owned = ownedByTmdb.get(titleKey(item));
    const date = upcomingDate(item.releaseDate);
    const meta = [date ? 'Coming ' + date : item.year, item.genres?.[0], item.voteAverage > 0 && '★ ' + item.voteAverage.toFixed(1)].filter(Boolean).join(' · ');
    return <CatalogCard expand={expand} item={item} owned={owned} inLibrary={!!owned} meta={meta} saved={isSaved(item)} actions={cardActions} />;
  };
  const covered = useLibraryStore(s => !!s.playerSession || s.settingsOpen || !!s.detailKey || !!s.actor || !!s.overlay || !!s.addTorrentModal?.open);
  const observe = useHomeObserver(home && !category.selected && !selected && !sourceOpen && !covered && discovery.rows.length
    ? discovery.scope : null);
  return <div className="pb-20">
    <SuggestionVisibility.Provider value={observe}>
    {category.selected ? <CategoryPage key={category.selected.key} shelf={category.selected} back={category.back}
      onBack={category.goBack} renderItem={poster} blocked={!!selected || sourceOpen} /> : <>
    {hasHero && <div className="relative">
      <AnimatePresence initial={false} mode="popLayout">
        <motion.div key={heroLoading ? 'loading' : heroKey} variants={fade} initial="initial" animate="animate" exit="exit" className="w-full">
          {heroLoading ? <BillboardSkeleton browse /> : <DiscoverHero
            key={`${profileId}:${heroKey}`}
            titles={featured}
            reasons={home ? discovery.rows[0]?.reasons : undefined}
            blocked={!!selected || sourceOpen}
            watchlist={{ isSaved, pending: saving || !savedTitles, toggle: item => void toggleSave(item) }}
            onSelect={(item) => setSelected({ item })}
          />}
        </motion.div>
      </AnimatePresence>
    </div>}
    <section className={`relative z-10 flow-root px-[4%] ${hasHero ? '-mt-24' : 'pt-7'}`}>
      <div className="mb-7 flex min-h-10 flex-wrap items-center justify-between gap-4">
        {!savedOnly && <BrowseTabs<View> ariaLabel="Browse view" value={view}
          options={[{ label: 'Discover', value: 'discover' }, { label: 'Explore', value: 'explore' },
            { label: 'Ratings', value: 'ratings' }]}
          onChange={next => { setView(next); setQuery(''); }} />}
        {visibleFeed && !home && <BrowseSearch ariaLabel="Search titles to browse" value={query} onChange={value => {
          if (value.trim() && !searching && window.scrollY) window.scrollTo({ top: 0, behavior: 'instant' });
          setQuery(value);
        }}
          placeholder={ratings ? 'Search your ratings' : savedOnly ? 'Search My List' : kind === 'movie' ? 'Search movies' : 'Search TV shows'} />}
      </div>
      {!visibleFeed && <div>
        <p className="my-5 text-nf-secondary">{admin ? 'Connect TMDB under Ratings & Data in Settings to discover movies and TV shows.' : 'Ask an admin to connect the movie and TV catalog.'}</p>
        {admin && <button className="nf-btn-red" onClick={() => useLibraryStore.getState().setSettingsOpen(true, 'ratings')}>Connect TMDB</button>}
      </div>}
      <motion.div key={view} className="tf-section [overflow-anchor:none]">
        {view === 'explore' && canDiscover && <ExploreFilters searching={searching} kind={kind} filters={filters} setFilters={setFilters} list={list} setList={setList}
          score={settings.public_scores ? score : undefined} setScore={setScore} />}
        {scoring && (checking || missing > 0) && <p className="mb-4 text-sm text-nf-secondary" role="status">
          {checking ? `Checking ratings… ${checked} of ${explore.length} checked · ${scored.length} matched` : `${missing} with no available score`}
        </p>}
        {!pagingError && errorNotice}
        {firstLoad
          ? <SkeletonStatus label="Loading titles…">{home ? <div className="-mx-[4.348%]"><RowSkeleton perPage={perPage} shape="landscape" /></div> : <PosterGridSkeleton wide count={14} className={GRID} />}</SkeletonStatus>
          : home && visibleFeed ? (
            <div className="-mx-[4.348%]">
              {!!resume.length && <MediaRow title="Continue Watching" entries={resume} />}
              {discovery.rows.map((row, index) => <HomeRow key={row.key} defer={index >= 8}>{near =>
                <Slider memoryKey={row.key} shape="wide" title={row.title} count={row.items.length} perPage={perPage}
                  onSeeAll={row.loadPage || row.items.length > perPage ? () => category.showAll(row.key) : undefined}
                  onNearEnd={row.loadPage ? () => prefetchShelf(row) : undefined}
                  itemKey={i => titleKey(row.items[i])} renderItem={i => near ? poster(row.items[i], true) :
                    <div aria-hidden className="aspect-video rounded-sm bg-white/5" />} />
              }</HomeRow>)}
              {discovery.loadMore && <MoreHomeRows key={discovery.rows.length} load={discovery.loadMore}
                blocked={!!selected || sourceOpen || covered} />}
            </div>
          ) : <div aria-busy={stale || undefined} className={`transition-opacity duration-300 ${stale ? 'opacity-50' : ''}`}>
            {!!other.length && <div className="mb-7"><PosterGrid landscape items={other} itemKey={i => i.key} renderItem={item => <MediaCard item={item} />} /></div>}
            {visibleFeed && <PosterGrid landscape items={data} itemKey={titleKey} renderItem={item => {
              const owned = ownedByTmdb.get(titleKey(item));
              const selection = savedOnly ? item.selection : undefined;
              if (savedOnly && owned && !selection) return <MediaCard item={owned} />;

              const releaseDate = savedOnly ? upcomingDate(item.releaseDate) : null;
              const inLibrary = !!owned && (!selection || !!episodes.get(owned.id)?.some((entry) => entry.season_number === selection.season && entry.episode_number === selection.episode));
              return <CatalogCard key={titleKey(item)} item={item} selection={selection} owned={owned} inLibrary={inLibrary}
                badge={ratings ? labels.get(titleKey(item)) : selection ? `S${selection.season} · E${selection.episode}` : releaseDate ? 'Coming ' + releaseDate : undefined}
                saved={isSaved(item, selection)}
                meta={ratings ? labels.get(titleKey(item)) ?? '' : selection ? `Season ${selection.season} · Episode ${selection.episode}` : [releaseDate ? `Coming ${releaseDate}` : item.year, item.kind === 'movie' ? 'Movie' : 'TV show', item.genres?.[0]].filter(Boolean).join(' · ')}
                actions={cardActions} />;
            }} />}
          </div>}
        {visibleFeed && loading && !firstLoad && !stale && <LoadingState inline label="Loading titles…" className="justify-center py-12" />}
        {visibleFeed && !checking && !loading && !stale && !error && !data.length && !other.length && <div className="py-20 text-center text-white/50">
          {savedOnly ? <Bookmark className="mx-auto mb-4 h-10 w-10" /> : <Film className="mx-auto mb-4 h-10 w-10" />}
          {ratings && !normalizedQuery ? 'Discover learns from what you watch. Any ratings you add will appear here.' : savedOnly && !normalizedQuery ? 'Save a title from Home or Library to find it here.' : feed.page < feed.pages && !home && !collection ? 'No matches on the pages searched so far.' : 'No titles found.'}
        </div>}
        {!ratingFilter && !!ranked?.other.length && <button className="nf-btn-ghost mx-auto my-6 flex" aria-expanded={!collapsed}
          onClick={() => expandSearch(collapsed ? normalizedQuery : '')}>
          {collapsed ? 'Show other results' : 'Hide other results'}
        </button>}
        {ratingFilter && checking && !loading && !!data.length &&
          <LoadingState inline label="Checking more ratings…" className="justify-center py-8" />}
        {pagingError && errorNotice}
        {!collapsed && !home && !collection && feed.page > 0 &&
          <TitlePager key={feed.scope + ':' + score} page={feed.page} count={data.length} more={feed.page < feed.pages}
            mode={ratingFilter ? 'ratings' : feed.manual || !data.length || typeof IntersectionObserver === 'undefined' ? 'manual' : 'auto'}
            label={!ratingFilter && feed.manual ? 'Search more titles' : 'Show more'} ready={pagingReady} load={feed.loadMore} />}
      </motion.div>
    </section>
    </>}
    </SuggestionVisibility.Provider>
    {selected && <CatalogTitle key={titleKey(selected.item)} item={selected.item} reason={selectedRow?.reasons?.[selected.item.id]} initialAction={selected.quick} initialEpisode={selected.episode} suspended={sourceOpen}
      save={{ isSaved: (selection) => isSaved(selected.item, selection), pending: savedTitles === null || saving, onToggle: (item, selection) => void toggleSave(item, selection) }}
      onClose={() => setSelected(null)} onSource={() => setSourceOpen(true)} />}
    {admin && sourceOpen && <SourceSettings onClose={() => setSourceOpen(false)} />}
  </div>;
}
