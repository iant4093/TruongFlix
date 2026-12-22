import { canDownload } from '../../../lib/downloadAccess';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, Download, EyeOff, FolderSearch, ListMusic } from 'lucide-react';
import { useSectionState } from '../../../lib/sectionMemory';
import { editChoices, useProfileChoices } from '../../../lib/profileStore';
import { useLibraryStore } from '../../../store/useLibraryStore';
import { loadMusicLibrary } from '../../../music/actions';
import { isAdmin } from '../../../services/profilelock';
import TrackList from '../../../music/components/TrackList';
import { setMusicQuery, openTab } from '../../../music/nav';
import { useMusicPlayer } from '../../../music/player';
import {
  albumDetail,
  albumKey,
  type CatalogAlbum,
  type CatalogArtist, type ChartSong,
} from '../../../services/musicCatalog';
import { errorMessage } from '../../../lib/errors';
import { downloadTrack, initMusicDownloads, isActive, useMusicDownloads } from '../../../services/musicDownloads';
import { profileCanManageImport, usePlaylistImports } from '../../../services/playlistImport';
import { BrowseTabs } from '../BrowseNav';
import { topDialogRoot } from '../../../hooks/useModalDialog';
import { AlbumTile, GridSkeleton, MusicGrid, type TileState } from './MusicArt';
import MusicAlbumDialog from './MusicAlbumDialog';
import MusicArtistView from './MusicArtistView';
import MusicDownloadsDialog, { SoulseekDot } from './MusicDownloadsDialog';
import SoulseekSearchDialog from './SoulseekSearchDialog';
import MusicPlaylistImport from './MusicPlaylistImport';
import { artistKey } from '../../../services/musicDiscovery';

import { ChartRow, Home, SearchResults, Chip } from './CatalogViews';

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
  const savedOnServer = useProfileChoices(s => s.choices.albums);
  const [localSaved, setSaved] = useState<CatalogAlbum[]>(() => {
    try {
      const value = JSON.parse(localStorage.getItem(savedKey) ?? '[]');
      return Array.isArray(value) ? value.filter(a => a && typeof a.id === 'string' && typeof a.title === 'string' && typeof a.artist === 'string') : [];
    } catch { return []; }
  });
  const saved = savedOnServer ?? localSaved;
  function toggleAlbum(a: CatalogAlbum) {
    const next = saved.some(s => s.id === a.id) ? saved.filter(s => s.id !== a.id) : [a, ...saved];
    try {
      localStorage.setItem(savedKey, JSON.stringify(next));
      setSaved(next); editChoices({albums:next});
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
    <div data-music-library="" className="px-[4%] pb-24 pt-6">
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
      {nested && (!embedded || artist) && <button type="button" onClick={back} className="nf-btn-ghost mb-5">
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
        <Home SongRow={SongRow} activeMusic={activeMusic} page={page} blocked={blocked} owned={owned} onMore={openCollection} {...actions} />
      )}
      {album && <MusicAlbumDialog saved={saved.some(a => a.id === album.id)} onSave={toggleAlbum}
        hidden={blocked.has(artistKey(album.artist))} onToggleArtist={() => toggleArtist(album.artist)}
        key={album.id} album={album} onClose={() => setAlbum(null)} onArtist={openArtist} active={!downloadsOpen} />}
      {admin && downloadsOpen && <MusicDownloadsDialog onClose={() => setDownloadsOpen(false)} />}
      {admin && soulseekOpen && <SoulseekSearchDialog release={null} onClose={() => setSoulseekOpen(false)} />}
    </div>
  );
}

export function SongRow({ song, onAlbum, activeMusic, featured }: { featured?: boolean; activeMusic: Set<string>; song: ChartSong; onAlbum: (album: CatalogAlbum) => void }) {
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
  return <ChartRow song={song} featured={featured} onAlbum={onAlbum} pending={pending} downloading={downloading} download={allowed ? download : undefined} />;
}
