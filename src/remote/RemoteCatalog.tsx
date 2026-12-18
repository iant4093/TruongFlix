import { useEffect, useRef, useState } from 'react';
import { Download, ChevronRight, X } from 'lucide-react';
import type { CatalogDetail, CatalogSeason } from '../types/browse';
import type { CatalogPage, SearchResult } from '../services/tmdb';
import type { RemoteItem } from './types';
import { api, qs } from './api';
import { useBackToClose } from './backStack';
import { errorMessage } from '../lib/errors';

type Who = { id: number; key?: string };
type Status = {
  job: { id: string; message: string; confirm: boolean; done: boolean } | null;
  transfers: { title: string; percent: number; status: string }[];
};
type Title = Pick<CatalogSeason, 'episodes'> & { season: number; detail: CatalogDetail; allowed: boolean; enabled: boolean; configured: boolean };
const chip = (active: boolean) => 'shrink-0 rounded-full px-4 py-2 text-sm font-semibold ' + (active ? 'bg-white text-black' : 'bg-white/10 text-white/80');
const access = (who: Who) => ({ profile: who.id, key: who.key });

export default function RemoteCatalog({ who, library, open, search = '', onAuthError }: {
  who: Who; library: RemoteItem[]; open: (key: string) => void; search?: string; onAuthError: (e: unknown) => void;
}) {
  const [kind, setKind] = useState<'movie' | 'tv'>('movie');
  const [list, setList] = useState('trending');
  const [page, setPage] = useState(1);
  const [result, setResult] = useState<CatalogPage>();
  const [selected, select] = useState<SearchResult>();
  useBackToClose(!!selected, () => select(undefined));
  const [error, fail] = useState('');
  const [loading, setLoading] = useState(false);
  const [retry, refresh] = useState(0);
  const [status, setStatus] = useState<Status>();
  const [refreshStatus, poll] = useState(0);
  const [transfers, showTransfers] = useState(false);
  const query = search.trim();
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
      try {
        const next = await api<Status>('/catalog/status' + qs(access(who)), { signal: controller.signal, timeout: 7000 });
        if (controller.signal.aborted) return;
        setStatus(next);
        if (next.job && !next.job.done || transfers) timer = setTimeout(check, next.job && !next.job.done ? 1600 : 6000);
      } catch (e) {
        if (!controller.signal.aborted) { onAuthError(e); timer = setTimeout(check, 8000); }
      }
    }
    void check();
    return () => { clearTimeout(timer); controller.abort(); };
  }, [who, transfers, refreshStatus, onAuthError]);
  const job = status?.job;
  const serverPanel = useRef<HTMLDivElement>(null);
  const decision = async (accept: boolean) => {
    try {
      await api('/catalog/decision', { body: { ...access(who), request: job?.id, accept } });
      poll(x => x + 1);
    } catch (e) { fail(errorMessage(e)); onAuthError(e); }
  };
  return <section className="space-y-4 px-4 pb-6">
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
      {transfers && status?.transfers.map((t, i) => <div key={i} className="flex justify-between gap-3">
        <span className="truncate">{t.title}</span><span className="shrink-0 text-white/70">{t.status} · {t.percent}%</span></div>)}
    </div>}
    {!query && <div className="flex gap-5 overflow-x-auto text-sm">
      {Object.entries({ trending: 'Trending', new: 'New releases', top: 'Top rated' }).map(([id, name]) =>
        <button key={id} aria-pressed={list === id} onClick={() => setList(id)}
          className={'shrink-0 border-b-2 pb-2 font-semibold ' + (list === id ? 'border-nf-red' : 'border-transparent text-white/60')}>{name}</button>)}
    </div>}
    {error && <button className="text-sm text-white/75" onClick={() => refresh(n => n + 1)}>{error} · Retry</button>}
    <div className="grid grid-cols-2 gap-x-2.5 gap-y-4 sm:grid-cols-3 lg:grid-cols-5">
      {result?.items.map(i => <button key={i.id} className="min-w-0 text-left" onClick={() => select(i)}>
        <img loading="lazy" decoding="async" alt="" className="aspect-video w-full rounded-md bg-white/10 object-cover"
          src={(i.backdrop || i.poster || '').replace('/w1280/', '/w500/')} />
        <p className="mt-1.5 truncate text-sm font-semibold">{i.title}</p>
        <span className="text-xs text-white/60">{[i.year, i.genres?.[0]].filter(Boolean).join(' · ')}</span>
      </button>)}
      {loading && Array.from({ length: 6 }, (_, i) => <div key={'s'+i} className="aspect-video rounded-md bg-white/10 motion-safe:animate-pulse" />)}
    </div>
    {!loading && !error && !result?.items.length && <p className="text-sm text-white/60">No matching titles.</p>}
    {!loading && !error && result && page < result.pages && <button className={chip(false)} onClick={() => setPage(p => p + 1)}>Show more</button>}
    {selected && <CatalogSheet item={selected} who={who} close={() => select(undefined)} open={open}
      local={library.find(i => i.kind === selected.kind && i.tmdbId === selected.id)}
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
