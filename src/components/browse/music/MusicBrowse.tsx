import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { AlertCircle, ChevronLeft, Download, FolderSearch, ListMusic, Music2, RefreshCw } from 'lucide-react';
import { useSectionState } from '../../../lib/sectionMemory';
import { useLibraryStore } from '../../../store/useLibraryStore';
import { loadMusicLibrary } from '../../../music/actions';
import { useMusicPlayer } from '../../../music/player';
import {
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
  type CatalogArtist,
} from '../../../services/musicCatalog';
import { initMusicDownloads, isActive, useMusicDownloads } from '../../../services/musicDownloads';
import { profileCanManageImport, usePlaylistImports } from '../../../services/playlistImport';
import useCatalogQuery from '../../../hooks/useCatalogQuery';
import SearchField from '../../common/SearchField';
import { Bone } from '../../common/Skeleton';
import { ALBUM_GRID, AlbumTile, ArtistBubble, CoverArt, GridSkeleton, SHELF_TILE, Shelf, type TileState } from './MusicArt';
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

/**
 * Browse → Music: what people are streaming, genres, search, artists and albums, built like a
 * streaming service's browse page (square covers, rows that scroll sideways) rather than the
 * movie posters. Albums open a page with their tracklist and a Download button.
 */
export default function MusicBrowse({ kindControl }: { kindControl: ReactNode }) {
  const [query, setQuery] = useSectionState('music:query', '');
  const [genre, setGenre] = useSectionState<string | null>('music:genre', null);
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
  const activeImports = usePlaylistImports((s) => s.order.filter((id) => {
    const entry = s.imports[id];
    return entry?.running && profileCanManageImport(entry, profile);
  }).length);
  const activeJobs = Object.values(jobs).filter(isActive).length + activeImports;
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
  // One pool of what's most played feeds new releases, artists and every genre.
  const raw = useCatalogQuery('chart-pool', chartPool, CHART_TTL);
  const pool = { ...raw, data: useMemo(() => raw.data?.filter(a => !blocked.has(artistKey(a.artist)) && suggestible(a)) ?? null, [raw.data, blocked]) };
  const genres = useMemo(() => (pool.data ? genresIn(pool.data) : []), [pool.data]);

  useEffect(() => {
    void initMusicDownloads().catch(() => {});
    void loadMusicLibrary();
  }, []);

  // Which albums are already yours, and which are downloading.
  const owned = useMemo(() => new Set((library?.albums ?? []).map((a) => albumKey(a.title, a.artist))), [library]);
  const jobByAlbum = useMemo(() => new Map(Object.values(jobs).map((j) => [albumKey(j.album, j.artist), j])), [jobs]);
  const tileState = (a: CatalogAlbum): TileState => {
    const key = albumKey(a.title, a.artist);
    return { owned: owned.has(key), job: jobByAlbum.get(key) };
  };
  const openArtist = (a: CatalogArtist) => {
    setAlbum(null);
    setImporting(false);
    setArtist(a);
    setQuery('');
    window.scrollTo({ top: 0 });
  };
  const goHome = () => {
    setImporting(false);
    setQuery('');
    setArtist(null);
    setGenre(null);
    window.scrollTo({ top: 0 });
  };
  const pickGenre = (key: string | null) => {
    setImporting(false);
    setArtist(null);
    setQuery('');
    setGenre(key);
  };
  const searching = !!query.trim();

  return (
    <div className="px-[4%] pb-24 pt-[108px]">
      <div className="mb-6 flex flex-wrap items-center justify-between gap-4">
        <div className="flex flex-wrap items-center gap-4">
          <h2 className="text-3xl font-bold">Browse</h2>
          {kindControl}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {hidden.length > 0 && <button className="nf-btn-ghost text-sm" aria-expanded={manage} onClick={() => setManage(!manage)}>Hidden artists ({hidden.length})</button>}
          <button
            className={`nf-btn-ghost text-sm ${importing ? 'bg-white/15' : ''}`}
            aria-pressed={importing}
            onClick={() => {
              setImporting(true);
              setImportId(null);
              setQuery('');
              setArtist(null);
              window.scrollTo({ top: 0 });
            }}
            title="Import a playlist from Spotify, Apple Music or YouTube"
          >
            <ListMusic className="h-4 w-4" />
            Import playlist
          </button>
          <button className="nf-btn-ghost text-sm" onClick={() => setSoulseekOpen(true)} title="Search Soulseek and download any folder">
            <FolderSearch className="h-4 w-4" />
            Search Soulseek
          </button>
          <button className="nf-btn-ghost relative text-sm" onClick={() => setDownloadsOpen(true)} aria-label={`Music downloads${activeJobs ? `, ${activeJobs} in progress` : ''}`}>
            <SoulseekDot state={status} />
            <Download className="h-4 w-4" />
            Downloads
            {activeJobs > 0 && <span className="ml-1 rounded-full bg-[#ff4560] px-1.5 text-xs font-bold tabular-nums">{activeJobs}</span>}
          </button>
        </div>
      </div>

      <div className="mb-6 flex flex-wrap items-center gap-4">
        <SearchField
          className="min-w-[260px] flex-1 sm:flex-none"
          inputClassName="w-full sm:w-80 scroll-mt-24"
          ariaLabel="Search albums, artists and songs"
          value={query}
          onChange={(v) => {
            setQuery(v);
            if (v.trim()) {
              setArtist(null);
              setImporting(false);
            }
          }}
          placeholder="Albums, artists, songs"
        />
        {searching || artist || importing ? (
          <button type="button" onClick={goHome} className="inline-flex items-center gap-1 rounded-full bg-white/10 py-1.5 pl-2 pr-4 text-sm font-semibold hover:bg-white/15">
            <ChevronLeft className="h-4 w-4" /> Back to Music
          </button>
        ) : (
          <div className="-my-1 flex min-w-0 flex-1 gap-2 overflow-x-auto py-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden" role="group" aria-label="Genres">
            <Chip active={!genre} onClick={() => pickGenre(null)}>
              For you
            </Chip>
            {genres.map((g) => (
              <Chip key={g.key} active={genre === g.key} onClick={() => pickGenre(g.key)}>
                {g.label}
              </Chip>
            ))}
            {!pool.data && !pool.error && Array.from({ length: 6 }, (_, i) => <Bone key={i} className="h-8 w-20 shrink-0 rounded-full" tone="soft" />)}
          </div>
        )}
      </div>

      {manage && hidden.length > 0 && (
        <div className="mb-6 flex flex-wrap items-center gap-2" aria-label="Hidden artists">
          {hidden.map(name => <button key={name} className="nf-btn-ghost text-sm" onClick={() => toggleArtist(name)}>Show {name}</button>)}
        </div>
      )}
      {importing && !search ? (
        <MusicPlaylistImport openId={importId} onOpen={setImportId} />
      ) : search ? (
        <SearchResults query={search} onAlbum={setAlbum} onArtist={openArtist} tileState={tileState} />
      ) : artist ? (
        <MusicArtistView artist={artist} onAlbum={setAlbum} tileState={tileState} />
      ) : genre ? (
        <GenreView genre={genre} pool={pool} onAlbum={setAlbum} tileState={tileState} />
      ) : (
        <Home blocked={blocked} owned={owned} pool={pool} genres={genres} onAlbum={setAlbum} onArtist={openArtist} onGenre={pickGenre} tileState={tileState} />
      )}

      {album && <MusicAlbumDialog hidden={blocked.has(artistKey(album.artist))} onToggleArtist={() => toggleArtist(album.artist)} key={album.id} album={album} onClose={() => setAlbum(null)} onArtist={openArtist} active={!downloadsOpen} />}
      {downloadsOpen && <MusicDownloadsDialog onClose={() => setDownloadsOpen(false)} />}
      {soulseekOpen && <SoulseekSearchDialog release={null} onClose={() => setSoulseekOpen(false)} />}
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

type Pool = ReturnType<typeof useCatalogQuery<CatalogAlbum[]>>;

function Home({ blocked, owned, pool, genres, onAlbum, onArtist, onGenre, tileState }: ViewProps & { blocked: Set<string>; owned: Set<string>; pool: Pool; genres: typeof GENRES; onArtist: (a: CatalogArtist) => void; onGenre: (key: string) => void }) {
  const charts = useCatalogQuery('top-albums', topAlbums, CHART_TTL);
  const songs = useCatalogQuery('top-songs', topSongs, CHART_TTL);
  const tracks = useMusicPlayer(s => s.library?.tracks);
  const examples = useMemo(() => listeningExamples(tracks ?? []).filter(e => !blocked.has(artistKey(e.artist))), [tracks, blocked]);
  const favourites = [...new Set(examples.map(e => e.artist))].slice(0, 6);
  const [selected, select] = useSectionState<string | null>('music:more-by', null);
  const more = selected && favourites.includes(selected) ? selected : null;
  const releases = useCatalogQuery(more ? 'by-name:' + more : null, () => albumsByName(more!));
  const unseen = releases.data?.filter(a => suggestible(a) && !owned.has(albumKey(a.title, a.artist)));
  const picks = useMemo(() => musicPicks(examples, pool.data ?? [], owned), [examples, pool.data, owned]);
  const fresh = useMemo(() => (pool.data ? recentFrom(pool.data) : null), [pool.data]);
  const artists = useMemo(() => (pool.data ? artistsFrom(pool.data).slice(0, 24) : null), [pool.data]);
  const top = charts.data?.filter(a => !blocked.has(artistKey(a.artist)));
  const hits = songs.data?.filter(s => !blocked.has(artistKey(s.artist))).slice(0, 30);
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
  const tiles = (albums: CatalogAlbum[]) => albums.map(a => <AlbumTile key={a.id} album={a} state={tileState(a)} onOpen={onAlbum} className={SHELF_TILE} />);

  return (
    <>
      {(featured.length > 0 || charts.loading || pool.loading) && (
        <section className="mb-8 grid gap-4 md:grid-cols-3" aria-label="Featured">
          {featured.length
            ? featured.map(f => <FeatureCard key={f.album.id} album={f.album} label={f.label} onOpen={onAlbum} />)
            : Array.from({ length: 3 }, (_, i) => <Bone key={i} className="h-40 rounded-xl" />)}
        </section>
      )}

      {picks.length >= 3 && (
        <Shelf title="Made for you" subtitle="From your plays and favorites · Albums and singles outside your library">
          {tiles(picks)}
        </Shelf>
      )}
      {favourites.length > 0 && (
        <section className="mb-8">
          <h3 className="mb-3 text-xl font-bold">More from your artists</h3>
          <div className="flex flex-wrap gap-2">
            {favourites.map(name => <Chip key={name} active={more === name} onClick={() => select(more === name ? null : name)}>{name}</Chip>)}
          </div>
          {more && <div className="mt-5">
            <Shelf title={more} loading={releases.loading} empty={unseen && !unseen.length ? 'No other releases found.' : undefined}>
              {releases.error ? <ShelfError message={releases.error} retry={releases.retry} /> :
                tiles(unseen ?? [])}
            </Shelf>
          </div>}
        </section>
      )}

      <Shelf title="Top songs" subtitle={`Apple Music · ${COUNTRY} · Open a song to see its release`} loading={songs.loading}>
        {songs.error ? <ShelfError message={songs.error} retry={songs.retry} /> :
          Array.from({ length: Math.ceil((hits?.length ?? 0) / 3) }, (_, i) => (
            <div key={i} className="w-[min(82vw,340px)] shrink-0 snap-start">
              {hits!.slice(i * 3, i * 3 + 3).map(song => (
                <button key={song.rank} className="flex w-full items-center gap-3 rounded-lg py-2 pr-2 text-left hover:bg-white/10"
                  onClick={() => onAlbum({ id: song.albumId, selectedTrackId: song.id, artist: song.artist, title: song.title, cover: song.cover, year: null, artistId: null, type: null })}>
                  <span className="w-6 text-center text-sm font-semibold tabular-nums text-white/65">{song.rank}</span>
                  <CoverArt url={song.cover} px={100} className="w-12 shrink-0" />
                  <span className="min-w-0"><span className="block truncate text-sm font-semibold">{song.title}</span>
                    <span className="block truncate text-sm text-white/55">{song.artist}</span></span>
                </button>
              ))}
            </div>
          ))}
      </Shelf>

      <Shelf title="Top albums" subtitle={`Apple Music · ${COUNTRY}`} loading={charts.loading}>
        {charts.error ? <ShelfError message={charts.error} retry={charts.retry} /> : top?.slice(0, 50).map(a => <AlbumTile key={a.id} album={a} rank={a.chartRank} state={tileState(a)} onOpen={onAlbum} className={SHELF_TILE} />)}
      </Shelf>

      <Shelf title="New releases" subtitle="Albums and EPs out in the last six weeks that people are playing" loading={!fresh && !pool.error} empty={fresh && !fresh.length ? 'Nothing new is charting right now.' : undefined}>
        {pool.error ? <ShelfError message={pool.error} retry={pool.retry} /> : fresh?.slice(0, 30).map((a) => <AlbumTile key={a.id} album={a} state={tileState(a)} onOpen={onAlbum} className={SHELF_TILE} />)}
      </Shelf>

      {!!artists?.length && <Shelf title="Popular artists" subtitle="Across Apple Music charts" loading={pool.loading} round>
        {artists?.map((a) => <ArtistBubble key={a.id} artist={a} onOpen={onArtist} />)}
      </Shelf>}

      {pool.data &&
        genres.map((g) => (
          <Shelf
            key={g.key}
            title={g.label}
            action={
              <button className="text-sm font-semibold text-white/60 hover:text-white" onClick={() => onGenre(g.key)}>
                See all
              </button>
            }
          >
            {pool.data!.filter((a) => inGenre(a, g.key)).slice(0, 20).map((a) => <AlbumTile key={a.id} album={a} state={tileState(a)} onOpen={onAlbum} className={SHELF_TILE} />)}
          </Shelf>
        ))}
    </>
  );
}

function FeatureCard({ album, label, onOpen }: { album: CatalogAlbum; label: string; onOpen: (a: CatalogAlbum) => void }) {
  return (
    <button type="button" onClick={() => onOpen(album)} className="group relative flex h-40 items-center gap-5 overflow-hidden rounded-xl bg-white/5 p-4 text-left outline-none ring-white/70 focus-visible:ring-2">
      <div className="pointer-events-none absolute inset-0 opacity-70">
        <CoverArt url={album.cover} px={100} className="h-full w-full scale-150 blur-2xl" rounded="" eager />
      </div>
      <div className="absolute inset-0 bg-gradient-to-r from-black/30 to-black/70" />
      <CoverArt url={album.cover} px={300} eager className="relative w-32 shrink-0 shadow-xl transition duration-300 group-hover:scale-[1.03]" />
      <div className="relative min-w-0">
        <p className="text-[11px] font-bold uppercase tracking-[0.16em] text-white/70">{label}</p>
        <p className="mt-1 line-clamp-2 text-lg font-bold leading-tight">{album.title}</p>
        <p className="mt-0.5 truncate text-sm text-white/70">{album.artist}</p>
      </div>
    </button>
  );
}

function GenreView({ genre, pool, onAlbum, tileState }: ViewProps & { genre: string; pool: Pool }) {
  const label = GENRES.find((g) => g.key === genre)?.label ?? 'Genre';
  const albums = pool.data?.filter((a) => inGenre(a, genre));
  return (
    <section>
      <h3 className="mb-1 text-2xl font-bold tracking-tight">{label}</h3>
      <p className="mb-6 text-sm text-white/50">The most played {label === 'Holiday' ? 'holiday music' : `${label} albums`} right now</p>
      {pool.error ? (
        <ShelfError message={pool.error} retry={pool.retry} />
      ) : !albums ? (
        <GridSkeleton />
      ) : albums.length ? (
        <div className={ALBUM_GRID}>
          {albums.map((a) => (
            <AlbumTile key={a.id} album={a} state={tileState(a)} onOpen={onAlbum} />
          ))}
        </div>
      ) : (
        <p className="py-16 text-center text-white/50">Nothing here right now.</p>
      )}
    </section>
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
