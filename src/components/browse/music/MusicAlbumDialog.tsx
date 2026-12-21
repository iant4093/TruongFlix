import { contextActions, copyText } from '../../../lib/contextActions';
import { canDownload } from '../../../lib/downloadAccess';
import { isAdmin } from '../../../services/profilelock';
import { useMemo, useState } from 'react';
import { AlertCircle, Download, Loader2, Music2, Play, Search, Settings2, X } from 'lucide-react';
import { useLibraryStore } from '../../../store/useLibraryStore';
import { albumKey, type CatalogRelease, type CatalogTrack } from '../../../services/musicCatalog';
import { cancelAlbumJob, downloadAlbum, downloadTrack, type AlbumJob, isActive, jobLabel, useMusicDownloads } from '../../../services/musicDownloads';
import { openRoute, openTab } from '../../../music/nav';
import { playTracks, useMusicPlayer } from '../../../music/player';
import type { MusicQuality } from '../../../types/media';
import { errorMessage } from '../../../lib/errors';
import Dropdown from '../../common/Dropdown';
import SoulseekSearchDialog from './SoulseekSearchDialog';

import { AlbumView, clock, QUALITIES, type AlbumProps } from './AlbumView';

export default function MusicAlbumDialog(props: AlbumProps) {
  const defaultQuality = useLibraryStore(s => s.settings.soulseek_quality);
  const [quality, setQuality] = useState<MusicQuality>(defaultQuality);
  const [picking, setPicking] = useState<CatalogRelease | null>(null);
  if (props.active === false) return null;
  return <>
    <AlbumView {...props} active={!picking}
      actions={release => <AlbumActions quality={quality} setQuality={setQuality} release={release} onClose={props.onClose} onPick={() => setPicking(release)} />}
      tracks={release => <Tracklist quality={quality} release={release} selected={props.album.selectedTrackId} />} />
    {picking && <SoulseekSearchDialog release={picking} onClose={() => setPicking(null)} />}
  </>;
}

function Tracklist({ release, selected, quality }: { quality: MusicQuality; release: CatalogRelease; selected?: string }) {
  const enabled = useLibraryStore(s => canDownload(s.activeProfile, 'music') && !!s.settings.music_directories.length);
  const library = useMusicPlayer(s => s.library);
  const owned = useMemo(() => {
    const key = albumKey(release.title, release.artist);
    const album = library?.albums.find(a => albumKey(a.title, a.artist) === key);
    const tracks = album && library ? library.tracks.filter(t => t.albumId === album.id) : [];
    return new Map(tracks.map(t => [albumKey(t.title, t.artist), t.id]));
  }, [library, release]);
  const jobs = useMusicDownloads(s => s.jobs);
  const active = Object.values(jobs).filter(isActive);
  const albumBusy = active.some(j => j.releaseId === release.id);
  const songs = new Map(active.filter(j => j.kind === 'song' && !j.group).map(j => [albumKey(j.album, j.artist), j]));
  const discs = useMemo(() => [...new Set(release.tracks.map((t) => t.disc))], [release.tracks]);
  return (
    <ol className="divide-y divide-white/[0.06]" aria-label="Tracklist">
      {discs.map((disc) => (
        <li key={disc}>
          {discs.length > 1 && <p className="pb-1 pt-4 text-xs font-bold uppercase tracking-widest text-white/45">Disc {disc}</p>}
          <ol>
            {release.tracks
              .filter((t) => t.disc === disc)
              .map((t) => (
                <AlbumTrack key={`${t.disc}-${t.position}`} selected={!!selected && selected === t.id}
                  release={release} track={t} quality={quality} enabled={enabled && !albumBusy}
                  job={songs.get(albumKey(t.title, t.artist || release.artist))}
                  owned={owned.get(albumKey(t.title, t.artist || release.artist))} />
              ))}
          </ol>
        </li>
      ))}
    </ol>
  );
}

function AlbumTrack({ release, track, quality, enabled, owned, job, selected }: {
  selected: boolean;
  release: CatalogRelease; track: CatalogTrack; quality: MusicQuality; enabled: boolean; owned?: number; job?: AlbumJob;
}) {
  const [starting, setStarting] = useState(false);
  const viewer = useLibraryStore(s => s.activeProfile);
  const start = async () => {
    setStarting(true);
    try {
      await downloadTrack(release, track, quality);
    } catch (e) {
      useLibraryStore.getState().toast(errorMessage(e), 'error');
    } finally {
      setStarting(false);
    }
  };
  const action = owned != null ? { label: 'Play', icon: Play, disabled: false, onSelect: () => playTracks([owned]) }
    : !enabled ? null
    : job ? { label: 'Cancel download of', icon: X, disabled: !isAdmin(viewer) && viewer?.id !== job.requestedBy, onSelect: () => cancelAlbumJob(job.id) }
    : { label: 'Download', icon: Download, disabled: starting, onSelect: start };
  return <li aria-current={selected || undefined} data-context-card="" onContextMenu={event => contextActions(event, track.title, [
    action && !action.disabled && { ...action, label: owned != null ? 'Play song' : job ? 'Cancel download' : 'Download song', danger: owned == null && !!job },
    copyText(track.title + ' — ' + (track.artist || release.artist), 'Copy song and artist'),
    copyText(release.title, 'Copy album title'),
  ])} className="flex items-center gap-4 rounded-md px-2 py-2.5 hover:bg-white/[0.05] aria-[current=true]:bg-white/10 aria-[current=true]:text-[#ff6578]">
    <span className="w-6 text-right text-sm tabular-nums text-white/45">{track.position}</span>
    <span className="min-w-0 flex-1">
      <span className="block truncate text-sm">{track.title}</span>
      {track.artist && track.artist !== release.artist && <span className="block truncate text-xs text-white/50">{track.artist}</span>}
    </span>
    <span className="text-sm tabular-nums text-white/45">{clock(track.lengthMs)}</span>
    {action && <button className="nf-circle-btn h-8 w-8" aria-label={action.label + ' ' + track.title}
      title={action.label + ' ' + track.title} disabled={action.disabled} onClick={() => void action.onSelect()}>
      {starting ? <Loader2 size={15} className="animate-spin" /> : <action.icon size={15} className={owned != null ? 'fill-current' : ''} />}
    </button>}
  </li>;
}

function AlbumActions({ release, quality, setQuality, onClose, onPick }: { quality: MusicQuality; setQuality: (quality: MusicQuality) => void; release: CatalogRelease; onClose: () => void; onPick: () => void }) {
  const viewerId = useLibraryStore(s => s.activeProfile?.id);
  const allowed = useLibraryStore(s => canDownload(s.activeProfile, 'music'));
  const admin = useLibraryStore(s => isAdmin(s.activeProfile));
  const settings = useLibraryStore((s) => s.settings);
  const library = useMusicPlayer((s) => s.library);
  // The latest download of this album (an object from the store, so it's stable between reads).
  const job = useMusicDownloads((s) => {
    let found;
    // A playlist song's download isn't this album's (a single's song shares its name).
    for (const j of Object.values(s.jobs)) if (j.kind !== 'song' && (j.releaseId === release.id || (j.album === release.title && j.artist === release.artist))) found = j;
    return found;
  });
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState('');
  const owned = useMemo(() => library?.albums.find((a) => albumKey(a.title, a.artist) === albumKey(release.title, release.artist)) ?? null, [library, release]);

  const start = async () => {
    setStarting(true);
    setError('');
    try {
      await downloadAlbum(release, quality);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setStarting(false);
    }
  };
  const openInMusic = () => {
    if (!owned) return;
    onClose();
    useLibraryStore.getState().setView('music');
    openTab('albums');
    openRoute({ page: 'album', id: owned.id });
  };

  if (owned)
    return (
      <div className="mt-6 flex flex-wrap items-center gap-3">
        <button className="nf-btn-red px-6" onClick={openInMusic}>
          <Play className="h-4 w-4 fill-current" /> Play in Music
        </button>
        {owned.trackIds.length < release.tracks.length ? <>
          <span className="text-sm text-white/55">{owned.trackIds.length} of {release.tracks.length} songs in your library</span>
          {admin && allowed && <Dropdown value={quality} options={QUALITIES} onChange={setQuality} ariaLabel="Download quality" />}
        </> : <span className="text-sm text-white/55">This album is in your library.</span>}
      </div>
    );
  if (!allowed) return <p className="mt-5 text-nf-secondary">Music downloads are off for this profile.</p>;
  if (!admin && !settings.music_directories.length) return <p className="mt-5 text-nf-secondary">Ask an admin to set up music downloads.</p>;
  if (!settings.music_directories.length)
    return (
      <div className="mt-6 flex flex-wrap items-center gap-3">
        <button
          className="nf-btn-ghost"
          onClick={() => {
            // Settings opens under Browse's dialogs, so this one steps aside.
            onClose();
            useLibraryStore.getState().setSettingsOpen(true, 'music');
          }}
        >
          <Settings2 className="h-4 w-4" /> Set up downloads
        </button>
        <span className="text-sm text-white/55">
          Add a music folder in Settings → Music to download albums.
        </span>
      </div>
    );
  if (job && isActive(job)) {
    const progress = job.total > 0 ? Math.min(1, job.bytes / job.total) : 0;
    return (
      <div className="mt-6 max-w-md">
        <div className="flex items-center gap-3 text-sm">
          <Loader2 className="h-4 w-4 animate-spin text-white/70" />
          <span className="flex-1 font-semibold">{admin ? jobLabel(job) : 'Downloading…'}</span>
          {admin && job.source && <span className="text-xs uppercase text-white/50">{job.source.format}</span>}
          {(admin || (!!viewerId && viewerId === job.requestedBy)) && <button className="nf-btn-ghost h-8 px-3 text-xs" onClick={() => void cancelAlbumJob(job.id)}>
            <X className="h-3.5 w-3.5" /> Cancel
          </button>}
        </div>
        <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-white/15" role="progressbar" aria-valuenow={Math.round(progress * 100)} aria-valuemin={0} aria-valuemax={100}>
          <div className="h-full rounded-full bg-[#ff4560] transition-[width] duration-500" style={{ width: `${progress * 100}%` }} />
        </div>
        {job.message && <p className="mt-2 text-xs text-white/50">{job.message}</p>}
      </div>
    );
  }
  return (
    <div className="mt-6">
      <div className="flex flex-wrap items-center gap-3">
        <button className="nf-btn-red px-6" onClick={() => void start()} disabled={starting}>
          {starting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}
          {job?.state === 'failed' ? 'Try again' : 'Download'}
        </button>
        {admin && <><Dropdown value={quality} options={QUALITIES} onChange={setQuality} ariaLabel="Download quality" />
        <button className="nf-btn-ghost" onClick={onPick} title="Search Soulseek and pick a copy yourself">
          <Search className="h-4 w-4" /> Choose a copy
        </button></>}
      </div>
      {(error || job?.state === 'failed') && (
        <p role="alert" className="mt-3 flex max-w-xl items-start gap-2 text-sm text-red-300">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
          {error || job?.message}
        </p>
      )}
      {job?.state === 'done' && !owned && (
        <p className="mt-3 flex items-center gap-2 text-sm text-white/60">
          <Music2 className="h-4 w-4" /> Downloaded. It appears in Music once the library scan finishes.
        </p>
      )}
      {admin && !error && job?.state !== 'failed' && (
        <p className="mt-3 max-w-xl text-xs leading-relaxed text-white/45">
          Download the full album or choose individual songs below.
        </p>
      )}
    </div>
  );
}
