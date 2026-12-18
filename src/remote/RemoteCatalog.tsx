import { formatBytes, formatSpeed } from '../lib/format';
import ProgressBar from '../components/common/ProgressBar';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Download, ChevronRight, X, Check, Film, Play, Info } from 'lucide-react';
import type { CatalogDetail, CatalogSeason } from '../types/browse';
import type { CatalogPage, SearchResult } from '../services/tmdb';
import type { RemoteItem } from './types';
import { api, qs } from './api';
import { useBackToClose } from './backStack';
import { errorMessage } from '../lib/errors';

type Card = SearchResult & { logo?: string | null };
type Who = { id: number; key?: string };
type Status = {
  job: { id: string; message: string; confirm: boolean; done: boolean } | null;
  transfers: { title: string; percent: number; status: string; kind: string; tmdbId: number;
    bytes: number; total: number; speed: number; eta?: number }[];
};
type Title = Pick<CatalogSeason, 'episodes'> & { season: number; detail: CatalogDetail; allowed: boolean; enabled: boolean; configured: boolean };
const chip = (active: boolean) => 'shrink-0 rounded-full px-4 py-2 text-sm font-semibold ' + (active ? 'bg-white text-black' : 'bg-white/10 text-white/80');
const access = (who: Who) => ({ profile: who.id, key: who.key });

export default function RemoteCatalog({ who, library, open, play, search = '', onAuthError }: {
  who: Who; library: RemoteItem[]; play: (key: string) => void; open: (key: string) => void; search?: string; onAuthError: (e: unknown) => void;
}) {
  const [kind, setKind] = useState<'movie' | 'tv'>('movie');
  const [list, setList] = useState('trending');
  const [page, setPage] = useState(1);
  const [result, setResult] = useState<CatalogPage>();
  const [selected, select] = useState<SearchResult>();
  useBackToClose(!!selected, () => select(undefined));
  const [error, fail] = useState('');
  const [loading, setLoading] = useState(true);
  const [wide, setWide] = useState(() => window.innerWidth >= 1024);
  useEffect(() => {
    const media = matchMedia('(min-width: 1024px)');
    const change = () => setWide(media.matches);
    media.addEventListener('change', change);
    return () => media.removeEventListener('change', change);
  }, []);
  const byId = useMemo(() => new Map(library.filter(i => i.tmdbId).map(i => [i.kind + ':' + i.tmdbId, i])), [library]);
  const seed = library.find(i => i.kind === kind && i.watched && i.tmdbId);
  const [rails, setRails] = useState<{ title: string; items: Card[] }[]>([]);
  const [retry, refresh] = useState(0);
  const [status, setStatus] = useState<Status>();
  const [refreshStatus, poll] = useState(0);
  const [transfers, showTransfers] = useState(false);
  const query = search.trim();
  const featured = wide && !query && list === 'trending' ? result?.items[0] as Card | undefined : undefined;
  useEffect(() => {
    setRails([]);
    if (!featured) return;
    const controller = new AbortController();
    const sections = [
      ...(seed ? [{ title: 'More like ' + seed.title, similar: seed.tmdbId, list: 'trending' }] : []),
      { title: 'New releases', list: 'new', similar: null },
      { title: 'Top rated', list: 'top', similar: null },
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
  }, [featured, kind, who, seed?.tmdbId, seed?.title]);
  useEffect(() => { setPage(1); setResult(undefined); }, [query, kind, list]);
  useEffect(() => {
    const controller = new AbortController();
    const signal = controller.signal;
    setLoading(true);
    fail('');
    const timer = setTimeout(() => {
      api<CatalogPage>('/catalog' + qs({ ...access(who), kind, page, list, q: query }), { signal, timeout: 15000 })
        .then(data => {
          if (signal.aborted) return;
          setResult(prev => {
            if (!prev || page === 1) return data;
            const ids = new Set(prev.items.map(i => i.id));
            return { ...data, items: [...prev.items, ...data.items.filter(i => !ids.has(i.id))] };
          });
        }).catch(e => { if (!signal.aborted) { fail(errorMessage(e)); onAuthError(e); } })
        .finally(() => { if (!signal.aborted) setLoading(false); });
    }, query ? 330 : 0);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [who, query, page, list, kind, retry, onAuthError]);
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function check() {
      if (document.hidden) return;
      try {
        const next = await api<Status>('/catalog/status' + qs(access(who)), { signal: controller.signal, timeout: 7000 });
        if (controller.signal.aborted) return;
        setStatus(next);
        if ((next.job && !next.job.done) || transfers) timer = setTimeout(check, next.job && !next.job.done ? 1600 : 6000);
      } catch (e) {
        if (!controller.signal.aborted) { onAuthError(e); timer = setTimeout(check, 8000); }
      }
    }
    const visible = () => {
      clearTimeout(timer);
      if (!document.hidden) void check();
    };
    document.addEventListener('visibilitychange', visible);
    void check();
    return () => { document.removeEventListener('visibilitychange', visible); clearTimeout(timer); controller.abort(); };
  }, [who, transfers, refreshStatus, onAuthError]);
  const job = status?.job;
  const serverPanel = useRef<HTMLDivElement>(null);
  const decision = async (accept: boolean) => {
    try {
      await api('/catalog/decision', { body: { ...access(who), request: job?.id, accept } });
      poll(x => x + 1);
    } catch (e) { fail(errorMessage(e)); onAuthError(e); }
  };
  const featuredLocal = featured && byId.get(kind + ':' + featured.id);
  return <section className="space-y-4 px-4 pb-6 lg:px-[4%]">
    <div className="flex items-center gap-2">
      {(['movie', 'tv'] as const).map(k => <button key={k} className={chip(k === kind)} aria-pressed={kind === k}
        onClick={() => setKind(k)}>{k === 'movie' ? 'Movies' : 'TV Shows'}</button>)}
      <button className="ml-auto inline-flex items-center gap-1 rounded-full bg-white/10 px-3 py-2 text-sm" aria-expanded={transfers}
        onClick={() => showTransfers(v => !v)}><Download size={16} />Server</button>
    </div>
    {(job || transfers) && <div ref={serverPanel} className="scroll-mt-36 space-y-3 rounded-xl bg-white/[.07] p-4 text-sm">
      <h2 className="font-semibold">Server downloads</h2>
      {job && <div role="status">{job.message}
        {!job.done && <div className="mt-3 flex gap-2">
          {job.confirm && <button className={chip(true)} onClick={() => void decision(true)}>Download to Library</button>}
          <button className={chip(false)} onClick={() => void decision(false)}>Cancel</button>
        </div>}
      </div>}
      {transfers && !job && !status?.transfers.length && <p>No recent downloads</p>}
      {transfers && status && <TransferList rows={status.transfers} library={byId} open={open} />}
    </div>}
    {!query && <div className="flex gap-5 overflow-x-auto text-sm">
      {Object.entries({ trending: 'Trending', new: 'New releases', top: 'Top rated' }).map(([id, name]) =>
        <button key={id} aria-pressed={list === id} onClick={() => setList(id)}
          className={'shrink-0 border-b-2 pb-2 font-semibold ' + (list === id ? 'border-nf-red' : 'border-transparent text-white/60')}>{name}</button>)}
    </div>}
    {error && <button className="text-sm text-white/75" onClick={() => refresh(n => n + 1)}>{error} · Retry</button>}
    {featured && <>
      <div className="tf-section relative isolate flex min-h-[clamp(320px,33vw,580px)] items-end overflow-hidden rounded-xl bg-black">
        <img alt="" src={featured.backdrop || featured.poster || ''} className="absolute inset-0 -z-20 h-full w-full object-cover object-top" />
        <div className="absolute inset-0 -z-10 bg-gradient-to-r from-black/90 via-black/40 to-transparent" />
        <div className="absolute inset-x-0 bottom-0 -z-10 h-1/2 bg-gradient-to-t from-black/70" />
        <div className="max-w-xl space-y-4 p-[4%]">
          {featured.logo ? <img className="max-h-24 max-w-[80%]" src={featured.logo} alt={featured.title} /> :
            <h1 className="line-clamp-2 text-4xl font-bold tracking-tight">{featured.title}</h1>}
          <p className="text-sm font-semibold">{[featured.year, ...(featured.genres ?? []).slice(0, 2), featured.voteAverage > 0 && '★ ' + featured.voteAverage.toFixed(1)].filter(Boolean).join(' · ')}</p>
          <p className="line-clamp-3 leading-relaxed text-white/85">{featured.overview}</p>
          <div className="flex gap-3">
            {featuredLocal && <button className="nf-btn-play" onClick={() => play(featuredLocal.key)}><Play size={18} fill="currentColor" />Play</button>}
            <button className={featuredLocal ? 'nf-btn-info' : 'nf-btn-play'} onClick={() => select(featured)}><Info size={18} />More info</button>
          </div>
        </div>
      </div>
      {rails.map(row => <CatalogRail key={row.title} title={row.title} items={row.items} select={select} />)}
      <h2 className="pt-3 text-xl font-semibold">Trending this week</h2>
    </>}
    <div className="grid grid-cols-2 gap-x-2.5 gap-y-4 sm:grid-cols-3 lg:grid-cols-5 2xl:grid-cols-6">
      {result?.items.map(i => <Tile key={i.id} item={i} local={byId.has(i.kind + ':' + i.id)} select={select} />)}
      {loading && Array.from({ length: 6 }, (_, i) => <div key={'s'+i} className="aspect-video rounded-md bg-white/10 motion-safe:animate-pulse" />)}
    </div>
    {!loading && !error && !result?.items.length && <p className="text-sm text-white/60">No matching titles.</p>}
    {!loading && !error && result && page < result.pages && <button className={chip(false)} onClick={() => setPage(p => p + 1)}>Show more</button>}
    {selected && <CatalogSheet item={selected} who={who} close={() => select(undefined)} open={open}
      local={byId.get(selected.kind + ':' + selected.id)}
      onRequest={() => { select(undefined); showTransfers(true); poll(n => n + 1); requestAnimationFrame(() => serverPanel.current?.scrollIntoView({ block: 'start' })); }} />}
  </section>;
}

function CatalogSheet({ who, item, local, close, open, onRequest }: {
  who: Who; item: SearchResult; local?: RemoteItem; close: () => void; open: (key: string) => void; onRequest: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [season, setSeason] = useState<number>();
  const [info, setInfo] = useState<Title>();
  const [error, fail] = useState('');
  const [busy, setBusy] = useState(false);
  const preference = 'tf-server-quality:' + who.id;
  const [quality, setQuality] = useState(() => localStorage.getItem(preference) === '4K' ? '4K' : '1080p');

  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    fail('');
    api<Title>('/catalog/title' + qs({ ...access(who), kind: item.kind, id: item.id, season }), { signal: controller.signal })
      .then(data => { if (!controller.signal.aborted) setInfo(data); })
      .catch(e => { if (!controller.signal.aborted) fail(errorMessage(e)); });
    return () => controller.abort();
  }, [item, season, who]);
  async function request(episode?: number) {
    if (busy) return;
    fail('');
    setBusy(true);
    try {
      await api('/catalog/request', { body: { ...access(who), kind: item.kind, id: item.id, quality, season: info?.season, episode } });
      onRequest();
    } catch (e) { fail(errorMessage(e)); setBusy(false); }
  }
  return <dialog ref={dialog} aria-label={item.title} onCancel={close}
    className="m-auto max-h-[90dvh] w-[94vw] max-w-xl overflow-y-auto overscroll-contain rounded-2xl bg-[#191919] text-white backdrop:bg-black/80">
    <div className="relative aspect-video">
      <img alt="" src={item.backdrop || item.poster || ''} className="absolute inset-0 h-full w-full object-cover" />
      <div className="absolute inset-0 bg-gradient-to-t from-[#191919] to-transparent" />
      <button aria-label="Close" className="absolute right-3 top-3 rounded-full bg-black/80 p-2" onClick={close}><X /></button>
      <h2 className="absolute inset-x-5 bottom-2 text-2xl font-bold">{item.title}</h2>
    </div>
    <div className="space-y-4 p-5">
      <p className="text-sm text-white/60">{[item.year, info?.detail.certification, ...(item.genres ?? []).slice(0, 2)].filter(Boolean).join(' · ')}</p>
      {local && <button className={chip(true)} onClick={() => { close(); open(local.key); }}>Open in Library</button>}
      <p className="text-sm leading-relaxed text-white/85">{item.overview}</p>
      {error && <p role="alert">{error}</p>}
      {!info && !error && <div className="h-12 animate-pulse rounded-lg bg-white/5" />}
      {info && !info.allowed && <p className="text-sm text-white/70">Server downloads are off for this profile.</p>}
      {info?.allowed && !info.enabled && <p className="text-sm text-white/70">To download here, turn on Server downloads from browsers in Settings → Devices on the server.</p>}
      {info?.allowed && info.enabled && !info.configured && <p>Set up downloads on the server first.</p>}
      {info?.allowed && info.enabled && info.configured && <>
        <div className="flex items-center gap-2"><span className="mr-auto text-sm font-semibold">Server quality</span>
          {['1080p', '4K'].map(q => <button key={q} aria-pressed={q === quality} className={chip(q === quality)}
            onClick={() => { setQuality(q); localStorage.setItem(preference, q); }}>{q}</button>)}</div>
        {item.kind === 'movie' ? <button disabled={busy} className="nf-btn-play w-full" onClick={() => void request()}>
          <Download size={18} />Find a copy for Library</button> : <>
          <select className="rounded-md bg-neutral-800 p-3" aria-label="Season" value={season ?? info.season}
            onChange={e => setSeason(Number(e.target.value))}>
            {info.detail.seasons.map(s => <option key={s.number} value={s.number}>{s.name || 'Season ' + s.number}</option>)}
          </select>
          {(season == null || info.season === season) && info.episodes.map(e =>
            <button disabled={busy} key={e.episode_number} className="flex w-full items-center gap-3 border-t border-white/10 pt-4 text-left text-sm"
              onClick={() => void request(e.episode_number)}><Download size={17} className="shrink-0" />{e.episode_number}. {e.title}<ChevronRight size={16} className="ml-auto shrink-0" /></button>)}
          {!info.episodes.length && <p>No aired episodes available.</p>}
        </>}
      </>}
    </div>
  </dialog>;
}

function Tile({ item, local, select }: { item: Card; local?: boolean; select: (i: Card) => void }) {
  return <button className="nf-press group min-w-0 text-left" aria-label={item.title} onClick={() => select(item)}>
    <div className="relative aspect-video overflow-hidden rounded-md bg-white/[.06] group-hover:ring-2 group-hover:ring-white/80">
      <img loading="lazy" decoding="async" alt="" className="h-full w-full object-cover motion-safe:transition-transform motion-safe:duration-300 lg:group-hover:scale-105"
        src={(item.backdrop || item.poster || '').replace('/w1280/', '/w500/')} />
      {item.logo && <div className="absolute inset-0 hidden bg-gradient-to-t from-black/60 to-transparent lg:block">
        <img alt="" src={item.logo} loading="lazy" className="absolute bottom-[10%] left-[6%] max-h-[34%] max-w-[60%]" />
      </div>}
      {local && <span title="In Library" className="absolute right-2 top-2 rounded-full bg-black/75 p-1"><Check size={14} /></span>}
    </div>
    <p className="mt-1.5 truncate text-sm font-semibold">{item.title}</p>
    <p className="truncate text-xs text-white/60">{[item.year, item.genres?.[0], item.voteAverage > 0 && '★ ' + item.voteAverage.toFixed(1)].filter(Boolean).join(' · ')}</p>
  </button>;
}

function CatalogRail({ title, items, select }: { title: string; items: Card[]; select: (i: Card) => void }) {
  const rail = useRef<HTMLDivElement>(null);
  const move = (dir: number) => {
    const el = rail.current;
    if (el) el.scrollBy({ left: dir * el.clientWidth * .95, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' });
  };
  return <section className="tf-section pt-3">
    <div className="flex items-center gap-2">
      <h2 className="mr-auto text-xl font-semibold">{title}</h2>
      {[-1, 1].map(dir => <button key={dir} className="rounded-full bg-white/10 p-2 hover:bg-white/25"
        aria-label={(dir < 0 ? 'Previous ' : 'Next ') + title} onClick={() => move(dir)}>
        <ChevronRight size={16} className={dir < 0 ? 'rotate-180' : ''} /></button>)}
    </div>
    <div ref={rail} className="no-scrollbar -mx-1 grid auto-cols-[19%] grid-flow-col gap-3 overflow-x-auto overscroll-x-contain px-1 py-3 2xl:auto-cols-[16%]">
      {!items.length && [0, 1, 2, 3, 4].map(n => <div key={n} aria-hidden className="pb-[42px]"><div className="aspect-video rounded-md bg-white/5 motion-safe:animate-pulse" /></div>)}
      {items.map(i => <Tile key={i.id} item={i} select={select} />)}
    </div>
  </section>;
}

function TransferList({ rows, library, open }: { rows: Status['transfers']; library: Map<string, RemoteItem>; open: (key: string) => void }) {
  return <ul className="divide-y divide-white/10">{rows.map((t, i) => {
    const local = library.get(t.kind + ':' + t.tmdbId);
    const more = t.status === 'Complete' && local;
    return <li key={i} className="flex items-center gap-3 py-3">
      {local?.poster ? <img src={local.poster} alt="" className="h-[72px] w-12 rounded object-cover" /> :
        <div className="grid h-[72px] w-12 place-items-center rounded bg-white/10"><Film size={20} /></div>}
      <div className="min-w-0 flex-1">
        <div className="flex justify-between gap-2"><span className="truncate font-semibold">{t.title || local?.title || 'Video'}</span>
          <span className="text-xs tabular-nums">{t.percent}%</span></div>
        <ProgressBar label={t.title || 'Download'} value={t.percent / 100} height={4} rounded className="my-2" />
        <p className="text-xs text-white/65">{[t.status, t.total > 0 && formatBytes(t.bytes) + ' / ' + formatBytes(t.total),
          t.speed > 0 && formatSpeed(t.speed), t.eta && t.eta > 0 && Math.ceil(t.eta / 60) + ' min left'].filter(Boolean).join(' · ')}</p>
      </div>
      {more && <button aria-label={'Open ' + local.title} className="rounded-full bg-white/10 p-2" onClick={() => open(local.key)}><ChevronRight size={18} /></button>}
    </li>;
  })}</ul>;
}
