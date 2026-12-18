import { useMemo } from 'react';
import { Download, Film, Music } from 'lucide-react';
import { useLibraryStore } from '../../store/useLibraryStore';
import { isAdmin } from '../../services/profilelock';
import { isActive, useMusicDownloads } from '../../services/musicDownloads';
import { isActiveDownload } from '../../services/torrents';
import { formatSpeed } from '../../lib/format';
import Dialog from '../common/Dialog';
import ProgressBar from '../common/ProgressBar';

export function DownloadsButton() {
  const active = useLibraryStore(s => s.torrents.some(t => t.mode === 'download' && isActiveDownload(t) &&
    (isAdmin(s.activeProfile) || (t.purpose !== 'game' && t.tmdbId && t.mediaKind))));
  const music = useMusicDownloads(s => Object.values(s.jobs).some(j => j.kind !== 'folder' && isActive(j)));
  return <button type="button" className="relative p-2 hover:text-white/75" title="Downloads" aria-label="Downloads"
    onClick={() => useLibraryStore.getState().setDownloadsOpen(true)}>
    <Download className="h-5 w-5" />
    {(active || music) && <span className="absolute right-1 top-1 h-2 w-2 rounded-full bg-nf-red" />}
  </button>;
}

export default function Downloads() {
  const profile = useLibraryStore(s => s.activeProfile);
  const torrents = useLibraryStore(s => s.torrents);
  const items = useLibraryStore(s => s.items);
  const jobs = useMusicDownloads(s => s.jobs);
  const admin = isAdmin(profile);
  const close = () => useLibraryStore.getState().setDownloadsOpen(false);
  const names = useMemo(() => new Map(items.map(i => [i.kind + ':' + i.tmdbId, i.title])), [items]);
  const videos = torrents.filter(t => t.mode === 'download' && (admin || (t.purpose !== 'game' && t.tmdbId && t.mediaKind)));
  const rows = [
    ...videos.map(t => ({
      key: t.infoHash, title: names.get(t.mediaKind + ':' + t.tmdbId) ?? (admin ? t.name : t.mediaKind === 'tv' ? 'TV download' : 'Movie download'),
      icon: Film, progress: t.progressPct / 100, done: t.finished,
      status: t.finished ? 'Complete' : t.error ? 'Needs attention' : t.paused ? 'Paused' : t.downloadSpeedBps ? formatSpeed(t.downloadSpeedBps) : 'Preparing',
    })),
    ...Object.values(jobs).filter(j => j.state !== 'cancelled' && j.kind !== 'folder').map(j => ({
      key: j.id, title: [j.album, j.artist].filter(Boolean).join(' · '), icon: Music,
      progress: j.total ? j.bytes / j.total : 0, done: j.state === 'done',
      status: j.state === 'done' ? 'In Library' : j.state === 'failed' ? 'Needs attention' : j.state === 'downloading' ? 'Downloading' : 'Preparing',
    })),
  ].sort((a,b) => Number(a.done) - Number(b.done));
  return <Dialog title="Downloads" open onClose={close} priority={105}>
    <p className="mb-4 text-sm text-nf-secondary">Downloads on this device appear in Library when they’re ready.</p>
    {!rows.length && <p className="py-8 text-center text-white/65">No downloads in progress</p>}
    <div className="divide-y divide-white/10">{rows.map(({ key, icon: Icon, title, progress, done, status }) =>
      <div key={key} className="flex items-center gap-4 py-4">
        <Icon className="h-5 w-5 shrink-0 text-white/60" />
        <div className="min-w-0 flex-1">
          <p className="truncate font-semibold">{title}</p>
          {!done && <ProgressBar className="mt-2" value={progress} rounded />}
        </div>
        <span className="text-sm text-white/65">{status}{!done && progress > 0 && ' · ' + Math.floor(progress * 100) + '%'}</span>
      </div>)}</div>
    <div className="mt-6 flex flex-wrap items-center gap-4">
      <button className="nf-btn-info" onClick={() => { close(); useLibraryStore.getState().setView('home'); }}>Open Library</button>
      {admin && <button className="nf-btn-ghost" onClick={() => { close(); useLibraryStore.getState().setSettingsOpen(true, 'torrents'); }}>Manage transfers</button>}
    </div>
  </Dialog>;
}
