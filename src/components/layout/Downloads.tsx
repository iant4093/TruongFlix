import { contextActions, copyText } from '../../lib/contextActions';
import { CheckNotice, CheckBadge } from '../common/AutoChecks';
import { useMemo, useState } from 'react';
import { Download, Film, Info, Music, Pause, Play, X, Check } from 'lucide-react';
import { useLibraryStore } from '../../store/useLibraryStore';
import { isAdmin } from '../../services/profilelock';
import { cancelAlbumJob, isActive, useMusicDownloads } from '../../services/musicDownloads';
import { canStreamTorrent, playTorrentByHash, canCancelDownload, formatEta, isActiveDownload, pauseTorrent, removeTorrent, resumeTorrent } from '../../services/torrents';
import { formatBytes, formatSpeed } from '../../lib/format';
import Dialog from '../common/Dialog';
import ProgressBar from '../common/ProgressBar';

export function DownloadsButton() {
  const active = useLibraryStore(s => s.torrents.some(t => t.mode === 'download' && isActiveDownload(t) &&
    (isAdmin(s.activeProfile) || (t.purpose !== 'game' && t.tmdbId && t.mediaKind))));
  const music = useMusicDownloads(s => Object.values(s.jobs).some(j => j.kind !== 'folder' && isActive(j)));
  return <button type="button" className="relative p-2 hover:text-white/75" title="Downloads" aria-label="Downloads"
    onClick={() => useLibraryStore.getState().setDownloadsOpen(true)}>
    <Download className="h-5 w-5" />
    <CheckBadge />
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
  const titles = useMemo(() => new Map(items.filter(i => i.tmdbId).map(i => [i.kind + ':' + i.tmdbId, i])), [items]);
  const videos = torrents.filter(t => t.mode === 'download' && (admin || (t.purpose !== 'game' && t.tmdbId && t.mediaKind)));
  const [busy, setBusy] = useState<string | null>(null);
  const rows = [
    ...videos.map(t => ({
      key: t.infoHash, cover: titles.get(t.mediaKind + ':' + t.tmdbId)?.poster,
      title: titles.get(t.mediaKind + ':' + t.tmdbId)?.title ?? t.displayTitle ?? (admin ? t.name : t.mediaKind === 'tv' ? 'TV download' : 'Movie download'),
      icon: Film, progress: t.progressPct / 100, done: t.finished, bytes: t.progressBytes, total: t.totalBytes,
      detail: [t.mediaKind === 'tv' ? 'TV' : t.mediaKind === 'movie' ? 'Movie' : '',
        isActiveDownload(t) && t.downloadSpeedBps > 0 && formatSpeed(t.downloadSpeedBps),
        isActiveDownload(t) && t.etaSecs != null && t.etaSecs > 0 && formatEta(t.etaSecs) + ' left'].filter(Boolean).join(' · '),
      status: t.finished ? 'Complete' : t.error ? 'Needs attention' : t.paused ? 'Paused' : t.downloadSpeedBps ? 'Downloading' : 'Preparing',
      video: t, owner: t.requestedBy,
    })),
    ...Object.values(jobs).filter(j => j.state !== 'cancelled' && j.kind !== 'folder').map(j => ({
      key: j.id, cover: j.cover, title: [j.album, j.artist].filter(Boolean).join(' · '), icon: Music,
      progress: j.total ? j.bytes / j.total : 0, done: j.state === 'done', bytes: j.bytes, total: j.total,
      detail: j.filesTotal ? j.filesDone + ' of ' + j.filesTotal + ' tracks' : 'Music',
      status: j.state === 'done' ? 'In Library' : j.state === 'failed' ? 'Needs attention' : j.state[0].toUpperCase() + j.state.slice(1),
      video: null, owner: j.requestedBy,
    })),
  ].sort((a,b) => Number(a.done) - Number(b.done));

  const control = async (row: typeof rows[number], action: 'pause' | 'resume' | 'cancel') => {
    if (busy || !profile) return;
    setBusy(row.key);
    try {
      if (action === 'cancel' && !await useLibraryStore.getState().confirm({
        title: 'Cancel download?', message: 'Stop downloading “' + row.title + '” and remove its incomplete files?',
        confirmLabel: 'Cancel download', cancelLabel: 'Keep download', danger: true,
      })) return;
      const state = useLibraryStore.getState();
      if (state.profileGate || state.activeProfile?.id !== profile.id) return;
      const current = row.video ? state.torrents.find(t => t.infoHash === row.key) : useMusicDownloads.getState().jobs[row.key];
      if (!current || (!isAdmin(state.activeProfile) && current.requestedBy !== profile.id)) return;
      if ('infoHash' in current) {
        if (current.finished || current.deletingFiles || current.purpose === 'game' || current.mode !== 'download') return;
        if (action === 'cancel') {
          if (!canCancelDownload(current)) return;
          if (!current.paused && current.inSession) await pauseTorrent(row.key);
          await removeTorrent(row.key, true, undefined, profile.id);
        } else if (action === 'pause') await pauseTorrent(row.key);
        else await resumeTorrent(row.key);
      } else if (action === 'cancel' && isActive(current)) await cancelAlbumJob(row.key);
    } catch (err) {
      useLibraryStore.getState().toast(admin && err instanceof Error ? err.message : 'Could not update this download. Check its status and try again.', 'error');
    } finally { setBusy(null); }
  };

  const count = rows.filter(row => !row.done && row.status !== 'Needs attention' && row.status !== 'Paused').length;
  const paused = rows.filter(row => row.status === 'Paused').length;
  return <Dialog title="Downloads" open onClose={close} priority={105} size="lg">
    <CheckNotice />
    <p className="mb-3 text-sm text-nf-secondary">{count ? count + ' in progress' : 'No downloads in progress'}{paused ? ' · ' + paused + ' paused' : ''} · {rows.filter(r => r.done).length} complete</p>
    <div className="space-y-2">{rows.map(row => {
      const { key, icon: Icon, title, progress, done, status, video } = row;
      const item = video && video.purpose !== 'game' && titles.get(video.mediaKind + ':' + video.tmdbId);
      const manage = !done && (admin || (!!profile && row.owner === profile.id)) && !video?.deletingFiles && video?.purpose !== 'game';
      const button = 'nf-circle-btn h-9 w-9 disabled:opacity-40';
      const playable = video && video.purpose !== 'game' && !video.deletingFiles && profile?.maturity === 'all'
        && (done || canStreamTorrent(video));
      const open = () => { if (item) { close(); useLibraryStore.getState().openDetail(item.key); } };
      const play = () => { if (video) { close(); void playTorrentByHash(video.infoHash); } };
      const resumable = video?.paused || video?.error;
      const canPause = video && (video.inSession || video.pendingPaused);
      const canCancel = manage && (video ? canCancelDownload(video) : isActive(jobs[key]));
      return <div key={key} data-context-card="" onContextMenu={event => contextActions(event, title, [
        playable && { label: 'Play', icon: Play, onSelect: play },
        item && { label: 'Open in Library', icon: Info, onSelect: open },
        manage && canPause && { label: resumable ? 'Resume download' : 'Pause download', icon: resumable ? Play : Pause,
          disabled: !!busy, onSelect: () => control(row, resumable ? 'resume' : 'pause') },
        copyText(title),
        canCancel && 'divider',
        canCancel && { label: 'Cancel download', icon: X, danger: true, disabled: !!busy, onSelect: () => control(row, 'cancel') },
      ])} className="relative grid grid-cols-[3.5rem_minmax(0,1fr)_auto_5.5rem] items-center gap-4 rounded-xl bg-white/[.045] p-3 transition-colors hover:bg-white/[.08]">
        <div className={`relative grid w-14 shrink-0 place-items-center overflow-hidden rounded-md bg-white/[.07] text-white/75 ${video ? 'aspect-[2/3]' : 'aspect-square'}`}>
          <Icon size={21} />
          {row.cover && <img key={row.cover} className="absolute inset-0 h-full w-full object-cover" loading="lazy"
            src={row.cover} alt="" onError={event => { event.currentTarget.hidden = true; }} />}
        </div>
        <div className="min-w-0">
          {item ? <button type="button" title={title} aria-label={'Open ' + title + ' in Library'}
            className="block w-full truncate text-left font-semibold after:absolute after:inset-0 after:z-[1] after:rounded-xl hover:underline focus-visible:after:ring-2"
            onClick={open}>{title}</button>
            : <p title={title} className="truncate font-semibold">{title}</p>}
          {!done && <ProgressBar label={title} className="mt-2" value={progress} rounded animated />}
          <p className="mt-1.5 text-xs tabular-nums text-white/60">{[row.detail, row.total > 0 && (done ? formatBytes(row.total) : formatBytes(row.bytes) + ' of ' + formatBytes(row.total))].filter(Boolean).join(' · ')}</p>
        </div>
        <span className="inline-flex items-center justify-end gap-1.5 whitespace-nowrap text-sm tabular-nums text-white/75">
          {done && <Check size={15} aria-hidden />}{status}{!done && progress > 0 && ' · ' + Math.floor(progress * 100) + '%'}
        </span>
        <div className="relative z-[2] flex flex-col items-center justify-center gap-2 empty:pointer-events-none">
          {playable && <button type="button" aria-label={'Play ' + title} className="nf-btn-play h-9 w-full justify-center rounded-full px-3 py-0 text-sm"
            onClick={play}>
            <Play className="h-4 w-4 fill-current" />Play
          </button>}
          {manage && <div className="flex gap-2">
            {canPause && <button className={button} disabled={!!busy}
              aria-label={(video.paused || video.error ? 'Resume ' : 'Pause ') + title} title={video.paused || video.error ? 'Resume' : 'Pause'}
              onClick={() => void control(row, video.paused || video.error ? 'resume' : 'pause')}>
              {video.paused || video.error ? <Play size={15} /> : <Pause size={15} />}
            </button>}
            {canCancel && <button className={button} disabled={!!busy}
              aria-label={'Cancel ' + title} title="Cancel download" onClick={() => void control(row, 'cancel')}><X size={16} /></button>}
          </div>}
        </div>
      </div>;
    })}</div>
    <div className="mt-6 flex flex-wrap items-center gap-4">
      <button className="nf-btn-info" onClick={() => { close(); useLibraryStore.getState().setView('home'); }}>Open Library</button>
      {admin && <button className="nf-btn-ghost" onClick={() => { close(); useLibraryStore.getState().setSettingsOpen(true, 'torrents'); }}>Manage transfers</button>}
    </div>
  </Dialog>;
}
