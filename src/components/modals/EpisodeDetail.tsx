import { canDownload } from '../../lib/downloadAccess';
import { isAdmin } from '../../services/profilelock';
import { useEffect, useState } from 'react';
import {
  ArrowLeft,
  Check,
  ChevronLeft,
  ChevronRight,
  Clock,
  Download,
  Eye,
  FolderOpen,
  HardDriveDownload,
  Play,
  RotateCcw,
  X,
} from 'lucide-react';
import { FILE_MANAGER_NAME, revealInFileManager } from '../../services/files';
import DeleteMediaButton from './DeleteMediaButton';
import {
  canStreamTorrent,
  episodeFileProgress,
  formatDownloadingLabel,
  formatExpiryRemaining,
  keepStreamPermanently,
  torrentForFile,
} from '../../services/torrents';
import type { EpisodeRow, MediaItem } from '../../types/media';
import { useLibraryStore } from '../../store/useLibraryStore';
import { epLabel, episodeChoices, episodeTarget, formatRemaining, sameEpisode, versionLabel } from '../../store/selectors';
import { play } from '../../services/player';
import { setWatched } from '../../services/db';
import { resize } from '../../services/tmdb';
import Artwork from '../common/Artwork';
import BackdropFade from '../common/BackdropFade';
import ProgressBar from '../common/ProgressBar';
import IconButton from '../common/IconButton';
import Dropdown from '../common/Dropdown';
import { formatClock, formatPercent, formatSpeed } from '../../lib/format';
import { errorMessage } from '../../lib/errors';
import TechBadges from '../common/TechBadges';
import SubtitlesPanel from '../common/SubtitlesPanel';
import ImdbRating from '../common/ImdbRating';
import MaturityRating from '../common/MaturityRating';
import { CastLinks, StreamInfo } from '../common/StreamInfo';
import { parseMediaInfo, parseSegments } from '../../services/mediainfo';
import { backdropSrcSet } from '../../lib/images';

interface Props {
  series: MediaItem;
  episode: EpisodeRow;
  /** All episodes of the series, sorted by season/episode. */
  episodes: EpisodeRow[];
}

function formatAirDate(date: string | null): string | null {
  if (!date) return null;
  const d = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return date;
  return d.toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' });
}

/** Full page for a single episode, shown inside the series detail modal. */
export default function EpisodeDetail({ series, episode: ep, episodes }: Props) {
  // Showing the file or deleting it is for adult profiles only.
  const viewer = useLibraryStore(s => s.activeProfile);
  const adultTools = useLibraryStore((s) => isAdmin(s.activeProfile));
  const openEpisode = useLibraryStore((s) => s.openEpisode);
  const openDetail = useLibraryStore((s) => s.openDetail);
  const reload = useLibraryStore((s) => s.reload);
  const toast = useLibraryStore((s) => s.toast);
  const [logoFailed, setLogoFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const torrent = useLibraryStore((s) => torrentForFile(ep.file_path, s.torrents));
  const [, setClockTick] = useState(0);
  useEffect(() => {
    if (!torrent?.expiresAt) return;
    const id = window.setInterval(() => setClockTick((n) => n + 1), 30_000);
    return () => window.clearInterval(id);
  }, [torrent?.expiresAt]);

  const dlProg = episodeFileProgress(ep, torrent);
  const dlLocked = dlProg && torrent && !canStreamTorrent(torrent) ? dlProg : null;
  const expiry = torrent?.mode === 'stream' ? formatExpiryRemaining(torrent.expiresAt, false) : null;

  const blocked = useLibraryStore((s) => s.blockedDownloads);
  const { episodes: list, versions } = episodeChoices(episodes, blocked);
  const idx = list.findIndex((e) => sameEpisode(e, ep));
  const copies = idx >= 0 ? versions.get(list[idx].id) : undefined;
  const prev = idx > 0 ? list[idx - 1] : null;
  const next = idx >= 0 ? list[idx + 1] : null;
  const inSeason = list.filter((e) => e.season_number === ep.season_number).length;

  const duration = ep.duration_seconds || (ep.runtime ?? 0) * 60;
  const inProgress = !ep.watched && ep.progress_seconds > 0;
  const progress = inProgress && duration ? ep.progress_seconds / duration : 0;
  const target = episodeTarget(ep, series);
  const imdbEnabled = useLibraryStore((s) => s.settings.imdb_enabled);
  const seasonRating = series.imdbSeasons[ep.season_number];
  const cast = series.cast.filter((c) => !c.job);
  const airDate = formatAirDate(ep.air_date);
  const heroImage = ep.still_path ? resize(ep.still_path, 'w1280') : resize(series.backdrop, 'w1280');

  const toggleWatched = async () => {
    setBusy(true);
    try {
      await setWatched('episode', ep.id, !ep.watched);
      await reload();
      toast(ep.watched ? `Marked ${epLabel(ep)} as unwatched` : `Marked ${epLabel(ep)} as watched`, 'success');
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <div className="relative aspect-video w-full">
        <Artwork src={heroImage} srcSet={backdropSrcSet(heroImage)} sizes="min(100vw, 1100px)" alt={ep.title} fallbackTitle={ep.title} className="h-full w-full" eager />
        <BackdropFade side={0.5} height="80%" />

        <button
          onClick={() => openEpisode(null)}
          className="absolute left-4 top-4 z-10 flex items-center gap-2 rounded-full bg-nf-surface/90 py-2 pl-2.5 pr-4 text-sm font-semibold text-white hover:bg-nf-raised"
        >
          <ArrowLeft className="h-4 w-4" />
          {series.title}
        </button>
        <IconButton onClick={() => openDetail(null)} aria-label="Close" variant="surface" className="absolute right-4 top-4 z-10">
          <X className="h-5 w-5" />
        </IconButton>

        <div className="absolute bottom-[8%] left-12 right-12 flex flex-col gap-3">
          {series.logo && !logoFailed ? (
            <img
              src={series.logo}
              alt={series.title}
              onError={() => setLogoFailed(true)}
              draggable={false}
              className="max-h-[56px] max-w-[30%] self-start object-contain object-left drop-shadow-[0_2px_8px_rgba(0,0,0,0.6)]"
            />
          ) : (
            <span className="text-shadow text-lg font-black uppercase tracking-tight text-white/90">{series.title}</span>
          )}
          <div>
            <div className="text-shadow text-sm font-semibold uppercase tracking-widest text-white/70">
              {ep.season_number === 0 ? 'Special' : `Season ${ep.season_number}`} · Episode {ep.episode_number}
            </div>
            <h2 className="text-shadow mt-1 max-w-[80%] text-4xl font-bold leading-tight">{ep.title}</h2>
          </div>
          <div className="mt-1 flex items-center gap-2.5">
            <button onClick={() => play(target)} disabled={!!dlLocked} data-nav-autofocus="" className="nf-btn-play px-8 text-lg disabled:opacity-50">
              {dlLocked ? <Download className="h-6 w-6" /> : <Play className="h-6 w-6 fill-black" strokeWidth={0} />}
              {dlLocked
                ? formatDownloadingLabel(dlLocked.pct)
                : dlProg
                  ? inProgress ? 'Resume stream' : 'Stream now'
                  : inProgress ? 'Resume' : 'Play'}
            </button>
            {inProgress && !dlLocked && (
              <button
                onClick={() => play({ ...target, startTime: 0 })}
                aria-label="Play from beginning" title="Play from beginning"
                className="nf-circle-btn h-11 w-11"
              >
                <RotateCcw className="h-5 w-5" />
              </button>
            )}
            <button
              onClick={toggleWatched}
              disabled={busy}
              aria-label={ep.watched ? 'Mark as unwatched' : 'Mark as watched'} title={ep.watched ? 'Mark as unwatched' : 'Mark as watched'}
              className={`nf-circle-btn h-11 w-11 ${ep.watched ? '!border-white bg-white/10' : ''}`}
            >
              {ep.watched ? <Check className="h-5 w-5" /> : <Eye className="h-5 w-5" />}
            </button>
            {adultTools && (
            <button
              onClick={() => revealInFileManager(ep.file_path).catch((e) => toast(errorMessage(e), 'error'))}
              title={`Show in ${FILE_MANAGER_NAME}`}
              className="nf-circle-btn h-11 w-11"
            >
              <FolderOpen className="h-5 w-5" />
            </button>
            )}
            {adultTools && <DeleteMediaButton target={{ kind: 'episode', episode: ep, series }} episodes={episodes} onDeleted={() => openEpisode(null)} />}
          </div>
        </div>
      </div>

      {torrent && (expiry || dlProg) && (
        <div className="space-y-2 px-12 pb-2 pt-3">
          {expiry && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-400/30 bg-amber-500/10 px-4 py-2.5 text-sm text-amber-100">
              <span className="inline-flex items-center gap-2">
                <Clock className="h-4 w-4 text-amber-300" />
                <span>
                  <strong className="font-semibold">Temporary stream</strong> · {expiry.label}
                </span>
              </span>
              {canDownload(viewer, 'tv') && <button
                type="button"
                onClick={() => void keepStreamPermanently(torrent.infoHash)}
                className="inline-flex h-8 items-center gap-1.5 rounded bg-white px-3 text-xs font-semibold text-black hover:bg-white/85"
              >
                <HardDriveDownload className="h-3.5 w-3.5" /> Keep in library
              </button>}
            </div>
          )}
          {dlProg && (
            <div className="space-y-2 rounded-lg border border-nf-download/25 bg-nf-download/[0.07] px-4 py-2.5 text-xs">
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 font-semibold text-nf-download-text">
                  <Download className="h-3.5 w-3.5" /> Downloading episode · {formatPercent(dlProg.pct, 1)}
                </span>
                {torrent.downloadSpeedBps > 0 && !torrent.paused && (
                  <span className="tabular-nums text-nf-download-text">↓ {formatSpeed(torrent.downloadSpeedBps)}</span>
                )}
              </div>
              <ProgressBar value={dlProg.pct / 100} min={0.04} tone="download" size="regular" rounded animated className="!bg-white/10" />
            </div>
          )}
        </div>
      )}

      <div className="grid grid-cols-[65%_35%] gap-8 px-12 pb-8 pt-2">
        <div className="min-w-0 space-y-4">
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5 text-[15px]">
            <ImdbRating rating={ep.imdb_rating} votes={ep.imdb_votes} imdbId={ep.imdb_id} showVotes size="md" />
            <span className="text-nf-secondary">{epLabel(ep)}</span>
            {airDate && <span className="text-nf-secondary">{airDate}</span>}
            {ep.runtime ? <span className="text-nf-secondary">{ep.runtime}m</span> : null}
            <MaturityRating rating={series.certification} size="md" />
            <TechBadges tech={ep} size="md" />
          </div>

          {copies && (
            <div className="flex items-center gap-3 text-sm">
              <span className="text-nf-muted">Version</span>
              <Dropdown
                value={ep.id}
                options={copies.map((copy, index) => ({
                  value: copy.id,
                  label: `${index + 1} · ${versionLabel(copy)}`,
                  hint: copy.watched ? 'Watched' : copy.progress_seconds > 0 ? `Resume at ${formatClock(copy.progress_seconds)}` : undefined,
                }))}
                onChange={openEpisode}
                ariaLabel="Episode version"
                className="min-w-[260px] max-w-[80%]"
              />
            </div>
          )}

          {inProgress && (
            <div className="flex items-center gap-3 text-sm text-nf-secondary">
              <ProgressBar value={progress} height={4} className="max-w-[220px] rounded-sm" />
              <span className="whitespace-nowrap">{formatRemaining(duration - ep.progress_seconds)}</span>
            </div>
          )}
          {ep.watched ? (
            <div className="flex items-center gap-1.5 text-sm text-nf-secondary">
              <Check className="h-4 w-4 text-nf-green" /> Watched
            </div>
          ) : null}

          <p className="text-[15px] leading-relaxed text-white">{ep.overview || 'No description available for this episode.'}</p>

          <div className="space-y-0.5">
            <p className="selectable break-all font-mono text-[11px] text-nf-muted">File: {ep.file_path}</p>
          </div>
        </div>

        <div className="space-y-3 text-sm leading-relaxed">
          <p>
            <span className="text-nf-muted">Series: </span>
            <button onClick={() => openEpisode(null)} className="hover:underline">
              {series.title}
              {series.year ? ` (${series.year})` : ''}
            </button>
          </p>
          <p>
            <span className="text-nf-muted">Episode: </span>
            {ep.episode_number} of {inSeason} in {ep.season_number === 0 ? 'Specials' : `Season ${ep.season_number}`}
          </p>
          {imdbEnabled && (series.imdbRating != null || seasonRating) && (
            <div className="space-y-1.5">
              <span className="text-nf-muted">IMDb: </span>
              <div className="flex flex-col gap-1">
                {seasonRating && <ImdbRating rating={seasonRating.rating} suffix={`Season ${ep.season_number} avg`} />}
                <ImdbRating rating={series.imdbRating} votes={series.imdbVotes} imdbId={series.imdbId} showVotes suffix="series" />
              </div>
            </div>
          )}
          {cast.length > 0 && (
            <p>
              <span className="text-nf-muted">Cast: </span>
              <CastLinks people={cast} limit={4} />
            </p>
          )}
          <IntroInfo segments={ep.segments} />
          <StreamInfo info={parseMediaInfo(ep.media_info)} size={ep.file_size} />
          {series.genres.length > 0 && (
            <p>
              <span className="text-nf-muted">Genres: </span>
              {series.genres.join(', ')}
            </p>
          )}
        </div>
      </div>

      <SubtitlesPanel
        target={{
          type: 'episode',
          id: ep.id,
          filePath: ep.file_path,
          parentTmdbId: series.tmdbId,
          season: ep.season_number,
          episode: ep.episode_number,
          fallbackQuery: `${series.title} S${String(ep.season_number).padStart(2, '0')}E${String(ep.episode_number).padStart(2, '0')}`,
        }}
      />

      {(prev || next) && (
        <section className="grid grid-cols-2 gap-4 px-12 pb-12">
          {[prev, next].map((other, i) =>
            other ? (
              <button
                key={other.id}
                onClick={() => openEpisode(other.id)}
                className="group flex items-center gap-4 rounded-md bg-nf-card p-3 text-left transition-colors hover:bg-nf-cardHover"
              >
                {i === 0 && <ChevronLeft className="h-5 w-5 shrink-0 text-white/60 group-hover:text-white" />}
                <div className="relative aspect-video w-[120px] shrink-0 overflow-hidden rounded">
                  <Artwork src={other.still_path ?? resize(series.backdrop, 'w300')} alt={other.title} className="h-full w-full" />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="text-xs font-semibold uppercase tracking-wider text-nf-muted">
                    {i === 0 ? 'Previous' : 'Next'} · {epLabel(other)}
                  </div>
                  <div className="truncate font-semibold">{other.title}</div>
                </div>
                {i === 1 && <ChevronRight className="h-5 w-5 shrink-0 text-white/60 group-hover:text-white" />}
              </button>
            ) : (
              <div key={i} />
            ),
          )}
        </section>
      )}
    </>
  );
}

/** Detected intro / recap / credits, so it's clear what Skip Intro will do. */
function IntroInfo({ segments }: { segments: string | null }) {
  const list = parseSegments(segments);
  if (!list.length) return null;
  const name = { intro: 'Intro', recap: 'Recap', credits: 'Credits' } as const;
  return (
    <p>
      <span className="text-nf-muted">Skippable: </span>
      {list
        .sort((a, b) => a.start - b.start)
        .map((x) => `${name[x.kind]} ${formatClock(x.start)}–${formatClock(x.end)}`)
        .join(' · ')}
    </p>
  );
}
