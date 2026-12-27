import { FollowButton } from '../common/Following';
import { localFollowing } from '../../services/automation';
import { TitleSummary, TitleFacts, stingerNote } from '../common/TitleSummary';
import { seasonName } from '../browse/CatalogEpisodes';
import { useNextAiring } from '../../hooks/useNextAiring';
import { usePublicScores } from '../../hooks/usePublicScores';
import { canDownload } from '../../lib/downloadAccess';
import { isAdmin } from '../../services/profilelock';
import TasteButtons from '../browse/TasteButtons';
import { libraryTitle } from '../../hooks/useDiscovery';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { motion } from 'framer-motion';
import {TitleActions} from '../library/Actions';
import { titleMenuItem } from '../common/TitleMenu';
import Dialog from '../common/Dialog';
import IconButton from '../common/IconButton';
import Badge from '../common/Badge';
import { formatBytes, formatPercent, formatSpeed } from '../../lib/format';
import { errorMessage } from '../../lib/errors';
import {
  Cast,
  Check,
  CheckCheck,
  ChevronRight,
  Clock,
  Download,
  ArrowUpRight,
  FolderOpen,
  HardDriveDownload,
  Pause,
  Play,
  Plus,
  Sparkles,
  Square,
  Wrench,
  X,
} from 'lucide-react';
import { FILE_MANAGER_NAME, revealInFileManager } from '../../services/files';
import DeleteMediaButton from './DeleteMediaButton';
import {
  canStreamTorrent,
  downloadBlockingPlayback,
  episodeFileProgress,
  formatDownloadingLabel,
  formatEta,
  formatExpiryRemaining,
  isActiveDownload,
  keepStreamPermanently,
  pauseTorrent,
  removeTorrent,
  resumeTorrent,
  setTorrentDeleteOnComplete,
  stopSeedingTorrent,
  torrentForFile,
  torrentForItem,
  torrentStatusLabel,
} from '../../services/torrents';
import EpisodeDetail from './EpisodeDetail';
import SubtitlesPanel from '../common/SubtitlesPanel';
import Dropdown from '../common/Dropdown';
import ImdbRating from '../common/ImdbRating';
import MaturityRating from '../common/MaturityRating';
import CriticScores from '../common/CriticScores';
import CastCards from '../common/CastCards';
import { CastLinks, StreamInfo } from '../common/StreamInfo';
import type { CollectionPart, EpisodeRow, MediaItem, PlayTarget, SeasonEpisodeInfo } from '../../types/media';
import * as db from '../../services/db';
import { setEpisodesWatched } from '../../services/db';
import { getSeasonEpisodes } from '../../services/tmdb';
import { currentGuide, FAILURE_RETRY_MS, localDateKey, mergeSeasonAirDates, seasonNeedsSchedule } from '../../services/airdates';
import { parseMediaInfo } from '../../services/mediainfo';
import { selectItem, useLibraryStore } from '../../store/useLibraryStore';
import {
  airDayLabel,
  continueWatching,
  epLabel,
  episodeChoices,
  newEpisodeSoon,
  formatRemaining,
  formatRuntime,
  genreBuckets,
  playTargetFor,
} from '../../store/selectors';
import { play, playEpisode } from '../../services/player';
import { resize } from '../../services/tmdb';
import Artwork from '../common/Artwork';
import BackdropFade from '../common/BackdropFade';
import ProgressBar from '../common/ProgressBar';
import TechBadges from '../common/TechBadges';
import { backdropSrcSet } from '../../lib/images';

export default function DetailModal() {
  const detailKey = useLibraryStore((s) => s.detailKey);
  const liveItem = useLibraryStore(selectItem(detailKey));
  const openDetail = useLibraryStore((s) => s.openDetail);
  const scrollRef = useRef<HTMLDivElement>(null);
  const seasonScroll = useRef(0);
  const playbackScroll = useRef(0);
  const covered = useLibraryStore((s) => !!s.playerSession && !s.playerMini);
  const lastItem = useRef<MediaItem | null>(null);
  if (liveItem) lastItem.current = liveItem;
  // Keep rendering the last item while the modal plays its exit animation.
  const item = liveItem ?? lastItem.current;

  const episodeId = useLibraryStore((s) => s.detailEpisodeId);
  const openEpisode = useLibraryStore((s) => s.openEpisode);
  const episodesBySeries = useLibraryStore((s) => s.episodesBySeries);
  const episodes = item?.kind === 'tv' ? (episodesBySeries.get(item.id) ?? []) : [];
  const episode = episodeId != null ? (episodes.find((e) => e.id === episodeId) ?? null) : null;

  // Selected season lives here so it survives a trip into an episode page and back.
  const [season, setSeason] = useState<number | null>(null);
  useEffect(() => setSeason(null), [item?.key]);
  useEffect(() => {
    if (episode) setSeason(episode.season_number);
  }, [episode?.id]);

  useLayoutEffect(() => {
    seasonScroll.current = 0;
    playbackScroll.current = 0;
  }, [detailKey]);

  useLayoutEffect(() => {
    playbackScroll.current = episodeId == null ? seasonScroll.current : 0;
  }, [detailKey, episodeId]);

  // Hiding the shell for native playback can collapse a fixed dialog and reset its
  // scroll offset. Ignore those scroll events and restore after the shell is visible.
  useLayoutEffect(() => {
    if (!covered && scrollRef.current) scrollRef.current.scrollTop = playbackScroll.current;
  }, [covered, detailKey, episodeId]);

  useEffect(() => {
    if (detailKey && !liveItem) openDetail(null);
  }, [detailKey, liveItem, openDetail]);

  useEffect(() => {
    if (episodeId != null && liveItem && !episode) openEpisode(null);
  }, [episodeId, liveItem, episode, openEpisode]);

  if (!item) return null;

  return (
    <Dialog
      backdropRef={scrollRef}
      backdropProps={{ onScroll: (event) => {
        if (covered) return;
        playbackScroll.current = event.currentTarget.scrollTop;
        if (episodeId == null) seasonScroll.current = playbackScroll.current;
      } }}
      onClose={() => openDetail(null)}
      onEscape={() => episodeId != null ? openEpisode(null) : openDetail(null)}
      active={!!detailKey && !!liveItem}
      priority={60}
      size="xl"
      align="top"
      chrome="none"
      label={episode?.title ?? item.title}
      className="overflow-hidden"
    >
        <motion.div
          key={item.key}
          hidden={!!episode}
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          transition={{ duration: 0.2 }}
        >
          <DetailContent item={item} season={season} onSeasonChange={setSeason} />
        </motion.div>
        {episode && (
          <motion.div data-context-title={item.key} data-context-episode={episode.id} key={episode.id} initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={{ duration: 0.2 }}>
            <EpisodeDetail series={item} episode={episode} episodes={episodes} />
          </motion.div>
        )}
    </Dialog>
  );
}

interface ContentProps {
  item: MediaItem;
  season: number | null;
  onSeasonChange: (season: number) => void;
}

function DetailContent({ item, season, onSeasonChange }: ContentProps) {
  const publicScores = usePublicScores(item.kind, item.tmdbId);
  const nextEpisode = useNextAiring(item);
  const viewer = useLibraryStore(s => s.activeProfile);
  const adultTools = useLibraryStore((s) => isAdmin(s.activeProfile));
  const openDetail = useLibraryStore((s) => s.openDetail);
  const openFixMatch = useLibraryStore((s) => s.openFixMatch);
  const canFollow = useLibraryStore(s => s.activeProfile?.maturity === 'all' && !s.profileGate);
  const toggleMyList = useLibraryStore((s) => s.toggleMyList);
  const episodesBySeries = useLibraryStore((s) => s.episodesBySeries);
  const [logoFailed, setLogoFailed] = useState(false);
  const blocked = useLibraryStore((s) => s.blockedDownloads);

  const episodes = item.kind === 'tv' ? (episodesBySeries.get(item.id) ?? []) : [];
  // Version picker (movies with several files, e.g. 1080p and 4K).
  const [versionId, setVersionId] = useState(item.id);
  useEffect(() => setVersionId(item.id), [item.key, item.id]);
  const versionRow = useLibraryStore((s) => (item.kind === 'movie' ? s.movies.find((m) => m.id === versionId) : undefined));
  const target: PlayTarget | null = versionRow
    ? { type: 'movie', id: versionRow.id, filePath: versionRow.file_path, startTime: versionRow.watched ? 0 : versionRow.progress_seconds, label: item.title }
    : playTargetFor(item, episodesBySeries, blocked);
  const mediaInfo = versionRow ? parseMediaInfo(versionRow.media_info) : item.mediaInfo;
  const resumeEntry = useMemo(
    () => continueWatching([item], episodesBySeries, blocked)[0] ?? null,
    [item, episodesBySeries, blocked],
  );

  const cast = item.cast.filter((c) => !c.job);
  const crew = item.cast.filter((c) => c.job);

  const toast = useLibraryStore((s) => s.toast);
  const torrent = useLibraryStore((s) => torrentForItem(item, s.torrents));
  const saving = useLibraryStore(s => !!torrent && s.savingStreams.has(torrent.infoHash));
  const [, setClockTick] = useState(0);
  useEffect(() => {
    if (!torrent?.expiresAt) return;
    const id = window.setInterval(() => setClockTick((n) => n + 1), 30_000);
    return () => window.clearInterval(id);
  }, [torrent?.expiresAt]);

  const blockingDownload = useLibraryStore((s) => (target ? downloadBlockingPlayback(target.filePath, s.torrents) : null));
  const isDownloading = Boolean(torrent && !torrent.finished);
  const expiry = torrent?.mode === 'stream' ? formatExpiryRemaining(torrent.expiresAt, false) : null;
  const revealPath = item.kind === 'movie' ? (versionRow?.file_path ?? item.filePath) : (episodes[0]?.file_path ?? null);
  const playLabel = blockingDownload
    ? formatDownloadingLabel(blockingDownload.progressPct)
    : isDownloading && torrent && canStreamTorrent(torrent)
      ? target && target.startTime > 0
        ? 'Resume stream'
        : 'Stream now'
      : target && target.startTime > 0
        ? 'Resume'
        : 'Play';
  const epHint = target?.type === 'episode' && resumeEntry?.episode ? epLabel(resumeEntry.episode) : null;

  return (
    <>
      {/* Header */}
      <div data-context-title={item.key} className="relative aspect-video w-full">
        <Artwork
          src={resize(item.backdrop, 'w1280')}
          srcSet={backdropSrcSet(item.backdrop)}
          sizes="min(100vw, 1100px)"
          alt={item.title}
          fallbackTitle={item.title}
          className={`h-full w-full ${isDownloading ? 'opacity-65 grayscale-[50%]' : ''}`}
          eager
        />
        <BackdropFade />

        {expiry && (
          <div
            className={`absolute left-6 top-4 z-10 inline-flex items-center gap-2 rounded-full px-3.5 py-1.5 text-xs font-semibold shadow-lg backdrop-blur-md ${
              expiry.urgent
                ? 'bg-nf-red/90 text-white ring-1 ring-white/25'
                : 'bg-black/75 text-amber-200 ring-1 ring-amber-300/35'
            }`}
          >
            <Clock className="h-3.5 w-3.5" />
            <span>Stream cache · {expiry.label}</span>
          </div>
        )}

        <IconButton onClick={() => openDetail(null)} aria-label="Close" variant="surface" className="absolute right-4 top-4 z-10">
          <X className="h-5 w-5" />
        </IconButton>

        <div className="absolute bottom-[8%] left-12 right-12 flex flex-col gap-5">
          {item.logo && !logoFailed ? (
            <img
              src={item.logo}
              decoding="async"
              onLoad={event => event.currentTarget.classList.add('tf-logo-in')}
              alt={item.title}
              onError={() => setLogoFailed(true)}
              draggable={false}
              className="max-h-[110px] max-w-[45%] self-start object-contain object-left drop-shadow-[0_2px_10px_rgba(0,0,0,0.6)]"
            />
          ) : (
            <h2 className="text-shadow max-w-[70%] text-5xl font-black uppercase leading-none tracking-tight">{item.title}</h2>
          )}
          <div className="flex flex-wrap items-center gap-2.5">
            <button onClick={() => target && play(target)} disabled={!target || !!blockingDownload} data-nav-autofocus="" className="nf-btn-play px-8 text-lg disabled:opacity-50">
              {blockingDownload ? <Download className="h-6 w-6" /> : <Play className="h-6 w-6 fill-black" strokeWidth={0} />}
              {playLabel}
              {epHint && <span className="text-base font-medium text-black/60">{epHint}</span>}
            </button>
            <button
              data-tv-secondary="" onClick={() => toggleMyList(item)}
              aria-label={item.myList ? 'Remove from My List' : 'Add to My List'} title={item.myList ? 'Remove from My List' : 'Add to My List'}
              className="nf-circle-btn h-11 w-11"
            >
              {item.myList ? <Check className="h-5 w-5" /> : <Plus className="h-5 w-5" />}
            </button>
            {canFollow && !!item.tmdbId && <FollowButton owned client={localFollowing} item={{...item,id:item.tmdbId}} />}
            {item.tmdbId != null && item.tmdbId > 0 && <TasteButtons item={libraryTitle(item)} compact />}
            {target && !blockingDownload && (
              <button
                onClick={() => useLibraryStore.getState().setCastPicker({ target, start: target.startTime })}
                aria-label="Cast to a TV" title="Cast to a TV"
                className="nf-circle-btn h-11 w-11"
              >
                <Cast className="h-4 w-4" />
              </button>
            )}
            {/* Library housekeeping is for admins: a kid could otherwise delete files or open the media folder. */}
            <TitleActions item={item} season={season ?? episodes.find(e=>e.id===target?.id)?.season_number}>
              {adultTools && <>
                <button type="button" role="menuitem" onClick={() => openFixMatch(item.key)} className={titleMenuItem}>
                  <Wrench className="h-4 w-4" />Fix match
                </button>
                {revealPath && (
                  <button type="button" role="menuitem" className={titleMenuItem}
                    onClick={() => revealInFileManager(revealPath).catch((e) => toast(errorMessage(e), 'error'))}>
                    <FolderOpen className="h-4 w-4" />Show in {FILE_MANAGER_NAME}
                  </button>
                )}
                <div role="separator" className="my-1 border-t border-white/10" />
                <DeleteMediaButton inMenu target={{ kind: item.kind, item }} versionId={versionId} onDeleted={() => openDetail(null)} />
              </>}
            </TitleActions>
          </div>
        </div>
      </div>

      {/* Torrent Stream Expiry / Live Download Banners */}
      {torrent && (expiry || isDownloading || (torrent.finished && torrent.inSession && !torrent.seedingStopped)) && (
        <div className="space-y-2.5 px-12 pb-2 pt-3">
          {expiry && (
            <div
              className={`flex flex-wrap items-center justify-between gap-3 rounded-lg border px-4 py-3 text-sm ${
                expiry.urgent
                  ? 'border-nf-red/40 bg-nf-red/10 text-red-100'
                  : 'border-amber-400/30 bg-amber-500/10 text-amber-100'
              }`}
            >
              <div className="flex items-center gap-2.5">
                <Clock className="h-4 w-4 shrink-0 text-amber-300" />
                <div>
                  <span className="font-semibold">Temporary stream</span>
                  <span className="mx-2 text-white/40">·</span>
                  <span>{expiry.label}</span>
                </div>
              </div>
              <div className="flex items-center gap-2">
                {canDownload(viewer, item.kind) && <button
                  type="button"
                  disabled={saving} aria-busy={saving}
                  onClick={() => void keepStreamPermanently(torrent.infoHash)}
                  className="nf-btn-play h-8 gap-1.5 px-3 py-0 text-xs"
                >
                  <HardDriveDownload className="h-3.5 w-3.5" /> {saving ? 'Saving…' : 'Keep in Library'}
                </button>}
                {adultTools && <button
                  type="button"
                  disabled={saving}
                  onClick={async () => {
                    // Deletes the video and its library entry (with your place in it): asked first.
                    const ok = await useLibraryStore.getState().confirm({
                      title: 'Delete this stream now?',
                      message: 'The downloaded video is deleted and the title leaves your library, along with where you stopped watching.',
                      confirmLabel: 'Delete',
                      danger: true,
                    });
                    if (!ok) return;
                    try {
                      await removeTorrent(torrent.infoHash, true);
                      openDetail(null);
                    } catch (error) {
                      useLibraryStore.getState().toast(String(error), 'error');
                    }
                  }}
                  className="nf-btn-ghost h-8 px-2.5 py-0 text-xs"
                >
                  Clear Now
                </button>}
              </div>
            </div>
          )}

          {isDownloading && (
            <div className="space-y-2.5 rounded-lg border border-nf-download/25 bg-nf-download/[0.07] px-4 py-3">
              <div className="space-y-3 text-xs">
                <div className="grid min-w-0 grid-cols-2 gap-x-4 gap-y-2 tabular-nums">
                  <span className="inline-flex items-center gap-1.5 font-semibold text-nf-download-text">
                    <Download className="h-3.5 w-3.5" />
                    {torrentStatusLabel(torrent)}
                  </span>
                  <span className="whitespace-nowrap text-right text-white/80">
                    {formatPercent(torrent.progressPct, 1)} ({formatBytes(torrent.progressBytes)} /{' '}
                    {torrent.totalBytes > 0 ? formatBytes(torrent.totalBytes) : '—'})
                  </span>
                  <span className="text-nf-download-text">↓ {formatSpeed(isActiveDownload(torrent) ? torrent.downloadSpeedBps : 0)}</span>
                  <span className="whitespace-nowrap text-right text-nf-secondary">
                    Peers {torrent.peersLive} · ETA {formatEta(isActiveDownload(torrent) ? torrent.etaSecs : null)}
                  </span>
                </div>

                <div className="flex items-center justify-between gap-3 border-t border-nf-download/10 pt-2.5">
                  <label className="flex cursor-pointer items-center gap-1.5 text-xs text-nf-secondary select-none">
                    <input
                      type="checkbox"
                      checked={torrent.deleteOnComplete}
                      onChange={(e) => void setTorrentDeleteOnComplete(torrent.infoHash, e.target.checked)}
                      className="h-3.5 w-3.5 accent-nf-red"
                    />
                    Stop seeding on complete
                  </label>
                  {torrent.error && <p className="text-red-300">{torrent.error}</p>}
                  {torrent.inSession && (torrent.paused ? (
                    <button
                      type="button"
                      onClick={() => void resumeTorrent(torrent.infoHash)}
                      className="nf-btn-ghost h-7 px-2.5 py-0 text-xs"
                    >
                      <Play className="h-3 w-3" /> Resume
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => void pauseTorrent(torrent.infoHash)}
                      className="nf-btn-ghost h-7 px-2.5 py-0 text-xs"
                    >
                      <Pause className="h-3 w-3" /> Pause
                    </button>
                  ))}
                </div>
              </div>

              <ProgressBar
                value={torrent.progressPct / 100}
                min={torrent.state === 'resolving' ? 0.04 : 0}
                tone="download"
                size="regular"
                rounded
                animated
                className="!bg-white/10"
              />
            </div>
          )}

          {torrent.finished && torrent.inSession && !torrent.seedingStopped && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-emerald-400/20 bg-emerald-500/[0.06] px-4 py-2 text-xs">
              <span className="tabular-nums text-emerald-200">
                Seeding · ↑ {formatSpeed(torrent.uploadSpeedBps)} · Ratio {torrent.ratio.toFixed(2)} · Peers {torrent.peersLive}
              </span>
              <button
                type="button"
                onClick={() => void stopSeedingTorrent(torrent.infoHash)}
                className="nf-btn-ghost h-7 px-2.5 py-0 text-xs"
              >
                <Square className="h-3 w-3" /> Stop seeding
              </button>
            </div>
          )}
        </div>
      )}

      {/* Two-column body */}
      <div className="grid md:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)] gap-8 px-12 pb-8 pt-2">
        <div className="min-w-0 space-y-4">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 min-h-6">
            <ImdbRating rating={item.imdbRating} votes={item.imdbVotes} imdbId={item.imdbId} showVotes size="md" />
            <CriticScores item={item} ids={publicScores} rt={item.rtScore ?? publicScores?.rt ?? null} metacritic={item.metacritic ?? publicScores?.metacritic ?? null} letterboxd={publicScores?.letterboxd} size="md" />
          </div>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-sm font-medium text-nf-secondary">
            {item.stinger && (
              <span className="flex items-center gap-1 text-sm text-nf-gold" title="TMDB lists a scene during or after the credits">
                <Sparkles className="h-4 w-4" />
                {stingerNote(item.stinger)}
              </span>
            )}
            {item.year && <span className="text-nf-secondary">{item.year}</span>}
            <MaturityRating rating={item.certification} size="md" />
            {item.kind === 'movie' && item.runtime ? <span className="text-nf-secondary">{formatRuntime(item.runtime)}</span> : null}
            {item.kind === 'tv' && (
              <span className="text-nf-secondary">
                {item.seasonCount} Season{item.seasonCount === 1 ? '' : 's'}
              </span>
            )}
            <TechBadges tech={versionRow ?? item.tech} showAudio={false} showCodec={false} />
          </div>

          {item.versions.length > 1 && (
            <div className="flex items-center gap-3 text-sm">
              <span className="text-nf-muted">Version</span>
              <Dropdown
                value={versionId}
                options={item.versions.map((v) => ({ value: v.id, label: v.label }))}
                onChange={setVersionId}
                ariaLabel="Version"
                className="min-w-[260px]"
              />
            </div>
          )}

          {item.kind === 'tv' && nextEpisode && (
            <p className={`text-sm font-semibold ${newEpisodeSoon(nextEpisode) ? 'text-nf-red' : 'text-nf-secondary'}`}>
              {newEpisodeSoon(nextEpisode) ? 'New episode' : 'Next episode'} {airDayLabel(nextEpisode.air_date)}
              <span className="font-normal text-nf-secondary">
                {' '}
                · S{nextEpisode.season}:E{nextEpisode.episode}
                {nextEpisode.name && !/^Episode \d+$/.test(nextEpisode.name) ? ` “${nextEpisode.name}”` : ''}
              </span>
            </p>
          )}

          {resumeEntry && resumeEntry.target.startTime > 0 && (
            <div className="flex items-center gap-3 text-sm text-nf-secondary">
              <ProgressBar value={resumeEntry.progress} height={4} className="max-w-[220px] rounded-sm" />
              <span className="whitespace-nowrap">
                {resumeEntry.episode ? `${epLabel(resumeEntry.episode)} · ` : ''}
                {formatRemaining(resumeEntry.remainingSeconds)}
              </span>
            </div>
          )}

          {(item.metadata?.edition||!!item.metadata?.tags?.length)&&<p className="text-sm text-white/70">{[item.metadata?.edition,...(item.metadata?.tags??[])].filter(Boolean).join(' · ')}</p>}
            {item.tagline && <p className="text-sm italic text-nf-secondary">{item.tagline}</p>}
          <TitleSummary text={item.overview || 'No synopsis available.'} />
          {!item.matched && (
            <p className="text-sm text-nf-secondary">
              This file couldn’t be identified automatically.
              {adultTools && (
                <>
                  {' '}
                  <button onClick={() => openFixMatch(item.key)} className="font-semibold text-white underline underline-offset-2">
                    Fix match
                  </button>
                </>
              )}
            </p>
          )}
        </div>

        <TitleFacts genres={item.genres} cast={cast} crew={crew}
          castLinks={<CastLinks people={cast} limit={3} />} crewLinks={<CastLinks people={crew} />} />
      </div>

      {item.kind === 'tv' && (
        <EpisodeSelector item={item} episodes={episodes} season={season} onSeasonChange={onSeasonChange} />
      )}
      <div className="px-12"><CastCards people={cast} /></div>
      {item.kind === 'movie' && item.collectionId && <CollectionSection item={item} />}
      {item.kind === 'movie' && item.filePath && (
        <SubtitlesPanel
          target={{
            type: 'movie',
            id: versionRow?.id ?? item.id,
            filePath: versionRow?.file_path ?? item.filePath,
            tmdbId: item.tmdbId,
            fallbackQuery: (versionRow?.raw_filename ?? item.rawFilename)?.replace(/\.[^.]+$/, '') ?? item.title,
          }}
        />
      )}
      <MoreLikeThis item={item} />
      <About item={item} path={versionRow?.file_path ?? item.filePath} mediaInfo={mediaInfo} size={versionRow?.file_size} />
    </>
  );
}

interface SelectorProps {
  item: MediaItem;
  episodes: EpisodeRow[];
  season: number | null;
  onSeasonChange: (season: number) => void;
}

/** Keep the last list visible while refreshing a recent season. An unsuccessful
 * refresh must not suppress the next lookup for the rest of the session. */
function useSeasonList(tmdbId: number | null, season: number) {
  const [result, setResult] = useState<{ key: string; episodes: SeasonEpisodeInfo[] }>();
  const key = tmdbId + ':' + season;
  useEffect(() => {
    if (!tmdbId) return;
    let alive = true;
    let busy = false;
    let retry = 0;
    const load = async () => {
      if (busy || Date.now() < retry) return;
      busy = true;
      retry = Date.now() + FAILURE_RETRY_MS;
      try {
        const saved = (await db.getSeasonCache(tmdbId))?.find(r => r.season_number === season);
        if (!alive) return;
        if (saved) {
          const episodes: SeasonEpisodeInfo[] = JSON.parse(saved.episodes);
          const guide = currentGuide(tmdbId);
          setResult({ key, episodes: mergeSeasonAirDates(season, episodes, guide) });
          if (episodes.length && !seasonNeedsSchedule(episodes.map(e => e.air_date))) return;
          const fetched = Date.parse(saved.fetched_at.replace(' ', 'T') + 'Z');
          if (guide && fetched <= Date.now() && Date.now() - fetched < FAILURE_RETRY_MS) return;
        }
        const rows = await getSeasonEpisodes(tmdbId, season);
        if (alive && rows.size) setResult({ key, episodes: [...rows.values()].map(e => ({ ...e, name: e.title })) });
      } catch { /* Existing local episodes and the last good list remain usable offline. */ }
      finally { busy = false; }
    };
    void load();
    window.addEventListener('focus', load);
    window.addEventListener('online', load);
    return () => {
      alive = false;
      window.removeEventListener('focus', load);
      window.removeEventListener('online', load);
    };
  }, [tmdbId, season, key]);
  return result?.key === key ? result.episodes : [];
}

function EpisodeSelector({ item, episodes, season: chosenSeason, onSeasonChange }: SelectorProps) {
  const seasons = useMemo(() => {
    const owned = new Set(episodes.map((e) => e.season_number));
    for (let n = 1; n <= item.tmdbSeasons; n++) owned.add(n);
    return [...owned].sort((a, b) => a - b);
  }, [episodes, item.tmdbSeasons]);
  const episodesBySeries = useLibraryStore((s) => s.episodesBySeries);
  const openEpisode = useLibraryStore((s) => s.openEpisode);
  const openBrowseEntry = useLibraryStore((s) => s.openBrowseEntry);
  const canBrowse = useLibraryStore((s) => s.activeProfile?.maturity === 'all' && !s.profileGate);
  const imdbEnabled = useLibraryStore((s) => s.settings.imdb_enabled);
  const torrents = useLibraryStore((s) => s.torrents);
  const blocked = useLibraryStore((s) => s.blockedDownloads);
  const { episodes: choices, versions } = useMemo(() => episodeChoices(episodes, blocked), [episodes, blocked]);
  const currentEpisodeId = useLibraryStore((s) => s.detailEpisodeId);
  const [selectedVersions, setSelectedVersions] = useState<Record<string, number>>({});
  useEffect(() => {
    if (currentEpisodeId == null || !versions.size) return;
    const current = episodes.find((entry) => entry.id === currentEpisodeId);
    if (current) setSelectedVersions((previous) => ({ ...previous, [epLabel(current)]: current.id }));
  }, [currentEpisodeId, episodes, versions]);
  const initialSeason = useMemo(() => {
    const t = playTargetFor(item, episodesBySeries, blocked);
    const ep = t ? episodes.find((e) => e.id === t.id) : null;
    return ep?.season_number ?? seasons.find((s) => s > 0) ?? seasons[0] ?? 1;
  }, [item.key]); // only re-derive when switching titles, not on every progress update
  const season = chosenSeason ?? initialSeason;
  const list = choices.filter((e) => e.season_number === season);
  const tmdbList = useSeasonList(item.tmdbId, season);
  const owned = new Set(list.map((e) => e.episode_number));
  const missing = tmdbList.filter((e) => !owned.has(e.episode_number));
  const rows: ({ kind: 'owned'; ep: EpisodeRow } | { kind: 'missing'; info: SeasonEpisodeInfo })[] = [
    ...list.map((ep) => ({ kind: 'owned' as const, ep })),
    ...missing.map((info) => ({ kind: 'missing' as const, info })),
  ].sort((a, b) => (a.kind === 'owned' ? a.ep.episode_number : a.info.episode_number) - (b.kind === 'owned' ? b.ep.episode_number : b.info.episode_number));
  const seasonOptions = seasons.map((s) => {
    const n = choices.filter((e) => e.season_number === s).length;
    const avg = item.imdbSeasons[s]?.rating;
    const imdbHint = avg != null && imdbEnabled ? ` · ★ ${avg.toFixed(1)}` : '';
    return { value: s, label: seasonName(s), hint: n ? `${n} Episode${n === 1 ? '' : 's'}${imdbHint}` : 'Not in your library' };
  });
  const today = localDateKey();

  return (
    <section className="px-12 pb-6">
      <div className="mb-4 flex items-center justify-between">
        <div className="flex items-baseline gap-4">
          <h3 className="text-2xl font-bold">Episodes</h3>
          <ImdbRating
            rating={item.imdbSeasons[season]?.rating}
            suffix={`${seasonName(season)} avg · ${item.imdbSeasons[season]?.count ?? 0} rated`}
            size="md"
            className="text-sm"
          />
        </div>
        <div className="flex items-center gap-2">
          <WatchedMenu episodes={episodes} season={season} seasonLabel={seasonName(season)} />
          <Dropdown
            value={season}
            options={seasonOptions}
            onChange={onSeasonChange}
            size="lg"
            align="right"
            ariaLabel="Season"
            className="min-w-[160px]"
          />
        </div>
      </div>

      <div>
        {rows.map((row) => {
          if (row.kind === 'missing') {
            const info = row.info;
            const upcoming = !info.air_date || info.air_date > today;
            const tmdbId = item.tmdbId;
            return (
              <div key={`missing-${info.episode_number}`} className="group relative flex w-full items-center gap-5 rounded-md border-b border-nf-border px-6 py-6 last:border-b-0 has-[button]:hover:bg-nf-raised">
                {canBrowse && tmdbId && <button type="button"
                  aria-label={`Find Season ${season}, Episode ${info.episode_number}, ${info.name} on Home`}
                  className="absolute inset-0 z-10 rounded-md focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-white"
                  onClick={() => openBrowseEntry({
                    item: { id: tmdbId, kind: 'tv', title: item.title, year: item.year, overview: item.overview, poster: item.poster, backdrop: item.backdrop, voteAverage: item.voteAverage },
                    episode: { season, episode: info.episode_number },
                  })} />}
                <span className="w-6 shrink-0 text-center text-2xl text-nf-muted">{info.episode_number}</span>
                <div className="relative aspect-video w-[130px] shrink-0 overflow-hidden rounded bg-nf-raised">
                  {info.still_path && <Artwork src={info.still_path} alt={info.name} className="h-full w-full opacity-30 grayscale" />}
                </div>
                <div className="min-w-0 flex-1 opacity-60">
                  <div className="mb-1.5 flex items-baseline justify-between gap-4">
                    <span className="truncate font-semibold">{info.name}</span>
                    <span className="shrink-0 text-sm">{info.runtime ? `${info.runtime}m` : ''}</span>
                  </div>
                  {info.overview && <p className="line-clamp-2 text-sm leading-snug text-nf-secondary">{info.overview}</p>}
                  <div className={`mt-1.5 text-[11px] font-semibold uppercase tracking-wide ${upcoming ? 'text-nf-red' : 'text-nf-muted'}`}>
                    {upcoming ? (info.air_date ? `Coming ${airDayLabel(info.air_date)}` : 'Coming soon') : 'Not in your library'}
                  </div>
                </div>
                {canBrowse && tmdbId && <span aria-hidden="true" className="inline-flex shrink-0 items-center gap-1.5 text-xs font-semibold text-nf-secondary group-hover:text-white">
                  Find on Home <ArrowUpRight className="h-4 w-4" />
                </span>}
              </div>
            );
          }
          const copies = versions.get(row.ep.id);
          const selected = copies?.find((copy) => copy.id === selectedVersions[epLabel(row.ep)]);
          const ep = selected ?? row.ep;
          const dur = ep.duration_seconds || (ep.runtime ?? 0) * 60;
          const progress = !ep.watched && ep.progress_seconds > 0 && dur ? ep.progress_seconds / dur : ep.watched ? 1 : 0;
          const torrent = torrentForFile(ep.file_path, torrents);
          const dlProg = episodeFileProgress(ep, torrent);
          const dlLocked = !!dlProg && !!torrent && !canStreamTorrent(torrent);
          const playAction = dlLocked ? `${epLabel(ep)} is downloading` : dlProg ? `Stream ${epLabel(ep)}` : `Play ${epLabel(ep)}`;
          return (
            <div
              key={ep.id}
              data-context-title={item.key} data-context-episode={ep.id}
              className="group relative flex w-full cursor-pointer items-center gap-5 rounded-md border-b border-nf-border px-6 py-6 text-left transition-colors last:border-b-0 hover:bg-nf-cardHover"
            >
              <button type="button" aria-label={`Episode details for ${ep.title}`} onClick={() => openEpisode(ep.id)}
                className="absolute inset-0 rounded-md focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-white" />
              <span className="w-6 shrink-0 text-center text-2xl text-nf-soft">{ep.episode_number}</span>
              <button
                type="button"
                onClick={() => playEpisode(ep, item)}
                disabled={dlLocked}
                aria-label={playAction}
                title={playAction}
                className="group/thumb relative aspect-video w-[130px] shrink-0 overflow-hidden rounded disabled:cursor-default"
              >
                <Artwork
                  src={ep.still_path ?? resize(item.backdrop, 'w300')}
                  alt={ep.title}
                  className={`h-full w-full ${dlProg ? 'opacity-50 grayscale' : ''}`}
                />
                {!dlLocked && (
                  <div className="absolute inset-0 flex items-center justify-center bg-black/0 opacity-0 transition group-hover:opacity-100 group-focus-within:opacity-100 group-hover/thumb:bg-black/30">
                    <span className="flex h-10 w-10 items-center justify-center rounded-full border-2 border-white bg-black/50 transition-transform group-hover/thumb:scale-110">
                      <Play className="ml-0.5 h-4 w-4 fill-white" strokeWidth={0} />
                    </span>
                  </div>
                )}
                {dlProg ? (
                  <div className="absolute inset-x-0 bottom-0 h-1.5 bg-black/80">
                    <div className="h-full bg-nf-download transition-all duration-300" style={{ width: `${Math.max(4, dlProg.pct)}%` }} />
                  </div>
                ) : (
                  progress > 0 && (
                    <div className="absolute inset-x-0 bottom-0">
                      <ProgressBar value={progress} height={3} />
                    </div>
                  )
                )}
              </button>
              <div className="min-w-0 flex-1">
                <div className="mb-1.5 flex items-baseline justify-between gap-4">
                  <span className="truncate font-semibold">{ep.title}</span>
                  <span className="flex shrink-0 items-center gap-3 text-sm">
                    <ImdbRating rating={ep.imdb_rating} className="text-xs" />
                    {ep.runtime ? `${ep.runtime}m` : ''}
                  </span>
                </div>
                <p className="line-clamp-2 text-sm leading-snug text-nf-secondary">{ep.overview || 'No description available.'}</p>
                <div className="mt-1.5 flex items-center gap-2">
                  <TechBadges tech={ep} showCodec={false} showAudio={false} />
                  {copies && <span className="text-xs text-nf-secondary">{copies.length} versions</span>}
                  {dlProg && (
                    <Badge tone="download">{formatDownloadingLabel(dlProg.pct)}</Badge>
                  )}
                  {ep.watched ? <span className="text-[11px] text-nf-muted">Watched</span> : null}
                </div>
              </div>
              <ChevronRight className="h-6 w-6 shrink-0 text-white/0 transition-colors group-hover:text-white/70" />
            </div>
          );
        })}
      </div>
    </section>
  );
}

/** Franchise films in release order; ones you don't have are greyed out. */
function CollectionSection({ item }: { item: MediaItem }) {
  const collection = useLibraryStore((s) => s.collections.find((c) => c.id === item.collectionId));
  const items = useLibraryStore((s) => s.items);
  const openDetail = useLibraryStore((s) => s.openDetail);
  const openBrowseEntry = useLibraryStore((s) => s.openBrowseEntry);
  const canBrowse = useLibraryStore((s) => s.activeProfile?.maturity === 'all' && !s.profileGate);
  const parts = useMemo<CollectionPart[]>(() => {
    try {
      return collection?.parts ? (JSON.parse(collection.parts) as CollectionPart[]) : [];
    } catch {
      return [];
    }
  }, [collection?.parts]);
  if (!collection || parts.length < 2) return null;
  const today = localDateKey();

  return (
    <section className="px-12 pb-8">
      <h3 className="mb-1 text-2xl font-bold">{collection.name}</h3>
      <p className="mb-5 text-sm text-nf-secondary">Watch order · {parts.length} films</p>
      <div className="grid grid-cols-4 gap-4">
        {parts.map((part, i) => {
          const owned = items.find((x) => x.kind === 'movie' && x.tmdbId === part.tmdb_id);
          const current = owned?.key === item.key;
          const upcoming = !part.release_date || part.release_date > today;
          const browse = !owned && canBrowse && !!part.tmdb_id;
          return (
            <button
              key={part.tmdb_id}
              type="button"
              disabled={current || (!owned && !browse)}
              aria-label={browse ? `Find ${part.title} on Home` : undefined}
              onClick={() => {
                if (owned) openDetail(owned.key);
                else if (browse) openBrowseEntry({ item: {
                  id: part.tmdb_id, kind: 'movie', title: part.title, year: part.year, releaseDate: part.release_date,
                  overview: part.overview, poster: part.poster, backdrop: part.backdrop, voteAverage: 0,
                } });
              }}
              className="group rounded-md text-left disabled:cursor-default"
            >
              <div
                className={`relative aspect-[2/3] overflow-hidden rounded-md bg-nf-card ${
                  current ? 'ring-2 ring-white' : owned || browse ? 'transition group-hover:ring-2 group-hover:ring-white/60' : ''
                }`}
              >
                <Artwork
                  src={owned?.poster ?? part.poster}
                  alt={part.title}
                  fallbackTitle={part.title}
                  className={`h-full w-full ${owned ? '' : 'opacity-35 grayscale'}`}
                />
                <span className="absolute left-2 top-2 flex h-7 w-7 items-center justify-center rounded-full bg-black/75 text-sm font-bold">{i + 1}</span>
                {!owned && (
                  <span className="absolute inset-x-0 bottom-0 bg-black/75 px-2 py-1.5 text-center text-xs text-nf-secondary">
                    {upcoming ? (part.release_date ? `Coming ${part.year ?? ''}` : 'Coming soon') : 'Not in your library'}
                  </span>
                )}
              </div>
              <div className={`mt-2 truncate text-sm font-semibold ${owned ? '' : 'text-nf-muted'}`}>{part.title}</div>
              <div className="text-xs text-nf-muted">{part.year ?? 'TBA'}</div>
              {browse && <span className="mt-1 inline-flex items-center gap-1 text-xs font-semibold text-nf-secondary group-hover:text-white">
                Find on Home <ArrowUpRight className="h-3.5 w-3.5" />
              </span>}
            </button>
          );
        })}
      </div>
    </section>
  );
}

/** Marks a whole season (or the show) watched or unwatched. */
function WatchedMenu({ episodes, season, seasonLabel }: { episodes: EpisodeRow[]; season: number; seasonLabel: string }) {
  const reload = useLibraryStore((s) => s.reload);
  const toast = useLibraryStore((s) => s.toast);
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    window.addEventListener('mousedown', close);
    return () => window.removeEventListener('mousedown', close);
  }, [open]);
  const inSeason = episodes.filter((e) => e.season_number === season);
  const run = async (list: EpisodeRow[], watched: boolean, label: string) => {
    setOpen(false);
    // Clears where every episode was left (there's no undo): asked first when anything is in progress
    // or already watched.
    const touched = list.filter((e) => e.watched || (e.progress_seconds ?? 0) > 0);
    if (touched.length > 1) {
      const count = episodeChoices(watched ? list : touched).episodes.length;
      const noun = count === 1 ? 'episode' : 'episodes';
      const ok = await useLibraryStore.getState().confirm({
        title: `Mark ${label.toLowerCase()} ${watched ? 'watched' : 'unwatched'}?`,
        message: watched
          ? `${count} ${noun} will be marked watched. This clears progress in every version.`
          : `Your progress in all versions of ${count} ${noun} is cleared. This can’t be undone.`,
        confirmLabel: watched ? 'Mark watched' : 'Mark unwatched',
        danger: !watched,
      });
      if (!ok) return;
    }
    try {
      await setEpisodesWatched(list.map((e) => e.id), watched);
      await reload();
      toast(`${label} marked ${watched ? 'watched' : 'unwatched'}`, 'success');
    } catch (e) {
      toast(`Couldn’t update ${label.toLowerCase()}: ${errorMessage(e)}`, 'error');
    }
  };
  const item = 'block w-full px-4 py-2 text-left text-sm hover:bg-white/10';
  return (
    <div ref={ref} className="relative">
      <button onClick={() => setOpen(!open)} aria-label="Mark watched or unwatched" title="Mark watched or unwatched" className="nf-circle-btn h-11 w-11">
        <CheckCheck className="h-5 w-5" />
      </button>
      {open && (
        <div className="absolute right-0 top-full z-20 mt-2 w-60 overflow-hidden rounded-md border border-white/15 bg-nf-menu py-1 shadow-2xl">
          {inSeason.length > 0 && (
            <>
              <button className={item} onClick={() => void run(inSeason, true, seasonLabel)}>
                Mark {seasonLabel} watched
              </button>
              <button className={item} onClick={() => void run(inSeason, false, seasonLabel)}>
                Mark {seasonLabel} unwatched
              </button>
              <div className="my-1 border-t border-white/10" />
            </>
          )}
          <button className={item} onClick={() => void run(episodes, true, 'Every episode')}>
            Mark whole show watched
          </button>
          <button className={item} onClick={() => void run(episodes, false, 'Every episode')}>
            Mark whole show unwatched
          </button>
        </div>
      )}
    </div>
  );
}

function MoreLikeThis({ item }: { item: MediaItem }) {
  const items = useLibraryStore((s) => s.items);
  const openDetail = useLibraryStore((s) => s.openDetail);
  const toggleMyList = useLibraryStore((s) => s.toggleMyList);

  const similar = useMemo(() => {
    const mine = new Set(genreBuckets(item.genres));
    if (!mine.size) return [];
    return items
      .filter((i) => i.key !== item.key && i.matched)
      .map((i) => {
        const overlap = genreBuckets(i.genres).filter((g) => mine.has(g)).length;
        return { i, score: overlap * 10 + (i.kind === item.kind ? 3 : 0) + i.voteAverage / 2 };
      })
      .filter((x) => x.score >= 10)
      .sort((a, b) => b.score - a.score)
      .slice(0, 9)
      .map((x) => x.i);
  }, [items, item]);

  if (!similar.length) return null;
  return (
    <section className="px-12 pb-8">
      <h3 className="mb-5 text-2xl font-bold">More Like This</h3>
      <div className="grid grid-cols-3 gap-4">
        {similar.map((s) => (
          <div
            key={s.key} data-context-title={s.key}
            className="relative cursor-pointer overflow-hidden rounded-md bg-nf-card transition-colors hover:bg-nf-cardHover"
          >
            <button type="button" aria-label={`View ${s.title}`} onClick={() => openDetail(s.key)}
              className="absolute inset-0 z-10 rounded-md focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-white" />
            <div className="relative aspect-video">
              <Artwork src={resize(s.backdrop, 'w500')} alt={s.title} fallbackTitle={s.title} className="h-full w-full" />
              <span className="absolute right-2 top-2 text-sm font-semibold text-shadow">
                {s.kind === 'movie' ? formatRuntime(s.runtime) : `${s.seasonCount} Season${s.seasonCount === 1 ? '' : 's'}`}
              </span>
              <span className="absolute bottom-2 left-2 line-clamp-1 max-w-[90%] text-sm font-bold text-shadow">{s.title}</span>
            </div>
            <div className="space-y-2 p-4">
              <div className="flex items-center justify-between">
                <div className="space-y-0.5 text-sm">
                  {(s.imdbRating != null || s.rtScore != null || s.metacritic != null) && (
                    <div className="flex items-center gap-2">
                      <ImdbRating rating={s.imdbRating} className="text-xs" />
                      <CriticScores rt={s.rtScore} metacritic={s.metacritic} />
                    </div>
                  )}
                  <div className="flex items-center gap-2 text-nf-secondary">
                    {s.year}
                    <TechBadges tech={s.tech} showCodec={false} showAudio={false} />
                  </div>
                </div>
                <button
                  type="button" data-tv-secondary=""
                  aria-label={`Save ${s.title} to My List`}
                  aria-pressed={s.myList}
                  onClick={() => void toggleMyList(s)}
                  className="nf-circle-btn relative z-20 h-9 w-9"
                >
                  {s.myList ? <Check className="h-4 w-4" /> : <Plus className="h-4 w-4" />}
                </button>
              </div>
              <p className="line-clamp-4 text-[13px] leading-snug text-nf-soft">{s.overview}</p>
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}

function About({ item, mediaInfo, size, path }: { path?: string | null; item: MediaItem; mediaInfo: MediaItem['mediaInfo']; size?: number | null }) {
  const cast = item.cast.filter((c) => !c.job);
  const crew = item.cast.filter((c) => c.job);
  return (
    <section className="space-y-2 border-t-0 px-12 pb-12 text-sm">
      <h3 className="mb-4 text-2xl">
        About <span className="font-bold">{item.title}</span>
      </h3>
      {crew.length > 0 && (
        <p>
          <span className="text-nf-muted">{crew[0].job === 'Creator' ? 'Creators' : 'Director'}: </span>
          <CastLinks people={crew} />
        </p>
      )}
      {cast.length > 0 && (
        <p>
          <span className="text-nf-muted">Cast: </span>
          <CastLinks people={cast} />
        </p>
      )}
      {item.genres.length > 0 && (
        <p>
          <span className="text-nf-muted">Genres: </span>
          {item.genres.join(', ')}
        </p>
      )}
      {(item.tech.resolution || item.tech.hdr_format || item.tech.video_codec || item.tech.audio_codec) && (
        <p>
          <span className="text-nf-muted">Quality: </span>
          <TechBadges tech={item.tech} size="sm" className="align-middle" />
        </p>
      )}
      {item.certification && (
        <p>
          <span className="text-nf-muted">Maturity rating: </span>
          <MaturityRating rating={item.certification} className="align-middle" />
        </p>
      )}
      <StreamInfo info={mediaInfo} size={size} />
      {path && <p className="selectable break-all font-mono text-xs text-nf-muted">File: {path}</p>}
    </section>
  );
}
