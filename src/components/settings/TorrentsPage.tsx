import { contextActions, copyText } from '../../lib/contextActions';
import SourceSettings from '../browse/SourceSettings';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  CheckCircle2,
  Clock,
  FolderOpen,
  HardDriveDownload,
  Info,
  Magnet,
  Pause,
  Play,
  Plus,
  Shuffle,
  Square,
  Trash2,
} from 'lucide-react';
import { useLibraryStore } from '../../store/useLibraryStore';
import type { OsHandlerStatus, TorrentItem, TorrentMode, TorrentState } from '../../types/media';
import {
  canStreamTorrent,
  checkOsHandlerStatus,
  formatEta,
  formatExpiryRemaining,
  isActiveDownload,
  keepStreamPermanently,
  needsDownloadProtection,
  pauseAllTorrents,
  pauseTorrent,
  playTorrentByHash,
  registerOsHandler,
  removeTorrent,
  resumeAllTorrents,
  resumeTorrent,
  setTorrentDeleteOnComplete,
  stopSeedingTorrent,
  torrentStatusLabel,
} from '../../services/torrents';
import { FILE_MANAGER_NAME, revealInFileManager } from '../../services/files';
import Dropdown from '../common/Dropdown';
import { formatBytes, formatPercent, formatSpeed } from '../../lib/format';
import { errorMessage } from '../../lib/errors';
import { basename } from '../../lib/path';
import { IS_PORTABLE } from '../../lib/platform';
import { Advanced, Block, BTN, BTN_DANGER, BTN_PRIMARY, Group, INPUT, NumberField, Page, Row, Segmented, StatusText, Switch, ToggleRow } from './ui';

type TransferFilter = 'all' | 'downloading' | 'streams' | 'seeding' | 'completed';

const CACHE_OPTIONS: [number, string][] = [
  [6, '6h'],
  [24, '24h'],
  [72, '3d'],
  [168, '7d'],
  [720, '30d'],
];

const RATIO_OPTIONS: [number, string][] = [
  [0, 'Unlimited'],
  [0.5, '0.5×'],
  [1, '1.0×'],
  [2, '2.0×'],
];

const SEED_TIME_OPTIONS: [number, string][] = [
  [0, 'Unlimited'],
  [60, '1h'],
  [360, '6h'],
  [1440, '24h'],
];

const badgeStyles: Record<TorrentState, string> = {
  resolving: 'border-amber-400/40 bg-amber-500/15 text-amber-200',
  initializing: 'border-nf-download/40 bg-nf-download/15 text-nf-download-text',
  downloading: 'border-nf-download/40 bg-nf-download/15 text-nf-download-text',
  seeding: 'border-emerald-400/40 bg-emerald-500/15 text-emerald-200',
  stopped_seeding: 'border-white/20 bg-white/10 text-nf-secondary',
  completed: 'border-emerald-400/30 bg-emerald-500/10 text-emerald-200',
  paused: 'border-white/20 bg-white/10 text-nf-secondary',
  error: 'border-nf-red/40 bg-nf-red/15 text-red-300',
};

export default function TorrentsPage() {
  const settings = useLibraryStore((s) => s.settings);
  const update = useLibraryStore((s) => s.updateSettings);
  const torrents = useLibraryStore((s) => s.torrents);
  const savingStreams = useLibraryStore(s => s.savingStreams);
  const items = useLibraryStore((s) => s.items);
  const openAddTorrent = useLibraryStore((s) => s.openAddTorrentFromSettings);
  const openDetail = useLibraryStore((s) => s.openDetail);
  const setSettingsOpen = useLibraryStore((s) => s.setSettingsOpen);
  const confirm = useLibraryStore((s) => s.confirm);
  const toast = useLibraryStore((s) => s.toast);

  const [sourceOpen, setSourceOpen] = useState(false);
  const [filter, setFilter] = useState<TransferFilter>('all');
  const [osStatus, setOsStatus] = useState<OsHandlerStatus | null>(null);
  const [registeringOs, setRegisteringOs] = useState(false);
  const activeActions = useRef(new Set<string>());
  const [busyTransfers, setBusyTransfers] = useState<ReadonlySet<string>>(new Set());
  const [, setTick] = useState(0);

  // Refresh countdown labels every 30s
  useEffect(() => {
    const id = window.setInterval(() => setTick((n) => n + 1), 30_000);
    return () => window.clearInterval(id);
  }, []);

  useEffect(() => {
    checkOsHandlerStatus()
      .then(setOsStatus)
      .catch(() => {});
  }, []);

  const totals = useMemo(() => {
    let dl = 0;
    let ul = 0;
    let boundPort: number | null = null;
    for (const t of torrents) {
      dl += t.downloadSpeedBps || 0;
      ul += t.uploadSpeedBps || 0;
      if (t.listenPort && !boundPort) boundPort = t.listenPort;
    }
    return { dl, ul, boundPort };
  }, [torrents]);
  const hasActiveTransfers = torrents.some((t) => t.inSession);
  const canResume = torrents.some((t) => t.pendingPaused || (t.inSession && t.paused));

  const filtered = useMemo(() => {
    return torrents.filter((t) => {
      if (filter === 'downloading') return isActiveDownload(t);
      if (filter === 'streams') return t.mode === 'stream';
      if (filter === 'seeding') return t.state === 'seeding';
      if (filter === 'completed') return t.finished;
      return true;
    });
  }, [torrents, filter]);

  const folderOptions = useMemo(
    () => [
      { value: '', label: 'Auto-detect from library' },
      ...settings.media_directories.map((dir) => ({
        value: dir,
        label: basename(dir),
        hint: dir,
      })),
    ],
    [settings.media_directories],
  );

  const matchedTitle = (t: TorrentItem) =>
    (t.movieId != null ? items.find((i) => i.kind === 'movie' && (i.id === t.movieId || i.versions.some((v) => v.id === t.movieId))) : null) ??
    (t.seriesId != null ? items.find((i) => i.kind === 'tv' && i.id === t.seriesId) : null);

  const handleSetDefaultHandler = async () => {
    setRegisteringOs(true);
    try {
      const res = await registerOsHandler();
      setOsStatus(res);
      toast('TruongFlix registered as default handler for magnet links and .torrent files', 'success');
    } catch (e) {
      toast(`Couldn’t register default handler: ${String(e)}`, 'error');
    } finally {
      setRegisteringOs(false);
    }
  };

  const runTransferAction = async (t: TorrentItem, verb: string, run: () => Promise<unknown>) => {
    if (activeActions.current.has(t.infoHash)) return;
    activeActions.current.add(t.infoHash);
    setBusyTransfers(new Set(activeActions.current));
    try {
      await run();
    } catch (e) {
      toast(`Could not ${verb} “${t.name}”: ${errorMessage(e)}`, 'error');
    } finally {
      activeActions.current.delete(t.infoHash);
      setBusyTransfers(new Set(activeActions.current));
    }
  };

  const handleDeleteWithFiles = async (t: TorrentItem) => {
    const ok = await confirm({
      title: 'Delete torrent & downloaded files?',
      message: `This will remove “${t.name}” and permanently delete its downloaded files. For an inactive download, delete its files from the Library.`,
      confirmLabel: 'Delete files',
      danger: true,
    });
    if (!ok) return;
    await runTransferAction(t, 'delete', async () => {
      await removeTorrent(t.infoHash, true);
      toast(`Removed “${t.name}” and any downloaded files`, 'info');
    });
  };

  return (
    <Page
      title="Torrents"
      description="Stream sequentially or download directly into your Movies and TV libraries with full BitTorrent controls."
    >
      {/* 1. Transfers List */}
      <Group
        title="Transfers"
        description="Active downloads, sequential streams, and completed transfers."
      >
        <Block className="flex flex-wrap items-center justify-between gap-3 bg-black/20">
          <div role="group" aria-label="Filter transfers" className="flex flex-wrap items-center gap-1.5">
            {(
              [
                ['all', `All (${torrents.length})`],
                ['downloading', 'Downloading'],
                ['streams', 'Streams'],
                ['seeding', 'Seeding'],
                ['completed', 'Completed'],
              ] as [TransferFilter, string][]
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                onClick={() => setFilter(id)}
                aria-pressed={filter === id}
                className={`rounded-full px-3 py-1 text-xs font-medium transition-colors ${
                  filter === id ? 'bg-white text-black' : 'bg-white/5 text-nf-secondary hover:bg-white/10 hover:text-white'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {hasActiveTransfers && (
              <div className="mr-1 flex items-center gap-2.5 rounded-full border border-white/10 bg-black/40 px-3 py-1 text-xs tabular-nums">
                <span className="flex w-24 items-center gap-1 whitespace-nowrap text-nf-download-text">
                  <ArrowDown className="h-3 w-3 shrink-0" /> {formatSpeed(totals.dl)}
                </span>
                <span className="flex w-24 items-center gap-1 whitespace-nowrap text-emerald-300">
                  <ArrowUp className="h-3 w-3 shrink-0" /> {formatSpeed(totals.ul)}
                </span>
              </div>
            )}
            {(hasActiveTransfers || canResume) && (
              <>
                <button type="button" disabled={!hasActiveTransfers} onClick={() => void pauseAllTorrents()} className={BTN} title="Pause all active torrents">
                  <Pause className="h-3.5 w-3.5" /> Pause All
                </button>
                <button type="button" disabled={!canResume} onClick={() => void resumeAllTorrents()} className={BTN} title="Resume paused torrents">
                  <Play className="h-3.5 w-3.5" /> Resume All
                </button>
              </>
            )}
            <button
              type="button"
              onClick={() => openAddTorrent()}
              className={BTN_PRIMARY}
            >
              <Plus className="h-4 w-4" /> Add magnet or .torrent
            </button>
          </div>
        </Block>

        {filtered.length === 0 ? (
          <Block className="py-10 text-center">
            <Magnet className="mx-auto mb-2.5 h-8 w-8 text-white/25" />
            <p className="text-sm font-semibold text-white">
              {torrents.length === 0 ? 'No torrents yet' : 'No transfers match this filter'}
            </p>
            <p className="mx-auto mt-1 max-w-md text-xs text-nf-muted">
              Paste a magnet link, open a <code className="text-white/80">.torrent</code> file, or drag and drop one anywhere into TruongFlix to stream or download into your library.
            </p>
          </Block>
        ) : (
          filtered.map((t) => {
            const badgeStyle = badgeStyles[t.error ? 'error' : t.state];
            const saving = savingStreams.has(t.infoHash);
            const busy = saving || busyTransfers.has(t.infoHash);
            const needsFiles = needsDownloadProtection(t);
            const expiry = t.mode === 'stream' ? formatExpiryRemaining(t.expiresAt, false) : null;
            const revealTarget = t.filePaths[0] || t.savePath;

            const title = matchedTitle(t);
            const open = () => {
              if (!title) return;
              setSettingsOpen(false);
              openDetail(title.key);
            };
            const playable = t.finished || canStreamTorrent(t);
            const play = () => { setSettingsOpen(false); void playTorrentByHash(t.infoHash); };
            const canToggle = (t.inSession || (!t.finished && t.source.startsWith('magnet:'))) && !t.seedingStopped;
            const resume = t.paused || t.error;
            const toggle = () => resume
              ? runTransferAction(t, 'resume', () => resumeTorrent(t.infoHash))
              : runTransferAction(t, 'pause', () => pauseTorrent(t.infoHash));

            return (
              <Block key={t.infoHash} className="space-y-2.5" onContextMenu={event => contextActions(event, t.name, [
                playable && { label: t.finished ? 'Play' : 'Stream now', icon: Play, onSelect: play },
                !!title && { label: 'Open in Library', icon: Info, onSelect: open },
                canToggle && { label: resume ? t.error && !t.paused ? 'Retry' : 'Resume' : 'Pause',
                  icon: resume ? Play : Pause, disabled: busy, onSelect: toggle },
                (t.mode === 'stream' || saving) && { label: saving ? 'Saving…' : 'Keep in Library', icon: HardDriveDownload,
                  disabled: busy, onSelect: () => keepStreamPermanently(t.infoHash) },
                'divider',
                !!revealTarget && { label: 'Show in ' + FILE_MANAGER_NAME, icon: FolderOpen, onSelect: () => revealInFileManager(revealTarget) },
                copyText(t.name, 'Copy transfer name'),
              ])}>
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={open} disabled={!title}
                        className="truncate text-left text-sm font-semibold text-white hover:underline"
                        title={title ? "Open in library" : t.name}
                      >
                        {t.name}
                      </button>
                      <span className={`rounded border px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide ${badgeStyle}`}>
                        {torrentStatusLabel(t)}
                      </span>
                      <span
                        className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide ${
                          t.mode === 'stream'
                            ? 'border-amber-400/35 bg-amber-500/10 text-amber-200'
                            : 'border-white/15 bg-white/5 text-nf-secondary'
                        }`}
                      >
                        {t.mode === 'stream' ? 'Stream' : 'Download'}
                      </span>
                      {expiry && (
                        <span
                          className={`inline-flex items-center gap-1 rounded border px-2 py-0.5 text-[11px] font-medium ${
                            expiry.urgent
                              ? 'border-nf-red/50 bg-nf-red/15 text-red-200'
                              : 'border-amber-400/30 bg-amber-500/10 text-amber-200'
                          }`}
                        >
                          <Clock className="h-3 w-3" /> {expiry.label}
                        </span>
                      )}
                    </div>
                    {t.error && <p className="mt-1 text-xs text-nf-red">{t.error}</p>}
                  </div>

                  <span className="shrink-0 font-mono text-xs tabular-nums text-white/85">
                    {formatPercent(t.progressPct, 1)}
                  </span>
                </div>

                {/* Progress bar */}
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/10">
                  <div
                    className={`h-full transition-all duration-300 ${
                      t.error ? 'bg-nf-red' : t.finished ? 'bg-nf-green' : 'bg-nf-download'
                    }`}
                    style={{ width: `${Math.max(t.state === 'resolving' ? 4 : 0, Math.min(100, t.progressPct))}%` }}
                  />
                </div>

                {/* Live speed / peers / ETA / ratio */}
                <div className="space-y-2 text-xs text-nf-muted">
                  <div className="grid grid-cols-[repeat(auto-fit,minmax(7.5rem,1fr))] items-center gap-x-3 gap-y-1 tabular-nums">
                    <span className="whitespace-nowrap">
                      {formatBytes(t.progressBytes)} / {t.totalBytes > 0 ? formatBytes(t.totalBytes) : '—'}
                    </span>
                    {!t.finished && t.inSession && !t.paused && (
                      <>
                        <span className="whitespace-nowrap text-nf-download-text">↓ {formatSpeed(t.downloadSpeedBps)}</span>
                        <span className="truncate" title={`ETA ${formatEta(t.etaSecs)}`}>ETA {formatEta(t.etaSecs)}</span>
                      </>
                    )}
                    {t.inSession && !t.paused && (
                      <>
                        <span className="whitespace-nowrap text-emerald-300">↑ {formatSpeed(t.uploadSpeedBps)}</span>
                        <span className="truncate">
                          Peers {t.peersLive}
                          {t.peersSeen > 0 ? ` (${t.peersSeen})` : ''}
                        </span>
                      </>
                    )}
                    <span className="truncate">Ratio {t.ratio.toFixed(2)}</span>
                  </div>

                  {!t.seedingStopped && (
                    <label className="flex cursor-pointer items-center gap-2 text-xs text-nf-secondary select-none">
                      <input
                        type="checkbox"
                        checked={t.deleteOnComplete}
                        onChange={(e) => void setTorrentDeleteOnComplete(t.infoHash, e.target.checked)}
                        className="h-3.5 w-3.5 accent-nf-red"
                      />
                      Stop seeding when complete
                    </label>
                  )}
                </div>

                {/* Action buttons */}
                <div className="flex flex-wrap items-center gap-2 pt-0.5">
                  {playable && (
                    <button
                      type="button"
                      onClick={play}
                      className="nf-btn-red h-9 border border-transparent px-3 py-0 text-xs"
                    >
                      <Play className="h-3.5 w-3.5 fill-current" />
                      {t.finished ? 'Play' : 'Stream now'}
                    </button>
                  )}

                  {canToggle && (
                    // A torrent stopped by an error (disk full, a share that dropped) offers Retry.
                    t.paused || t.error ? (
                      <button type="button" disabled={busy} onClick={toggle} className="nf-btn-ghost h-8 px-2.5 py-0 text-xs">
                        <Play className="h-3.5 w-3.5" /> {t.error && !t.paused ? 'Retry' : 'Resume'}
                      </button>
                    ) : (
                      <button type="button" disabled={busy} onClick={toggle} className="nf-btn-ghost h-8 px-2.5 py-0 text-xs">
                        <Pause className="h-3.5 w-3.5" /> Pause
                      </button>
                    )
                  )}

                  {(t.mode === 'stream' || saving) && (
                    <button
                      type="button"
                      disabled={busy} aria-busy={saving}
                      onClick={() => void keepStreamPermanently(t.infoHash)}
                      className="nf-btn-ghost h-8 px-2.5 py-0 text-xs text-amber-200 hover:!border-amber-300/60"
                      title="Move to your permanent library folder and clear the expiration timer"
                    >
                      <HardDriveDownload className="h-3.5 w-3.5" /> {saving ? 'Saving…' : 'Keep in Library'}
                    </button>
                  )}

                  {t.finished && t.inSession && !t.seedingStopped && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void runTransferAction(t, 'stop seeding', () => stopSeedingTorrent(t.infoHash))}
                      className="nf-btn-ghost h-8 px-2.5 py-0 text-xs"
                      title="Remove from BitTorrent session and stop uploading while keeping downloaded files"
                    >
                      <Square className="h-3 w-3" /> Stop Seeding
                    </button>
                  )}

                  {revealTarget && (
                    <button
                      type="button"
                      onClick={() => revealInFileManager(revealTarget).catch((e) => toast(errorMessage(e), 'error'))}
                      className="nf-btn-ghost h-8 px-2.5 py-0 text-xs"
                      title={`Show in ${FILE_MANAGER_NAME}`}
                    >
                      <FolderOpen className="h-3.5 w-3.5" /> {FILE_MANAGER_NAME}
                    </button>
                  )}

                  <div className="ml-auto flex items-center gap-1.5">
                    <button
                      type="button"
                      disabled={busy || needsFiles}
                      onClick={async () => {
                        // A stream's cached video goes with it (it was only ever temporary).
                        if (
                          t.mode === 'stream' &&
                          !(await useLibraryStore.getState().confirm({
                            title: 'Remove this stream?',
                            message: 'Its cached video is deleted and the title leaves your library.',
                            confirmLabel: 'Remove',
                            danger: true,
                          }))
                        )
                          return;
                        void runTransferAction(t, 'remove', () => removeTorrent(t.infoHash, false));
                      }}
                      className="nf-btn-ghost h-8 px-2.5 py-0 text-xs"
                      title={needsFiles ? 'Pause to keep this download, or use Delete + Files to cancel it' : t.mode === 'stream' ? 'Remove this stream and its cached video' : 'Remove transfer entry from this list without deleting files'}
                    >
                      Remove
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleDeleteWithFiles(t)}
                      className={`${BTN_DANGER} !h-8 !px-2.5 !text-xs`}
                      title="Remove torrent and delete downloaded files from disk"
                    >
                      <Trash2 className="h-3.5 w-3.5" /> Delete + Files
                    </button>
                  </div>
                </div>
              </Block>
            );
          })
        )}
      </Group>

      <Group title="Browse">
        <Row label="Torrent source" description="Choose the site Browse uses to find movies and TV shows for playback and downloads.">
          <button className="nf-btn-ghost" onClick={() => setSourceOpen(true)}>{settings.browse_source_url ? 'Source settings' : 'Add torrent source'}</button>
        </Row>
      </Group>
      {sourceOpen && <SourceSettings onClose={() => setSourceOpen(false)} />}

      {/* 2. Seeding, Stream Cache & Default Folders */}
      <Group title="Downloads">
        <Row label="Default mode when opening torrents" description="Streams are temporary. Downloads are kept.">
          <Segmented<TorrentMode>
            value={settings.torrent_default_mode}
            options={[
              ['download', 'Download'],
              ['stream', 'Stream'],
            ]}
            onChange={(v) => void update({ torrent_default_mode: v })}
          />
        </Row>

        <ToggleRow
          label="Remove torrent after download completes (stop seeding)"
          description="Stops sharing when complete. Files stay in your library."
          checked={settings.torrent_delete_after_complete}
          onChange={(v) => void update({ torrent_delete_after_complete: v })}
        />

        <Row
          label="Default movies library folder"
        >
          <Dropdown
            value={settings.torrent_movies_dir}
            options={folderOptions}
            onChange={(v) => void update({ torrent_movies_dir: v })}
            align="right"
            ariaLabel="Default movies library folder"
            className="min-w-[240px]"
          />
        </Row>

        <Row
          label="Default TV shows library folder"
        >
          <Dropdown
            value={settings.torrent_tv_dir}
            options={folderOptions}
            onChange={(v) => void update({ torrent_tv_dir: v })}
            align="right"
            ariaLabel="Default TV shows library folder"
            className="min-w-[240px]"
          />
        </Row>
      </Group>

      <Advanced label="Download confirmation, history, cache, seeding and network">
        <ToggleRow
          label="Always confirm downloads"
          description="Ask before saving movies and episodes from Browse on desktop and web. Full seasons always ask. Following stays automatic."
          checked={settings.always_confirm_downloads}
          onChange={(v) => void update({ always_confirm_downloads: v })}
        />
        <Group title="History and seeding">
          <Row label="Automatically clear torrent history" description="Keeps library files and active transfers.">
            <Dropdown
              value={settings.torrent_history_days}
              options={[[0, 'Never'], [1, 'After 1 day'], [7, 'After 7 days'], [30, 'After 30 days'], [90, 'After 90 days']].map(([value, label]) => ({ value: Number(value), label: String(label) }))}
              onChange={(v) => void update({ torrent_history_days: v })}
              ariaLabel="Automatically clear torrent history"
              align="right"
            />
          </Row>

          <Row
            label="Stream cache retention"
            description="How long streamed titles stay in your library before being automatically cleared (shown as a countdown on posters and info pages)."
          >
            <Segmented<number>
              value={settings.torrent_stream_cache_hours}
              options={CACHE_OPTIONS}
              onChange={(v) => void update({ torrent_stream_cache_hours: v })}
            />
            <div className="flex items-center gap-1.5">
              <NumberField value={settings.torrent_stream_cache_hours} min={1} max={8760} label="Stream cache hours" onCommit={(n) => void update({ torrent_stream_cache_hours: n })} className={`${INPUT} w-20 text-right tabular-nums`} />
              <span className="text-xs text-nf-muted">hr</span>
            </div>
          </Row>

          <Row
            label="Maximum share ratio"
            description="Upload ÷ download. Use 0 for unlimited."
          >
            <Segmented<number>
              value={settings.torrent_seed_ratio_limit}
              options={RATIO_OPTIONS}
              onChange={(v) => void update({ torrent_seed_ratio_limit: v })}
            />
            <NumberField value={settings.torrent_seed_ratio_limit} min={0} max={100} step={0.1} integer={false} label="Max share ratio" onCommit={(n) => void update({ torrent_seed_ratio_limit: n })} className={`${INPUT} w-20 text-right tabular-nums`} />
          </Row>

          <Row
            label="Maximum seeding time"
            description="Minutes after completion. Use 0 for unlimited."
          >
            <Segmented<number>
              value={settings.torrent_seed_time_mins}
              options={SEED_TIME_OPTIONS}
              onChange={(v) => void update({ torrent_seed_time_mins: v })}
            />
            <div className="flex items-center gap-1.5">
              <NumberField value={settings.torrent_seed_time_mins} min={0} max={525600} label="Max seeding minutes" onCommit={(n) => void update({ torrent_seed_time_mins: n })} className={`${INPUT} w-20 text-right tabular-nums`} />
              <span className="text-xs text-nf-muted">min</span>
            </div>
          </Row>

        </Group>
        {/* 3. Speed Limits & Connection (qBittorrent-level control) */}
        <Group
          title="Speed limits"
          description="Speed limits apply to all torrents. Use 0 for unlimited."
        >
          <Row
            label="Global download rate limit"
          >
            <Segmented<number>
              value={settings.torrent_max_download_kbps}
              options={[
                [0, 'Unlimited'],
                [5120, '5 MB/s'],
                [20480, '20 MB/s'],
              ]}
              onChange={(v) => void update({ torrent_max_download_kbps: v })}
            />
            <div className="flex items-center gap-1.5">
              <NumberField value={settings.torrent_max_download_kbps} min={0} step={100} label="Download rate limit KB/s" onCommit={(n) => void update({ torrent_max_download_kbps: n })} className={`${INPUT} w-24 text-right tabular-nums`} />
              <span className="text-xs text-nf-muted">KB/s</span>
            </div>
          </Row>

          <Row
            label="Global upload rate limit"
          >
            <Segmented<number>
              value={settings.torrent_max_upload_kbps}
              options={[
                [0, 'Unlimited'],
                [512, '512 KB/s'],
                [2048, '2 MB/s'],
                [10240, '10 MB/s'],
              ]}
              onChange={(v) => void update({ torrent_max_upload_kbps: v })}
            />
            <div className="flex items-center gap-1.5">
              <NumberField value={settings.torrent_max_upload_kbps} min={0} step={100} label="Upload rate limit KB/s" onCommit={(n) => void update({ torrent_max_upload_kbps: n })} className={`${INPUT} w-24 text-right tabular-nums`} />
              <span className="text-xs text-nf-muted">KB/s</span>
            </div>
          </Row>

        </Group>


        <Group title="Peer connections">
          <Row
            label="Incoming listening port"
            description={
              <>
                Port used for incoming peer connections (<code className="text-white/80">0</code> selects an available port automatically
                {totals.boundPort ? `; currently listening on port ${totals.boundPort}` : ''}).
              </>
            }
          >
            <NumberField value={settings.torrent_listen_port} min={0} max={65535} label="Listening port" onCommit={(n) => void update({ torrent_listen_port: n })} className={`${INPUT} w-28 text-right tabular-nums`} />
            <button
              type="button"
              onClick={() => {
                const randomPort = Math.floor(15000 + Math.random() * 45000);
                void update({ torrent_listen_port: randomPort });
              }}
              className={BTN}
            >
              <Shuffle className="h-3.5 w-3.5" /> Random
            </button>
          </Row>

          <ToggleRow
            label="Use UPnP / NAT-PMP port forwarding"
            description="Automatically forward the listening port on your router for faster peer connections."
            checked={settings.torrent_upnp}
            onChange={(v) => void update({ torrent_upnp: v })}
          />

          <Row
            label="Maximum peers per torrent"
          >
            <NumberField value={settings.torrent_peer_limit} min={10} max={500} empty={128} label="Max peers per torrent" onCommit={(n) => void update({ torrent_peer_limit: n })} className={`${INPUT} w-24 text-right tabular-nums`} />
          </Row>
        </Group>

        {/* 4. BitTorrent Protocol & Discovery */}
        <Group
          title="BitTorrent protocol & discovery"
        >
          <ToggleRow
            label="Enable DHT (distributed hash table)"
            description="Find peers and resolve magnet links without relying on centralized trackers."
            checked={settings.torrent_dht}
            onChange={(v) => void update({ torrent_dht: v })}
          />
          <ToggleRow
            label="Enable local peer discovery (LSD)"
            description="Discover BitTorrent peers on your local network to transfer at LAN speeds."
            checked={settings.torrent_lsd}
            onChange={(v) => void update({ torrent_lsd: v })}
          />
          <ToggleRow
            label="Enable BitTorrent trackers"
            description="Announce to HTTP and UDP trackers embedded in magnets and .torrent files."
            checked={settings.torrent_trackers}
            onChange={(v) => void update({ torrent_trackers: v })}
          />
        </Group>

        {/* 5. System & Browser Integration */}
        <Group
          title="System & browser integration"
          description="Open magnet links from your browser and double-click .torrent files directly in TruongFlix."
        >
          <Row
            label="Default torrent & magnet application"
            description={
              IS_PORTABLE ? 'Portable copies leave your default applications unchanged.' : osStatus ? (
                osStatus.magnet_registered && osStatus.torrent_file_registered ? (
                  <StatusText tone="good">
                    <span className="inline-flex items-center gap-1">
                      <CheckCircle2 className="h-3.5 w-3.5" /> TruongFlix is your default handler for magnet: links and .torrent files.
                    </span>
                  </StatusText>
                ) : (
                  <StatusText tone="muted">
                    Magnet links: {osStatus.magnet_registered ? 'Default' : 'Not default'} · .torrent files:{' '}
                    {osStatus.torrent_file_registered ? 'Default' : 'Not default'}
                  </StatusText>
                )
              ) : (
                'Register TruongFlix to handle magnet: URLs and .torrent files across your system.'
              )
            }
          >
            <Switch
              disabled={IS_PORTABLE}
              checked={Boolean(osStatus?.magnet_registered && osStatus?.torrent_file_registered)}
              onChange={() => void handleSetDefaultHandler()}
              label="Default magnet and torrent handler"
            />
            <button
              type="button"
              disabled={IS_PORTABLE || registeringOs}
              onClick={() => void handleSetDefaultHandler()}
              className={BTN_PRIMARY}
            >
              {registeringOs
                ? 'Registering…'
                : osStatus?.magnet_registered && osStatus?.torrent_file_registered
                  ? 'Re-apply Default'
                  : 'Set as Default'}
            </button>
          </Row>
        </Group>
      </Advanced>
    </Page>
  );
}
