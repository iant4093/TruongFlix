import {useLibrary} from '../components/library/Provider';
import {showResume} from '../lib/library';
import MoreHomeRows, { HomeRow } from '../components/browse/MoreHomeRows';
import TitlePager from '../components/browse/TitlePager';
import { CatalogActions, useCardMenu } from './RemoteMenus';
import { contextActions, copyText } from '../lib/contextActions';
import { CheckNotice } from '../components/common/AutoChecks';
import { homeScope, rotateSuggestions } from '../services/discovery/rotation';
import { SuggestionVisibility, useHomeObserver, useSuggestionVisibility } from '../hooks/useSuggestionVisibility';
import RemoteVerification from './RemoteVerification';
import RemoteTrailer from './RemoteTrailer';
import { BrowseTabs } from '../components/browse/BrowseNav';
import ExploreFilters from '../components/browse/ExploreFilters';
import type { CatalogFilters, CatalogList } from '../services/tmdb';
import { TitleFacts, TitleSummary } from '../components/common/TitleSummary';
import RemoteFeatured from './RemoteFeatured';
import { SaveButton, type Saved } from './RemoteSaved';
import { useRemoteFollowing } from './following';
import { FollowButton } from '../components/common/Following';
import { formatBytes, formatSpeed } from '../lib/format';
import ProgressBar from '../components/common/ProgressBar';
import { RemoteRating, Ratings } from './RemoteRatings';
import type { Shelf as RankedShelf } from '../services/discovery/rank';
import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Download, ChevronRight, Check, Film, Play, Loader2, Tv, Server } from 'lucide-react';
import type { CatalogDetail, CatalogSeason } from '../types/browse';
import type { CatalogPage, SearchResult } from '../services/tmdb';
import RemoteCast from './RemoteCast';
import Dialog from '../components/common/Dialog';
import Dropdown from '../components/common/Dropdown';
import { CardInfo, MyListButton, Row, Shelf } from './RemoteBits';
import type { RemoteItem, RemoteRow } from './types';
import { RemoteScores } from './RemoteScores';
import { api, qs } from './api';
import { useBackToClose } from './backStack';
import { errorMessage } from '../lib/errors';

type Card = SearchResult & { logo?: string | null };
type Who = { id: number; key?: string; profile?: { generation?: string } };
type Status = {
  job: {
    id: string; message: string; confirm: boolean; verification?: string; done: boolean; started?: boolean;
    selection: { kind: string; tmdbId: number; title: string; season: number; episode: number; quality: string };
    copy?: { resolution: string; bytes: number; episodes?: number; skipped?: number };
  } | null;
  transfers: { title: string; percent: number; status: string; kind: string; tmdbId: number;
    bytes: number; total: number; speed: number; eta?: number }[];
};
type Title = Pick<CatalogSeason, 'episodes'> & { complete?: boolean; season: number; upcoming?: boolean; detail: CatalogDetail; allowed: boolean; enabled: boolean; configured: boolean };
const chip = (active: boolean) => 'shrink-0 rounded-full px-4 py-2 text-sm font-semibold ' + (active ? 'bg-white text-black' : 'bg-white/10 text-white/80');
const access = (who: Who) => ({ profile: who.id, key: who.key });

export default function RemoteCatalog({ saved, startStream, initial, dismiss, who, library, open, play, search = '', onAuthError, media, resume, onListChange }: {
  saved?: Saved; startStream?: (target: import('./types').RemotePlayable) => void; initial?: Card; dismiss?: () => void;
  media?: 'movie' | 'tv'; resume?: RemoteRow;
  onListChange?: (item: RemoteItem, added: boolean) => void;
  who: Who; library: RemoteItem[]; play: (key: string) => void; open: (key: string) => void; search?: string; onAuthError: (e: unknown) => void;
}) {
  const ratings = useContext(Ratings);
  const [ranked, setRanked] = useState<RankedShelf[]>([]);
  const [continuation, setContinuation] = useState<{ cursor: string; step: number }>();
  const [searchKind, setKind] = useState<'movie' | 'tv'>('movie');
  const kind = media ?? searchKind;
  const [list, setList] = useState('trending');
  const [source, setSource] = useState<CatalogList>('discover');
  const [filters, filter] = useState<CatalogFilters>({});
  const [page, setPage] = useState(1);
  const [result, setResult] = useState<CatalogPage & { page: number; scope: string }>();
  const quick = useRef<{ item: SearchResult; mode: 'stream' | 'download' }>();
  const [selected, select] = useState<SearchResult | undefined>(initial);
  const close = () => { quick.current = undefined; select(undefined); dismiss?.(); };
  useBackToClose(!!selected && !initial, close);
  const [error, fail] = useState('');
  const [loading, setLoading] = useState(true);
  const byId = useMemo(() => new Map(library.filter(i => i.tmdbId).map(i => [i.kind + ':' + i.tmdbId, i])), [library]);
  const seed = library.find(i => i.kind === kind && i.watched && i.tmdbId);
  const second = library.find(i => i.kind === kind && i.myList && i.tmdbId && i.tmdbId !== seed?.tmdbId);
  const [rails, setRails] = useState<{ title: string; items: Card[] }[]>([]);
  const [retry, refresh] = useState(0);
  const [status, setStatus] = useState<Status>();
  const [refreshStatus, poll] = useState(0);
  const [statusError, setStatusError] = useState('');
  const [transfers, showTransfers] = useState(false);
  const query = search.trim();
  const discover = !query && list === 'trending';
  const personal = !query && list === 'ratings';
  const revision = discover ? ratings?.revision : 0;
  const rated = ratings?.rows?.filter(r => r.item.kind === kind);
  const profileFeed = !!saved;
  const scope = homeScope(who.id, kind, who.profile?.generation);
  const filterScope = JSON.stringify([scope, list, source, query, filters]);
  const observe = useHomeObserver(discover && !selected && !initial && ranked.length ? scope : null);
  const first = discover ? result?.items[0] as Card | undefined : undefined;
  const featured = useMemo(() => {
    const art = result?.items.filter(item => item.backdrop).slice(0, 5);
    return art?.length ? art : first ? [first] : [];
  }, [first, result]);
  const prefs=useLibrary()?.prefs.settings;
  const continuing = resume?.items.filter(i => i.kind === kind && (!prefs||showResume(i,prefs))) ?? [];
  useEffect(() => {
    setRails([]);
    if (!first || ranked.length) return;
    const controller = new AbortController();
    const sections = [
      ...(seed ? [{ title: 'More like ' + seed.title, similar: seed.tmdbId, list: 'trending' }] : []),
      { title: 'New releases', list: 'new', similar: null },
      { title: 'Top rated', list: 'top', similar: null },
      ...(second ? [{ title: 'Because you saved ' + second.title, similar: second.tmdbId, list: 'trending' }] : []),
      { title: 'Coming soon', list: 'upcoming', similar: null },
      { title: 'Popular right now', list: 'popular', similar: null },
    ];
    setRails(sections.map(row => ({ title: row.title, items: [] })));
    // Let the main page and hero finish first. A fast section change costs no shelf requests.
    const timer = setTimeout(() => {
      for (const row of sections) {
        void api<CatalogPage>('/catalog' + qs({ ...access(who), kind, list: row.list, similar: row.similar }),
          { signal: controller.signal, timeout: 10000 }).catch(() => null).then(page => {
          if (!controller.signal.aborted) setRails(current => page?.items.length ?
            current.map(r => r.title === row.title ? { ...r, items: page.items } : r)
            : current.filter(r => r.title !== row.title));
        });
      }
    }, 320);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [first, ranked, kind, who, seed?.tmdbId, seed?.title, second?.tmdbId, second?.title]);
  useLayoutEffect(() => { filter({}); setSource('discover'); }, [kind, list]);
  useLayoutEffect(() => { setPage(1); setResult(undefined); setRails([]); setRanked([]); setContinuation(undefined); }, [query, scope, list, filters, source]);
  useEffect(() => {
    if (initial || personal) { setLoading(false); fail(''); return; }
    const controller = new AbortController();
    const signal = controller.signal;
    setLoading(true);
    fail('');
    const timer = setTimeout(() => {
      const load = async (): Promise<CatalogPage> => {
        if (profileFeed && discover && page === 1) {
          const rows = await api<(RankedShelf & { cursor?: string })[]>('/catalog/discover' + qs({ ...access(who), kind }), { signal, timeout: 8500 })
            .catch(() => null);
          if (signal.aborted) throw signal.reason;
          if (Array.isArray(rows) && rows[0]?.items.length) {
            const rotated = rotateSuggestions(scope, rows);
            setRanked(rotated);
            setContinuation(rows[0].cursor ? { cursor: rows[0].cursor, step: 1 } : undefined);
            return { items: rotated[0].items, pages: 1 };
          }
          setRanked([]);
          setContinuation(undefined);
        }
        return api<CatalogPage>('/catalog' + qs({ ...access(who), kind, page, list: list === 'discover' ? source : list, q: query,
          genre: filters.genre, year: filters.year, rating: filters.rating, language: filters.language, limited: filters.limited ? 1 : undefined }), { signal, timeout: 15000 });
      };
      load()
        .then(data => {
          if (signal.aborted) return;
          setResult(prev => {
            const previous = page > 1 && prev?.scope === filterScope ? prev.items : [];
            const ids = new Set(previous.map(i => i.id));
            const additions = data.items.filter(i => !ids.has(i.id) && ids.add(i.id));
            return { ...data, page, scope: filterScope, items: [...previous, ...additions] };
          });
        }).catch(e => { if (!signal.aborted) { fail(errorMessage(e)); onAuthError(e); } })
        .finally(() => { if (!signal.aborted) setLoading(false); });
    }, query && page === 1 ? 330 : 0);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [who, query, page, list, kind, filters, source, retry, onAuthError, discover, personal, profileFeed, revision, scope, filterScope]);
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function check() {
      if (document.hidden) return;
      try {
        const next = await api<Status>('/catalog/status' + qs(access(who)), { signal: controller.signal, timeout: 7000 });
        if (controller.signal.aborted) return;
        setStatus(next);
        setStatusError('');
        const waiting = next.job && !next.job.done;
        const watching = selected && (next.transfers.some(t => t.tmdbId === selected.id && t.kind === selected.kind && t.status === 'Downloading')
          || (next.job?.started && matches(next.job, selected)));
        if (waiting || transfers || watching) timer = setTimeout(check, waiting ? 1600 : 6000);
      } catch (e) {
        if (!controller.signal.aborted) { onAuthError(e); setStatusError('Reconnecting to the server…'); timer = setTimeout(check, 8000); }
      }
    }
    const visible = () => {
      clearTimeout(timer);
      if (!document.hidden) void check();
    };
    document.addEventListener('visibilitychange', visible);
    void check();
    return () => { document.removeEventListener('visibilitychange', visible); clearTimeout(timer); controller.abort(); };
  }, [who, transfers, refreshStatus, onAuthError, selected]);
  const job = status?.job;
  const refreshJobs = (request?: Job) => {
    if (request) setStatus(previous => ({ job: request, transfers: previous?.transfers ?? [] }));
    poll(n => n + 1);
  };
  const decisions = { saved, onListChange, startStream, who, refreshJobs, onAuthError };
  if (initial) return selected ? <CatalogSheet key={selected.kind + ':' + selected.id} select={select} item={selected} close={close}
    open={open} library={byId} status={status} statusError={statusError} {...decisions} /> : null;
  const loadMoreRows = async () => {
    const batch = await api<{ rows: RankedShelf[]; more: boolean }>('/catalog/discover/more' +
      qs({ ...access(who), kind, ...continuation }), { timeout: 20000 }).catch(error => {
        onAuthError(error);
        if (error.status === 410) refresh(n => n + 1);
        throw error;
      });
    const additions = rotateSuggestions(scope, batch.rows);
    setRanked(current => current === ranked ? [...current, ...additions] : current);
    setContinuation(current => current && current === continuation
      ? batch.more ? { cursor: current.cursor, step: current.step + 1 } : undefined : current);
    return !!additions.length;
  };
  const retryPage = error && <button className="text-sm text-white/75" onClick={() => refresh(n => n + 1)}>{error} · Retry</button>;
  const shelves = discover && !!first;
  const billboard = discover && (shelves || loading);
  const lookup = async (item: SearchResult, signal: AbortSignal) => {
    if ((job && !job.done) || status?.transfers.some(row => row.kind === item.kind && row.tmdbId === item.id && row.status === 'Downloading')) return [];
    const info = await api<Title>('/catalog/title' + qs({ ...access(who), kind: item.kind, id: item.id }), { signal });
    if (!info.allowed || !info.enabled || !info.configured || info.upcoming || !firstAvailable(item, info)) return [];
    const begin = (mode: 'stream' | 'download') => {
      quick.current = { item, mode };
      select(item);
    };
    const suffix = item.kind === 'tv' ? ' first episode' : '';
    return [
      ...(startStream ? [{ label: 'Stream' + suffix, icon: Play, onSelect: () => begin('stream') }] : []),
      { label: 'Download' + suffix + ' to Library', icon: Download, onSelect: () => begin('download') },
    ];
  };
  return <section className="pb-6">
    <CatalogActions.Provider value={lookup}>
    <SuggestionVisibility.Provider value={observe}>
    {billboard && (featured.length ? <RemoteFeatured trailers key={kind} who={who} saved={saved}
      slides={featured.map((title, i) => ({
        title, local: byId.get(title.kind + ':' + title.id), reason: ranked[0]?.reasons?.[title.id] || ranked[0]?.title || 'Trending this week · #' + (i + 1),
        resume: continuing.some(row => row.tmdbId === title.id && !!row.progress),
      }))}
      play={play} open={({ title }) => select(title)} blocked={!!selected} onListChange={onListChange} /> :
      !error && <div className="nf-billboard browse-hero tf-remote-hero bg-white/5 motion-safe:animate-pulse" />)}
    <div className={`relative z-10 space-y-4 px-4 pb-5 md:px-[4%] ${billboard ? 'pt-3 lg:-mt-24 lg:pt-0' : 'pt-3'}`}>
    {query.length >= 2 && <People key={query} query={query} who={who} select={select} open={open} />}
    <div data-nav-row="" className="flex flex-wrap items-center justify-between gap-2">
      {!media && <div className="flex items-center gap-1 rounded-full bg-white/[.06] p-1">
        {(['movie', 'tv'] as const).map(k => {
          const Icon = k === 'movie' ? Film : Tv;
          return <button key={k} className={'inline-flex items-center gap-2 transition-colors ' + chip(k === kind)} aria-pressed={kind === k}
            onClick={() => setKind(k)}><Icon size={16} className="hidden sm:block" />{k === 'movie' ? 'Movies' : 'TV Shows'}</button>;
        })}
      </div>}
      {!query && <div className={media ? '' : 'order-last w-full lg:order-none lg:w-auto'}>
        <BrowseTabs ariaLabel="Browse view" value={list} options={[
          { value: 'trending', label: 'Discover' }, { value: 'discover', label: 'Explore' }, { value: 'ratings', label: 'Ratings' },
        ]} onChange={id => { setList(id); window.scrollTo({ top: 0, behavior: 'instant' }); }} />
      </div>}
      <button className="nf-btn-ghost !px-3"
        aria-label="Server downloads" aria-expanded={transfers} onClick={() => showTransfers(v => !v)}>
        <Server size={16} /><span className="hidden sm:inline">Server</span><span className="hidden min-[440px]:inline">Downloads</span>
      </button>
    </div>
    {(transfers || (job && !job.done && !selected)) && <div className="space-y-3 rounded-xl bg-white/[.07] p-4 text-sm">
      <h2 className="font-semibold">Server downloads</h2>
      <CheckNotice />
      {statusError && <p role="status">{statusError}</p>}
      {job && !selected && <JobPanel key={job.id} job={job} {...decisions} />}
      {transfers && status && !job && !status.transfers.length && <p>No recent downloads</p>}
      {transfers && status && <TransferList rows={status.transfers} library={byId} open={open} />}
    </div>}
    {(!!query || list === 'discover') && <ExploreFilters key={kind} kind={kind} searching={!!query}
      filters={filters} setFilters={filter} list={source} setList={setSource} setScore={() => {}} />}
    {page === 1 && retryPage}
    </div>
    {discover && continuing.length > 0 && <Row scope={'discover-' + kind} row={{ title: 'Continue Watching', items: continuing }} open={open} />}
    {shelves && ranked.map((row, index) => <HomeRow key={kind + row.key} defer={index >= 8}>{near =>
      <CatalogRail title={row.title} scope={kind} items={row.items} select={select} library={byId} near={near} />
    }</HomeRow>)}
    {shelves && continuation && <MoreHomeRows key={continuation.cursor + ':' + ranked.length}
      blocked={loading || !!selected || transfers} load={loadMoreRows} />}
    {shelves && !ranked.length && result && <>
      <CatalogRail title="Trending this week" scope={kind} items={result.items} select={select} library={byId}
        more={!loading && !error && page < result.pages ? () => setPage(p => p + 1) : undefined} />
      {rails.map(row => <CatalogRail key={kind + row.title} scope={kind} title={row.title} items={row.items} select={select} library={byId} />)}
    </>}
    <div className="space-y-4 px-4 md:px-[4%]">
    {!shelves && <div className="grid grid-cols-2 gap-x-2.5 gap-y-4 sm:grid-cols-3 lg:grid-cols-4 2xl:grid-cols-5">
      {personal && rated?.map(({ item, value }) => <div key={item.id} className="min-w-0">
        <Tile item={item} local={byId.has(kind + ':' + item.id)} select={select} />
        <div className="mt-1 flex items-center justify-between gap-2 text-sm text-white/75">
          {{ love: 'Loved', like: 'Liked', dislike: 'Disliked', hide: 'Not interested' }[value]}
          <RemoteRating item={item} />
        </div>
      </div>)}
      {result?.items.map(i => <Tile key={i.id} item={i} local={byId.has(i.kind + ':' + i.id)} select={select} />)}
      {loading && Array.from({ length: 6 }, (_, i) => <div key={'s'+i} className="aspect-video rounded-md bg-white/10 motion-safe:animate-pulse" />)}
    </div>}
    {personal && (ratings?.error ? <button className="nf-btn-ghost" onClick={ratings.retry}>Retry loading ratings</button> :
      !rated?.length && <p className="text-white/60">{rated ? 'Discover learns from what you watch. Any ratings you add will appear here.' : 'Loading ratings…'}</p>)}
    {!personal && !loading && !error && !result?.items.length && <p className="text-sm text-white/60">No matching titles.</p>}
    {page > 1 && retryPage}
    {!shelves && !personal && result?.scope === filterScope && <TitlePager key={filterScope} page={result.page}
      count={result.items.length} more={result.page < result.pages} mode={filters.rating ? 'ratings' : 'manual'}
      ready={!selected && !loading && !error && result.page === page} load={() => setPage(page + 1)} />}
    </div>
    </SuggestionVisibility.Provider>
    </CatalogActions.Provider>
    {selected && <CatalogSheet key={selected.kind + ':' + selected.id} select={select} item={selected} close={close} quick={quick} open={open} library={byId}
      status={status} statusError={statusError} {...decisions} />}
  </section>;
}

type Job = NonNullable<Status['job']>;
type Actions = { startStream?: (target: import('./types').RemotePlayable) => void; who: Who; refreshJobs: (request?: Job) => void; onAuthError: (e: unknown) => void };

function matches(job: Job, item: SearchResult) {
  return job.selection?.kind === item.kind && job.selection.tmdbId === item.id;
}

/** The same decision stays available from the server drawer if a user closes the title. */
function JobPanel({ job, who, refreshJobs, onAuthError }: Actions & { job: Job }) {
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState('');
  const decision = async (accept: boolean) => {
    if (busy) return;
    setBusy(true);
    fail('');
    try {
      await api('/catalog/decision', { body: { ...access(who), request: job.id, accept } });
    } catch (e) {
      fail(errorMessage(e));
      onAuthError(e);
      setBusy(false);
    } finally {
      refreshJobs();
    }
  };
  const pick = job.selection;
  return <div className="space-y-3 text-sm">
    {job.verification && <RemoteVerification token={job.verification} who={who}
      close={() => void decision(false)} onAuthError={onAuthError} />}
    {pick && <p className="font-semibold">{pick.title}{pick.episode ? ' · S' + pick.season + ' E' + pick.episode : pick.season ? ' · Season ' + pick.season : ''}</p>}
    {job.confirm && job.copy?.episodes && <p>{job.copy.episodes} {job.copy.episodes === 1 ? 'episode' : 'episodes'} to download
      {!!job.copy.skipped && ' · Skipping ' + job.copy.skipped + ' already in Library'}</p>}
    <div role="status" className="flex items-center gap-2 text-white/80">
      {job.started ? <Check size={18} className="text-green-400" /> : !job.confirm && !job.done && <Loader2 size={16} className="animate-spin" />}
      {job.confirm && job.copy ? [job.copy.resolution, formatBytes(job.copy.bytes)].join(' · ') : job.message}
    </div>
    {!job.done && <div className="flex flex-wrap items-center gap-2">
      {job.confirm && <button className="nf-btn-play min-h-11 min-w-fit flex-1 px-3 text-sm disabled:opacity-60" disabled={busy}
        onClick={() => void decision(true)}><Download size={17} />Download to Library</button>}
      <button className="nf-btn-ghost min-h-11" disabled={busy} onClick={() => void decision(false)}>Cancel</button>
    </div>}
    {error && !job.done && <p role="alert" className="text-red-300">{error}</p>}
  </div>;
}

function firstAvailable(item: SearchResult, info: Title) {
  return item.kind === 'movie' || (info.season === 1 && info.episodes.some(e => e.episode_number === 1));
}

function CatalogSheet({ quick, saved, onListChange, select, item, close, open, library, status, statusError, ...actions }: Actions & {
  quick?: React.MutableRefObject<{ item: SearchResult; mode: 'stream' | 'download' } | undefined>;
  saved?: Saved; onListChange?: (item: RemoteItem, added: boolean) => void;
  select: (item: Card) => void; item: Card; close: () => void; open: (key: string) => void; library: Map<string, RemoteItem>; status?: Status; statusError: string;
}) {
  const { who, refreshJobs, onAuthError } = actions;
  const follow = useRemoteFollowing(who);
  const controls = useRef<HTMLDivElement>(null);
  const [season, setSeason] = useState<number>();
  const [info, setInfo] = useState<Title>();
  const [error, fail] = useState('');
  const [retry, setRetry] = useState(0);
  const [busy, setBusy] = useState(false);
  const preference = 'tf-server-quality:' + who.id;
  const [quality, setQuality] = useState(() => localStorage.getItem(preference) === '4K' ? '4K' : '1080p');
  const local = library.get(item.kind + ':' + item.id);
  const job = status?.job;
  const current = job && matches(job, item) ? job : null;
  const rows = status?.transfers.filter(t => t.tmdbId === item.id && t.kind === item.kind) ?? [];
  const menu = useCardMenu();
  const movieActive = item.kind === 'movie' && (current?.started || rows.some(t => t.status === 'Downloading'));
  const locked = busy || !!(job && !job.done);
  const allowed = info?.allowed && info.enabled && info.configured;

  useEffect(() => {
    const controller = new AbortController();
    fail('');
    api<Title>('/catalog/title' + qs({ ...access(who), kind: item.kind, id: item.id, season }), { signal: controller.signal })
      .then(data => { if (!controller.signal.aborted) setInfo(data); })
      .catch(e => { if (!controller.signal.aborted) { fail(errorMessage(e)); onAuthError(e); } });
    return () => controller.abort();
  }, [item, season, who, retry, onAuthError]);
  const opening = useRef<AbortController>();
  const [streamStatus, setStreamStatus] = useState<{ verification?: string; message?: string }>();
  useEffect(() => () => opening.current?.abort(), [item]);
  useLayoutEffect(() => {
    if (busy || error || job?.confirm) controls.current?.scrollIntoView?.({ block: 'nearest' });
  }, [busy, error, job?.confirm]);

  async function stream(episode?: number) {
    if (locked || !actions.startStream) return;
    const ctrl = new AbortController();
    const request = Date.now() + '-' + Math.random();
    ctrl.signal.addEventListener('abort', () => {
      void api('/catalog/stream/cancel', {body:{...access(who),request},keepalive:true}).catch(() => {});
    }, {once:true});
    opening.current = ctrl;
    const watch = async () => {
      if (opening.current !== ctrl || ctrl.signal.aborted) return;
      try {
        const result = await api<{ verification?: string; message?: string }>('/catalog/stream/status', {
          body: { ...access(who), request }, signal: ctrl.signal, timeout: 7000,
        });
        if (opening.current === ctrl && !ctrl.signal.aborted) setStreamStatus(result);
      } catch (e) { if (!ctrl.signal.aborted) onAuthError(e); }
      if (opening.current === ctrl && !ctrl.signal.aborted) setTimeout(watch, 1300);
    };
    setTimeout(watch, 1200);

    setBusy(true);
    fail('');
    try {
      const target = await api<import('./types').RemotePlayable>('/catalog/stream', {
        body: { ...access(who), request, kind:item.kind, id:item.id, season:info?.season, episode, quality },
        signal:ctrl.signal, timeout:335000,
      });
      if (!ctrl.signal.aborted) { close(); actions.startStream(target); }
    } catch (e) {
      if (!ctrl.signal.aborted) { fail(errorMessage(e)); onAuthError(e); }
    } finally { if (opening.current === ctrl) { opening.current = undefined; setStreamStatus(undefined); setBusy(false); } }
  }
  async function request(episode?: number, fullSeason = false) {
    if (locked) return;
    fail('');
    setBusy(true);

    try {
      const result = await api<{ job: Job }>('/catalog/request', { body: { ...access(who), kind: item.kind, id: item.id, quality, season: info?.season, episode, fullSeason } });
      refreshJobs(result.job);
    } catch (e) {
      fail(errorMessage(e));
      onAuthError(e);
      refreshJobs();
    } finally {
      setBusy(false);
    }
  }
  // Recheck the selected title and permissions before using the same
  // stream/download flows as the visible controls, including their progress UI.
  useEffect(() => {
    if (!quick?.current || quick.current.item !== item || (!info && !error)) return;
    const { mode } = quick.current;
    quick.current = undefined;
    if (!info || !allowed || locked || movieActive || info.upcoming || !firstAvailable(item, info)) return;
    const episode = item.kind === 'tv' ? 1 : undefined;
    if (mode === 'stream') void stream(episode);
    else void request(episode);
  }, [item, info, error]);
  const detail = info?.detail;
  const logo = detail?.logo ?? item.logo;
  const upcoming = info?.upcoming;
  const canRequest = allowed && !locked && !movieActive && !upcoming && item.kind === 'movie';
  return <Dialog label={item.title} onClose={close} priority={50} size="xl" align="top" chrome="floating" className="overflow-hidden">
    <div data-context-card="" onContextMenu={event => menu(event, local ?? item, undefined, [
      local && { label: 'Open in Library', icon: Film, onSelect: () => { close(); open(local.key); } },
      canRequest && !local && !!actions.startStream && { label: 'Stream on this device', icon: Play, onSelect: () => stream() },
      canRequest && { label: 'Download to Library · ' + quality, icon: Download, onSelect: () => request() },
    ])} className="relative aspect-video max-h-[56vh] w-full overflow-hidden">
      <img alt="" src={detail?.backdrop || item.backdrop || item.poster || undefined} className="absolute inset-0 h-full w-full object-cover object-top" />
      <div className="absolute inset-0 bg-gradient-to-t from-[#191919] via-black/20 to-transparent" />
      <h2 className="absolute inset-x-5 bottom-3 text-2xl font-bold md:inset-x-12 md:bottom-6 md:text-4xl">
        {logo ? <img alt={item.title} src={logo} className="max-h-20 sm:max-h-32 max-w-[65%] object-contain" /> : item.title}
      </h2>
    </div>
    <div className="relative space-y-4 px-5 pb-8 pt-2 md:-mt-4 md:px-12">
      <div className="tf-title-actions flex flex-wrap items-center gap-1.5 sm:gap-2">
        {local && <button data-nav-autofocus="" aria-label="Open in Library" className="nf-btn-play" onClick={() => { close(); open(local.key); }}><span className="max-sm:hidden">Open in Library</span><span className="sm:hidden">In Library</span></button>}
        {allowed && !locked && !movieActive && !upcoming && <>
          {item.kind === 'movie' && !local && actions.startStream &&
            <button data-nav-autofocus="" className="nf-btn-play min-h-11 max-sm:flex-1" aria-label="Stream on this device" onClick={() => void stream()}>
              <Play size={19} fill="currentColor" />Play
            </button>}
          {item.kind === 'movie' &&
            <button className="nf-btn-info min-h-11 max-sm:px-4" aria-label="Download movie to Library" onClick={() => void request()}>
              <Download size={18} />Download
            </button>}
          <div role="group" aria-label="Quality" className="flex rounded-full bg-black/40 p-1 max-sm:[&>button]:px-2">
            {['1080p', '4K'].map(q => <button key={q} aria-pressed={q === quality} className={chip(q === quality)}
              onClick={() => { setQuality(q); localStorage.setItem(preference, q); }}>{q}</button>)}
          </div>
        </>}
        <div className="tf-title-tools contents">
        <RemoteTrailer who={who} item={item} />
        {local ? <MyListButton who={who} item={local} onChange={on => onListChange?.(local, on)} /> :
          saved && <SaveButton item={item} saved={saved} />}
        <RemoteRating item={item} />
        <FollowButton owned={!!local} item={detail ?? item} client={follow} />
        </div>
      </div>
      {!info && !error && <div className="h-12 animate-pulse rounded-lg bg-white/5" />}
      {upcoming && <p className="text-sm font-medium">Coming soon · Follow this title for release updates.</p>}
      {info && !info.allowed && <p className="text-sm text-white/70">Server downloads are off for this profile.</p>}
      {info?.allowed && !info.enabled && <p className="text-sm text-white/70">Enable server downloads in Settings → Devices on the server.</p>}
      {info?.allowed && info.enabled && !info.configured && <p>Set up downloads on the server first.</p>}
      <div ref={controls} className="scroll-mt-3 space-y-3 rounded-xl bg-white/[.055] p-4 empty:hidden">
        {error && <p role="alert" className="text-sm text-red-300">{error}
          {(!info || (season && season !== info.season)) && <button className="ml-2 underline" onClick={() => setRetry(x => x + 1)}>Retry</button>}</p>}
        {statusError && <p role="status">{statusError}</p>}
        {busy && opening.current ?
          <div role="status" className="flex items-center justify-between gap-3 text-sm">
            {streamStatus?.verification && <RemoteVerification token={streamStatus.verification} who={who}
              onAuthError={onAuthError} close={() => opening.current?.abort()} />}
            <Loader2 size={18} className="animate-spin" />{streamStatus?.message || 'Preparing stream…'}
            <button className="nf-btn-ghost" onClick={() => opening.current?.abort()}>Cancel</button>
          </div> : busy ? <p role="status" className="flex items-center gap-2 text-sm"><Loader2 size={16} className="animate-spin" />Finding a copy…</p> :
          job && (current || !job.done) && <>
            {!current && <p className="text-sm text-white/60">Finish this previous request first</p>}
            <JobPanel key={job.id} job={job} {...actions} />
          </>}
        {rows.length > 0 && <TransferList rows={rows} library={library} fallback={item} open={key => { close(); open(key); }} />}
      </div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <RemoteScores who={who} title={item.title} kind={item.kind} id={item.id} />
        <p className="text-sm text-white/75">{[item.year, detail?.certification, detail?.runtime && detail.runtime + ' min', detail?.seasons?.length && detail.seasons.length + (detail.seasons.length === 1 ? ' season' : ' seasons')].filter(Boolean).join(' · ')}</p>
      </div>
      <div className="grid gap-4 md:grid-cols-[1.6fr_1fr] md:gap-8">
        <TitleSummary text={detail?.overview || item.overview} />
        <TitleFacts rows={[
          ['Genres', (detail?.genres ?? item.genres)?.join(', ')],
          ['Cast', detail?.cast?.slice(0, 3).map(c => c.name).join(', ')],
          ['Status', detail?.status],
          ['Release', detail?.releaseDate],
        ]} />
      </div>
      {allowed && item.kind === 'tv' && info && !locked && <>
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="mr-auto text-lg font-semibold">Episodes</h3>
          <Dropdown<number> className="max-w-[58%]" align="right" ariaLabel="Season" value={season ?? info.season ?? 1}
            onChange={setSeason} options={info.detail.seasons.map(s => ({value: s.number, label: s.name || 'Season ' + s.number}))} />
          {info.complete && (season == null || info.season === season) &&
            <button className="nf-btn-info min-h-11 text-sm" onClick={() => void request(undefined, true)}>
              <Download size={17} />Download season {info.season}
            </button>}
        </div>
        {season != null && info.season !== season ? !error && <div className="h-12 animate-pulse rounded bg-white/5" /> :
          info.episodes.length ? info.episodes.map(e =>
          <div key={e.episode_number} data-context-card="" onContextMenu={event => contextActions(event, e.episode_number + '. ' + e.title, [
            !!actions.startStream && { label: 'Stream episode', icon: Play, onSelect: () => stream(e.episode_number) },
            { label: 'Download episode · ' + quality, icon: Download, onSelect: () => request(e.episode_number) },
            'divider', copyText(e.title),
          ])} className="flex items-center gap-3 border-t border-white/10 pt-4">
          <div className="flex min-w-0 flex-1 items-center gap-3 p-1 text-sm">
            {e.still_path && <img alt="" loading="lazy" className="aspect-video w-1/4 rounded object-cover" src={e.still_path} />}
            <span className="min-w-0 flex-1"><span className="font-semibold">{e.episode_number}. {e.title}</span>
              {e.runtime && <span className="ml-2 text-xs text-white/60">{e.runtime} min</span>}
              {e.overview && <span className="mt-1 line-clamp-2 text-xs text-white/60">{e.overview}</span>}
            </span>
          </div>
          {actions.startStream && <button className="nf-glass size-10" title="Stream on this device" aria-label={'Stream episode ' + e.episode_number} onClick={() => void stream(e.episode_number)}><Play size={17} className="fill-white" /></button>}
          <button className="nf-glass size-11" title="Download to Library" aria-label={'Download episode ' + e.episode_number + ': ' + e.title}
            onClick={() => void request(e.episode_number)}><Download size={17} /></button>
          </div>) : <p>No aired episodes available.</p>}
      </>}
      {!!detail?.cast?.length && <People who={who} open={key => { close(); open(key); }} select={select}
        cast={detail.cast.flatMap(p => p.id ? [{ id: p.id, name: p.name, profile: p.profile_path, character: p.character }] : [])} />}
    </div>
  </Dialog>;
}

type Person = { id: number; name: string; character?: string; profile?: string | null };

function People({ who, open, select, query, cast }: {
  who: Who; open: (key: string) => void; select: (item: Card) => void; query?: string; cast?: Person[];
}) {
  const [matches, setMatches] = useState<Person[]>([]);
  useEffect(() => {
    if (!query || query.length > 100) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void api<Person[]>('/catalog/people' + qs({ ...access(who), q: query }), { signal: controller.signal })
        .then(rows => {
          if (controller.signal.aborted) return;
          setMatches(rows);
        }).catch(() => {});
    }, 450);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [query, who.id, who.key]);
  return <RemoteCast who={who} open={open} select={select} title={cast ? 'Cast' : 'People'}
    people={(cast ?? matches).slice(0, 12).map(p => ({ ...p, profile_path: p.profile }))} />;
}

function Tile({ item, local, select }: { item: Card; local?: boolean; select: (i: Card) => void }) {
  const menu = useCardMenu();
  const root = useRef<HTMLButtonElement>(null);
  useSuggestionVisibility(root, item.id);
  return <button ref={root} data-context-card="" onContextMenu={e => menu(e, item, () => select(item))} className="nf-press group w-full min-w-0 rounded-md text-left focus-visible:outline-2 focus-visible:outline-offset-2" aria-label={item.title} onClick={() => select(item)}>
    <div data-tv-card="" className="relative aspect-video overflow-hidden rounded-md bg-white/[.06] transition-shadow group-hover:ring-2 group-hover:ring-white/80">
      {(item.backdrop || item.poster) && <img loading="lazy" decoding="async" alt="" className="h-full w-full object-cover motion-safe:transition-transform motion-safe:duration-300 lg:group-hover:scale-105"
        src={(item.backdrop || item.poster || '').replace('/w1280/', '/w780/')} />}
      <div className="absolute inset-0 hidden bg-gradient-to-t from-black/80 via-transparent to-transparent lg:block">
        {item.logo ? <img alt="" src={item.logo} loading="lazy" className="absolute bottom-[10%] left-[6%] max-h-[34%] max-w-[60%]" /> :
          <span className="text-shadow absolute inset-x-[6%] bottom-[10%] line-clamp-2 font-bold leading-tight">{item.title}</span>}
      </div>
      <CardInfo item={item} />
      {local && <span title="In Library" className="absolute right-2 top-2 rounded-full bg-black/75 p-1"><Check size={14} /></span>}
    </div>
    <p className="mt-1.5 truncate text-sm font-semibold lg:hidden">{item.title}</p>
    <p className="truncate text-xs text-white/60 lg:hidden">{[item.year, item.genres?.[0], item.voteAverage > 0 && '★ ' + item.voteAverage.toFixed(1)].filter(Boolean).join(' · ')}</p>
  </button>;
}

function CatalogRail({ title, items, select, scope, library, more, near = true }: {
  near?: boolean;
  more?: () => void;
  title: string; items: Card[]; select: (i: Card) => void; scope: string; library: Map<string, RemoteItem>;
}) {
  const width = 'w-full';
  return <Shelf title={title} scope={'discover-' + scope}>
    {!items.length && [0, 1, 2, 3, 4].map(n => <div key={n} className={width} aria-hidden>
      <div className="aspect-video rounded-md bg-white/5 motion-safe:animate-pulse" /></div>)}
    {items.map(i => <div key={i.id} className={width}>
      {near ? <Tile item={i} local={library.has(i.kind + ':' + i.id)} select={select} /> :
        <div aria-hidden className="pb-[2.625rem] lg:pb-0"><div className="aspect-video rounded-md bg-white/5" /></div>}
    </div>)}
    {more && <button className="nf-btn-info my-auto shrink-0" onClick={more}>More trending titles <ChevronRight size={16} /></button>}
  </Shelf>;
}

function TransferList({ rows, library, open, fallback }: { fallback?: Card; rows: Status['transfers']; library: Map<string, RemoteItem>; open: (key: string) => void }) {
  const menu = useCardMenu();
  return <ul className="divide-y divide-white/10">{rows.map((t, i) => {
    const local = library.get(t.kind + ':' + t.tmdbId);
    const poster = local?.poster || fallback?.poster;
    const more = t.status === 'Complete' && local;
    return <li key={i} data-context-card="" onContextMenu={event => more ? menu(event, local, () => open(local.key))
      : contextActions(event, t.title || fallback?.title || 'Video', [copyText(t.title || fallback?.title || 'Video')])}
      className="flex items-center gap-3 py-3">
      {poster ? <img src={poster} alt="" className="h-[72px] w-12 rounded object-cover" /> :
        <div className="grid h-[72px] w-12 place-items-center rounded bg-white/10"><Film size={20} /></div>}
      <div className="min-w-0 flex-1">
        <div className="flex justify-between gap-2"><span className="truncate font-semibold">{t.title || local?.title || fallback?.title || 'Video'}</span>
          <span className="text-xs tabular-nums">{t.percent}%</span></div>
        <ProgressBar label={t.title || 'Download'} value={t.percent / 100} height={4} rounded className="my-2" />
        <p className="text-xs text-white/65">{[t.status, t.total > 0 && formatBytes(t.bytes) + ' / ' + formatBytes(t.total),
          t.speed > 0 && formatSpeed(t.speed), t.eta && t.eta > 0 && Math.ceil(t.eta / 60) + ' min left'].filter(Boolean).join(' · ')}</p>
      </div>
      {more && <button aria-label={'Open ' + local.title} className="rounded-full bg-white/10 p-2" onClick={() => open(local.key)}><ChevronRight size={18} /></button>}
    </li>;
  })}</ul>;
}
