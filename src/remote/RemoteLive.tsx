import { contextActions, copyText } from '../lib/contextActions';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import BrowserLivePlayer from './BrowserLivePlayer';
import { useBackToClose } from './backStack';
import { Play, Monitor, Star, X } from 'lucide-react';
import { LiveGrid, LiveFilters, ScheduleBar, MatchCard, ChannelTile, sections } from '../components/live/LiveCards';
import EventScoreboard from '../components/live/LiveEventScoreboard';
import Dropdown from '../components/common/Dropdown';
import SegmentedControl from '../components/common/SegmentedControl';
import { lockPageScroll } from '../lib/scrollLock';
import type { RemoteLive, RemoteLiveChannel, RemoteLiveEvent, RemoteProfile } from './types';
import { api, qs } from './api';
import { errorMessage } from '../lib/errors';

type Who = { id: number; key?: string; profile: RemoteProfile };
function TeamLogo({ url, fallback }: { url: string; fallback: React.ReactNode }) {
  const [failed, setFailed] = useState(false);
  return failed ? fallback : <img loading="lazy" src={url} alt="" className="h-full w-full object-contain" onError={() => setFailed(true)} />;
}
const artwork = (url: string, fallback: React.ReactNode) => <TeamLogo key={url} url={url} fallback={fallback} />;

/** Live TV in the browser: scheduled games with the channels that carry them, and all channels. */
export default function RemoteLiveSection({ who, onAuthError, onPlayedOnPc }: { who: Who; onAuthError: (e: unknown) => void; onPlayedOnPc: () => void }) {
  const [results, setResults] = useState<{ path: string; data: RemoteLive }>();
  const [group, setGroup] = useState('');
  const [favorites, setFavorites] = useState(false);
  const [day, changeDay] = useState(() => new Date());
  const date = `${day.getFullYear()}${String(day.getMonth() + 1).padStart(2, '0')}${String(day.getDate()).padStart(2, '0')}`;
  const [game, select] = useState<RemoteLiveEvent>();
  const [error, setError] = useState('');
  const [view, setView] = useState<'games' | 'channels'>('games');
  const [league, setLeague] = useState('all');
  const [query, setQuery] = useState('');
  const [onPc, setOnPc] = useState(false);
  const [watching, tune] = useState<{ channel: RemoteLiveChannel; title?: string }>();
  useBackToClose(!!watching || !!game, () => { tune(undefined); select(undefined); });
  const [notice, setNotice] = useState('');
  const [loading, setLoading] = useState(false);
  const [starting, setStarting] = useState(false);
  const [page, setPage] = useState(0);
  const pageFocus = useRef<number | null>(null);
  const changePage = (next: number) => {
    pageFocus.current = 0;
    setPage(next);
  };
  const request = useRef(0);
  const watchRequest = useRef(0);
  const sports = view === 'games';
  const channelSearch = sports ? '' : query.trim();
  const path = '/live' + qs({ profile: who.id, key: who.key, view, search: channelSearch, offset: page * 100,
    day: sports ? date : undefined, group: sports ? undefined : group, favorites: !sports && favorites ? 1 : undefined });
  const data = results?.path === path ? results.data : undefined;
  const selected = data?.events.find(e => e.id === game?.id) ?? game;
  const load = async () => {
    const seq = ++request.current;
    setLoading(true);
    setError('');
    try {
      const data = await api<RemoteLive>(path);
      if (seq !== request.current) return;
      setResults({ path, data });
    } catch (e) {
      if (seq !== request.current) return;
      onAuthError(e);
      setError(errorMessage(e));
    } finally {
      if (seq === request.current) setLoading(false);
    }
  };
  const anyLive = !!data?.events.some((e) => e.status === 'live');
  useEffect(() => {
    const timer = window.setTimeout(() => void load(), channelSearch ? 220 : sports ? 120 : 0);
    return () => {
      window.clearTimeout(timer);
      ++request.current;
    };
  }, [path]);
  useEffect(() => () => { ++watchRequest.current; }, [who.id]);
  useEffect(() => {
    if (watching) return;
    const timer = window.setInterval(() => { if (!document.hidden) void load(); }, anyLive ? 30_000 : 60_000);
    return () => window.clearInterval(timer);
  }, [anyLive, path, watching]);

  const watch = async (channel: RemoteLiveChannel, event?: RemoteLiveEvent) => {
    if (starting) return;
    select(undefined);
    if (!onPc) { tune({ channel, title: event?.name }); return; }
    const id = ++watchRequest.current;
    setStarting(true);
    setNotice('');
    try {
      await api('/live/pc', { body: { profile: who.id, key: who.key, playlistId: channel.playlistId, id: channel.id, eventId: event?.id, day: date } });
      if (id !== watchRequest.current) return;
      setNotice(`${channel.name} is playing on the PC.`);
      onPlayedOnPc();
    } catch (e) {
      if (id !== watchRequest.current) return;
      onAuthError(e);
      setNotice(errorMessage(e));
    } finally {
      if (id === watchRequest.current) setStarting(false);
    }
  };

  const saveFavorite = async (item: RemoteLiveChannel | RemoteLiveEvent) => {
    const value = !item.favorite;
    const target = 'playlistId' in item ? { playlistId: item.playlistId, id: item.id } : { eventId: item.id, day: date };
    try {
      await api('/live/favorite', { body: { profile: who.id, key: who.key, ...target, value } });
      setResults(current => {
        if (current?.path !== path) return current;
        const { channels, events } = current.data;
        const next = 'playlistId' in item
          ? { channels: channels.map(c => c.id === item.id && c.playlistId === item.playlistId ? { ...c, favorite: value } : c) }
          : { events: events.map(e => e.id === item.id ? { ...e, favorite: value } : e) };
        return { path, data: { ...current.data, ...next } };
      });
    } catch (e) { onAuthError(e); setNotice(errorMessage(e)); }
  };
  const needle = query.trim().toLowerCase();
  const events = (data?.events ?? []).filter(e => (!favorites || e.favorite) &&
    (league === 'all' || e.league === league) &&
    (!needle || `${e.name} ${e.leagueLabel} ${e.broadcasts.join(' ')} ${e.teams.map(t => `${t.name} ${t.abbreviation}`).join(' ')}`.toLowerCase().includes(needle)));
  const channels = data?.channels.filter(c => !favorites || c.favorite) ?? [];
  const leagues = results?.data.leagues ?? [];
  const groups = results?.data.groups ?? [];
  const switchView = (sports: boolean) => {
    setView(sports ? 'games' : 'channels');
    setPage(0);
    setQuery('');
    setNotice('');
  };
  return (
    <div data-live-browser="" className="px-4 pt-4 md:px-[4%]">
      {watching && <BrowserLivePlayer who={who} {...watching} onAuthError={onAuthError} close={() => tune(undefined)} />}
      {selected && <GameDetails event={selected} onPc={onPc} onWatch={c => void watch(c, selected)}
        favorite={() => void saveFavorite(selected)} close={() => select(undefined)}
        channels={() => { select(undefined); switchView(false); setFavorites(false); setGroup(''); }} />}
      <div className="mb-6 flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-3xl font-bold tracking-tight md:text-4xl">Live TV</h1>
        <SegmentedControl ariaLabel="Play on" className="!rounded-full [&_button]:rounded-full [&_span]:rounded-full"
          size="sm" value={onPc} onChange={setOnPc} options={[{ label: 'This device', value: false }, { label: 'On PC', value: true }]} />
      </div>
      <LiveFilters sports={sports} onSports={switchView} query={query} onQuery={v => { setQuery(v); setPage(0); }}
        favorites={favorites} toggle={() => { setFavorites(!favorites); setPage(0); }}
        schedule={sports && <ScheduleBar day={day} change={changeDay} loading={loading} refresh={() => void load()} />}
        filters={sports ? <Dropdown value={league} ariaLabel="League" className="max-w-40"
          options={[{ value: 'all', label: 'All leagues' }, ...leagues.map(([value, label]) => ({ value, label }))]} onChange={setLeague} />
          : groups.length > 1 && <Dropdown value={group} ariaLabel="Channel group" className="max-w-40"
            options={[{ value: '', label: 'All groups' }, ...groups.map(value => ({ value, label: value }))]}
            onChange={value => { setGroup(value); setPage(0); }} />} />
      {notice && <p role="status" className="mb-4 rounded-lg bg-white/10 p-3 text-sm">{notice}</p>}
      {error && <p role="alert" className="mb-4 text-sm text-red-300">{error} <button className="nf-btn-ghost" onClick={() => void load()}>Retry</button></p>}
      {data?.partial && <p className="mb-4 text-xs text-amber-200">Some leagues couldn’t be refreshed.</p>}
      {!data && !error && <p role="status" className="py-10 text-center text-nf-secondary">Loading…</p>}
      {data && sports && <>
        {(['live', 'upcoming', 'finished'] as const).map(status => {
          const row = events.filter(e => e.status === status);
          if (!row.length) return null;
          return <section key={status} className="mb-9">
            <h2 className="mb-4 flex items-center gap-2 text-xl font-bold">
              {status === 'live' && <span className="h-2 w-2 rounded-full bg-nf-red" />}{sections[status]}
            </h2>
            <LiveGrid title={sections[status]}>
              {row.map(event => <MatchCard key={event.id} event={event} league={event.leagueLabel} artwork={artwork}
                feeds={event.channels.length} onOpen={() => select(event)} favorite={!!event.favorite} />)}
            </LiveGrid>
          </section>;
        })}
        {!events.length && <p className="py-10 text-center text-nf-secondary">
          {needle || favorites ? 'No games match your filters.' : 'No scheduled games. Try another date or league.'}
        </p>}
      </>}
      {data && !sports && <>
        <LiveGrid title="Channels" channels offset={page * 100} total={data.channelCount} pageFocus={pageFocus}>
          {channels.map(c => <ChannelTile key={c.playlistId + '/' + c.id} name={c.name} subtitle={c.group || c.source}
            favorite={!!c.favorite} onFavorite={() => void saveFavorite(c)} onPlay={() => void watch(c)} />)}
        </LiveGrid>
        {!channels.length && !loading && <p className="py-10 text-center text-nf-secondary">
          {needle || favorites || group ? 'No channels match your filters.' : 'Add a Live TV source on the PC to watch channels.'}
        </p>}
        {(page > 0 || data.moreChannels) && <div className="flex justify-center gap-4 p-4">
          {page > 0 && <button disabled={loading} className="nf-btn-ghost" data-live-page="" onClick={() => changePage(page - 1)}>Previous channels</button>}
          {data.moreChannels && <button disabled={loading} className="nf-btn-ghost" data-live-page="" onClick={() => changePage(page + 1)}>More channels</button>}
        </div>}
      </>}
    </div>
  );
}

function GameDetails({ event, onWatch, onPc, close, favorite, channels }: {
  event: RemoteLiveEvent; onWatch: (channel: RemoteLiveChannel) => void; onPc: boolean;
  close: () => void; favorite: () => void; channels: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    const unlock = lockPageScroll();
    dialog.showModal();
    dialog.querySelector<HTMLElement>('[data-nav-autofocus]')?.focus({ preventScroll: true });
    return () => { dialog.close(); unlock(); };
  }, []);
  return <dialog ref={ref} aria-label={event.name} onCancel={e => { e.preventDefault(); close(); }}
    className="nf-dialog-enter no-scrollbar m-auto max-h-[92dvh] w-[94vw] max-w-2xl space-y-4 overflow-y-auto overscroll-none rounded-2xl bg-nf-surface p-5 text-white backdrop:bg-black/80">
    <div className="flex items-center justify-between gap-3">
      <h2 className="text-xl font-semibold">{event.name}</h2>
      <button className="nf-circle-btn h-10 w-10" aria-label="Close" onClick={close}><X size={18} /></button>
    </div>
    <div className="overflow-hidden rounded-xl">
      <EventScoreboard event={event} league={event.leagueLabel} artwork={artwork}>
        <p className="text-center text-sm text-white/70">
          {[new Date(event.date).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' }), ...event.broadcasts].join(' · ')}
        </p>
      </EventScoreboard>
    </div>
    <div className="flex flex-wrap gap-2">
      <button data-nav-autofocus={event.status === 'finished' || !event.channels.length ? '' : undefined} className="nf-btn-ghost" onClick={channels}>Choose any channel</button>
      {!!event.teams.length && <button className="nf-btn-ghost" aria-pressed={!!event.favorite} onClick={favorite}>
        <Star size={16} className={event.favorite ? 'fill-yellow-400 text-yellow-400' : ''} /> Favorite teams
      </button>}
    </div>
    {event.status !== 'finished' && (event.channels.length ? event.channels.map((channel, i) =>
      <button key={channel.playlistId + '/' + channel.id} data-nav-autofocus={!i ? '' : undefined}
        data-context-card="" onContextMenu={e => contextActions(e, channel.name, [
          { label: onPc ? 'Play on PC' : 'Watch channel', icon: onPc ? Monitor : Play, onSelect: () => onWatch(channel) },
          copyText(channel.name, 'Copy channel name'),
        ])}
        className={`flex w-full items-center gap-3 rounded-xl p-4 text-left ${!i ? 'bg-white text-black' : 'bg-white/10'}`}
        onClick={() => onWatch(channel)}>
        {onPc ? <Monitor size={18} /> : <Play size={18} fill="currentColor" />}
        <span className="min-w-0 flex-1 truncate font-semibold">{channel.name}</span>
        <span className="text-xs">{onPc ? 'On PC' : 'Watch channel'}</span>
      </button>) : <p className="text-sm text-nf-secondary">No matching channel in your sources.</p>)}
  </dialog>;
}
