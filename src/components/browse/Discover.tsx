import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { Bookmark, Film, RefreshCw, Settings2, ShieldCheck } from 'lucide-react';
import { useLibraryStore } from '../../store/useLibraryStore';
import { playTargetFor } from '../../store/selectors';
import { listSavedBrowseTitles, recommendationFeedback, setSavedBrowseTitle } from '../../services/db';
import { playItem } from '../../services/player';
import type { CatalogFilters, CatalogList, SearchResult } from '../../services/tmdb';
import type { BrowseEntry, BrowseEpisodeSelection, SavedBrowseTitle } from '../../types/browse';
import useCatalogFeed from '../../hooks/useCatalogFeed';
import { cancelSourceBrowser, validateSourceUrl } from '../../services/browse';
import ExploreFilters from './ExploreFilters';
import { Slider, useItemsPerRow } from '../home/MediaRow';
import { tasteChanged, useDiscovery } from '../../hooks/useDiscovery';
import Modal from '../live/LiveDialog';
import SegmentedControl from '../common/SegmentedControl';
import SearchField from '../common/SearchField';
import { LoadingState, RestrictedProfileNotice } from '../common/States';
import { errorMessage } from '../../lib/errors';
import CatalogTitle from './CatalogTitle';
import DiscoverHero from './DiscoverHero';
import CatalogCard, { type CatalogCardActions } from './CatalogCard';
import { BillboardSkeleton, PosterGridSkeleton, RowSkeleton, SkeletonStatus } from '../common/Skeleton';
import { useSectionState } from '../../lib/sectionMemory';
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
  const [kind, setKind] = useSectionState<BrowseKind>('kind', 'movie');
  const choose = (next: BrowseKind) => {
    // Music has its own layout: move to it (and back) from the top of the page.
    if (next !== kind) window.scrollTo({ top: 0, behavior: 'instant' });
    setKind(next);
  };
  const kindControl = <SegmentedControl slide={false} ariaLabel="Browse" value={kind} onChange={choose}
    options={[{ value: 'movie', label: 'Movies' }, { value: 'tv', label: 'TV shows' }, { value: 'music', label: 'Music' }]} />;
  // A short fade between the video and music layouts instead of a jump.
  return <AnimatePresence mode="wait" initial={false}>
    <motion.div key={kind === 'music' ? 'music' : 'video'} variants={fade} initial="initial" animate="animate" exit="exit">
      {kind === 'music' ? <MusicBrowse kindControl={kindControl} /> : <VideoCatalog profileId={profileId} kind={kind} kindControl={kindControl} />}
    </motion.div>
  </AnimatePresence>;
}

function VideoCatalog({ profileId, kind, kindControl }: { profileId: number; kind: 'movie' | 'tv'; kindControl: ReactNode }) {
  const settings = useLibraryStore((s) => s.settings);
  const items = useLibraryStore((s) => s.items);
  // Which feed titles are already in the library, looked up by TMDB id (not a search per card).
  const ownedByTmdb = useMemo(() => new Map(items.filter((i) => i.tmdbId != null).map((i) => [`${i.kind}:${i.tmdbId}`, i])), [items]);
  const episodes = useLibraryStore((s) => s.episodesBySeries);
  const blocked = useLibraryStore((s) => s.blockedDownloads);
  const browseEntry = useLibraryStore((s) => s.browseEntry);
  // Coming back to Browse returns to the same list, search and view.
  const movies = useSectionState<CatalogList>('movieList', 'trending');
  const shows = useSectionState<CatalogList>('tvList', 'trending');
  const [list, setList] = kind === 'movie' ? movies : shows;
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
  const movieFilters = useSectionState<CatalogFilters>('movieFilters', {});
  const tvFilters = useSectionState<CatalogFilters>('tvFilters', {});
  const [filters, setFilters] = kind === 'movie' ? movieFilters : tvFilters;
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
  const discovery = useDiscovery(kind, home && canDiscover, savedTitles ?? (savedError ? EMPTY : null));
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
    if (!browseEntry) return;
    setSelected(browseEntry);
    useLibraryStore.getState().clearBrowseEntry();
  }, [browseEntry]);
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
  return <div className="pb-20">
    {hasHero && <div className="relative">
      <AnimatePresence initial={false} mode="popLayout">
        <motion.div key={heroLoading ? 'loading' : heroKey} variants={fade} initial="initial" animate="animate" exit="exit" className="w-full">
          {heroLoading ? <BillboardSkeleton browse /> : <DiscoverHero
            key={`${profileId}:${heroKey}`}
            titles={featured}
            reasons={home ? discovery.rows[0]?.reasons : undefined}
            blocked={!!selected || sourceOpen}
            onSelect={(item) => setSelected({ item })}
          />}
        </motion.div>
      </AnimatePresence>
    </div>}
    <section className={`relative z-10 flow-root px-[4%] ${hasHero ? '-mt-24' : 'pt-[108px]'}`}>
      <div className="mb-6 flex flex-wrap items-center justify-between gap-4">
        <div className="flex flex-wrap items-center gap-4">
          <h2 className="text-3xl font-bold">Browse</h2>
          <SegmentedControl<View> slide={false} ariaLabel="Browse view" size="sm" value={view}
            options={[{ label: 'Discover', value: 'discover' }, { label: 'Explore', value: 'explore' },
              { label: 'Your ratings', value: 'ratings' },
              { label: 'Watchlist', value: 'saved', icon: <Bookmark aria-hidden="true" className="h-4 w-4" /> }]}
            onChange={(next) => { setView(next); setQuery(''); }} />
        </div>
        <button className="nf-btn-ghost text-sm" onClick={() => setSourceOpen(true)}><ShieldCheck className="h-4 w-4" />{settings.browse_source_url ? 'Source settings' : 'Add torrent source'}<Settings2 className="h-4 w-4" /></button>
      </div>
      {!visibleFeed && <div>
        {kindControl}
        <p className="my-5 text-nf-secondary">Connect TMDB under Ratings &amp; Data in Settings to discover movies and TV shows.</p>
        <button className="nf-btn-red" onClick={() => useLibraryStore.getState().setSettingsOpen(true, 'ratings')}>Connect TMDB</button>
      </div>}
      {visibleFeed && <div className="mb-7 flex min-h-[46px] flex-wrap items-center gap-4">
        {ratings ? <p className="text-sm text-white/60">Open a title to change or remove your rating.</p> : savedOnly ? <p className="text-sm text-white/55">Saved for later. These titles stay separate from My List in your library.</p> : kindControl}
        <SearchField className="ml-auto min-w-[220px]" inputClassName="w-60 scroll-mt-24" ariaLabel="Search titles to browse" value={query} onChange={setQuery} placeholder={ratings ? 'Search your ratings' : savedOnly ? 'Search saved titles' : kind === 'movie' ? 'Search movies' : 'Search TV shows'} />
      </div>}
      <motion.div key={view} variants={fade} initial="initial" animate="animate">
        {view === 'explore' && canDiscover && <ExploreFilters searching={searching} kind={kind} filters={filters} setFilters={setFilters} list={list} setList={setList} />}
        {visibleFeed && error && <div role="alert" className="mb-6 flex items-center gap-3 rounded border border-white/15 bg-white/5 p-4 text-sm text-white/70"><span>{!collection && data.length ? (feed.page ? 'Could not load more titles. ' : 'Showing cached titles. ') : ''}{error}</span><button className="nf-btn-ghost ml-auto" onClick={collection ? () => setSavedRetry((value) => value + 1) : home ? discovery.retry : feed.retry}><RefreshCw className="h-4 w-4" />Retry</button></div>}
        {firstLoad
          ? <SkeletonStatus label="Loading titles…">{home ? <div className="-mx-[4.348%]"><RowSkeleton perPage={perPage} shape="portrait" /></div> : <PosterGridSkeleton count={14} className={GRID} />}</SkeletonStatus>
          : home && visibleFeed ? (
            <div className="-mx-[4.348%]">
              {discovery.rows.map(row => (
                <Slider memoryKey={['browse', profileId, kind, row.title].join(':')} key={kind + row.title + row.items[0].id} title={row.title} count={row.items.length} perPage={perPage}
                  itemKey={i => titleKey(row.items[i])} renderItem={i => {
                    const item = row.items[i];
                    const owned = ownedByTmdb.get(titleKey(item));
                    const date = upcomingDate(item.releaseDate);
                    const meta = [date ? 'Coming ' + date : item.year, item.genres?.[0], item.voteAverage > 0 && '★ ' + item.voteAverage.toFixed(1)].filter(Boolean).join(' · ') || (item.kind === 'movie' ? 'Movie' : 'TV show');
                    return <CatalogCard item={item} owned={owned} inLibrary={!!owned} meta={meta} saved={isSaved(item)}
                      actions={cardActions} />;
                  }} />
              ))}
            </div>
          ) : <div aria-busy={stale || undefined} className={`${GRID} transition-opacity duration-300 ${stale ? 'opacity-50' : ''}`}>
            {visibleFeed && data.map((item) => {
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
            })}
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
    {selected && <CatalogTitle key={titleKey(selected.item)} item={selected.item} reason={selectedRow?.reasons?.[selected.item.id]} initialEpisode={selected.episode} suspended={sourceOpen}
      save={{ isSaved: (selection) => isSaved(selected.item, selection), pending: savedTitles === null || saving, onToggle: (item, selection) => void toggleSave(item, selection) }}
      onClose={() => setSelected(null)} onSource={() => setSourceOpen(true)} />}
    {sourceOpen && <SourceSettings onClose={() => setSourceOpen(false)} />}
  </div>;
}

function SourceSettings({ onClose }: { onClose: () => void }) {
  const source = useLibraryStore((s) => s.settings.browse_source_url);
  const [url, setUrl] = useState(source);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const save = async () => {
    try {
      setSaving(true); setError('');
      const origin = url.trim() ? validateSourceUrl(url) : '';
      await useLibraryStore.getState().updateSettings({ browse_source_url: origin });
      cancelSourceBrowser(); onClose();
    } catch (e) { setError(errorMessage(e)); }
    finally { setSaving(false); }
  };
  return <Modal title={source ? 'Source settings' : 'Connect a source'} onClose={onClose}>
    <p className="mb-5 text-sm leading-relaxed text-white/60">Enter the HTTPS address of your supported torrent site. TruongFlix uses it to find copies when you play or download. Library playback works without a source.</p>
    <label className="mb-2 block text-sm" htmlFor="source-address">Website address</label>
    <input id="source-address" type="url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://your-source.example" className="w-full rounded border border-white/20 bg-black/50 px-4 py-3 text-sm outline-none focus:border-white/60" />
    <p className="mt-4 flex items-center gap-2 text-xs text-white/55"><ShieldCheck className="h-4 w-4 shrink-0" />Only access content you have permission to use. Torrent peers can see your IP address. Play uses temporary storage and Download saves files to your library.</p>
    {error && <p role="alert" className="mt-4 text-sm text-red-300">{error}</p>}
    <div className="mt-7 flex justify-end gap-3"><button className="nf-btn-ghost" onClick={onClose}>Cancel</button><button className="nf-btn-red" disabled={saving || (!source && !url.trim())} onClick={() => void save()}>{saving ? 'Saving…' : source ? 'Save source' : 'Connect source'}</button></div>
  </Modal>;
}
