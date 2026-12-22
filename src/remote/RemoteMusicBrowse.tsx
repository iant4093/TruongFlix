import { contextActions, copyText } from '../lib/contextActions';
import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, Download, X } from 'lucide-react';
import { BrowseTabs } from '../components/browse/BrowseNav';
import { MusicCatalogClient, type CatalogClient } from '../components/browse/music/CatalogClient';
import { ChartRow, Chip, Home, SearchResults } from '../components/browse/music/CatalogViews';
import { AlbumView, clock, QUALITIES } from '../components/browse/music/AlbumView';
import MusicArtistView from '../components/browse/music/MusicArtistView';
import { AlbumTile, MusicGrid, GridSkeleton } from '../components/browse/music/MusicArt';
import Dialog from '../components/common/Dialog';
import Dropdown from '../components/common/Dropdown';
import ProgressBar from '../components/common/ProgressBar';
import { editChoices, useProfileChoices } from '../lib/profileStore';
import { albumKey, type CatalogArtist, type CatalogAlbum, type ChartSong } from '../services/musicCatalog';
import type { MusicTransfer } from '../services/musicCatalogRoute';
import type { MusicQuality } from '../types/media';
import { loadMusicLibrary } from '../music/actions';
import { useMusicPlayer } from '../music/player';
import { openRoute, openTab } from '../music/nav';
import { api, qs } from './api';
import type { RemoteWho } from './RemoteBits';
import type { RemoteProfile } from './types';
import { errorMessage } from '../lib/errors';
import { SectionMemory } from '../lib/sectionMemory';
import { ensureVisible } from '../lib/spatialNav';
import { useBackToClose } from './backStack';

type Status = { allowed: boolean; enabled: boolean; configured: boolean; country: string; quality: MusicQuality; jobs: MusicTransfer[] };
const running = (job: MusicTransfer) => !['done', 'failed', 'cancelled'].includes(job.state);
const percent = (job: MusicTransfer) => job.total > 0 ? Math.min(100, Math.floor(job.bytes * 100 / job.total)) : 0;
const label = (job: MusicTransfer) => job.state === 'downloading' && job.total ? percent(job) + '%' :
  job.state === 'done' ? 'Downloaded' : job.state.charAt(0).toUpperCase() + job.state.slice(1);
const tabs = [
  { value: 'discover', label: 'Discover' }, { value: 'charts', label: 'Charts' },
  { value: 'saved', label: 'Saved' }, { value: 'new', label: 'New releases' },
] as const;
const empty = new Set<string>();
const SongAction = createContext<{ start?: (id: string, track?: string) => void; pending: string }>({ pending: '' });
function Song({ song, activeMusic, onAlbum, featured }: { featured?: boolean; song: ChartSong; activeMusic: Set<string>; onAlbum: (a: CatalogAlbum) => void }) {
  const { start, pending } = useContext(SongAction);
  return <ChartRow song={song} featured={featured} onAlbum={onAlbum} pending={pending === song.id}
    downloading={activeMusic.has('itunes:' + song.albumId) || activeMusic.has(albumKey(song.title, song.artist))}
    download={start && (() => start(song.albumId, song.id))} />;
}

function musicClient(who: RemoteWho, country: string): CatalogClient {
  const read = <T,>(view: string, id?: string, q?: string) =>
    api<T>('/music/catalog' + qs({ view, id, q, profile: who.id, key: who.key }));
  return {
    chartCountry: () => country, topSongs: () => read('songs'), topAlbums: () => read('albums'),
    chartPool: () => read('pool'), moreMusic: source => read('more', undefined, source),
    searchMusic: (q, expanded) => read(expanded ? 'search-more' : 'search', undefined, q),
    artistDetail: artist => read('artist', artist.id, artist.name), artistPhoto: id => read('photo', id),
    albumDetail: id => read('album', id), albumsByName: q => read('artist-albums', undefined, q),
  };
}

export default function RemoteMusicBrowse({ who, query, toLibrary }: { who: RemoteWho & { profile: RemoteProfile }; query: string; toLibrary: () => void }) {
  const [status, setStatus] = useState<Status>();
  const [error, fail] = useState('');
  const [pending, setPending] = useState('');
  const [quality, setQuality] = useState<MusicQuality>();
  const [artist, setArtist] = useState<CatalogArtist>();
  const [album, setAlbum] = useState<CatalogAlbum>();
  const [downloads, showDownloads] = useState(false);
  const [tab, setTab] = useState<(typeof tabs)[number]['value']>('discover');
  const [chart, setChart] = useState('songs');
  const [collection, setCollection] = useState('');
  const [search, setSearch] = useState('');
  const savedKey = 'music:saved-albums:' + who.id;
  const savedOnServer = useProfileChoices(s => s.choices.albums);
  const [localSaved, setSaved] = useState<CatalogAlbum[]>(() => {
    try { const rows = JSON.parse(localStorage.getItem(savedKey) ?? '[]'); return Array.isArray(rows) ? rows : []; }
    catch { return []; }
  });
  const saved = savedOnServer ?? localSaved;
  const library = useMusicPlayer(s => s.library);
  const owned = useMemo(() => new Set(library?.albums.map(a => albumKey(a.title, a.artist))), [library]);
  const client = useMemo(() => musicClient(who, status?.country ?? ''), [who, status?.country]);
  const enabled = status?.allowed && status.enabled && status.configured;
  const jobs = status?.jobs ?? [];
  const active = jobs.filter(running);
  const activeMusic = new Set(active.map(j => j.kind === 'song' ? albumKey(j.album, j.artist) : j.releaseId));
  const request = { profile: who.id, key: who.key };
  const [revision, refresh] = useState(0);
  const completed = useRef(0);
  const [offline, setOffline] = useState(false);
  useEffect(() => {
    void loadMusicLibrary();
    const token = new AbortController();
    let timer = 0;
    async function poll() {
      let delay = 15000;
      try {
        if (document.hidden) return;
        const next = await api<Status>('/music/downloads' + qs({ profile: who.id, key: who.key }), { signal: token.signal });
        if (token.signal.aborted) return;
        if (!Array.isArray(next.jobs)) throw new Error();
        setStatus(next);
        setOffline(false);
        const count = next.jobs.filter(j => j.state === 'done').length;
        if (count > completed.current) void loadMusicLibrary(true);
        completed.current = count;
        if (next.jobs.some(running) || downloads || pending) delay = 2500;
      } catch { if (!token.signal.aborted) setOffline(true); }
      finally { if (!token.signal.aborted) timer = window.setTimeout(poll, delay); }
    }
    void poll();
    return () => { token.abort(); clearTimeout(timer); };
  }, [who, revision, downloads, pending]);
  useEffect(() => {
    const timer = setTimeout(() => setSearch(query.trim()), 350);
    return () => clearTimeout(timer);
  }, [query]);
  useBackToClose(!!collection, () => setCollection(''));
  useBackToClose(!!artist, () => setArtist(undefined));
  useBackToClose(!!album, () => setAlbum(undefined));
  useBackToClose(downloads, () => showDownloads(false));
  const nested = !!artist || !!collection;
  const content = useRef<HTMLDivElement>(null);
  const origins = useRef(new Map<string, { label: string; y: number }>());
  const route = artist ? 'artist' : collection || 'home';
  function remember() {
    const active = document.activeElement;
    if (!active || !content.current?.contains(active) || !document.documentElement.classList.contains('tv-focus')) return;
    const label = active.getAttribute('aria-label') || active.textContent;
    if (label) origins.current.set(route, { label, y: window.scrollY });
  }
  useLayoutEffect(() => {
    const origin = origins.current.get(route);
    origins.current.delete(route);
    if (!origin || !document.documentElement.classList.contains('tv-focus')) return;
    const target = Array.from(content.current?.querySelectorAll('button') ?? [])
      .find(button => (button.getAttribute('aria-label') || button.textContent) === origin.label);
    if (target) {
      window.scrollTo({ top: origin.y, behavior: 'instant' });
      target.focus({ preventScroll: true });
      ensureVisible(target);
    }
  }, [route]);
  const choice = quality ?? status?.quality ?? 'lossless';
  const start = async (id: string, track?: string) => {
    if (pending || !enabled) return;
    setPending(track ?? 'album');
    fail('');
    try {
      const job = await api<MusicTransfer>('/music/download', { body: { ...request, id, track, quality: choice }, timeout: 160000 });
      setStatus(s => s && { ...s, jobs: [...s.jobs.filter(j => j.id !== job.id), job] });
      if (!album) showDownloads(true);
    } catch (e) { fail(errorMessage(e)); }
    finally { setPending(''); }
  };
  const tileState = (a: CatalogAlbum) => ({
    owned: owned.has(albumKey(a.title, a.artist)), job: active.find(j => j.releaseId === 'itunes:' + a.id),
  });
  const actions = { onAlbum: (a: CatalogAlbum) => { fail(''); setAlbum(a); }, tileState, onArtist: (a: CatalogArtist) => { remember(); setArtist(a); } };
  const alert = error && <p role="alert" className="py-3 text-sm text-red-300">{error}</p>;
  // Preserve the loaded public batches so a TV remote can return focus to
  // an artist far below the first page. Scroll/focus are managed above.
  return <SectionMemory key={who.id} section={'remote:music:' + who.id} active={false}>
    <MusicCatalogClient.Provider value={client}>
    <div ref={content} className="px-[4%] pb-12">
      <div className="mb-6 flex flex-wrap items-center justify-between gap-3">
        {nested ? <button className="nf-btn-ghost" onClick={() => artist ? setArtist(undefined) : setCollection('')}>
          <ChevronLeft size={18} />Back to music</button> :
          query ? <h2 className="text-xl font-semibold">Music results</h2> :
            <div className="no-scrollbar min-w-0 max-w-full overflow-x-auto px-2.5">
              <BrowseTabs ariaLabel="Browse music" value={tab} options={tabs} onChange={setTab} />
            </div>}
        {(enabled || jobs.length > 0) && <button className="nf-btn-ghost" aria-label="Music downloads" onClick={() => showDownloads(true)}>
          <Download size={18} />Downloads{active.length ? ' · ' + active.length : ''}</button>}
      </div>
      {offline && <button className="nf-btn-ghost" onClick={() => refresh(n => n + 1)}>Retry music downloads</button>}
      {!album && !downloads && alert}
      {artist ? <MusicArtistView artist={artist} {...actions} /> :
       query ? search === query.trim() ? <SearchResults query={search} {...actions} /> : <GridSkeleton /> :
       tab === 'saved' && !collection ? saved.length ? <MusicGrid name="saved" items={saved.map(a =>
         <AlbumTile key={a.id} album={a} state={tileState(a)} onOpen={actions.onAlbum} />)} /> :
         <p className="py-10 text-center text-white/60">Choose Save album on a release to find it here.</p> :
       <SongAction.Provider value={{ start: enabled ? start : undefined, pending }}>
         {!collection && tab === 'charts' && <div className="mb-5 flex gap-2">
           {['songs','albums'].map(c => <Chip key={c} active={c === chart} onClick={() => setChart(c)}>{c === 'songs' ? 'Songs' : 'Albums'}</Chip>)}
         </div>}
         <Home page={collection || (tab === 'charts' ? chart : tab)} blocked={empty} owned={owned} activeMusic={activeMusic}
           onMore={key => { remember(); setCollection(key); }} SongRow={Song} {...actions} />
       </SongAction.Provider>}
      {album && <AlbumView album={album} onClose={() => setAlbum(undefined)}
        onArtist={a => { setAlbum(undefined); setArtist(a); }} saved={saved.some(a => a.id === album.id)}
        onSave={a => {
          const next = saved.some(x => x.id === a.id) ? saved.filter(x => x.id !== a.id) : [a, ...saved];
          try { localStorage.setItem(savedKey, JSON.stringify(next)); setSaved(next); editChoices({albums:next}); } catch { fail('Couldn’t save this album.'); }
        }}
        actions={release => {
          const local = library?.albums.find(a => albumKey(a.title, a.artist) === albumKey(release.title, release.artist));
          const job = active.find(j => j.releaseId === release.id);
          return <div className="mt-5 flex flex-wrap items-center gap-3">
            {local ? <button className="nf-btn-play" onClick={() => { toLibrary(); openTab('albums'); openRoute({ page: 'album', id: local.id }); }}>Open in Library</button> :
             job ? <button className="nf-btn-info" onClick={() => showDownloads(true)}>{label(job)}</button> :
             enabled && <button className="nf-btn-red" disabled={!!pending} onClick={() => start(album.id)}>
               <Download size={17} />{pending === 'album' ? 'Starting…' : 'Download album'}</button>}
            {enabled && <Dropdown ariaLabel="Music quality" value={choice} options={QUALITIES} onChange={setQuality} />}
            {!local && status && !enabled && <p className="text-sm text-white/70">{!status.allowed ? 'Music downloads are off for this profile.' :
              !status.enabled ? 'Server downloads are off in Settings → Devices.' :
              who.profile.standalone ? 'Set up a download source on the server first.' : 'Add a music folder on the server first.'}</p>}
            {alert}
          </div>;
        }}
        tracks={release => <div className="divide-y divide-white/10">
          {release.tracks.map(t => {
            const song = active.find(j => j.kind === 'song' && albumKey(j.album, j.artist) === albumKey(t.title, t.artist || release.artist));
            return <div key={t.disc + ':' + t.position} data-context-card="" onContextMenu={event => contextActions(event, t.title, [
              song ? { label: 'View downloads', icon: Download, onSelect: () => showDownloads(true) } :
                !!enabled && !!t.id && { label: 'Download song', icon: Download, disabled: !!pending || activeMusic.has(release.id), onSelect: () => start(album.id, t.id) },
              copyText(t.title, 'Copy song title'),
            ])} className={'flex items-center gap-3 rounded-md p-2 ' + (t.id && album.selectedTrackId === t.id ? 'bg-white/10' : '')}>
              <span className="text-sm text-white/60">{t.position}</span>
              <span className="min-w-0 flex-1 truncate">{t.title}</span>
              <span className="text-sm text-white/60">{clock(t.lengthMs)}</span>
              {song ? <button className="nf-btn-ghost" onClick={() => showDownloads(true)}>{label(song)}</button> :
                enabled && t.id && <button className="nf-circle-btn size-10" aria-label={'Download ' + t.title}
                  disabled={!!pending || activeMusic.has(release.id)} onClick={() => start(album.id, t.id)}>
                  {pending === t.id ? '…' : <Download size={17} />}</button>}
            </div>;
          })}
        </div>} />}
      {downloads && <Dialog title="Music downloads" priority={130} onClose={() => showDownloads(false)}>
        {alert}
        {!jobs.length && <p className="text-white/65">Downloads to your server will appear here.</p>}
        {[...jobs].reverse().map(j => <div key={j.id} className="flex items-center gap-4 border-b border-white/10 py-4">
          <div className="min-w-0 flex-1"><p className="truncate font-semibold">{j.album}</p>
            <p className="truncate text-sm text-white/70">{j.artist} · {label(j)}</p>
            {running(j) && <ProgressBar rounded value={percent(j) / 100} className="mt-2" />}</div>
          {running(j) && <button aria-label={'Cancel download of ' + j.album} className="nf-circle-btn size-10" onClick={async () => {
            try { await api('/music/cancel', { body: { ...request, id: j.id } }); refresh(n => n + 1); }
            catch (e) { fail(errorMessage(e)); }
          }}><X size={17} /></button>}
        </div>)}
      </Dialog>}
    </div>
    </MusicCatalogClient.Provider>
  </SectionMemory>;
}
