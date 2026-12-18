import { canDownload } from '../../../lib/downloadAccess';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { AlertCircle, ChevronLeft, Download, EyeOff, FolderSearch, ListMusic, Music2, RefreshCw } from 'lucide-react';
import { useSectionState } from '../../../lib/sectionMemory';
import { useLibraryStore } from '../../../store/useLibraryStore';
import { loadMusicLibrary } from '../../../music/actions';
import { isAdmin } from '../../../services/profilelock';
import TrackList from '../../../music/components/TrackList';
import { setMusicQuery, openTab } from '../../../music/nav';
import { useMusicPlayer } from '../../../music/player';
import {
  albumDetail,
  albumKey,
  albumsByName,
  topSongs,
  artistsFrom,
  chartCountry,
  chartPool,
  GENRES,
  genresIn,
  inGenre,
  recentFrom,
  searchMusic,
  topAlbums,
  type CatalogAlbum,
  type CatalogArtist, type ChartSong,
} from '../../../services/musicCatalog';
import { errorMessage } from '../../../lib/errors';
import { downloadTrack, initMusicDownloads, isActive, useMusicDownloads } from '../../../services/musicDownloads';
import { profileCanManageImport, usePlaylistImports } from '../../../services/playlistImport';
import useCatalogQuery from '../../../hooks/useCatalogQuery';
import { BrowseTabs } from '../BrowseNav';
import { topDialogRoot } from '../../../hooks/useModalDialog';
import { Bone } from '../../common/Skeleton';
import { ALBUM_GRID, AlbumTile, ArtistBubble, CoverArt, GridSkeleton, MusicGrid, SHELF_TILE, Shelf, type TileState } from './MusicArt';
import MusicAlbumDialog from './MusicAlbumDialog';
import MusicArtistView from './MusicArtistView';
import MusicDownloadsDialog, { SoulseekDot } from './MusicDownloadsDialog';
import SoulseekSearchDialog from './SoulseekSearchDialog';
import MusicPlaylistImport from './MusicPlaylistImport';
import { artistKey, listeningExamples, musicPicks, suggestible } from '../../../services/musicDiscovery';

const CHART_TTL = 3 * 3600_000;
const COUNTRY = chartCountry().toUpperCase();

function useDebounced<T>(value: T, ms: number) {
  const [current, setCurrent] = useState(value);
  useEffect(() => {
    const t = window.setTimeout(() => setCurrent(value), ms);
    return () => window.clearTimeout(t);
  }, [value, ms]);
  return current;
}

const tabs = [
  { value: 'discover', label: 'Discover' },
  { value: 'charts', label: 'Charts' },
  { value: 'saved', label: 'Saved' },
  { value: 'new', label: 'New releases' },
] as const;
type Tab = typeof tabs[number]['value'];

export default function MusicBrowse({ savedOnly = false, searchQuery }: { savedOnly?: boolean; searchQuery?: string }) {
  const embedded = savedOnly || searchQuery != null;
  const query = searchQuery ?? '';
  const [artist, setArtist] = useSectionState<CatalogArtist | null>('music:artist', null);
  const [album, setAlbum] = useState<CatalogAlbum | null>(null);
  // Import playlist: open, and which import is shown.
  const [importing, setImporting] = useSectionState('music:importing', false);
  const [importId, setImportId] = useSectionState<string | null>('music:import-id', null);
  const [downloadsOpen, setDownloadsOpen] = useState(false);
  const [soulseekOpen, setSoulseekOpen] = useState(false);
  const search = useDebounced(query.trim(), 400);
  const library = useMusicPlayer((s) => s.library);
  const jobs = useMusicDownloads((s) => s.jobs);
  const status = useMusicDownloads((s) => s.status.state);
  const profile = useLibraryStore((s) => s.activeProfile);
  const admin = isAdmin(profile);
  const activeImports = usePlaylistImports((s) => s.order.filter((id) => {
    const entry = s.imports[id];
    return entry?.running && profileCanManageImport(entry, profile);
  }).length);
  const transfers = useMemo(() => Object.values(jobs).filter(isActive), [jobs]);
  const activeJobs = transfers.length + activeImports;
  const activeMusic = useMemo(() => new Set(transfers.map(j => j.kind === 'song'
    ? albumKey(j.album, j.artist) : j.releaseId)), [transfers]);
  const hiddenKey = 'music:hidden-artists:' + profile?.id;
  const [hidden, setHidden] = useState<string[]>(() => {
    try {
      const list = JSON.parse(localStorage.getItem(hiddenKey) ?? '[]');
      return Array.isArray(list) ? list.filter(a => typeof a === 'string') : [];
    } catch { return []; }
  });
  const [manage, setManage] = useState(false);
  const blocked = useMemo(() => new Set(hidden.map(artistKey)), [hidden]);
  function toggleArtist(name: string) {
    const next = blocked.has(artistKey(name)) ? hidden.filter(a => artistKey(a) !== artistKey(name)) : [...hidden, name];
    try {
      localStorage.setItem(hiddenKey, JSON.stringify(next));
      setHidden(next);
    } catch { useLibraryStore.getState().toast('Could not save hidden artists.', 'error'); }
  }
  useEffect(() => {
    void initMusicDownloads().catch(() => {});
    void loadMusicLibrary();
  }, []);

  // Which albums are already yours, and which are downloading.
  const owned = useMemo(() => new Set((library?.albums ?? []).map((a) => albumKey(a.title, a.artist))), [library]);
  const jobByAlbum = useMemo(() => new Map(Object.values(jobs).filter(j => j.kind !== 'song').map((j) => [albumKey(j.album, j.artist), j])), [jobs]);
  const tileState = (a: CatalogAlbum): TileState => {
    const key = albumKey(a.title, a.artist);
    return { owned: owned.has(key), job: jobByAlbum.get(key) };
  };
  const [localTab, setTab] = useSectionState<Tab>('music:tab', 'discover');
  const tab = savedOnly ? 'saved' : localTab;
  const [chart, setChart] = useSectionState<'songs' | 'albums'>('music:chart', 'songs');
  const [collection, setCollection] = useSectionState<string | null>('music:collection', null);
  const [positions, setPositions] = useSectionState<Record<string, number>>('music:positions', {});
  const destination = useRef<number | null>(null);
  const savedKey = 'music:saved-albums:' + profile?.id;
  const [saved, setSaved] = useState<CatalogAlbum[]>(() => {
    try {
      const value = JSON.parse(localStorage.getItem(savedKey) ?? '[]');
      return Array.isArray(value) ? value.filter(a => a && typeof a.id === 'string' && typeof a.title === 'string' && typeof a.artist === 'string') : [];
    } catch { return []; }
  });
  function toggleAlbum(a: CatalogAlbum) {
    const next = saved.some(s => s.id === a.id) ? saved.filter(s => s.id !== a.id) : [a, ...saved];
    try {
      localStorage.setItem(savedKey, JSON.stringify(next));
      setSaved(next);
    } catch { useLibraryStore.getState().toast('Could not update your saved albums on this device.', 'error'); }
  }

  const searching = !!query.trim();
  const localHits = useMemo(() => {
    const q = searchQuery?.trim().toLocaleLowerCase();
    if (!q || !library) return [];
    return library.tracks.filter(t => [t.title, t.artist, t.album].some(field => field?.toLocaleLowerCase().includes(q)));
  }, [library, searchQuery]);
  useEffect(() => { if (searchQuery != null) { setArtist(null); setAlbum(null); } }, [searchQuery]);

  const page = collection ?? (tab === 'charts' ? chart : tab);
  const route = importing ? 'import' : artist ? 'artist' : searching ? 'search' : page;
  function navigate(to: string, restore = false) {
    if (to !== route) setPositions(prev => ({ ...prev, [route]: window.scrollY }));
    destination.current = restore ? positions[to] ?? 0 : 0;
  }
  useLayoutEffect(() => {
    if (destination.current == null) return;
    window.scrollTo({ top: destination.current, behavior: 'instant' });
    destination.current = null;
  });
  const openArtist = (a: CatalogArtist) => {
    setAlbum(null);
    navigate('artist');
    setArtist(a);
  };
  const openCollection = (key: string) => {
    navigate(key);
    setCollection(key);
  };
  const chooseTab = (next: Tab) => {
    navigate(next === 'charts' ? chart : next, true);
    setTab(next);
    setCollection(null);
    setArtist(null);
    setImporting(false);
  };
  const back = () => {
    if (importing || artist) {
      navigate(searching ? 'search' : page, true);
      setImporting(false);
      setArtist(null);
    } else if (searchQuery != null) {
      useLibraryStore.getState().setSearch('');

    } else chooseTab('discover');
  };
  const nested = importing || artist || collection || searching;
  useEffect(() => {
    if (!nested || album || downloadsOpen || soulseekOpen) return;
    const escape = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented && !topDialogRoot() && !(e.target instanceof HTMLInputElement)) {
        e.preventDefault();
        back();
      }
    };
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  });
  const parent = (artist || importing) && searching ? 'search results' : collection && (artist || importing || searching)
    ? 'collection' : tabs.find(t => t.value === tab)?.label;
  const actions = { onAlbum: setAlbum, onArtist: openArtist, tileState };
  const tools = 'inline-flex items-center gap-2 rounded-full p-2.5 text-sm font-medium text-white/75 hover:bg-white/10 hover:text-white';
  return (
    <div className="px-[4%] pb-24 pt-6">
      {!embedded && <div className="mb-6 flex flex-wrap items-center justify-between gap-3">
        <BrowseTabs<Tab> ariaLabel="Music views" value={tab} onChange={chooseTab} options={tabs} />
        <div className="flex flex-wrap items-center gap-1">
          {canDownload(profile, 'music') && <button type="button" className={tools} aria-label="Import playlist" aria-pressed={importing}
            title="Import a playlist from Spotify, Apple Music or YouTube" onClick={() => {
              navigate('import');
              setArtist(null);
              setImporting(true);
              setImportId(null);
            }}>
            <ListMusic className="h-5 w-5" /><span className="hidden xl:inline">Import playlist</span>
          </button>}
          {admin && <button type="button" className={tools} aria-label="Search Soulseek" onClick={() => setSoulseekOpen(true)} title="Search Soulseek">
            <FolderSearch className="h-5 w-5" />
          </button>}
          <button type="button" className={tools} onClick={() => admin ? setDownloadsOpen(true) : useLibraryStore.getState().setDownloadsOpen(true)} title="Music downloads"
            aria-label={`Music downloads${activeJobs ? `, ${activeJobs} in progress` : ''}`}>
            {admin && <SoulseekDot state={status} />}<Download className="h-5 w-5" />
            {activeJobs > 0 && <span className="rounded-full bg-nf-red px-1.5 text-xs font-bold tabular-nums">{activeJobs}</span>}
          </button>
          {hidden.length > 0 && <button className={tools} title="Hidden artists" aria-label={'Hidden artists (' + hidden.length + ')'}
            aria-expanded={manage} onClick={() => setManage(!manage)}><EyeOff className="h-4 w-4" /></button>}
        </div>
      </div>}
      {searchQuery && !artist && localHits.length > 0 && <section className="mb-8">
        <div className="mb-3 flex items-center justify-between">
          <h2 className="nf-row-title">In Library</h2>
          {localHits.length > 8 && <button className="nf-btn-ghost" onClick={() => {
            openTab('songs');
            setMusicQuery(searchQuery);
            useLibraryStore.getState().setView('music');
          }}>All {localHits.length} matches</button>}
        </div>
        <TrackList tracks={localHits.slice(0, 8)} queueIds={localHits.map(t => t.id)} />
      </section>}
      {nested && (!embedded || artist) && <button type="button" onClick={back} className="mb-5 inline-flex items-center gap-1 text-sm font-semibold text-white/70 hover:text-white">
        <ChevronLeft className="h-4 w-4" /> Back to {parent}
      </button>}
      {manage && hidden.length > 0 && (
        <div className="mb-6 flex flex-wrap items-center gap-2" aria-label="Hidden artists">
          {hidden.map(name => <button key={name} className="nf-btn-ghost text-sm" onClick={() => toggleArtist(name)}>Show {name}</button>)}
        </div>
      )}
      {!nested && tab === 'charts' && <div className="mb-5 flex gap-2">
        {(['songs', 'albums'] as const).map(c => <Chip key={c} active={chart === c} onClick={() => setChart(c)}>{c === 'songs' ? 'Songs' : 'Albums'}</Chip>)}
      </div>}
      {importing && canDownload(profile, 'music') ? (
        <MusicPlaylistImport openId={importId} onOpen={setImportId} />
      ) : artist ? (
        <MusicArtistView key={artist.id} artist={artist} {...actions} />
      ) : searching ? (
        search === query.trim() ? <SearchResults query={search} {...actions} /> : <GridSkeleton count={7} />
      ) : tab === 'saved' ? (
        <section>
          <h2 className="mb-2 text-2xl font-bold">Saved albums</h2>
          <p className="mb-6 text-sm text-nf-secondary">Open an album to download it or play it from Library.</p>
          {saved.length ? <MusicGrid name="saved" items={saved.map(a =>
            <AlbumTile key={a.id} album={a} onOpen={setAlbum} state={tileState(a)} />)} />
            : <p className="py-16 text-center text-nf-secondary">Open a release and choose Save album to find it here.</p>}
        </section>
      ) : (
        <Home activeMusic={activeMusic} page={page} blocked={blocked} owned={owned} onMore={openCollection} {...actions} />
      )}
      {album && <MusicAlbumDialog saved={saved.some(a => a.id === album.id)} onSave={toggleAlbum}
        hidden={blocked.has(artistKey(album.artist))} onToggleArtist={() => toggleArtist(album.artist)}
        key={album.id} album={album} onClose={() => setAlbum(null)} onArtist={openArtist} active={!downloadsOpen} />}
      {admin && downloadsOpen && <MusicDownloadsDialog onClose={() => setDownloadsOpen(false)} />}
      {admin && soulseekOpen && <SoulseekSearchDialog release={null} onClose={() => setSoulseekOpen(false)} />}
    </div>
  );
}

function Chip({ active, onClick, children }: { active: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={`shrink-0 rounded-full px-4 py-1.5 text-sm font-semibold transition-colors ${active ? 'bg-white text-black' : 'bg-white/10 text-white/80 hover:bg-white/15'}`}
    >
      {children}
    </button>
  );
}

function ShelfError({ message, retry }: { message: string; retry: () => void }) {
  return (
    <div role="alert" className="flex items-center gap-3 py-6 text-sm text-white/60">
      <AlertCircle className="h-4 w-4 shrink-0 text-nf-red" />
      <span>{message}</span>
      <button className="nf-btn-ghost h-8 px-3 text-xs" onClick={retry}>
        <RefreshCw className="h-3.5 w-3.5" /> Retry
      </button>
    </div>
  );
}

interface ViewProps {
  onAlbum: (album: CatalogAlbum) => void;
  tileState: (album: CatalogAlbum) => TileState;
}

export function SongRow({ song, onAlbum, activeMusic }: { activeMusic: Set<string>; song: ChartSong; onAlbum: ViewProps['onAlbum'] }) {
  const allowed = useLibraryStore(s => canDownload(s.activeProfile, 'music') && !!s.settings.music_directories.length);
  const [pending, setPending] = useState(false);
  const downloading = activeMusic.has('itunes:' + song.albumId) || activeMusic.has(albumKey(song.title, song.artist));
  async function download() {
    const { activeProfile, settings, toast } = useLibraryStore.getState();
    setPending(true);
    try {
      const release = await albumDetail(song.albumId);
      const track = release.tracks.find(t => t.id === song.id);
      if (!track) throw new Error('This song is no longer listed on that album.');
      if (activeProfile?.id !== useLibraryStore.getState().activeProfile?.id) return;
      await downloadTrack(release, track, settings.soulseek_quality);
      toast('Downloading ' + track.title, 'success');
    } catch (error) {
      toast(errorMessage(error), 'error');
    } finally {
      setPending(false);
    }
  }
  return <div className="group/song flex items-center rounded-lg pr-2 transition-colors hover:bg-white/10 focus-within:bg-white/10">
    <button data-tv-card-host="" className="flex min-w-0 flex-1 items-center gap-3 rounded-lg py-2 pr-2 text-left [html.tv-focus_&:focus]:ring-[3px] [html.tv-focus_&:focus]:ring-inset [html.tv-focus_&:focus]:ring-white" type="button"
    onClick={() => onAlbum({ id: song.albumId, selectedTrackId: song.id, artist: song.artist, title: song.title, cover: song.cover, year: null, artistId: null, type: null })}>
    <span className="w-6 shrink-0 text-center text-sm font-semibold tabular-nums text-white/65">{song.rank}</span>
    <CoverArt url={song.cover} px={100} className="w-12 shrink-0" />
    <span className="min-w-0"><span className="block truncate text-sm font-semibold">{song.title}</span>
      <span className="block truncate text-sm text-white/55">{song.artist}</span></span>
    </button>
    {allowed && <button type="button" aria-label={'Download ' + song.title} title="Download song" disabled={pending || downloading}
      onClick={download}
      className={`grid h-10 w-10 shrink-0 place-items-center rounded-full transition-opacity hover:bg-white/15 focus-visible:ring-inset ${pending || downloading ? '' : '[@media(hover:hover)]:opacity-0 group-hover/song:!opacity-100 group-focus-within/song:!opacity-100'}`}>
      {pending || downloading ? <RefreshCw className="h-4 w-4 animate-spin" /> : <Download className="h-5 w-5" />}
    </button>}
  </div>;
}

function Home({ activeMusic, page, blocked, owned, onAlbum, onArtist, onMore, tileState }: ViewProps & {
  activeMusic: Set<string>; page: string; blocked: Set<string>; owned: Set<string>; onArtist: (a: CatalogArtist) => void; onMore: (key: string) => void;
}) {
  const discover = page === 'discover';
  const charts = useCatalogQuery(discover || page === 'albums' ? 'top-albums' : null, topAlbums, CHART_TTL);
  const songs = useCatalogQuery(discover || page === 'songs' ? 'top-songs' : null, topSongs, CHART_TTL);
  const raw = useCatalogQuery(page === 'albums' || page === 'songs' ? null : 'chart-pool', chartPool, CHART_TTL);
  const pool = useMemo(() => raw.data?.filter(a => !blocked.has(artistKey(a.artist)) && suggestible(a)), [raw.data, blocked]);
  const genres = useMemo(() => pool ? genresIn(pool) : [], [pool]);
  const tracks = useMusicPlayer(s => s.library?.tracks);
  const examples = useMemo(() => listeningExamples(tracks ?? []).filter(e => !blocked.has(artistKey(e.artist))), [tracks, blocked]);
  const favourites = [...new Set(examples.map(e => e.artist))].slice(0, 6);
  const [selected, select] = useSectionState<string | null>('music:more-by', null);
  const more = selected && favourites.includes(selected) ? selected : null;
  const releases = useCatalogQuery(more && (discover || page === 'more') ? 'by-name:' + more : null, () => albumsByName(more!));
  const unseen = releases.data?.filter(a => suggestible(a) && !blocked.has(artistKey(a.artist)) && !owned.has(albumKey(a.title, a.artist)));
  const picks = useMemo(() => musicPicks(examples, pool ?? [], owned, 100), [examples, pool, owned]);
  const fresh = useMemo(() => pool && recentFrom(pool).sort((a, b) => b.released!.localeCompare(a.released!)), [pool]);
  const artists = useMemo(() => pool && artistsFrom(pool), [pool]);
  const top = charts.data?.filter(a => !blocked.has(artistKey(a.artist)));
  const hits = songs.data?.filter(s => !blocked.has(artistKey(s.artist)));
  const tiles = (albums: CatalogAlbum[], ranked = false) => albums.map(a =>
    <AlbumTile key={a.id} album={a} rank={ranked ? a.chartRank : undefined} state={tileState(a)} onOpen={onAlbum} className={SHELF_TILE} />);
  const bubbles = (list: CatalogArtist[]) => list.map(a => <ArtistBubble key={a.id} artist={a} onOpen={onArtist} />);
  if (!discover) {
    const genre = GENRES.find(g => g.key === page);
    const title = genre?.label ?? ({ songs: 'Top songs', albums: 'Top albums', artists: 'Popular artists',
      picks: 'Made for you', new: 'New releases', more: more ?? 'More from your artists' } as Record<string, string>)[page];
    const query = page === 'songs' ? songs : page === 'albums' ? charts : page === 'more' ? releases : raw;
    const albums = page === 'albums' ? top : page === 'picks' ? picks : page === 'new' ? fresh : page === 'more' ? unseen : pool?.filter(a => inGenre(a, page));
    const list = page === 'artists' ? bubbles(artists ?? []) : tiles(albums ?? [], page === 'albums');
    return <section>
      <h2 className="text-2xl font-bold">{title}</h2>
      <p className="mb-6 mt-1 text-sm text-nf-secondary">{page === 'songs' || page === 'albums' ? 'Apple Music · ' + COUNTRY :
        page === 'new' ? 'Charting albums and EPs released in the last six weeks' :
        page === 'picks' ? 'From your plays and favorites' : page === 'more' ? 'Releases outside your library' : 'Across Apple Music charts'}</p>
      {query.error ? <ShelfError message={query.error} retry={query.retry} /> : query.loading ? <GridSkeleton /> :
        page === 'songs' && hits?.length ? <ol className="grid gap-x-10 md:grid-cols-2 xl:grid-cols-3">
          {hits.map(song => <li key={song.rank}><SongRow song={song} activeMusic={activeMusic} onAlbum={onAlbum} /></li>)}
        </ol> : list.length ? <MusicGrid key={page} name={page} items={list} artists={page === 'artists'} /> :
          <p className="py-16 text-center text-white/50">Nothing here right now.</p>}
    </section>;
  }
  const featured: { album: CatalogAlbum; label: string }[] = [];
  const feature = (album: CatalogAlbum, label: string) => {
    if (featured.length < 3 && suggestible(album) && !featured.some(f => artistKey(f.album.artist) === artistKey(album.artist))) {
      featured.push({ album, label });
    }
  };
  if (picks[0]) feature(picks[0], 'Picked for you');
  if (top?.[0]) feature(top[0], 'Apple Music · #' + top[0].chartRank);
  for (const a of fresh ?? []) feature(a, 'New release');
  for (const a of top ?? []) feature(a, 'Apple Music · #' + a.chartRank);
  const see = (key: string, items?: unknown[]) => items?.length ? () => onMore(key) : undefined;
  return (
    <>
      {(featured.length > 0 || charts.loading || raw.loading) && (
        <section className="mb-8 grid gap-4 md:grid-cols-2 xl:grid-cols-3" aria-label="Featured">
          {featured.length
            ? featured.map(f => <FeatureCard key={f.album.id} album={f.album} label={f.label} onOpen={onAlbum} />)
            : Array.from({ length: 3 }, (_, i) => <Bone key={i} className="h-40 rounded-xl" />)}
        </section>
      )}
      {!!genres.length && <div className="mb-7 flex flex-wrap gap-2" role="group" aria-label="Genres">
        {genres.map(g => <Chip key={g.key} active={false} onClick={() => onMore(g.key)}>{g.label}</Chip>)}
      </div>}

      {picks.length >= 3 && (
        <Shelf title="Made for you" subtitle="From your plays and favorites · Outside your library" onSeeAll={see('picks', picks)}>
          {tiles(picks.slice(0, 16))}
        </Shelf>
      )}
      {favourites.length > 0 && (
        <section className="mb-8">
          <h3 className="mb-3 text-xl font-bold">More from your artists</h3>
          <div className="flex flex-wrap gap-2">
            {favourites.map(name => <Chip key={name} active={more === name} onClick={() => select(more === name ? null : name)}>{name}</Chip>)}
          </div>
          {more && <div className="mt-5">
            {releases.error ? <ShelfError message={releases.error} retry={releases.retry} /> :
              <Shelf key={more} title={more} loading={releases.loading} onSeeAll={see('more', unseen)} empty={unseen && !unseen.length ? 'No other releases found.' : undefined}>
                {tiles((unseen ?? []).slice(0, 16))}
              </Shelf>}
          </div>}
        </section>
      )}

      {songs.error ? <ShelfError message={songs.error} retry={songs.retry} /> :
        <Shelf title="Top songs" subtitle={'Apple Music · ' + COUNTRY} loading={songs.loading} songs onSeeAll={see('songs', hits)}>
          {Array.from({ length: Math.ceil(Math.min(hits?.length ?? 0, 24) / 3) }, (_, i) => (
            <div key={i}>{hits!.slice(i * 3, i * 3 + 3).map(song => <SongRow key={song.rank} song={song} activeMusic={activeMusic} onAlbum={onAlbum} />)}</div>
          ))}
        </Shelf>}
      {charts.error ? <ShelfError message={charts.error} retry={charts.retry} /> :
        <Shelf title="Top albums" subtitle={'Apple Music · ' + COUNTRY} loading={charts.loading} onSeeAll={see('albums', top)}>
          {tiles((top ?? []).slice(0, 16), true)}
        </Shelf>}
      {raw.error ? <ShelfError message={raw.error} retry={raw.retry} /> :
        <Shelf title="New releases" subtitle="Charting albums and EPs from the last six weeks" loading={raw.loading}
          empty={fresh && !fresh.length ? 'Nothing new is charting right now.' : undefined} onSeeAll={see('new', fresh)}>
          {tiles((fresh ?? []).slice(0, 16))}
        </Shelf>}
      {!!artists?.length && <Shelf title="Popular artists" subtitle="Across Apple Music charts" round onSeeAll={see('artists', artists)}>
        {bubbles(artists.slice(0, 16))}
      </Shelf>}
      {pool && genres.map(g => (
        <Shelf key={g.key} title={g.label} onSeeAll={() => onMore(g.key)}>
          {tiles(pool.filter(a => inGenre(a, g.key)).slice(0, 16))}
        </Shelf>
      ))}
    </>
  );
}

function FeatureCard({ album, label, onOpen }: { album: CatalogAlbum; label: string; onOpen: (a: CatalogAlbum) => void }) {
  return (
    <button type="button" onClick={() => onOpen(album)} className="nf-poster group relative flex h-40 items-center gap-4 overflow-hidden rounded-xl bg-white/5 md:last:odd:hidden xl:last:odd:flex p-4 text-left outline-none ring-white/70 focus-visible:ring-2">
      <div className="pointer-events-none absolute inset-0 opacity-70">
        <CoverArt url={album.cover} px={100} className="h-full w-full scale-150 blur-2xl" rounded="" eager />
      </div>
      <div className="absolute inset-0 bg-gradient-to-r from-black/30 to-black/70" />
      <CoverArt url={album.cover} px={300} eager className="relative w-28 shrink-0 shadow-xl 2xl:w-32 transition duration-200 motion-safe:group-hover:scale-[1.03]" />
      <div className="relative min-w-0">
        <p className="text-[11px] font-bold uppercase tracking-[0.16em] text-white/70">{label}</p>
        <p className="mt-1 line-clamp-2 text-lg font-bold leading-tight">{album.title}</p>
        <p className="mt-0.5 truncate text-sm text-white/70">{album.artist}</p>
      </div>
    </button>
  );
}

const clock = (ms: number | null) => {
  if (ms == null) return '';
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

function SearchResults({ query, onAlbum, onArtist, tileState }: ViewProps & { query: string; onArtist: (a: CatalogArtist) => void }) {
  const results = useCatalogQuery(`search:${query.toLowerCase()}`, () => searchMusic(query));
  const top = useRef<HTMLDivElement>(null);
  if (results.error) return <ShelfError message={`Search didn’t work: ${results.error}`} retry={results.retry} />;
  const data = results.data;
  if (data && !data.albums.length && !data.artists.length && !data.songs.length)
    return (
      <div className="py-20 text-center text-white/50">
        <Music2 className="mx-auto mb-3 h-10 w-10" />
        No albums, artists or songs match “{query}”.
      </div>
    );
  return (
    <div ref={top}>
      {(!data || data.artists.length > 0) && (
        <Shelf title="Artists" loading={!data} round>
          {data?.artists.map((a) => <ArtistBubble key={a.id} artist={a} onOpen={onArtist} />)}
        </Shelf>
      )}
      <section className="mb-10">
        <h3 className="mb-3 text-xl font-bold tracking-tight">Albums</h3>
        {!data ? (
          <GridSkeleton count={7} />
        ) : data.albums.length ? (
          <div className={ALBUM_GRID}>
            {data.albums.map((a) => (
              <AlbumTile key={a.id} album={a} state={tileState(a)} onOpen={onAlbum} />
            ))}
          </div>
        ) : (
          <p className="text-sm text-white/45">No albums.</p>
        )}
      </section>
      <section className="mb-10">
        <h3 className="mb-3 text-xl font-bold tracking-tight">Songs</h3>
        {!data ? (
          <div className="space-y-2">
            {Array.from({ length: 5 }, (_, i) => (
              <Bone key={i} className="h-14 w-full rounded" tone="soft" />
            ))}
          </div>
        ) : data.songs.length ? (
          <ul className="grid gap-x-8 md:grid-cols-2">
            {data.songs.map((s) => (
              <li key={s.id}>
                <button
                  type="button"
                  disabled={!s.album}
                  onClick={() => s.album && onAlbum({ ...s.album, selectedTrackId: s.id })}
                  className="flex w-full items-center gap-3 rounded-md p-2 text-left hover:bg-white/[0.06] disabled:cursor-default"
                >
                  <CoverArt url={s.album?.cover ?? null} px={100} className="w-11 shrink-0" rounded="rounded" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium">{s.title}</span>
                    <span className="block truncate text-xs text-white/50">
                      {s.artist}
                      {s.album ? ` · ${s.album.title}` : ''}
                    </span>
                  </span>
                  <span className="text-xs tabular-nums text-white/45">{clock(s.lengthMs)}</span>
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-sm text-white/45">No songs.</p>
        )}
      </section>
    </div>
  );
}
