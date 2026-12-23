import { useEffect, useMemo, useState, type ComponentProps } from 'react';
import { editChoices, useProfileChoices } from '../../../lib/profileStore';
import { useMusicPlayer } from '../../../music/player';
import { albumKey, type CatalogAlbum, type CatalogArtist, type ChartSong } from '../../../services/musicCatalog';
import { AlbumTile, GridSkeleton, MusicGrid } from './MusicArt';
import { Chip, Home, SearchResults } from './CatalogViews';
import MusicArtistView from './MusicArtistView';

export const musicTabs = [
  { value: 'discover', label: 'Discover' },
  { value: 'charts', label: 'Charts' },
  { value: 'saved', label: 'Saved' },
  { value: 'new', label: 'New releases' },
] as const;
export type MusicBrowseTab = typeof musicTabs[number]['value'];
export type Chart = 'songs' | 'albums';

function readAlbums(key: string): CatalogAlbum[] {
  try {
    const list = JSON.parse(localStorage.getItem(key) ?? '[]');
    return Array.isArray(list) ? list.filter(album => album && typeof album.id === 'string' &&
      typeof album.title === 'string' && typeof album.artist === 'string') : [];
  } catch { return []; }
}

type Transfer = { kind?: string; releaseId: string; album: string; artist: string };

/** Saved releases and active downloads belong to the selected profile.
 * Older hosts use the same per-profile local album list as the desktop. */
export function useCatalogAlbums(profile: number | undefined, jobs: Transfer[], onFailure: () => void) {
  const library = useMusicPlayer(s => s.library);
  const owned = useMemo(() => new Set(library?.albums.map(a => albumKey(a.title, a.artist))), [library?.albums]);
  const activeMusic = useMemo(() => new Set(jobs.map(job => job.kind === 'song'
    ? albumKey(job.album, job.artist) : job.releaseId)), [jobs]);
  const key = 'music:saved-albums:' + profile;
  const synced = useProfileChoices(s => s.owner === profile ? s.choices.albums : undefined);
  const [revision, refresh] = useState(0);
  const saved = useMemo(() => synced ?? (profile == null ? [] : readAlbums(key)), [profile, synced, key, revision]);
  function toggleAlbum(album: CatalogAlbum) {
    const { owner } = useProfileChoices.getState();
    if (profile == null || (owner != null && owner !== profile)) return;
    const next = saved.some(s => s.id === album.id) ? saved.filter(s => s.id !== album.id) : [album, ...saved];
    try {
      localStorage.setItem(key, JSON.stringify(next));
      refresh(n => n + 1);
      editChoices({ albums: next });
    } catch { onFailure(); }
  }
  return { library, owned, activeMusic, saved, toggleAlbum };
}

export function downloadingSong(song: ChartSong, active: Set<string>) {
  return active.has('itunes:' + song.albumId) || active.has(albumKey(song.title, song.artist));
}

/** Both hosts route catalog content here. Desktop keeps its playlist imports,
 * remote keeps its Back stack and both supply their own download commands. */
export default function CatalogPage({ query, artist, saved, chart, onChart, browser, ...home }: ComponentProps<typeof Home> & {
  query: string;
  artist?: CatalogArtist | null;
  saved: CatalogAlbum[];
  chart?: Chart;
  onChart: (chart: Chart) => void;
  browser?: boolean;
}) {
  const term = query.trim();
  const [search, setSearch] = useState(browser ? '' : term);
  useEffect(() => {
    const timer = window.setTimeout(() => setSearch(term), browser ? 350 : 400);
    return () => window.clearTimeout(timer);
  }, [term, browser]);
  const { onAlbum, onArtist, tileState } = home;
  if (artist) return <MusicArtistView key={artist.id} artist={artist} onAlbum={onAlbum} tileState={tileState} />;
  if (term) return search === term
    ? <SearchResults query={search} onArtist={onArtist} onAlbum={onAlbum} tileState={tileState} />
    : <GridSkeleton count={browser ? undefined : 7} />;
  if (home.page === 'saved') {
    const grid = saved.length ? <MusicGrid name="saved" items={saved.map(album =>
      <AlbumTile key={album.id} album={album} state={tileState(album)} onOpen={onAlbum} />)} /> : null;
    if (browser) return grid ?? <p className="py-10 text-center text-white/60">Choose Save album on a release to find it here.</p>;
    return <section>
      <h2 className="mb-2 text-2xl font-bold">Saved albums</h2>
      <p className="mb-6 text-sm text-nf-secondary">Open an album to download it or play it from Library.</p>
      {grid ?? <p className="py-16 text-center text-nf-secondary">Open a release and choose Save album to find it here.</p>}
    </section>;
  }
  return <>
    {chart && <div className="mb-5 flex gap-2">
      {(['songs', 'albums'] as const).map(c =>
        <Chip key={c} active={c === chart} onClick={() => onChart(c)}>{c === 'songs' ? 'Songs' : 'Albums'}</Chip>)}
    </div>}
    <Home {...home} />
  </>;
}
