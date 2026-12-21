import { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { FolderOpen } from 'lucide-react';
import type { MediaItem, TorrentItem } from '../../types/media';
import { useLibraryStore, type View } from '../../store/useLibraryStore';
import { continueWatching, seededShuffle } from '../../store/selectors';
import { isAdmin } from '../../services/profilelock';
import { isActiveDownload, torrentForItem } from '../../services/torrents';
import HeroBillboard from './HeroBillboard';
import MediaCard from './MediaCard';
import MediaRow, { useItemsPerRow, type RowEntry } from './MediaRow';
import Top10Row from './Top10Row';
import LibraryBrowser from '../library/Browser';
import { useLibrary } from '../library/Provider';

const SESSION_SEED = Math.floor(Math.random() * 100000);
const wrap = (items: MediaItem[]): RowEntry[] => items.map((item) => ({ item }));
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
  const profile = useLibraryStore(s => s.activeProfile);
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
            : dirs.length ? 'New titles appear here automatically as your library updates.'
              : isAdmin(profile) ? 'Choose where to keep your movies and shows in Settings.' : 'Your shared library has no titles here yet.'}
        </p>
        <div className="flex flex-wrap gap-3">
          {profile?.maturity === 'all' && <button onClick={() => useLibraryStore.getState().setView('browse')} className="nf-btn-play">Explore Home</button>}
          {isAdmin(profile) && <button onClick={() => openSettings(true, 'library')} className="nf-btn-info text-lg">
            <FolderOpen className="h-6 w-6" /> Media folders
          </button>}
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

/** Home / TV Shows / Movies pages: hero billboard + Netflix rows. */
export function BrowseView({ view }: { view: Extract<View, 'home' | 'tv' | 'movies'> }) {
  // Playback ticks update the store every few seconds. Refresh the offscreen
  // library once on return, keeping mini-player browsing live.
  const current = useLibraryStore((s) => (s.playerSession && !s.playerMini ? null : s.items));
  const currentEpisodes = useLibraryStore((s) => (s.playerSession && !s.playerMini ? null : s.episodesBySeries));
  const previous = useRef(useLibraryStore.getState().items);
  const previousEpisodes = useRef(useLibraryStore.getState().episodesBySeries);
  if (current) previous.current = current;
  if (currentEpisodes) previousEpisodes.current = currentEpisodes;
  const allItems = previous.current,
    episodesBySeries = previousEpisodes.current;
  const blocked = useLibraryStore((s) => s.blockedDownloads);
  const lib = useLibrary();
  const open = useLibraryStore((s) => s.openDetail);
  const actor = useLibraryStore((s) => s.openActor);
  const overlay = useLibraryStore((s) => s.setOverlay);
  const browse = useLibraryStore((s) => s.openBrowseEntry);
  const blockedUI = useLibraryStore((s) => !!(s.detailKey || s.hover || s.playerSession || s.actor));

  const items = useMemo(
    () => (view === 'home' ? allItems : allItems.filter((i) => i.kind === (view === 'tv' ? 'tv' : 'movie'))),
    [allItems, view]
  );

  const catalog = useCatalog(items);
  const picked = useMemo(() => pickFeatured(catalog, SESSION_SEED + view.length), [catalog, view]);
  const byKey = useMemo(() => new Map(allItems.map((i) => [i.key, i])), [allItems]);
  const featured = picked && byKey.get(picked.key);
  const progress = useMemo(
    () => new Map(continueWatching(items, episodesBySeries, blocked).map((entry) => [entry.item.key, entry])),
    [items, episodesBySeries, blocked]
  );
  const continuing = useMemo(() => [...progress.values()].map((e) => e.item), [progress]);
  if (!items.length) return <EmptyLibrary />;
  return (
    <LibraryBrowser
      key={view}
      section={view}
      items={allItems}
      updated={episodesBySeries}
      continuing={continuing}
      open={open}
      person={actor}
      hero={featured && <HeroBillboard key={featured.key} item={featured} />}
      downloads={<DownloadingRow items={catalog} />}
      health={() => overlay('health')}
      blocked={blockedUI}
      missing={
        lib?.unrestricted ? (p) => browse({ item: { ...p, kind: 'movie', id: p.tmdb_id, voteAverage: 0 } }) : undefined
      }
      wide={(i, cw) => <MediaCard item={byKey.get(i.key)!} entry={cw ? progress.get(i.key) : undefined} />}
      top={(top) => (
        <Top10Row title={'Top ' + top.length + ' in Your Library'} items={top.map((i) => byKey.get(i.key)!)} />
      )}
    />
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

export function useLibrarySearch(typed: string) {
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
  return results;
}

export function SearchView({ query }: { query: string }) {
  const results = useLibrarySearch(query);
  return (
    <GridView
      title={`Results for “${query}”`}
      items={results}
      empty={`Your search for “${query}” did not have any matches in your library.`}
    />
  );
}
