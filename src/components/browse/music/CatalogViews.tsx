import { contextActions, copyText } from '../../../lib/contextActions';
import { useMemo, useState, useContext, type ReactNode, type ComponentType } from 'react';
import { AlertCircle, Download, Music2, RefreshCw } from 'lucide-react';
import { MusicStream } from './MusicStream';
import { MusicCatalogClient, type CatalogClient } from './CatalogClient';
import { useSectionState } from '../../../lib/sectionMemory';
import { useMusicPlayer } from '../../../music/player';
import { albumKey, artistsFrom, GENRES, genresIn, inGenre, recentFrom, type CatalogAlbum, type CatalogArtist, type ChartSong } from '../../../services/musicCatalog';
import { artistKey, explorationMix, listeningExamples, musicPicks, spreadArtists, suggestible } from '../../../services/musicDiscovery';
import useCatalogQuery from '../../../hooks/useCatalogQuery';
import { Bone } from '../../common/Skeleton';
import { ALBUM_GRID, AutoMore, AlbumTile, ArtistBubble, CoverArt, GridSkeleton, MusicGrid, SHELF_TILE, Shelf, type TileState } from './MusicArt';

const EMPTY: CatalogAlbum[] = [];
const CHART_TTL = 3 * 3600_000;

export function Chip({ active, onClick, children }: { active: boolean; onClick: () => void; children: ReactNode }) {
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

export function ChartRow({ song, onAlbum, pending, downloading, download }: {
  song: ChartSong; onAlbum: ViewProps['onAlbum']; pending: boolean; downloading: boolean; download?: () => void;
}) {
  const open = () => onAlbum({ id: song.albumId, selectedTrackId: song.id, artist: song.artist, title: song.title, cover: song.cover, year: null, artistId: null, type: null });
  return <div onContextMenu={event => contextActions(event, song.title, [
    { label: 'View album', icon: Music2, onSelect: open },
    download && { label: downloading ? 'Downloading' : 'Download song', icon: Download, disabled: pending || downloading, onSelect: download },
    copyText(song.title + ' — ' + song.artist, 'Copy song and artist'),
  ])} data-nav-tile="" className="group/song flex items-center rounded-lg pr-2 transition-colors hover:bg-white/10 focus-within:bg-white/10">
    <button data-nav-primary="" data-tv-card-host="" className="flex min-w-0 flex-1 items-center gap-3 rounded-lg py-2 pr-2 text-left" type="button"
    onClick={open}>
    <span className="w-6 shrink-0 text-center text-sm font-semibold tabular-nums text-white/65">{song.market?.toUpperCase() ?? song.rank}</span>
    <CoverArt url={song.cover} px={100} className="w-12 shrink-0" />
    <span className="min-w-0"><span className="block truncate text-sm font-semibold">{song.title}</span>
      <span className="block truncate text-sm text-white/55">{song.artist}</span></span>
    </button>
    {download && <button type="button" aria-label={'Download ' + song.title} title="Download song" disabled={pending || downloading}
      onClick={download}
      className={`grid h-10 w-10 shrink-0 place-items-center rounded-full transition-opacity hover:bg-white/15 focus-visible:ring-inset ${pending || downloading ? '' : '[@media(hover:hover)]:opacity-0 group-hover/song:!opacity-100 group-focus-within/song:!opacity-100'}`}>
      {pending || downloading ? <RefreshCw className="h-4 w-4 animate-spin" /> : <Download className="h-5 w-5" />}
    </button>}
  </div>;
}

export function Home({ SongRow, activeMusic, page, blocked, owned, onAlbum, onArtist, onMore, tileState }: ViewProps & {
  SongRow: ComponentType<{ song: ChartSong; activeMusic: Set<string>; onAlbum: ViewProps['onAlbum'] }>;
  activeMusic: Set<string>; page: string; blocked: Set<string>; owned: Set<string>; onArtist: (a: CatalogArtist) => void; onMore: (key: string) => void;
}) {
  const { topAlbums, topSongs, chartPool, albumsByName, chartCountry } = useContext(MusicCatalogClient);
  const COUNTRY = chartCountry().toUpperCase();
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
  const picks = useMemo(() => musicPicks(examples, pool ?? [], owned, pool?.length, !discover), [examples, pool, owned, discover]);
  const fresh = useMemo(() => pool && recentFrom(pool).sort((a, b) => b.released!.localeCompare(a.released!)), [pool]);
  const artists = useMemo(() => pool && artistsFrom(pool), [pool]);
  const top = useMemo(() => charts.data?.filter(a => !blocked.has(artistKey(a.artist))), [charts.data, blocked]);
  const hits = useMemo(() => songs.data?.filter(s => !blocked.has(artistKey(s.artist))), [songs.data, blocked]);
  const genreRows = useMemo(() => {
    const used = new Set([...(top ?? []).slice(0, 16), ...(fresh ?? []).slice(0, 16), ...picks.slice(0, 16)].map(a => a.id));
    return genres.map(genre => {
      const candidates = spreadArtists(pool!.filter(a => inGenre(a, genre.key)));
      const preview = candidates.filter(a => !used.has(a.id)).slice(0, 16);
      // A small genre should still be browsable even if it overlaps a chart.
      if (preview.length < 6) preview.push(...candidates.filter(a => used.has(a.id)).slice(0, 6 - preview.length));
      preview.forEach(a => used.add(a.id));
      return { ...genre, preview, candidates };
    });
  }, [pool, genres, top, fresh, picks]);
  const explore = useMemo(() => {
    if (!discover || !pool) return EMPTY;
    const shown = new Set([...genreRows.flatMap(g => g.preview), ...(top ?? []).slice(0, 16),
      ...(fresh ?? []).slice(0, 16), ...(picks.length >= 3 ? picks.slice(0, 16) : [])].map(a => albumKey(a.title, a.artist)));
    return explorationMix(examples, pool.filter(a => !shown.has(albumKey(a.title, a.artist))), owned);
  }, [discover, pool, genreRows, top, fresh, picks, examples, owned]);
  const tiles = (albums: CatalogAlbum[], ranked = false) => albums.map(a =>
    <AlbumTile key={a.id} album={a} rank={ranked ? a.chartRank : undefined} state={tileState(a)} onOpen={onAlbum} className={SHELF_TILE} />);
  const bubbles = (list: CatalogArtist[]) => list.map(a => <ArtistBubble key={a.id} artist={a} onOpen={onArtist} />);
  const stream = (shown: CatalogAlbum[]) => <MusicStream key={page + COUNTRY} page={page} publicPool={raw.data ?? EMPTY}
    shown={shown} hits={page === 'songs' ? hits : undefined} examples={examples} blocked={blocked} owned={owned} tiles={tiles} bubbles={bubbles}
    songs={list => list.map(song => <SongRow key={song.id} song={song} activeMusic={activeMusic} onAlbum={onAlbum} />)} />;
  if (!discover) {
    const genre = GENRES.find(g => g.key === page);
    const title = genre?.label ?? ({ songs: 'Top songs', albums: 'Top albums', artists: 'Popular artists',
      picks: 'Made for you', new: 'New releases', more: more ?? 'More from your artists' } as Record<string, string>)[page];
    const query = page === 'songs' ? songs : page === 'albums' ? charts : page === 'more' ? releases : raw;
    const albums = page === 'albums' ? top : page === 'picks' ? picks : page === 'new' ? fresh : page === 'more' ? unseen : page === 'artists' ? pool : genreRows.find(g => g.key === page)?.candidates;
    const list = page === 'artists' ? bubbles(artists ?? []) : tiles(albums ?? [], page === 'albums');
    const footer = page !== 'more' && stream(albums ?? EMPTY);
    return <section>
      <h2 className="text-2xl font-bold">{title}</h2>
      <p className="mb-6 mt-1 text-sm text-nf-secondary">{page === 'songs' || page === 'albums' ? 'Apple Music · ' + COUNTRY :
        page === 'new' ? 'Charting albums and EPs released in the last six weeks' :
        page === 'picks' ? 'From your plays and favorites' : page === 'more' ? 'Releases outside your library' : genre ? 'From the charts and artist catalogs' : 'Across Apple Music charts'}</p>
      {query.error ? <ShelfError message={query.error} retry={query.retry} /> : query.loading ? <GridSkeleton /> :
        page === 'songs' ? <><ol className="grid gap-x-10 md:grid-cols-2 xl:grid-cols-3">
          {hits?.map(song => <li key={song.rank}><SongRow song={song} activeMusic={activeMusic} onAlbum={onAlbum} /></li>)}
        </ol>{footer}</> : list.length || footer ? <MusicGrid key={page} name={page} items={list} artists={page === 'artists'} footer={footer} /> :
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
      {genreRows.map(g => (
        <Shelf key={g.key} title={g.label} onSeeAll={() => onMore(g.key)}>
          {tiles(g.preview)}
        </Shelf>
      ))}
      {pool && <section className="[overflow-anchor:none]">
        <h2 className="nf-row-title mb-4">Keep exploring</h2>
        <MusicGrid key="explore" name="explore" items={tiles(explore)} footer={stream(pool)} />
      </section>}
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

type SearchProps = ViewProps & { query: string; onArtist: (a: CatalogArtist) => void };
type Matches = Awaited<ReturnType<CatalogClient['searchMusic']>>;

export function SearchResults(props: SearchProps) {
  const { query } = props;
  const { searchMusic } = useContext(MusicCatalogClient);
  const results = useCatalogQuery(`search:${query.toLowerCase()}`, () => searchMusic(query));
  if (results.error) return <ShelfError message={`Search didn’t work: ${results.error}`} retry={results.retry} />;
  const data = results.data;
  if (data && !data.albums.length && !data.artists.length && !data.songs.length)
    return (
      <div className="py-20 text-center text-white/50">
        <Music2 className="mx-auto mb-3 h-10 w-10" />
        No albums, artists or songs match “{query}”.
      </div>
    );
  return <>
    <SearchPage {...props} data={data} />
    {data?.hasMore && <MoreResults key={query} {...props} first={data} />}
  </>;
}

// Only pay for a larger search if the first result set was full and the
// listener reached its end. Append unique matches below the existing songs.
function MoreResults({ first, ...props }: SearchProps & { first: Matches }) {
  const { searchMusic } = useContext(MusicCatalogClient);
  const [active, setActive] = useState(false);
  const { query } = props;
  const results = useCatalogQuery(active ? 'search-more:' + query.toLowerCase() : null, () => searchMusic(query, true));
  if (!active) return <AutoMore load={() => setActive(true)} />;
  if (results.error) return <ShelfError message="Couldn’t load more results." retry={results.retry} />;
  if (!results.data) return <GridSkeleton count={7} />;
  const extra = <T extends { id: string; title: string; artist: string }>(before: T[], after: T[]) => {
    const ids = new Set(before.map(a => a.id));
    const keys = new Set(before.map(a => albumKey(a.title, a.artist)));
    return after.filter(a => !ids.has(a.id) && !keys.has(albumKey(a.title, a.artist)));
  };
  const data = { albums: extra(first.albums, results.data.albums), songs: extra(first.songs, results.data.songs),
    artists: results.data.artists.filter(a => !first.artists.some(b => b.id === a.id)), hasMore: false };
  return <SearchPage {...props} data={data} more />;
}

function SearchPage({ data, onAlbum, onArtist, tileState, more }: SearchProps & { data: Matches | null; more?: boolean }) {
  return (
    <div>
      {(!data || data.artists.length > 0) && (
        <Shelf title={more ? 'More artists' : 'Artists'} loading={!data} round>
          {data?.artists.map((a) => <ArtistBubble key={a.id} artist={a} onOpen={onArtist} />)}
        </Shelf>
      )}
      {(!more || !!data?.albums.length) && <section className="mb-10">
        <h3 className="mb-3 text-xl font-bold tracking-tight">{more ? 'More albums' : 'Albums'}</h3>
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
      </section>}
      {(!more || !!data?.songs.length) && <section className="mb-10">
        <h3 className="mb-3 text-xl font-bold tracking-tight">{more ? 'More songs' : 'Songs'}</h3>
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
      </section>}
    </div>
  );
}
