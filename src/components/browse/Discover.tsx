import { useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { Bookmark, Film, RefreshCw } from 'lucide-react';
import { useLibraryStore } from '../../store/useLibraryStore';
import { playTargetFor } from '../../store/selectors';
import { listSavedBrowseTitles, recommendationFeedback, setSavedBrowseTitle } from '../../services/db';
import { playItem } from '../../services/player';
import type { CatalogFilters, CatalogList, SearchResult } from '../../services/tmdb';
import type { BrowseEntry, BrowseEpisodeSelection, SavedBrowseTitle } from '../../types/browse';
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
const GRID = 'grid grid-cols-3 gap-x-4 gap-y-7 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 2xl:grid-cols-7';
const titleKey = (item: SearchResult) => `${item.kind}:${item.id}`;
type View = 'discover' | 'explore' | 'saved' | 'ratings';
// A save can outlive the Browse view. Reopening must read after it settles.
const pendingSaves = new Map<number, Promise<void>>();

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
  if (profile?.maturity !== 'all' || profileGate) return <RestrictedProfileNotice title="Browse" action="browse titles and torrent sources" />;
  return <BrowseCatalog key={profile.id} profileId={profile.id} />;
}

type BrowseKind = 'movie' | 'tv' | 'music';

/** Movies and TV shows come from TMDB; Music has its own catalogue and look. */
function BrowseCatalog({ profileId }: { profileId: number }) {
  const entry = useLibraryStore(s => s.browseEntry);
  const [kind, setKind] = useSectionState<BrowseKind>('kind', () => entry?.item.kind ?? 'movie');
  useEffect(() => { if (entry) setKind(entry.item.kind); }, [entry]);
  const memory = useSection();
  const page = <motion.div key={kind} variants={fade} initial="initial" animate="animate">
    {kind === 'music' ? <MusicBrowse /> : <VideoCatalog profileId={profileId} kind={kind} />}
  </motion.div>;
  return <div className="pt-[68px]">
    <nav aria-label="Browse libraries" data-nav-fixed="" className="sticky top-[68px] z-40 flex h-[52px] items-center justify-center border-b border-white/[0.07] bg-nf-bg/95 backdrop-blur-lg">
      <BrowseTabs<BrowseKind> primary ariaLabel="Browse" value={kind} onChange={setKind}
        options={[{ value: 'movie', label: 'Movies' }, { value: 'tv', label: 'TV shows' }, { value: 'music', label: 'Music' }]} />
    </nav>
    {memory ? <SectionMemory key={kind} section={`browse:${profileId}:${kind}`}>{page}</SectionMemory> : page}
  </div>;
}

function VideoCatalog({ profileId, kind }: { profileId: number; kind: 'movie' | 'tv' }) {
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
  const [view, setView] = useSectionState<View>('videoView', 'discover');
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
  const perPage = useItemsPerRow() + 1;
  const [savedTitles, setSavedTitles] = useState<SavedBrowseTitle[] | null>(null);
  const [savedError, setSavedError] = useState('');
  const [saving, setSaving] = useState(false);
  const [selected, setSelected] = useState<BrowseEntry | null>(null);
  const [sourceOpen, setSourceOpen] = useState(false);
  const sentinel = useRef<HTMLDivElement>(null);
  const canDiscover = !!settings.tmdb_api_key;
  const feed = useCatalogFeed(kind, list, collection ? '' : query, settings.tmdb_api_key, profileId, !collection && !home,
    view === 'explore' && Object.keys(filters).length ? filters : undefined);
  const location = useCategoryLocation();
  const discovery = useDiscovery(kind, home && canDiscover, savedTitles ?? (savedError ? EMPTY : null), !!location[0]);
  const category = useRowCategory('browse', !canDiscover ? [] : discovery.loading ? null : discovery.rows, location, !!selected || sourceOpen, row => row.key);
  const picks = discovery.rows[0]?.items ?? [];
  const normalizedQuery = query.trim().toLocaleLowerCase();
  // Keep explicit searches, saved titles and ratings accessible even if the
  // provider has no art. For Explore, skip unfinished catalogue entries.
  const explore = useMemo(() => searching ? feed.items : feed.items.filter(item =>
    (item.poster || item.backdrop) && item.title.trim() && item.title !== 'Untitled' && item.year), [feed.items, searching]);
  const data: SavedBrowseTitle[] = collection ? (ratings ? feedback.map(f => f.item) : savedTitles ?? []).filter((item) => item.title.toLocaleLowerCase().includes(normalizedQuery)) : home ? picks : explore;
  const loading = ratings ? false : savedOnly ? savedTitles === null && !savedError : home ? discovery.loading : feed.loading;
  const stale = !home && !collection && feed.stale;
  const error = ratings ? ratingsError : savedOnly ? savedError : home ? discovery.failed ? 'Could not refresh recommendations.' : '' : feed.error;
  const savedById = useMemo(() => new Map(savedTitles?.map(i => [titleKey(i), i])), [savedTitles]);
  const isSaved = (item: SearchResult, selection?: BrowseEpisodeSelection) => {
    const saved = savedById.get(titleKey(item));
    return !!saved && (!selection || (saved.selection?.season === selection.season && saved.selection?.episode === selection.episode));
  };

  useEffect(() => {
    let active = true;
    setSavedError('');
    const pending = pendingSaves.get(profileId);
    const load = pending
      ? pending.catch(() => {}).then(() => listSavedBrowseTitles(profileId))
      : listSavedBrowseTitles(profileId);
    void load.then((titles) => {
      if (active) setSavedTitles(titles);
    }).catch(() => {
      if (active) setSavedError('Could not load your saved Browse titles.');
    });
    return () => { active = false; };
  }, [profileId, savedRetry]);

  const toggleSave = async (item: SearchResult, selection?: BrowseEpisodeSelection) => {
    if (pendingSaves.has(profileId) || !savedTitles) return;
    const add = !isSaved(item, selection);
    const savedTitle = selection ? { ...item, selection } : item;
    setSaving(true);
    try {
      const write = setSavedBrowseTitle(profileId, savedTitle, add);
      pendingSaves.set(profileId, write);
      await write;
      setSavedTitles((titles) => {
        const remaining = (titles ?? []).filter((entry) => titleKey(entry) !== titleKey(item));
        return add ? [savedTitle, ...remaining] : remaining;
      });
    } catch {
      useLibraryStore.getState().toast('Could not update your saved Browse titles. Try again.', 'error');
    } finally {
      pendingSaves.delete(profileId);
      setSaving(false);
    }
  };

  useEffect(() => { setSelected(null); }, [kind, list, query, view]);
  useEffect(() => {
    if (!browseEntry || browseEntry.item.kind !== kind) return;
    setSelected(browseEntry);
    useLibraryStore.getState().clearBrowseEntry();
  }, [browseEntry, kind]);
  useEffect(() => {
    const target = sentinel.current;
    if (!target || typeof IntersectionObserver === 'undefined' || home || collection || loading || error || selected || sourceOpen || !feed.page || feed.page >= feed.pages) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) feed.loadMore();
    }, { rootMargin: '0px 0px 320px 0px' });
    observer.observe(target);
    return () => observer.disconnect();
  }, [home, collection, loading, error, selected, sourceOpen, feed.page, feed.pages, feed.loadMore]);
  useEffect(() => () => cancelSourceBrowser(), []);

  const visibleFeed = collection || canDiscover;
  // Reuse the current kind's loaded billboard so tabs keep their position.
  // Opening Explore directly should never require loading recommendations.
  const discoverFeatured = canDiscover ? picks.filter(item => item.backdrop).slice(0, 5) : [];
  const savedFeatured = savedOnly ? (savedTitles ?? []).filter(item => item.backdrop).slice(0, 5) : [];
  const featured = searching ? [] : savedFeatured.length ? savedFeatured : discoverFeatured;
  const heroLoading = !featured.length && home && canDiscover && loading && !data.length;
  const hasHero = featured.length > 0 || heroLoading;
  const heroKey = featured.map(titleKey).join(',');
  const selectedRow = home && selected ? discovery.rows.find(row => row.items.some(item => titleKey(item) === titleKey(selected.item))) : undefined;
  const firstLoad = visibleFeed && loading && !data.length;
  const cardActions = useMemo<CatalogCardActions>(() => ({
    onOpen: (item, episode) => setSelected({ item, episode }),
    onPlay: (owned) => void playItem(owned),
  }), []);
  const poster = (item: SearchResult) => {
    const owned = ownedByTmdb.get(titleKey(item));
    const date = upcomingDate(item.releaseDate);
    const meta = [date ? 'Coming ' + date : item.year, item.genres?.[0], item.voteAverage > 0 && '★ ' + item.voteAverage.toFixed(1)].filter(Boolean).join(' · ');
    return <CatalogCard item={item} owned={owned} inLibrary={!!owned} meta={meta} saved={isSaved(item)} actions={cardActions} />;
  };
  return <div className="pb-20">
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
        <BrowseTabs<View> ariaLabel="Browse view" value={view}
          options={[{ label: 'Discover', value: 'discover' }, { label: 'Explore', value: 'explore' },
            { label: 'Watchlist', value: 'saved' }, { label: 'Ratings', value: 'ratings' }]}
          onChange={next => { setView(next); setQuery(''); }} />
        {visibleFeed && <BrowseSearch ariaLabel="Search titles to browse" value={query} onChange={value => {
          if (value.trim() && !searching && window.scrollY) window.scrollTo({ top: 0, behavior: 'instant' });
          setQuery(value);
        }}
          placeholder={ratings ? 'Search your ratings' : savedOnly ? 'Search your Watchlist' : kind === 'movie' ? 'Search movies' : 'Search TV shows'} />}
      </div>
      {!visibleFeed && <div>
        <p className="my-5 text-nf-secondary">Connect TMDB under Ratings &amp; Data in Settings to discover movies and TV shows.</p>
        <button className="nf-btn-red" onClick={() => useLibraryStore.getState().setSettingsOpen(true, 'ratings')}>Connect TMDB</button>
      </div>}
      <motion.div key={view} variants={fade} initial="initial" animate="animate">
        {view === 'explore' && canDiscover && <ExploreFilters searching={searching} kind={kind} filters={filters} setFilters={setFilters} list={list} setList={setList} />}
        {visibleFeed && error && <div role="alert" className="mb-6 flex items-center gap-3 rounded border border-white/15 bg-white/5 p-4 text-sm text-white/70"><span>{!collection && data.length ? (feed.page ? 'Could not load more titles. ' : 'Showing cached titles. ') : ''}{error}</span><button className="nf-btn-ghost ml-auto" onClick={collection ? () => setSavedRetry((value) => value + 1) : home ? discovery.retry : feed.retry}><RefreshCw className="h-4 w-4" />Retry</button></div>}
        {firstLoad
          ? <SkeletonStatus label="Loading titles…">{home ? <div className="-mx-[4.348%]"><RowSkeleton perPage={perPage} shape="portrait" /></div> : <PosterGridSkeleton count={14} className={GRID} />}</SkeletonStatus>
          : home && visibleFeed ? (
            <div className="-mx-[4.348%]">
              {discovery.rows.map(row => (
                <Slider memoryKey={row.key} key={row.key} shape="portrait" title={row.title} count={row.items.length} perPage={perPage}
                  onSeeAll={row.loadPage || row.items.length > perPage ? () => category.showAll(row.key) : undefined}
                  onNearEnd={row.loadPage ? () => prefetchShelf(row) : undefined}
                  itemKey={i => titleKey(row.items[i])} renderItem={i => poster(row.items[i])} />
              ))}
            </div>
          ) : <div aria-busy={stale || undefined} className={`transition-opacity duration-300 ${stale ? 'opacity-50' : ''}`}>
            {visibleFeed && <PosterGrid items={data} itemKey={titleKey} renderItem={item => {
              const owned = ownedByTmdb.get(`${item.kind}:${item.id}`);
              const selection = savedOnly ? item.selection : undefined;
              const target = savedOnly && owned && !selection ? playTargetFor(owned, episodes, blocked) : null;
              const releaseDate = savedOnly ? upcomingDate(item.releaseDate) : null;
              const inLibrary = !!owned && (!selection || !!episodes.get(owned.id)?.some((entry) => entry.season_number === selection.season && entry.episode_number === selection.episode));
              return <CatalogCard key={titleKey(item)} item={item} selection={selection} owned={owned} inLibrary={inLibrary}
                resume={target ? (target.startTime > 0 ? 'Resume' : 'Play') : undefined}
                saved={isSaved(item, selection)}
                meta={ratings ? labels.get(titleKey(item)) ?? '' : selection ? `Season ${selection.season} · Episode ${selection.episode}` : [releaseDate ? `Coming ${releaseDate}` : item.year, item.kind === 'movie' ? 'Movie' : 'TV show', item.genres?.[0]].filter(Boolean).join(' · ')}
                actions={cardActions} />;
            }} />}
          </div>}
        {visibleFeed && loading && !firstLoad && !stale && <LoadingState inline label="Loading titles…" className="justify-center py-12" />}
        {visibleFeed && !loading && !stale && !error && !data.length && <div className="py-20 text-center text-white/50">
          {savedOnly ? <Bookmark className="mx-auto mb-4 h-10 w-10" /> : <Film className="mx-auto mb-4 h-10 w-10" />}
          {ratings && !normalizedQuery ? 'Rate a movie or show to personalize Discover.' : savedOnly && !normalizedQuery ? 'Add a title to your Watchlist to find it here.' : feed.page < feed.pages && !home && !collection ? 'No matches on the pages searched so far.' : 'No titles found.'}
        </div>}
        {!home && !collection && !loading && !error && feed.page > 0 && feed.page < feed.pages && (
          feed.manual || !data.length || typeof IntersectionObserver === 'undefined'
            ? <button type="button" className="nf-btn-ghost mx-auto my-6 flex" onClick={feed.loadMore}>{feed.manual ? 'Search more titles' : 'Show more'}</button>
            : <div ref={sentinel} aria-hidden="true" className="h-1" />
        )}
      </motion.div>
    </section>
    </>}
    {selected && <CatalogTitle key={titleKey(selected.item)} item={selected.item} reason={selectedRow?.reasons?.[selected.item.id]} initialEpisode={selected.episode} suspended={sourceOpen}
      save={{ isSaved: (selection) => isSaved(selected.item, selection), pending: savedTitles === null || saving, onToggle: (item, selection) => void toggleSave(item, selection) }}
      onClose={() => setSelected(null)} onSource={() => setSourceOpen(true)} />}
    {sourceOpen && <SourceSettings onClose={() => setSourceOpen(false)} />}
  </div>;
}
