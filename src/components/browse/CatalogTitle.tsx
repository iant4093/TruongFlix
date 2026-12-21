import { contextActions, copyText } from '../../lib/contextActions';
import { listAction } from '../common/ContextMenu';
import { FollowButton } from '../common/Following';
import { localFollowing } from '../../services/automation';
import CastCards from '../common/CastCards';
import { resolveTrailer } from '../../services/trailers';
import TrailerPlayer from '../player/TrailerPlayer';
import { TitleSummary, TitleFacts } from '../common/TitleSummary';
import { cachedLogo } from '../../services/catalogArtwork';
import { usePublicScores } from '../../hooks/usePublicScores';
import { canDownload } from '../../lib/downloadAccess';
import { isAdmin } from '../../services/profilelock';
import TasteButtons from './TasteButtons';
import { useEffect, useId, useRef, useState } from 'react';
import { ArrowLeft, Check, Clapperboard, Plus, Download, Play, SlidersHorizontal, Star } from 'lucide-react';
import { keepStreamPermanently, pickDestinationFolder, torrentForFile } from '../../services/torrents';
import { formatBytes } from '../../lib/format';
import { play } from '../../services/player';
import { localDateKey } from '../../services/airdates';
import { advertisedQuality } from '../../services/browseSelection';
import useReleaseSearch from '../../hooks/useReleaseSearch';
import useBrowseLibrary from '../../hooks/useBrowseLibrary';
import ProgressBar from '../common/ProgressBar';
import { getCatalogDetail, getCatalogSeason, resize, type SearchResult } from '../../services/tmdb';
import { cancelSourceBrowser, quickTorrent } from '../../services/browse';
import type { BrowseEpisodeSelection, BrowseScope, BrowseTarget, CatalogDetail, CatalogSeason, SourceRelease } from '../../types/browse';
import { useLibraryStore } from '../../store/useLibraryStore';
import type { TorrentMode } from '../../types/media';
import CatalogDialog from './CatalogDialog';
import SourceVerification from './SourceVerification';
import SourceBrowser from './SourceBrowser';
import ReleasePicker, { QualitySwitch, type Quality } from './ReleasePicker';
import Dropdown from '../common/Dropdown';
import Artwork from '../common/Artwork';
import BackdropFade from '../common/BackdropFade';
import CriticScores from '../common/CriticScores';
import ImdbRating from '../common/ImdbRating';
import RatingLink from '../common/RatingLink';
import { ratingUrl } from '../../lib/ratingLinks';
import MaturityRating from '../common/MaturityRating';
import { formatRuntime } from '../../store/selectors';
import useCatalogRatings from '../../hooks/useCatalogRatings';
import { errorMessage } from '../../lib/errors';
import { focusAndReveal, reveal } from '../../lib/scroll';
import Spinner from '../common/Spinner';

export default function CatalogTitle({ item, reason, initialAction, initialEpisode, onClose, onSource, suspended = false, save }: {
  item: SearchResult;
  initialAction?: TorrentMode;
  initialEpisode?: BrowseEpisodeSelection;
  reason?: string;
  onClose: () => void;
  onSource: () => void;
  suspended?: boolean;
  save?: { isSaved: (selection?: BrowseEpisodeSelection) => boolean; pending: boolean; onToggle: (item: SearchResult, selection?: BrowseEpisodeSelection) => void };
}) {
  const [trailer, setTrailer] = useState(false);
  const [trailerIntent, setTrailerIntent] = useState(false);
  useEffect(() => {
    if (!trailerIntent || trailer) return;
    const timer = setTimeout(() => {
      void resolveTrailer({ kind: item.kind, tmdbId: item.id, trailerKey: null }).catch(() => {});
    }, 220);
    return () => clearTimeout(timer);
  }, [item.kind, item.id, trailerIntent, trailer]);
  const openCast = (person: { id?: number; name: string; profile_path?: string | null }) =>
    useLibraryStore.getState().openActor({ id: person.id, name: person.name, profile: person.profile_path, dismissTitle: onClose });
  const allowed = useLibraryStore(s => canDownload(s.activeProfile, item.kind));
  const publicScores = usePublicScores(item.kind, item.id);
  const admin = useLibraryStore(s => isAdmin(s.activeProfile));
  const sourceUrl = useLibraryStore((s) => s.settings.browse_source_url);
  const [detail, setDetail] = useState<CatalogDetail | null>(null);
  const [error, setError] = useState('');
  const [detailError, setDetailError] = useState('');
  const [pickedSeason, setPickedSeason] = useState<number | null>(initialEpisode?.season ?? null);
  const library = useBrowseLibrary(item, detail, pickedSeason);
  const { owned, next } = library;
  const { imdbRating, imdbVotes, rtScore, metacritic } = useCatalogRatings(detail?.imdbId, owned);
  const season = pickedSeason ?? next?.season ?? detail?.seasons[0]?.number ?? 1;
  const [loadedSeason, setLoadedSeason] = useState<{ number: number; data: CatalogSeason } | null>(null);
  const seasonData = loadedSeason?.number === season ? loadedSeason.data : null;
  const [seasonError, setSeasonError] = useState('');
  const [pickedEpisode, setPickedEpisode] = useState<number | null>(initialEpisode?.episode ?? null);
  const entries = seasonData?.episodes ?? [];
  const suggested = next?.season === season && entries.some(e => e.episode_number === next.episode) ? next.episode : null;
  const episode = pickedEpisode ?? suggested ?? entries[0]?.episode_number ?? 1;
  const entry = entries.find(e => e.episode_number === episode);
  const tv = item.kind === 'tv';
  const local = tv ? library.episode(season, episode) : library.movie;
  const selection = tv ? 'S' + String(season).padStart(2, '0') + ' · E' + String(episode).padStart(2, '0') : item.title;
  const saveSelection = initialEpisode && tv ? { season, episode } : undefined;
  const saved = save?.isSaved(saveSelection) ?? false;
  const profile = useLibraryStore(s => s.activeProfile?.id);
  const preference = 'browse-options:' + profile;
  const [always, setAlways] = useState(() => {
    try { return localStorage.getItem(preference) === 'true'; } catch { return false; }
  });
  const requested = useRef(initialAction);
  const [pickerOpen, setPickerOpen] = useState(admin && always && !initialAction);
  const qualityKey = 'browse-quality:' + profile;
  const [quality, setQuality] = useState<Quality>(() => {
    try {
      const saved = localStorage.getItem(qualityKey);
      if (saved === '1080p' || saved === '4K') return saved;
    } catch { /* Preferences are optional. */ }
    return 'Auto';
  });
  const chooseQuality = (value: Quality) => {
    clear();
    setQuality(value);
    try { localStorage.setItem(qualityKey, value); } catch { /* Use it for this title. */ }
  };
  const [whole, setWhole] = useState(false);
  const [browsing, setBrowsing] = useState(false);
  const [recovery, setRecovery] = useState<{ id: string | null; retry: () => void } | null>(null);
  const [failedSearch, setFailedSearch] = useState<{ mode: TorrentMode; subject: BrowseScope; quality: Quality; release?: SourceRelease } | null>(null);
  const [progress, setProgress] = useState('');
  const [busy, setBusy] = useState(false);
  const [committing, setCommitting] = useState(false);
  const [fallback, setFallback] = useState<{ mode: TorrentMode; scope: BrowseScope } | null>(null);
  const controller = useRef<AbortController | null>(null);
  const active = useRef(true);
  const pickerId = useId();
  const statusRef = useRef<HTMLDivElement>(null);
  const pickerRef = useRef<HTMLDivElement>(null);
  const pickerButton = useRef<HTMLButtonElement>(null);
  const primary = useRef<HTMLButtonElement>(null);
  const [retry, setRetry] = useState(0);
  const logo = owned?.logo ?? cachedLogo(item.kind + ':' + item.id)?.logo ?? detail?.logo;
  const [logoFailed, setLogoFailed] = useState(false);
  const [logoShown, setLogoShown] = useState(false);
  useEffect(() => {
    let alive = true;
    setDetailError('');
    void getCatalogDetail(item).then((d) => {
      if (!alive) return;
      setDetail(d);
    }).catch((e) => { if (alive) setDetailError(errorMessage(e)); });
    return () => { alive = false; };
  }, [item.id, item.kind, retry]);
  useEffect(() => {
    if (!detail || detail.kind !== 'tv') return;
    let alive = true; setLoadedSeason(null); setSeasonError('');
    void getCatalogSeason(detail, season).then((data) => {
      if (!alive) return;
      setLoadedSeason({ number: season, data });
    }).catch((e) => { if (alive) setSeasonError(errorMessage(e)); });
    return () => { alive = false; };
  }, [detail, season, retry]);
  useEffect(() => { active.current = true; return () => { active.current = false; controller.current?.abort(); cancelSourceBrowser(); }; }, []);
  const scope: BrowseScope = tv ? { kind: 'episode', season, episode } : { kind: 'movie' };
  const today = localDateKey();
  const releaseDate = tv ? entry?.air_date ?? detail?.seasons.find(s => s.number === season)?.airDate ?? detail?.releaseDate ?? item.releaseDate : detail?.releaseDate || item.releaseDate;
  const upcoming = !!releaseDate && releaseDate > today && !local.target && !local.download;
  const ready = !!detail?.imdbId && (!tv || !!entry) && !upcoming;
  const complete = !!seasonData?.complete && !!entries.length && !entries.some(e => e.air_date && e.air_date > today);
  const pack: BrowseScope = { kind: 'season', season, expected: entries.map(e => e.episode_number), complete };
  const comparingPack = whole && complete;
  const compare = comparingPack ? pack : scope;
  const seasonOptions = (detail?.seasons ?? []).map(s => ({ value: s.number, label: s.name || 'Season ' + s.number, hint: s.count + ' episodes' }));
  if (tv && !seasonOptions.some(s => s.value === season)) seasonOptions.unshift({ value: season, label: season === 0 ? 'Specials' : 'Season ' + season, hint: '' });
  const makeTarget = (s: BrowseScope, q: Quality): BrowseTarget => ({
    ...s, imdbId: detail!.imdbId, title: detail!.title, year: detail!.year, quality: q === 'Auto' ? '1080p' : q,
  });
  const search = useReleaseSearch(admin && pickerOpen && ready && !browsing && !suspended ? makeTarget(compare, quality) : null, sourceUrl, quality === 'Auto', busy);
  const clear = () => { setError(''); setFailedSearch(null); setFallback(null); setBrowsing(false); };
  const closeOptions = () => { setPickerOpen(false); setBrowsing(false); focusAndReveal(pickerButton.current); };
  const closeManual = () => { setBrowsing(false); focusAndReveal(pickerButton.current); };
  const openOptions = () => {
    setPickerOpen(true);
    requestAnimationFrame(() => {
      const option = pickerRef.current?.querySelector<HTMLButtonElement>('button[aria-pressed=true]');
      option?.focus({ preventScroll: true });
      reveal(pickerRef.current);
    });
  };
  useEffect(() => {
    if (search.error) reveal(pickerRef.current);
    else if ((busy || error) && !recovery?.id) reveal(statusRef.current);
  }, [busy, error, recovery, search.error]);
  const pendingSetup = useRef<{ mode: TorrentMode; scope: BrowseScope; quality: Quality } | null>(null);
  const run = async (mode: TorrentMode, subject: BrowseScope, q: Quality, release?: SourceRelease) => {
    requested.current = undefined;
    if (controller.current) return;
    clear();
    search.cancel();
    const file = subject.kind === 'episode' ? library.episode(subject.season, subject.episode) : library.movie;
    const target = subject.kind !== 'season' && mode === 'stream' && !release ? file.target : null;
    const state = useLibraryStore.getState();
    const cache = mode === 'download' && !release && subject.kind !== 'season' && file.cached && file.target
      ? torrentForFile(file.target.filePath, state.torrents) : null;
    if (!cache && !target && !sourceUrl) {
      if (!admin) { setError('Ask an admin to set up downloads on this device.'); return; }
      pendingSetup.current = { mode, scope: subject, quality: q };
      onSource();
      return;
    }
    if (!cache && !target && !detail?.imdbId) return;
    const abort = new AbortController();
    controller.current = abort;
    let restart = false;
    const retryLookup = () => {
      if (abort.signal.aborted || controller.current !== abort) return;
      restart = true;
      abort.abort();
    };
    setBusy(true);
    setProgress(target ? 'Opening your library copy…' : 'Finding a copy…');
    try {
      if (cache) {
        const folder = pickDestinationFolder(item.kind);
        if (!folder) throw new Error('Add a library folder in Settings before saving a stream.');
        const pending = state.confirm({ title: 'Keep this stream in your library?', message: !admin ? item.title + ' · ' + formatBytes(cache.totalBytes) : cache.name + '\n' + formatBytes(cache.totalBytes) + ' · Save all selected files to ' + folder, confirmLabel: 'Keep in Library' });
        const request = useLibraryStore.getState().confirmRequest;
        const dismiss = () => {
          const store = useLibraryStore.getState();
          if (store.confirmRequest === request) store.resolveConfirm(false);
        };
        abort.signal.addEventListener('abort', dismiss, { once: true });
        const ok = await pending;
        abort.signal.removeEventListener('abort', dismiss);
        const current = useLibraryStore.getState();
        if (ok && !abort.signal.aborted && current.activeProfile?.id === profile && !current.profileGate) {
          setCommitting(true);
          setProgress('Saving to Library…');
          await keepStreamPermanently(cache.infoHash, folder);
        }
      } else if (target) {
        await play(target, () => {
          if (abort.signal.aborted || useLibraryStore.getState().activeProfile?.id !== profile) throw new DOMException('Canceled', 'AbortError');
        });
      } else {
        await quickTorrent({ item: detail!, sourceUrl, mode, target: makeTarget(subject, q), autoQuality: q === 'Auto', release,
          signal: abort.signal,
          onSlow: () => {
            if (active.current && !abort.signal.aborted) setRecovery({ id: null, retry: retryLookup });
          },
          verification: id => {
            if (active.current && !abort.signal.aborted) setRecovery(id ? { id, retry: retryLookup } : null);
          },
          progress: message => {
            if (!active.current || abort.signal.aborted) return;
            if (message === 'Preparing playback…' || message === 'Starting download…') setCommitting(true);
            setProgress(/^(Checking release|Verifying )/.test(message) ? 'Checking the files…' : message);
          },
        });
      }
    } catch (e) {
      if (active.current && !abort.signal.aborted && !(e instanceof DOMException && e.name === 'AbortError')) {
        setError(errorMessage(e));
        if (e instanceof Error && e.name === 'SourceSearchError') setFailedSearch({ mode, subject, quality: q, release });
        if (q === '4K' && e instanceof Error && e.name === 'NoReleaseMatch') setFallback({ mode, scope: subject });
      }
    } finally {
      controller.current = null;
      if (active.current) {
        setBusy(false); setProgress(''); setCommitting(false); setRecovery(null);
        // Wait for the old session to release the native browser before starting
        // a fresh check with the same intent, including an explicitly chosen copy.
        const state = useLibraryStore.getState();
        if (restart && state.activeProfile?.id === profile && !state.profileGate) void run(mode, subject, q, release);
      }
    }
  };
  useEffect(() => {
    if (suspended || !pendingSetup.current) return;
    const pending = pendingSetup.current;
    pendingSetup.current = null;
    if (sourceUrl) void run(pending.mode, pending.scope, pending.quality);
  }, [suspended, sourceUrl]);
  const [episodeOpen, setEpisodeOpen] = useState(false);
  const episodeOrigin = useRef<HTMLButtonElement | null>(null);
  const episodeScroll = useRef(0);
  const backToSeries = () => {
    setEpisodeOpen(false);
    requestAnimationFrame(() => {
      const scroller = episodeOrigin.current?.closest<HTMLElement>('[data-catalog-scroll]');
      if (scroller) scroller.scrollTop = episodeScroll.current;
      episodeOrigin.current?.focus({ preventScroll: true });
    });
  };
  const selectEpisode = (n: number, origin: HTMLButtonElement) => {
    episodeScroll.current = origin.closest<HTMLElement>('[data-catalog-scroll]')?.scrollTop ?? 0;
    episodeOrigin.current = origin;
    setEpisodeOpen(true);
    clear();
    setWhole(false);
    setPickedSeason(season);
    setPickedEpisode(n);
    requestAnimationFrame(() => {
      if (pickerOpen) reveal(pickerRef.current);
      else {
        const target = primary.current && !primary.current.disabled ? primary.current : pickerButton.current;
        target?.focus({ preventScroll: true });
        reveal(origin.closest('[role="dialog"]'), 'start');
      }
    });
  };
  const transfers = () => { onClose(); useLibraryStore.getState().setDownloadsOpen(true); };
  const resume = !!local.target && local.target.startTime > 0;
  const inLibrary = !!local.target && !local.cached && !local.download;
  // Consume an explicit hover action once, after resolving the same selection as the dialog.
  useEffect(() => {
    const mode = requested.current;
    if (!mode) return;
    if (pickedSeason != null || pickedEpisode != null || suspended || pickerOpen || busy || detailError || seasonError) {
      requested.current = undefined;
      return;
    }
    if (library.checking || !ready) return;
    requested.current = undefined;
    if (local.download || (mode === 'download' && (!allowed || inLibrary))) return;
    void run(mode, scope, quality);
  });
  const missing = entries.filter(e => {
    const copy = library.episode(season, e.episode_number);
    return !copy.target || copy.cached;
  });
  const downloading = entries.some(e => library.episode(season, e.episode_number).download?.mode === 'download');
  const people = detail?.cast?.filter((person) => !person.job) ?? [];
  const crew = detail?.cast?.filter((person) => person.job) ?? [];
  const tmdbRating = detail?.voteAverage ?? item.voteAverage;
  let language = detail?.language ?? '';
  try { if (language) language = new Intl.DisplayNames(['en'], { type: 'language' }).of(language) || language; } catch { /* Keep the supplied language if it is not a standard code. */ }
  const date = (raw: string | null | undefined) => {
    const value = new Date(`${raw?.slice(0, 10)}T12:00:00Z`);
    return Number.isFinite(value.getTime()) ? value.toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' }) : '';
  };
  const selected = episodeOpen ? entry : null;
  const cover = resize(selected?.still_path, 'original') || detail?.backdrop || item.backdrop || item.poster;
  return <CatalogDialog title={item.title} onClose={onClose} onEscape={browsing ? closeManual : selected && !busy ? backToSeries : undefined} active={!suspended}>
    <div data-context-card="" onContextMenu={event => contextActions(event, selected ? item.title + ' · ' + selection : item.title, [
      !upcoming && (!local.download || local.target) && { label: resume ? 'Resume' : 'Play', icon: Play,
        disabled: busy || library.checking || (!local.target && !ready), onSelect: () => run('stream', scope, quality) },
      !selected && { label: 'Watch trailer', icon: Clapperboard, disabled: busy, onSelect: () => setTrailer(true) },
      local.download ? { label: 'View progress', icon: Download, onSelect: transfers }
        : allowed && !upcoming && !inLibrary && { label: local.cached ? 'Keep in Library' : 'Download', icon: Download,
          disabled: (!ready && !local.cached) || busy || library.checking, onSelect: () => run('download', scope, quality) },
      save && !save.pending && listAction(saved, () => save.onToggle(detail ?? item, saveSelection)),
      copyText(selected ? item.title + ' · ' + selection + ' · ' + selected.title : item.title),
    ])} className="relative grid items-end rounded-t-xl bg-nf-surface before:col-start-1 before:row-start-1 before:aspect-video before:min-h-[280px] before:w-full">
      <div className="absolute inset-0 overflow-hidden rounded-t-xl">
        <Artwork key={cover} src={cover} alt="" eager className="absolute inset-0 h-full w-full" />
        <BackdropFade />
      </div>
      {selected && <button type="button" className="nf-btn-ghost absolute left-5 top-4 z-10 bg-black/60 text-sm" disabled={busy} onClick={backToSeries}>
        <ArrowLeft className="h-4 w-4" /> All episodes
      </button>}
      <div className="relative col-start-1 row-start-1 flex min-w-0 flex-col gap-5 px-6 pb-[4.5%] pt-16 md:px-12">
        {/* The title's logo, faded in once it has loaded. Until the details say whether there is
            one, the space stays empty rather than flashing the plain title first. */}
        {selected ? <h1 className="text-shadow line-clamp-2 max-w-[80%] text-3xl font-bold">{selected.title}</h1>
          : !logo && !detail && !detailError ? <><h1 className="sr-only">{item.title}</h1><div aria-hidden className="h-[72px] md:h-[110px]" /></>
          : logo && !logoFailed ? <><h1 className="sr-only">{item.title}</h1><div className="flex h-[72px] items-end md:h-[110px]"><img key={logo} src={logo} alt="" onLoad={() => setLogoShown(true)} onError={() => setLogoFailed(true)} draggable={false} className={`max-h-full max-w-[45%] self-start object-contain object-left drop-shadow-[0_2px_10px_rgba(0,0,0,0.6)] transition-opacity duration-300 ${logoShown ? 'opacity-100' : 'opacity-0'}`} /></div></>
          : <h1 className="text-shadow max-w-[85%] break-words text-3xl font-black uppercase leading-none tracking-tight md:max-w-[70%] md:text-5xl">{detail?.title || item.title}</h1>}
        <div>
          {tv && <p className="mb-3 flex items-center gap-3 text-sm font-semibold">
            <span className="shrink-0 text-white/75">{selection}</span>
            <span className="truncate">{selected ? item.title : entry?.title}</span>
          </p>}
          <div className="flex flex-wrap items-center gap-2.5">
            {!upcoming && (!local.download || local.target) && <button ref={primary} type="button" data-nav-autofocus=""
              aria-label={(resume ? 'Resume' : 'Play') + (tv ? ' E' + episode : '')}
              disabled={busy || library.checking || (!local.target && !ready)} className="nf-btn-play px-5 disabled:opacity-50"
              onClick={() => void run('stream', scope, quality)}>
              <Play className="h-5 w-5 fill-current" strokeWidth={0} />{resume ? 'Resume' : 'Play'}{tv && <span className="text-black/60">E{episode}</span>}
            </button>}
            {local.download ? <button type="button" className="nf-btn-info px-4" onClick={transfers}>
              <Download className="h-4 w-4" />{local.download.paused ? 'Paused' : 'View progress'} · {Math.floor(100 * local.download.progress)}%
            </button> : allowed && !upcoming && !inLibrary && <button type="button" className="nf-btn-info px-4 disabled:opacity-50" disabled={(!ready && !local.cached) || busy || library.checking}
              onClick={() => void run('download', scope, quality)}><Download className="h-4 w-4" />{local.cached ? 'Keep in Library' : 'Download'}</button>}
            {!pickerOpen && !upcoming && !local.download && !inLibrary &&
              <QualitySwitch quality={quality} busy={busy} onQuality={chooseQuality} />}
            {!selected && <button type="button" className="nf-circle-btn h-11 w-11" title="Watch trailer" aria-label="Watch trailer"
              onPointerEnter={() => setTrailerIntent(true)} onPointerLeave={() => setTrailerIntent(false)}
              onFocus={() => setTrailerIntent(true)} onBlur={() => setTrailerIntent(false)}
              disabled={busy} onClick={event => { event.currentTarget.focus({ preventScroll: true }); setTrailer(true); }}><Clapperboard className="h-5 w-5" /></button>}
            <FollowButton owned={!!owned} client={localFollowing} item={detail ?? item} />
            {save && <button type="button" className="nf-circle-btn h-11 w-11 disabled:opacity-50" title={saved ? 'Remove from My List' : 'Add to My List'}
              aria-label={saveSelection ? 'Save ' + selection + ' to My List' : 'Save to My List'} aria-pressed={saved} disabled={save.pending}
              onClick={() => save.onToggle(detail ?? item, saveSelection)}>
              {saved ? <Check className="h-5 w-5" /> : <Plus className="h-5 w-5" />}
            </button>}
            <TasteButtons item={detail ?? item} compact />
            {admin && <button ref={pickerButton} type="button" className="nf-circle-btn h-11 w-11 disabled:opacity-50" aria-label="Options" title="Options" aria-expanded={pickerOpen}
              aria-controls={pickerOpen ? pickerId : undefined} disabled={busy} onClick={pickerOpen ? closeOptions : openOptions}>
              <SlidersHorizontal className="h-5 w-5" />
            </button>}
          </div>
          <div className="mt-2 flex min-h-5 flex-wrap items-center gap-x-3 gap-y-1 text-xs text-white/70 empty:hidden">
            {upcoming ? <span>Coming {date(releaseDate)}</span> : local.download ? <span>{local.download.canPlay ? 'Ready to play' : 'Available when the download finishes'}</span>
              : library.checking ? 'Checking your library…' : inLibrary ? <span>In your library{resume && local.progress > 0 ? ' · ' + Math.floor(100 * local.progress) + '% watched' : ''}</span>
              : local.cached ? 'Temporary copy on this device' : null}
            {owned && <button className="text-white/85 underline-offset-4 hover:underline" onClick={() => { onClose(); useLibraryStore.getState().openDetail(owned.key); }}>Open {tv ? 'series' : 'movie'} in Library</button>}
          </div>
        </div>
      </div>
    </div>
    <div className="px-6 pb-9 pt-2 md:px-12">
      <div ref={pickerRef} className="scroll-mt-16">
        {admin && pickerOpen && <ReleasePicker id={pickerId} selection={comparingPack ? 'Season ' + season : selection}
          quality={quality} busy={busy} releases={search.releases} searching={search.searching} slow={search.slow} error={search.error}
          always={always} whole={comparingPack} allowSeason={complete && ready}
          message={recovery?.id || search.verification ? 'Waiting for verification below.' : busy && !search.releases?.length ? 'Checking your selection…' : browsing ? 'Manual browsing is open below.' : upcoming ? 'Not released yet.' : !sourceUrl ? 'Connect a source to compare copies.' : !ready ? detail && (!detail.imdbId || seasonData) ? 'Automatic matching is unavailable for this selection.' : 'Waiting for title and episode details.' : undefined}
          onClose={closeOptions} onQuality={chooseQuality} onWhole={value => { clear(); setWhole(value); }}
          onAlways={value => {
            setAlways(value);
            try { localStorage.setItem(preference, String(value)); } catch { useLibraryStore.getState().toast('Could not save this preference.', 'error'); }
          }}
          onRefresh={() => { clear(); search.refresh(); }} onCancel={search.cancel}
          onManual={sourceUrl && detail?.imdbId && !browsing && !upcoming ? () => { search.cancel(); setBrowsing(true); } : undefined}
          onConnect={!sourceUrl && !upcoming ? onSource : undefined}
          onSelect={(mode, release) => void run(mode, compare, advertisedQuality(release.title) === '4K' ? '4K' : '1080p', release)} />}
        {admin && pickerOpen && browsing && !suspended && detail && <SourceBrowser item={detail} sourceUrl={sourceUrl} onBack={closeManual} onSelected={onClose} />}
      </div>
      <div ref={statusRef} className="scroll-mt-16">
        {busy && !recovery?.id && <div role="status" className="mb-5 flex flex-wrap items-center justify-between gap-4 rounded-lg border border-white/15 bg-white/5 p-4">
          <p className="flex min-w-0 items-center gap-2 break-words text-sm"><Spinner className="h-4 w-4" tone="inherit" />{recovery ? 'Still waiting for the source…' : progress}</p>
          {recovery && <button type="button" className="nf-btn-info text-sm" onClick={recovery.retry}>Retry search</button>}
          {!committing && <button className="nf-btn-ghost shrink-0 text-sm" onClick={() => controller.current?.abort()}>Cancel search</button>}
        </div>}
        {recovery?.id ? <SourceVerification requestId={recovery.id} onRetry={recovery.retry}
          onCancel={() => { controller.current?.abort(); requestAnimationFrame(() => focusAndReveal(primary.current ?? pickerButton.current)); }} /> :
          search.verification && <SourceVerification requestId={search.verification} onRetry={search.refresh}
            onCancel={() => { search.cancel(); focusAndReveal(pickerRef.current?.querySelector('[aria-pressed=true]') ?? null); }} />}
        {error && <div role="alert" className="mb-5 space-y-2 text-sm leading-relaxed">
          <p className="text-red-300">{error}</p>
          {failedSearch && <button className="nf-btn-info" onClick={() => void run(failedSearch.mode, failedSearch.subject, failedSearch.quality, failedSearch.release)}>Retry search</button>}
          {fallback && <button className="nf-btn-ghost" onClick={() => { setQuality('1080p'); void run(fallback.mode, fallback.scope, '1080p'); }}>Try 1080p</button>}
          {admin && error.includes('library folder') && <button className="nf-btn-ghost" onClick={() => { onClose(); useLibraryStore.getState().setSettingsOpen(true, 'library'); }}>Library settings</button>}
          {admin && !pickerOpen && <button className="nf-btn-ghost ml-2" onClick={openOptions}>Show options</button>}
        </div>}
      </div>
      <div className="grid gap-6 md:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)] md:gap-8">
        <div className="min-w-0 space-y-4">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 min-h-6">
            {selected && <span className="text-xs font-semibold uppercase tracking-wide text-nf-muted">Series</span>}
            <ImdbRating rating={imdbRating} votes={imdbVotes} imdbId={detail?.imdbId} showVotes size="md" />
            {imdbRating == null && tmdbRating > 0 && <RatingLink site="TMDB" title={`TMDB: ${tmdbRating.toFixed(1)}/10`}
              href={ratingUrl('tmdb', { ...item, tmdbId: item.id })} className="inline-flex items-center gap-1.5"><Star className="h-3.5 w-3.5 fill-current text-amber-300" />{tmdbRating.toFixed(1)}<span className="text-xs text-nf-muted">TMDB</span></RatingLink>}
            <CriticScores item={{ ...item, tmdbId: item.id }} ids={publicScores} rt={rtScore ?? publicScores?.rt ?? null} metacritic={metacritic ?? publicScores?.metacritic ?? null} letterboxd={publicScores?.letterboxd} size="md" />
          </div>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-sm font-medium text-nf-secondary">
            {selected ? <span>{[selection, date(selected.air_date), selected.runtime ? formatRuntime(selected.runtime) : null].filter(Boolean).join(' · ')}</span>
              : <span>{date(detail?.releaseDate || item.releaseDate) || detail?.year || item.year}</span>}
            <MaturityRating rating={detail?.certification ?? null} size="md" />
            {!selected && !!detail?.runtime && <span>{formatRuntime(detail.runtime)}{item.kind === 'tv' ? ' / episode' : ''}</span>}
            {!selected && !!detail?.seasons.length && <span>{detail.seasons.length} Season{detail.seasons.length === 1 ? '' : 's'}</span>}
            {!selected && !!detail?.totalEpisodes && <span>{detail.totalEpisodes} episode{detail.totalEpisodes === 1 ? '' : 's'}</span>}
          </div>
          {!selected && detail?.tagline && <p className="text-sm italic text-nf-secondary">{detail.tagline}</p>}
          <TitleSummary text={(selected ? selected.overview : detail?.overview || item.overview) || 'No synopsis available.'} />
          {reason && !selected && <p className="text-xs text-nf-muted">{reason}</p>}
        </div>
        <TitleFacts rows={[
          ['Genres', detail?.genres.join(', ')],
          ['Cast', people.length > 0 && people.slice(0, 3).map((person, i) => <span key={person.id ?? person.name}>
            {i > 0 && ', '}<button type="button" data-nav-skip="" onClick={() => openCast(person)} className="text-left hover:underline">{person.name}</button>
          </span>)],
          ...Array.from(new Set(crew.map(person => person.job!)), (job): [string, string] =>
            [job, crew.filter(person => person.job === job).map(person => person.name).join(', ')]),
          ['Network', detail?.networks?.join(', ')],
          ['Language', language],
          ['Status', detail?.status !== 'Released' && detail?.status],
        ]} />
      </div>
      {!detail && !detailError && <p role="status" className="my-6 flex items-center gap-2 text-sm text-white/55"><Spinner className="h-4 w-4" tone="inherit" />Loading title details…</p>}
      {detailError && <div role="alert" className="my-6 text-sm text-red-300">{detailError}<button className="nf-btn-ghost ml-3" onClick={() => setRetry((v) => v + 1)}>Retry</button></div>}
      {detail && !detail.imdbId && <p className="my-5 text-sm text-white/55">This title does not have an IMDb ID yet, so source matching is unavailable.</p>}
      {detail?.kind === 'tv' && <section className="mt-8 border-t border-white/10 pt-6">
        <div className="flex flex-wrap items-center gap-3">
          <h2 className="mr-auto text-xl font-semibold">Episodes</h2>
          <fieldset disabled={busy}>
            <Dropdown value={season} options={seasonOptions} onChange={value => {
              if (value !== season) { clear(); setWhole(false); setSeasonError(''); setEpisodeOpen(false); setPickedSeason(value); setPickedEpisode(null); }
            }} ariaLabel="Choose season" />
          </fieldset>
          {allowed && seasonData && <button type="button" className="nf-btn-ghost text-sm disabled:opacity-50"
            disabled={!complete || !detail.imdbId || busy || library.checking || downloading || !missing.length}
            onClick={() => void run('download', pack, quality)}><Download className="h-4 w-4" />
            {!missing.length && entries.length ? 'Season downloaded' : 'Download season'}</button>}
        </div>
        {!seasonData && !seasonError && <p role="status" className="mt-4 text-sm text-white/50">Loading episodes…</p>}
        {seasonError && <p role="alert" className="mt-4 text-sm text-red-300">{seasonError}<button className="ml-3 underline" onClick={() => setRetry(v => v + 1)}>Retry</button></p>}
        {seasonData && !entry && <p className="mt-4 text-sm text-nf-secondary">Details for {selection} are unavailable. You can save this selection or choose another episode.</p>}
        {seasonData && !complete && <p className="mt-4 text-sm text-nf-secondary">We couldn’t verify a complete season pack. Choose an episode{admin ? ' or browse manually in Options' : ''}.</p>}
        {downloading && <p className="mt-3 text-sm text-nf-secondary">A download is already in progress for this season.</p>}
        {complete && !downloading && !!missing.length && missing.length < entries.length && <p className="mt-3 text-sm text-nf-secondary">Season downloads skip episodes already in your library.</p>}
        <ul aria-label={'Season ' + season + ' episodes'} className="mt-4 divide-y divide-white/10">
          {entries.map(e => {
            const n = e.episode_number;
            const copy = library.episode(season, n);
            const future = !!e.air_date && e.air_date > today && !copy.target;
            const startEpisode = (mode: TorrentMode) => {
              setEpisodeOpen(false);
              setPickedSeason(season);
              setPickedEpisode(n);
              setWhole(false);
              void run(mode, { kind: 'episode', season, episode: n }, quality);
            };
            const status = copy.download ? (copy.download.paused ? 'Paused' : 'Downloading') + ' · ' + Math.floor(100 * copy.download.progress) + '%'
              : copy.watched ? 'Watched' : copy.target ? copy.cached ? 'Cached' : 'In library' : '';
            const facts = [date(e.air_date), e.runtime ? e.runtime + ' min' : '', status].filter(Boolean).join(' · ');
            return <li key={n} data-context-card="" onContextMenu={event => contextActions(event, 'S' + season + ' E' + n + ' · ' + e.title, [
              !future && (!copy.download || copy.target) && { label: copy.progress ? 'Resume episode' : 'Play episode', icon: Play,
                disabled: busy || library.checking || (!copy.target && !detail.imdbId), onSelect: () => startEpisode('stream') },
              !future && (copy.download ? { label: 'View progress', icon: Download, onSelect: transfers }
                : allowed && (!copy.target || copy.cached) && { label: copy.cached ? 'Keep in Library' : 'Download episode', icon: Download,
                  disabled: busy || !detail.imdbId || library.checking, onSelect: () => startEpisode('download') }),
              copyText(e.title, 'Copy episode title'),
            ])} className={`flex items-center gap-3 rounded-md py-4 pl-3 pr-2 ${episode === n ? 'bg-white/[0.065] shadow-[inset_3px_0_0_#e50914]' : 'hover:bg-white/[0.035]'}`}>
              <button type="button" disabled={busy} aria-label={'Select episode ' + n} aria-pressed={episode === n}
                onClick={event => selectEpisode(n, event.currentTarget)} className="flex min-w-0 flex-1 items-center gap-4 rounded-lg p-2 text-left">
                <span className="relative hidden aspect-video w-36 shrink-0 overflow-hidden rounded-md sm:block">
                  <Artwork src={e.still_path || detail.backdrop} alt="" className="h-full w-full" />
                  {!!(copy.progress || copy.download) && <ProgressBar value={copy.download?.progress ?? copy.progress} tone={copy.download ? 'download' : 'red'} className="absolute inset-x-0 bottom-0" size="regular" />}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block font-semibold">{n}. {e.title}</span>
                  <span className="mt-1 block text-xs text-nf-secondary">{facts}</span>
                  {e.overview && <span className="mt-2 line-clamp-2 text-sm leading-relaxed text-white/65">{e.overview}</span>}
                </span>
              </button>
              {!future && (!copy.download || copy.target) && <button type="button" disabled={busy || library.checking || (!copy.target && !detail.imdbId)}
                title={copy.progress ? 'Resume' : 'Play'} aria-label={(copy.progress ? 'Resume' : 'Play') + ' episode ' + n}
                className="nf-circle-btn h-10 w-10 disabled:opacity-40"
                onClick={() => startEpisode('stream')}>
                <Play className="h-4 w-4 fill-current" />
              </button>}
              {!future && (copy.download ? <button type="button" className="nf-btn-ghost text-xs" onClick={transfers}>View progress</button>
                : allowed && (!copy.target || copy.cached) && <button type="button" disabled={busy || !detail.imdbId || library.checking} title={'Download episode ' + n}
                  aria-label={'Download episode ' + n} className="nf-circle-btn h-10 w-10 disabled:opacity-40"
                  onClick={() => startEpisode('download')}><Download className="h-5 w-5" /></button>)}
            </li>;
          })}
        </ul>
      </section>}
      <CastCards people={people} onOpen={openCast} />
    </div>
    {trailer && <TrailerPlayer item={item} onClose={() => setTrailer(false)} />}
  </CatalogDialog>;
}
