import { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, FolderOpen, Magnet, RefreshCw } from 'lucide-react';
import type { MediaItem, TorrentItem } from '../../types/media';
import { useLibraryStore, type View } from '../../store/useLibraryStore';
import { continueWatching, genreBuckets, seededShuffle } from '../../store/selectors';
import { runScan } from '../../services/scanner';
import { isActiveDownload, torrentForItem } from '../../services/torrents';
import HeroBillboard from './HeroBillboard';
import MediaCard from './MediaCard';
import MediaRow, { useItemsPerRow, type RowEntry } from './MediaRow';
import Top10Row from './Top10Row';
import PosterGrid from '../common/PosterGrid';
import useRowCategory, { useCategoryLocation } from '../../hooks/useRowCategory';

const SESSION_SEED = Math.floor(Math.random() * 100000);
const PRIORITY_GENRES = ['Action & Adventure', 'Sci-Fi', 'Drama', 'Comedy'];
const wrap = (items: MediaItem[]): RowEntry[] => items.map((item) => ({ item }));
const byNewest = (a: MediaItem, b: MediaItem) => b.createdAt.localeCompare(a.createdAt) || b.id - a.id;

/** Fields that change while something plays (every few seconds): no row but Continue Watching uses them. */
const PROGRESS_FIELDS = new Set(['progressSeconds', 'durationSeconds', 'watched', 'lastWatchedAt']);
function sameExceptProgress(a: MediaItem, b: MediaItem) {
  if (a === b) return true;
  for (const k of Object.keys(a) as (keyof MediaItem)[]) if (!PROGRESS_FIELDS.has(k) && a[k] !== b[k]) return false;
  return true;
}
/**
 * The library as the rows see it: the same array until something besides watch progress changes.
 * Progress updates every few seconds during playback used to rebuild and re-render every row.
 */
function useCatalog(items: MediaItem[]): MediaItem[] {
  const last = useRef(items);
  const prev = last.current;
  if (prev !== items && (prev.length !== items.length || prev.some((p, i) => !sameExceptProgress(p, items[i])))) last.current = items;
  return last.current;
}

function pickFeatured(items: MediaItem[], seed: number): MediaItem | null {
  const withArt = items.filter((i) => i.backdrop && i.overview);
  const withLogo = withArt.filter((i) => i.logo);
  const pool = withLogo.length ? withLogo : withArt.length ? withArt : items;
  if (!pool.length) return null;
  return seededShuffle(pool, seed)[0];
}

function EmptyLibrary() {
  const scan = useLibraryStore((s) => s.scan);
  const openSettings = useLibraryStore((s) => s.setSettingsOpen);
  const openAddTorrent = useLibraryStore((s) => s.openAddTorrent);
  const dirs = useLibraryStore((s) => s.settings.media_directories);
  return (
    <section className="relative flex h-[85vh] min-h-[520px] items-center overflow-hidden px-[4%]">
      <div className="absolute inset-0 bg-[radial-gradient(ellipse_at_top_left,rgba(229,9,20,0.25),transparent_55%),radial-gradient(ellipse_at_bottom_right,rgba(229,9,20,0.12),transparent_50%)]" />
      <div className="relative max-w-xl space-y-5">
        <h1 className="text-5xl font-black leading-tight">
          {scan.running ? 'Building your library…' : 'Your library is empty'}
        </h1>
        <p className="text-lg text-nf-secondary">
          {scan.running
            ? `Matching ${scan.total || ''} files with TMDB. Titles will appear here as they are identified.`
            : dirs.length
              ? 'Scan your media folders to fetch posters, logos and metadata for every movie and episode.'
              : 'Add the folders where your movies and TV shows live, then scan to build your TruongFlix library.'}
        </p>
        <div className="flex flex-wrap gap-3">
          <button onClick={() => runScan()} disabled={scan.running || !dirs.length} className="nf-btn-play text-lg disabled:opacity-50">
            <RefreshCw className={`h-6 w-6 ${scan.running ? 'animate-spin' : ''}`} />
            Scan Library
          </button>
          <button onClick={() => openSettings(true, 'library')} className="nf-btn-info text-lg">
            <FolderOpen className="h-6 w-6" />
            Media Folders
          </button>
          <button onClick={() => openAddTorrent()} className="nf-btn-info text-lg">
            <Magnet className="h-6 w-6" />
            Add Magnet / .torrent
          </button>
        </div>
      </div>
    </section>
  );
}

/** "Downloading Now": the only row that follows torrent progress, so the rest never rebuild on polls. */
function DownloadingRow({ items }: { items: MediaItem[] }) {
  // A key string keeps the selector stable while progress numbers tick.
  const last = useRef<{ items: MediaItem[]; torrents: TorrentItem[]; keys: string } | null>(null);
  const keys = useLibraryStore((s) => {
    if (!s.torrents.length) return '';
    if (last.current?.items === items && last.current.torrents === s.torrents) return last.current.keys;
    let out = '';
    for (const i of items) {
      const t = torrentForItem(i, s.torrents);
      if (t && isActiveDownload(t)) out += `${i.key}\n`;
    }
    last.current = { items, torrents: s.torrents, keys: out };
    return out;
  });
  const entries = useMemo(() => {
    const set = new Set(keys.split('\n'));
    return wrap(items.filter((i) => set.has(i.key)));
  }, [items, keys]);
  if (!entries.length) return null;
  return <MediaRow title="Downloading Now" entries={entries} />;
}

interface LibraryRow {
  title: string;
  entries: RowEntry[];
  all?: RowEntry[];
  top10?: MediaItem[];
}

/** Home / TV Shows / Movies pages: hero billboard + Netflix rows. */
export function BrowseView({ view }: { view: Extract<View, 'home' | 'tv' | 'movies'> }) {
  const allItems = useLibraryStore((s) => s.items);
  const episodesBySeries = useLibraryStore((s) => s.episodesBySeries);
  const blocked = useLibraryStore((s) => s.blockedDownloads);
  const imdbEnabled = useLibraryStore((s) => s.settings.imdb_enabled);
  const collections = useLibraryStore((s) => s.collections);

  const items = useMemo(
    () => (view === 'home' ? allItems : allItems.filter((i) => i.kind === (view === 'tv' ? 'tv' : 'movie'))),
    [allItems, view],
  );

  const catalog = useCatalog(items);
  const picked = useMemo(() => pickFeatured(catalog, SESSION_SEED + view.length), [catalog, view]);
  // Shown with its current progress, so the billboard's Play resumes where you are now.
  const featured = useMemo(() => (picked ? items.find((i) => i.key === picked.key) ?? picked : null), [picked, items]);

  // Continue Watching follows progress live; it's the only row that shows it.
  const continueRow = useMemo(
    (): LibraryRow => ({
      title: 'Continue Watching for You',
      entries: continueWatching(items, episodesBySeries, blocked).map((entry) => ({ item: entry.item, entry })),
    }),
    [items, episodesBySeries, blocked],
  );

  const catalogRows = useMemo(() => {
    const items = catalog;
    const out: LibraryRow[] = [];
    const noun = view === 'tv' ? 'TV Shows' : view === 'movies' ? 'Movies' : '';

    const recent = wrap([...items].sort(byNewest));
    out.push({ title: view === 'home' ? 'Recently Added' : `New ${noun} in Your Library`, entries: recent.slice(0, 24), all: recent });

    const score = (i: MediaItem) => (imdbEnabled && i.imdbRating != null ? i.imdbRating : i.voteAverage);
    const rated = items.filter((i) => i.matched && score(i) > 0).sort((a, b) => score(b) - score(a));
    const usesImdb = imdbEnabled && rated.slice(0, 10).every((i) => i.imdbRating != null);
    if (rated.length >= 3) {
      out.push({
        title:
          (view === 'home' ? 'Top 10 Highest Rated in Your Library' : `Top 10 ${noun} in Your Library`) +
          (usesImdb ? ' on IMDb' : ''),
        entries: [],
        top10: rated.slice(0, 10),
      });
    }

    if (view === 'home') {
      const myList = items.filter((i) => i.myList);
      out.push({ title: 'My List', entries: wrap(myList) });
      out.push({ title: 'TV Shows', entries: wrap(seededShuffle(items.filter((i) => i.kind === 'tv'), SESSION_SEED + 1)) });
      out.push({ title: 'Movies', entries: wrap(seededShuffle(items.filter((i) => i.kind === 'movie'), SESSION_SEED + 2)) });
    }

    // Franchise rows ("The Matrix Collection") in watch order, when you own at least two films.
    if (view !== 'tv') {
      const byCollection = new Map<number, MediaItem[]>();
      for (const i of items) if (i.kind === 'movie' && i.collectionId) byCollection.set(i.collectionId, [...(byCollection.get(i.collectionId) ?? []), i]);
      const groups = [...byCollection.entries()].filter(([, list]) => list.length >= 2);
      groups.sort((a, b) => b[1].length - a[1].length);
      for (const [id, list] of groups.slice(0, 6)) {
        const c = collections.find((x) => x.id === id);
        let order: number[] = [];
        try {
          order = c?.parts ? (JSON.parse(c.parts) as { tmdb_id: number }[]).map((p) => p.tmdb_id) : [];
        } catch {
          /* fall back to release year */
        }
        const rank = (i: MediaItem) => {
          const at = order.indexOf(i.tmdbId ?? -1);
          return at >= 0 ? at : 1000 + (i.year ?? 0);
        };
        out.push({ title: c?.name ?? list[0].collectionName ?? 'Collection', entries: wrap([...list].sort((a, b) => rank(a) - rank(b))) });
      }
    }

    // Dynamic genre rows, with Netflix's staple categories first.
    const genreMap = new Map<string, MediaItem[]>();
    for (const item of items)
      for (const g of genreBuckets(item.genres)) {
        const list = genreMap.get(g);
        if (list) list.push(item);
        else genreMap.set(g, [item]);
      }
    const minCount = items.length > 30 ? 3 : 1;
    const genreNames = [...genreMap.keys()]
      .filter((g) => genreMap.get(g)!.length >= minCount)
      .sort((a, b) => {
        const pa = PRIORITY_GENRES.indexOf(a);
        const pb = PRIORITY_GENRES.indexOf(b);
        if (pa !== -1 || pb !== -1) return (pa === -1 ? 99 : pa) - (pb === -1 ? 99 : pb);
        return genreMap.get(b)!.length - genreMap.get(a)!.length;
      })
      .slice(0, 12);

    const uhd = items.filter((i) => i.tech.resolution === '4K' || i.tech.hdr_format);
    genreNames.forEach((g, idx) => {
      out.push({ title: noun ? `${g} ${noun}` : g, entries: wrap(seededShuffle(genreMap.get(g)!, SESSION_SEED + idx + 10)) });
      if (idx === 1) out.push({ title: '4K Ultra HD & HDR Collection', entries: wrap(uhd) });
    });
    if (genreNames.length < 2) out.push({ title: '4K Ultra HD & HDR Collection', entries: wrap(uhd) });

    out.push({ title: 'Unidentified Files · Fix Match', entries: wrap(items.filter((i) => !i.matched)) });
    return out;
  }, [catalog, view, imdbEnabled, collections]);
  const rows = useMemo(() => [continueRow, ...catalogRows].filter((r) => r.entries.length || r.top10?.length), [continueRow, catalogRows]);

  const { selected, showAll, back, goBack } = useRowCategory(view, rows, useCategoryLocation());

  if (!items.length) return <EmptyLibrary />;
  if (selected) {
    const all = selected.all ?? selected.entries;
    return <section className="min-h-screen px-[4%] pb-16 pt-24">
      <button type="button" ref={back} onClick={goBack} className="mb-4 inline-flex items-center gap-2 text-sm text-nf-secondary hover:text-white">
        <ArrowLeft className="h-4 w-4" />Back to {view === 'home' ? 'Home' : view === 'tv' ? 'TV Shows' : 'Movies'}
      </button>
      <h1 className="mb-6 text-3xl font-bold">{selected.title}</h1>
      <PosterGrid items={all} landscape itemKey={row => row.item.key}
        renderItem={row => <MediaCard item={row.item} entry={row.entry} />} />
    </section>;
  }

  return (
    <>
      {featured && <HeroBillboard key={featured.key} item={featured} />}
      <div className={`relative z-10 flow-root pb-16 ${featured ? '-mt-32' : 'pt-24'}`}>
        <DownloadingRow items={items} />
        {rows.map((r) =>
          r.top10 ? <Top10Row key={r.title} title={r.title} items={r.top10} /> : <MediaRow key={r.title} title={r.title} entries={r.entries} onSeeAll={showAll} />,
        )}
      </div>
    </>
  );
}

/** Grid layout used by My List and Search. */
/** Cards are added a few rows at a time as you scroll (a one-letter search matched thousands at once). */
const GRID_STEP = 60;

export function GridView({ title, items, empty }: { title: string; items: MediaItem[]; empty: string }) {
  const perRow = useItemsPerRow();
  const [count, setCount] = useState(GRID_STEP);
  const keys = items.map((i) => i.key).join('\n');
  useEffect(() => setCount(GRID_STEP), [keys]);
  const more = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = more.current;
    if (!el || count >= items.length || typeof IntersectionObserver === 'undefined') return;
    const io = new IntersectionObserver((e) => e[0]?.isIntersecting && setCount((c) => c + GRID_STEP), { rootMargin: '800px' });
    io.observe(el);
    return () => io.disconnect();
  }, [count, items.length]);
  return (
    <div className="min-h-screen px-[4%] pb-16 pt-28">
      <h1 className="mb-6 text-[clamp(1.4rem,2.2vw,2.2rem)] font-semibold text-white">{title}</h1>
      {items.length ? (
        <div className="grid gap-x-[0.4vw] gap-y-[3.5vw]" style={{ gridTemplateColumns: `repeat(${perRow}, minmax(0, 1fr))` }}>
          {items.slice(0, count).map((item) => (
            <MediaCard key={item.key} item={item} />
          ))}
        </div>
      ) : (
        <p className="pt-10 text-center text-lg text-nf-secondary">{empty}</p>
      )}
      {count < items.length && <div ref={more} className="h-px" aria-hidden />}
    </div>
  );
}

export function MyListView() {
  const items = useLibraryStore((s) => s.items);
  const list = useMemo(() => items.filter((i) => i.myList).sort((a, b) => a.title.localeCompare(b.title)), [items]);
  return <GridView title="My List" items={list} empty="You haven’t added any titles to your list yet. Hover a title and press +." />;
}

export function SearchView({ query: typed }: { query: string }) {
  const items = useLibraryStore((s) => s.items);
  // Typing stays responsive: results follow the search when the app has a moment.
  const query = useDeferredValue(typed);
  const results = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    // One or two letters only match titles, genres and years (as text they appear in every story).
    const deep = q.length >= 3;
    const score = (i: MediaItem) => {
      const t = i.title.toLowerCase();
      if (t === q) return 100;
      if (t.startsWith(q)) return 80;
      if (t.includes(q)) return 60;
      if (deep && i.cast.some((c) => c.name.toLowerCase().includes(q))) return 40;
      if (i.genres.some((g) => g.toLowerCase().includes(q))) return 30;
      if (String(i.year ?? '') === q) return 20;
      if (deep && i.overview.toLowerCase().includes(q)) return 10;
      return 0;
    };
    return items
      .map((i) => [i, score(i)] as const)
      .filter(([, s]) => s > 0)
      .sort((a, b) => b[1] - a[1] || a[0].title.localeCompare(b[0].title))
      .map(([i]) => i);
  }, [items, query]);
  return (
    <GridView
      title={`Results for “${query}”`}
      items={results}
      empty={`Your search for “${query}” did not have any matches in your library.`}
    />
  );
}
