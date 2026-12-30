import { useGamesStore } from '../jobs';
import { libraryCard } from './LibraryViews';
import { isAdmin } from '../../services/profilelock';
import { useLibraryStore } from '../../store/useLibraryStore';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { useReducedMotion } from 'framer-motion';
import { Gamepad2, Info, Loader2, RefreshCw, Settings2, Shuffle } from 'lucide-react';
import { errorMessage } from '../../lib/errors';
import { fetchGame, fetchGenreGames, fetchNewest, searchGames } from '../source';
import { discoverGames, distinctPosts, type BrowseRow } from '../discovery';
import Dropdown from '../../components/common/Dropdown';
import useGameCatalog from './useGameCatalog';
import type { GameCard, GameDetail, LibraryGame } from '../types';
import { PrimaryAction } from './actions';
import FeaturedControls from '../../components/home/FeaturedControls';
import { useBannerVisibility } from '../../components/home/useBannerTrailer';
import GameBillboard, { GameBillboardSkeleton } from './GameBillboard';
import useRowCategory, { useCategoryLocation } from '../../hooks/useRowCategory';
import { GameCategory, GameGrid, GameRow, GameRowSkeleton, POSTER_GRID } from './GamePoster';
import { PosterGridSkeleton, SkeletonStatus } from '../../components/common/Skeleton';

const ROTATE_MS = 12_000;
export interface GameOpeners {
  onOpen: (game: GameCard) => void;
  onDownload: (detail: GameDetail) => void;
  onInstall: (game: LibraryGame) => void;
}

/** Daily mix of popular and recently added games. */
function FeaturedGames({ origin, games, label, blocked, onOpen, onDownload, onInstall }: GameOpeners & {
  origin: string;
  games: GameCard[];
  label: string;
  blocked: boolean;
}) {
  const [index, setIndex] = useState(0);
  const [rotation, setRotation] = useState<boolean | null>(null);
  const [details, setDetails] = useState<Record<string, GameDetail>>({});
  const reducedMotion = useReducedMotion();
  const visible = useBannerVisibility(blocked);
  const rotating = rotation ?? !reducedMotion;
  const actions = useRef<HTMLDivElement>(null);
  const count = games.length;
  const position = index % count;
  const game = games[position];
  const detail = 'magnet' in game ? game as GameDetail : details[game.slug] ?? null;
  const move = useCallback((step: number) => setIndex((i) => (i + step + count) % count), [count]);

  useEffect(() => {
    if (detail) return;
    let active = true;
    void fetchGame(origin, game.slug).then((d) => { if (active && d) setDetails((m) => ({ ...m, [game.slug]: d })); }).catch(() => {});
    return () => { active = false; };
  }, [origin, game.slug, detail]);

  useEffect(() => {
    if (!rotating || count < 2 || !visible) return;
    const timer = window.setInterval(() => {
      if (!actions.current?.contains(document.activeElement)) move(1);
    }, ROTATE_MS);
    return () => window.clearInterval(timer);
  }, [rotating, count, visible, move]);

  return (
    <div ref={actions}>
      <GameBillboard
        id={game.slug}
        title={game.title}
        detail={detail}
        cover={game.cover}
        eyebrow={label}
        overview={detail?.description}
        actions={<>
          <PrimaryAction slug={game.slug} detail={detail} size="xl" onDownload={() => detail && onDownload(detail)} onInstall={onInstall} />
          <button data-nav-autofocus="" onClick={() => onOpen(detail ?? game)} className="nf-btn-info text-lg"><Info className="h-7 w-7" />More Info</button>
        </>}
        controls={<FeaturedControls item="game" rotating={rotating} onRotate={setRotation} move={move} position={position} count={count} />}
      />
    </div>
  );
}

export function NoSource({ onOpenSettings }: { onOpenSettings: () => void }) {
  return (
    <section className="relative flex h-[85vh] min-h-[520px] items-center overflow-hidden px-[4%]">
      <div className="absolute inset-0 bg-[radial-gradient(ellipse_at_top_left,rgba(229,9,20,0.25),transparent_55%),radial-gradient(ellipse_at_bottom_right,rgba(229,9,20,0.12),transparent_50%)]" />
      <div className="relative max-w-xl space-y-5">
        <Gamepad2 aria-hidden="true" className="h-12 w-12 text-white/70" />
        <h2 className="text-5xl font-black leading-tight">Add a game source</h2>
        <p className="text-lg text-nf-secondary">Connect a source to browse and download games on this PC.</p>
        <button className="nf-btn-play text-lg" onClick={onOpenSettings}><Settings2 className="h-6 w-6" />Add game source</button>
      </div>
    </section>
  );
}

function ErrorBar({ error, onRetry }: { error: string; onRetry: () => void }) {
  return (
    <div role="alert" className="mx-[4%] mb-6 flex items-center gap-3 rounded border border-white/15 bg-white/5 p-4 text-sm text-white/70">
      <span>{error}</span>
      <button className="nf-btn-ghost ml-auto" onClick={onRetry}><RefreshCw className="h-4 w-4" />Retry</button>
    </div>
  );
}

export default function GameBrowse({ origin, query, blocked, toolbar, onOpenSettings, onSearching, ...openers }: GameOpeners & {
  toolbar?: HTMLDivElement | null;
  origin: string;
  query: string;
  blocked: boolean;
  onOpenSettings: () => void;
  onSearching: (searching: boolean) => void;
}) {
  const games = useGamesStore(s => s.games);
  const { catalog, seed, loading, shuffle, error, retry } = useGameCatalog(origin, !!query.trim());
  const discovery = useMemo(() => catalog && discoverGames(catalog, games, seed), [catalog, games, seed]);
  const rows = discovery?.rows ?? null;
  const [results, setResults] = useState<{ query: string; games: GameDetail[]; page: number; pages: number } | null>(null);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState('');
  const [searchRetry, setSearchRetry] = useState(0);
  const generation = useRef(0);

  useEffect(() => { onSearching(searching); }, [searching, onSearching]);

  useEffect(() => {
    const q = query.trim();
    setSearchError('');
    setResults(null);
    if (!q || !origin) return;
    const current = generation.current;
    const timer = window.setTimeout(() => {
      setSearching(true);
      searchGames(origin, q, 1)
        .then(r => { if (current === generation.current) setResults({ query: q, games: distinctPosts(r.games), page: 1, pages: r.totalPages }); })
        .catch(e => { if (current === generation.current) setSearchError(errorMessage(e)); })
        .finally(() => { if (current === generation.current) setSearching(false); });
    }, 400);
    return () => { generation.current++; window.clearTimeout(timer); setSearching(false); };
  }, [query, origin, searchRetry]);

  const loadMore = async () => {
    if (!results || searching || results.query !== query.trim()) return;
    const current = generation.current;
    setSearching(true);
    setSearchError('');
    try {
      const next = await searchGames(origin, results.query, results.page + 1);
      if (current !== generation.current) return;
      const games = distinctPosts([...results.games, ...next.games]);
      setResults({ ...results, games, page: results.page + 1, pages: next.totalPages });
    } catch (e) {
      if (current === generation.current) setSearchError(errorMessage(e));
    } finally {
      if (current === generation.current) setSearching(false);
    }
  };

  const { selected, showAll, back, goBack } = useRowCategory('games', rows, useCategoryLocation('browseCategory:' + origin), blocked || !!query.trim());
  const openedFromMenu = useRef(false);
  useLayoutEffect(() => {
    if (!selected && openedFromMenu.current) {
      openedFromMenu.current = false;
      toolbar?.querySelector<HTMLButtonElement>('[aria-haspopup="listbox"]')?.focus({ preventScroll: true });
    }
  }, [selected, toolbar]);
  const admin = useLibraryStore(s => isAdmin(s.activeProfile));
  if (!origin && !query.trim() && !admin) return <p className="px-[4%] pt-48">Ask an admin to connect a games source.</p>;
  if (!origin && !query.trim()) return <NoSource onOpenSettings={onOpenSettings} />;

  if (query.trim()) {
    const matches = games.filter(g => g.title.toLowerCase().includes(query.trim().toLowerCase())).map(libraryCard);
    const local = new Set(matches.map(g => g.slug));
    const online = results?.query === query.trim() ? results.games.filter(g => !local.has(g.slug)) : [];
    return (
      <section className="min-h-screen px-[4%] pb-16 pt-7">
        {searchError && <ErrorBar error={searchError} onRetry={() => results ? void loadMore() : setSearchRetry(n => n + 1)} />}
        <h2 className="mb-6 text-[clamp(1.4rem,2.2vw,2.2rem)] font-semibold">
          Games matching “{query.trim()}”
        </h2>
        {!!matches.length && <GameGrid games={matches} openers={openers} />}
        {!matches.length && (!origin || results && !online.length) && !searching
          ? <p className="pt-10 text-center text-lg text-nf-secondary">Your search for “{query.trim()}” did not match any games.</p>
          : !!online.length && (
            <div className="mt-6"><GameGrid games={online} openers={openers} /></div>
          )}
        {origin && !results && !searchError && <SkeletonStatus label="Searching games…"><PosterGridSkeleton count={14} className={POSTER_GRID} /></SkeletonStatus>}
        {results && results.page < results.pages && (
          <div className="mt-10 flex justify-center">
            <button className="nf-btn-ghost" disabled={searching} onClick={() => void loadMore()}>{searching && <Loader2 className="h-4 w-4 animate-spin" />}Load more</button>
          </div>
        )}
      </section>
    );
  }

  if (selected) return <BrowseCategory key={selected.title} origin={origin} row={selected} blocked={blocked}
    openers={openers} back={back} goBack={goBack} />;

  const featured = discovery?.featured ?? [];
  const skeleton = !rows && !error;
  const tools = rows?.length ? <>
    <Dropdown ariaLabel="Browse games by category or genre" value="" align="right"
      onChange={title => { if (title) { openedFromMenu.current = true; showAll(title); } }}
      options={[{ value: '', label: 'Browse games' }, ...rows.map(row => ({ value: row.title, label: row.title }))]} />
    {discovery?.canShuffle &&
      <button type="button" className="nf-circle-btn h-10 w-10" aria-label="Shuffle game picks" title="Shuffle game picks"
        aria-disabled={loading} onClick={() => void shuffle()}>
        {loading ? <Loader2 className="h-5 w-5 animate-spin" /> : <Shuffle className="h-5 w-5" />}
      </button>}
  </> : null;

  return (
    <div>
      {toolbar && createPortal(tools, toolbar)}
      {skeleton ? <GameBillboardSkeleton />
        : featured.length > 0 ? <FeaturedGames key={seed} origin={origin} games={featured} label="Featured games" blocked={blocked} {...openers} />
          : <div className="pt-[148px]" />}
      <div className={'relative z-10 flow-root pb-16 ' + (skeleton || featured.length ? '-mt-32' : '')}>
        {error && <ErrorBar error={error} onRetry={retry} />}
        {skeleton
          ? <><GameRowSkeleton /><GameRowSkeleton /></>
          : rows?.filter(row => row.preview.length).map(row => <GameRow key={row.title} title={row.title}
              games={row.preview} openers={openers} onSeeAll={() => showAll(row.title)}
              hasMore={row.games.length > row.preview.length || (row.page ?? 0) < (row.pages ?? 0)} />)}
      </div>
    </div>
  );
}

/** Category paging is isolated from the homepage, even when a different grid opens mid-request. */
function BrowseCategory({ origin, row, blocked, openers, back, goBack }: {
  origin: string; row: BrowseRow; blocked: boolean; openers: GameOpeners;
  back: RefObject<HTMLButtonElement>; goBack: () => void;
}) {
  const [results, setResults] = useState(row);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef(false);
  const autoLoad = useRef(true);
  const more = useRef<HTMLDivElement>(null);
  const nextPage = useCallback(async () => {
    if (results.page == null || !results.pages || results.page >= results.pages || pending.current) return;
    pending.current = true;
    setLoading(true);
    setError('');
    try {
      const page = results.page + 1;
      const next = results.tag ? await fetchGenreGames(origin, results.tag, page) : await fetchNewest(origin, page);
      const games = distinctPosts([...results.games, ...next.games]);
      // Some sources repeat the first page. Keep manual paging available without a request loop.
      autoLoad.current = games.length > results.games.length;
      setResults({ ...results, games, page, pages: next.totalPages });
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setLoading(false);
      pending.current = false;
    }
  }, [origin, results]);

  const hasMore = (results.page ?? 0) < (results.pages ?? 0);
  useEffect(() => {
    if (!hasMore || blocked || loading || error) return;
    if (results.page === 0) { void nextPage(); return; }
    const target = more.current;
    if (!target || !autoLoad.current || !results.games.length || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) void nextPage();
    }, { rootMargin: '500px' });
    observer.observe(target);
    return () => observer.disconnect();
  }, [hasMore, nextPage, results, blocked, loading, error]);

  return (
    <GameCategory title={row.title} games={results.games} openers={openers} back={back} goBack={goBack}>
      {!hasMore && !results.games.length && <p className="text-nf-secondary">No games in this category.</p>}
      {hasMore && (
        <div className="mt-8 flex flex-col items-center gap-3" ref={more}>
          {error && <p role="alert" className="text-sm text-nf-secondary">{error}</p>}
          <button className="nf-btn-ghost" disabled={loading} onClick={() => void nextPage()}>
            {loading ? 'Loading…' : error ? 'Retry' : 'Load more'}
          </button>
        </div>
      )}
    </GameCategory>
  );
}
