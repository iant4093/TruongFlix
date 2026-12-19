import { useShallow } from 'zustand/react/shallow';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  ChevronLeft,
  ChevronRight,
  PanelsTopLeft,
  Plus,
  Radio,
  RefreshCw,
  Settings2,
  Star,
} from 'lucide-react';
import Dropdown from '../common/Dropdown';
import { useLibraryStore } from '../../store/useLibraryStore';
import { guardAdult, isAdmin } from '../../services/profilelock';
import { playLive, playLiveMultiview } from '../../services/player';
import {
  cancelChecks,
  channelKey,
  checkChannels,
  eventMatches,
  initLive,
  LEAGUES,
  localDate,
  sameLiveFeed,
  setLivePreferences,
  sportsSchedule,
  useLiveStore,
  type LiveFeed,
} from '../../services/live';
import { MULTIVIEW_MAX, type SportsEvent } from '../../types/live';
import MultiviewTray, { multiviewBlock } from './LiveMultiviewTray';
import { LiveArtwork } from './LiveArtwork';
import EventCard from './LiveEventCard';
import Sources from './LiveSources';
import EventFeeds from './LiveEventFeeds';
import { button, leagueLabel } from './ui';
import SegmentedControl from '../common/SegmentedControl';
import SearchField from '../common/SearchField';
import { RestrictedProfileNotice } from '../common/States';
import { Bone, ChannelTileSkeleton, EventCardSkeleton, SkeletonStatus } from '../common/Skeleton';
import { useSectionState } from '../../lib/sectionMemory';
import { fade } from '../../lib/motion';
import { AnimatePresence, motion } from 'framer-motion';

const EVENT_GRID = 'grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4';
const CHANNEL_GRID = 'grid grid-cols-2 gap-3 lg:grid-cols-3 2xl:grid-cols-4';

const dateLabel = (date: Date) =>
  date.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });

export default function LiveTV({ searchQuery }: { searchQuery?: string }) {
  const profile = useLibraryStore((s) => s.activeProfile);
  const toast = useLibraryStore((s) => s.toast);
  const playerOpen = useLibraryStore((s) => !!s.playerSession);
  // Multiview playback ticks should not rebuild channel lists underneath the player.
  const state = useLiveStore(useShallow(({ playlists, preferences, ready, checking, checked, total }) =>
    ({ playlists, preferences, ready, checking, checked, total })));
  const [tab, setTab] = useSectionState<'sports' | 'channels'>('tab', searchQuery ? 'channels' : 'sports');
  const [league, setLeague] = useSectionState('league', 'all');
  const [day, setDay] = useState(() => {
    const d = new Date();
    d.setHours(12, 0, 0, 0);
    return d;
  });
  const [localQuery, setQuery] = useState('');
  const query = searchQuery ?? localQuery;
  const [group, setGroup] = useState('all');
  const [favouritesOnly, setFavouritesOnly] = useState(false);
  const [count, setCount] = useState(60);
  const location = useRef<HTMLDivElement>(null);
  const [events, setEvents] = useState<SportsEvent[]>([]);
  // The previous league/day's events stay up (dimmed) until the new schedule arrives.
  const [outdated, setOutdated] = useState(false);
  const [loading, setLoading] = useState(false);
  const [scheduleError, setScheduleError] = useState('');
  const [stale, setStale] = useState(false);
  const [updated, setUpdated] = useState(0);
  const [refresh, setRefresh] = useState(0);
  const forcedRefresh = useRef(0);
  const outdatedRef = useRef(outdated);
  outdatedRef.current = outdated;
  const [sourcesOpen, setSourcesOpen] = useState(false);
  const [selectedEvent, setSelectedEvent] = useState<SportsEvent | null>(null);
  const [clock, setClock] = useState(0);
  const [multiview, setMultiview] = useState(false);
  const [feeds, setFeeds] = useState<LiveFeed[]>([]);
  const [openingMultiview, setOpeningMultiview] = useState(false);

  useEffect(() => {
    setMultiview(false);
    setFeeds([]);
    if (profile) void initLive(profile.id).catch(() => toast('Could not load Live TV sources', 'error'));
  }, [profile?.id]);
  useEffect(() => {
    const timer = window.setInterval(() => setClock((c) => c + 1), 30_000);
    return () => window.clearInterval(timer);
  }, []);
  const selected = state.preferences.playlist;
  const playlists = useMemo(
    () =>
      selected === 'all'
        ? state.playlists
        : state.playlists.filter((p) => p.id === (selected || state.playlists[0]?.id)),
    [selected, state.playlists],
  );
  const playlistIds = playlists.map((p) => p.id).join(',');
  const date = localDate(day);

  useEffect(() => {
    setOutdated(true);
    setUpdated(0);
    setStale(false);
    setScheduleError('');
    setSelectedEvent(null);
  }, [league, date]);

  useEffect(() => {
    let alive = true;
    let busy = false;
    let timer = 0;
    if (profile?.maturity !== 'all' || tab !== 'sports' || playerOpen) return;
    const leagues = league === 'all' ? LEAGUES.map(([id]) => id) : [league];
    let force = refresh !== forcedRefresh.current;
    forcedRefresh.current = refresh;
    const poll = async () => {
      if (!alive || busy || document.hidden) return;
      busy = true;
      setLoading(true);
      const results = await Promise.allSettled(leagues.map((id) => sportsSchedule(id, date, force)));
      force = false;
      busy = false;
      if (!alive) return;
      const good = results.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
      const next = good.flatMap((r) => r.events).sort((a, b) => Date.parse(a.date) - Date.parse(b.date));
      if (good.length) {
        setEvents(next);
        setUpdated(Math.min(...good.map((r) => r.fetchedAt)));
      } else setEvents((current) => (outdatedRef.current ? [] : current));
      setOutdated(false);
      setStale(!good.length || good.some((r) => r.stale));
      setScheduleError(
        results.some((r) => r.status === 'rejected')
          ? good.length
            ? 'Some leagues could not be refreshed.'
            : 'Sports schedules are unavailable. You can still browse and play your channels.'
          : '',
      );
      setLoading(false);
      timer = window.setTimeout(() => void poll(), next.some((e) => e.status === 'live') ? 30_000 : 60_000);
    };
    const visibility = () => {
      window.clearTimeout(timer);
      if (!document.hidden) void poll();
    };
    document.addEventListener('visibilitychange', visibility);
    void poll();
    return () => {
      alive = false;
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', visibility);
    };
  }, [profile?.maturity, league, date, refresh, tab, playerOpen]);

  useEffect(() => {
    if (!state.ready || profile?.maturity !== 'all') return;
    const current = useLiveStore.getState();
    if (current.checking || current.profileId !== profile?.id) return;
    const sources = current.playlists.filter((p) => playlistIds.split(',').includes(p.id));
    const targets =
      tab === 'sports'
        ? events
            .filter((e) => e.status !== 'finished')
            .flatMap((e) => eventMatches(e, sources, true, current.preferences.matches))
        : sources.flatMap((playlist) =>
            playlist.channels
              .filter(
                (channel) =>
                  `${channel.name} ${channel.tvgId} ${channel.group}`
                    .toLocaleLowerCase()
                    .includes(query.trim().toLocaleLowerCase()) &&
                  (group === 'all' || channel.group.split(';').includes(group)) &&
                  (!favouritesOnly || current.preferences.favourites.includes(channelKey(playlist.id, channel.id))),
              )
              .slice(0, count)
              .map((channel) => ({ playlist, channel, key: channelKey(playlist.id, channel.id) })),
          );
    const favourites = sources.flatMap((playlist) =>
      playlist.channels
        .filter((c) => current.preferences.favourites.includes(channelKey(playlist.id, c.id)))
        .map((channel) => ({ playlist, channel, key: channelKey(playlist.id, channel.id) })),
    );
    void checkChannels([...favourites, ...targets]).catch(() => {});
  }, [
    state.ready,
    playlistIds,
    events,
    tab,
    count,
    clock,
    profile?.maturity,
    query,
    group,
    favouritesOnly,
    state.preferences.favourites,
  ]);

  useEffect(
    () => () => {
      void cancelChecks().catch(() => {});
    },
    [playlistIds, profile?.id],
  );

  useEffect(() => {
    setCount(60);
    setGroup('all');
  }, [selected]);

  const available = useMemo(
    () =>
      playlists.flatMap((playlist) =>
        playlist.channels.map((channel) => ({ playlist, channel, key: channelKey(playlist.id, channel.id) })),
      ),
    [playlists],
  );
  const groups = useMemo(() => [...new Set(available.flatMap((m) => m.channel.group.split(';')))].sort(), [available]);
  const matchesQuery = (value: string) => value.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase());
  // Every channel check re-renders Live TV; the sports tab doesn't list channels, so skip the
  // filter over a big playlist there.
  const channels = tab !== 'channels' ? [] : available.filter(
    (m) =>
      // A favourite is never hidden: a wrong "unavailable" would otherwise make it vanish.
      (state.preferences.showUnavailable || m.playlist.health[m.channel.id]?.state !== 'unavailable' || state.preferences.favourites.includes(m.key)) &&
      (group === 'all' || m.channel.group.split(';').includes(group)) &&
      (!favouritesOnly || state.preferences.favourites.includes(m.key)) &&
      matchesQuery(`${m.channel.name} ${m.channel.tvgId} ${m.channel.group}`),
  );
  const filteredEvents = events.filter(
    (e) =>
      matchesQuery(
        `${e.name} ${leagueLabel(e.league)} ${e.broadcasts.join(' ')} ${e.teams.map((t) => `${t.name} ${t.abbreviation}`).join(' ')}`,
      ) &&
      (!favouritesOnly || e.teams.some((t) => state.preferences.teams.includes(t.id))),
  );
  const toggleFavourite = (key: string) =>
    void setLivePreferences({
      favourites: state.preferences.favourites.includes(key)
        ? state.preferences.favourites.filter((f) => f !== key)
        : [...state.preferences.favourites, key],
    });
  const stepDay = (step: number) =>
    setDay((old) => {
      const next = new Date(old);
      next.setDate(next.getDate() + step);
      return next;
    });
  const openEvent = (event: SportsEvent) => setSelectedEvent(event);
  const addFeed = (feed: LiveFeed) => {
    if (feeds.some((f) => sameLiveFeed(f.match, feed.match))) {
      toast('That channel is already selected for multiview.', 'info');
      return;
    }
    const blocked = multiviewBlock(feeds, feed);
    if (blocked) {
      toast(blocked, 'info');
      return;
    }
    setFeeds((current) => [...current, feed].slice(0, MULTIVIEW_MAX));
    setMultiview(true);
  };

  const admin = isAdmin(profile);
  if (profile?.maturity !== 'all')
    return <RestrictedProfileNotice title="Live TV" reason="Live channels have no verified age ratings." action="use Live TV" icon={<Radio className="h-12 w-12 text-nf-red" aria-hidden />} />;
  return (
    <section data-live-browser="" onFocusCapture={event => {
      const tile = event.target.closest('[data-nav-tile]');
      const hint = location.current;
      if (!hint) return;
      const grid = tile?.parentElement;
      hint.textContent = tile && grid
        ? [grid.getAttribute('aria-label'), (Array.from(grid.children).indexOf(tile) + 1) + ' / ' + grid.childElementCount].join('   ·   ')
        : '';
    }} className={`min-h-screen px-[4%] pb-20 ${searchQuery ? 'pt-7' : 'pt-28'}`}>
      <div ref={location} aria-hidden className="pointer-events-none fixed right-[4%] top-[124px] z-30 hidden rounded-full bg-black/85 px-4 py-1.5 text-sm font-semibold tabular-nums shadow-lg xl:top-[76px] [html.tv-focus_&:not(:empty)]:block" />
      <div className="mb-8 flex flex-wrap items-end justify-between gap-5">
        <div>
          <h1 className="text-4xl font-bold tracking-tight">Live TV</h1>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <Dropdown
            value={selected || state.playlists[0]?.id || ''}
            options={[
              ...state.playlists.map((p) => ({
                value: p.id,
                label: p.name,
                hint: `M3U · ${p.channels.length.toLocaleString()} channels`,
              })),
              ...(state.playlists.length > 1 ? [{ value: 'all', label: 'All sources' }] : []),
            ]}
            onChange={(playlist) => void setLivePreferences({ playlist })}
            ariaLabel="Live TV source"
          />
          {admin && <button className={button} onClick={() => guardAdult(() => setSourcesOpen(true))}>
            <Settings2 className="h-4 w-4" /> Sources
          </button>}
          <button className={button} aria-pressed={multiview} onClick={() => setMultiview(!multiview)}>
            <PanelsTopLeft className="h-4 w-4" /> Multiview
          </button>
        </div>
      </div>
      {multiview && (
        <div className="mb-6">
          <MultiviewTray
            feeds={feeds}
            opening={openingMultiview}
            onRemove={(key) => setFeeds((current) => current.filter((f) => f.match.key !== key))}
            onClear={() => setFeeds([])}
            onWatch={async () => {
              if (feeds.length < 2 || openingMultiview) return;
              setOpeningMultiview(true);
              try { await playLiveMultiview(feeds); }
              finally { setOpeningMultiview(false); }
            }}
          />
        </div>
      )}
      <div className="mb-7 flex flex-wrap items-center gap-3 border-b border-white/10 pb-5">
        <SegmentedControl
          ariaLabel="Live TV view"
          className="mr-3"
          value={tab}
          onChange={setTab}
          options={[{ value: 'sports', label: 'Sports' }, { value: 'channels', label: 'Channels' }]}
        />
        {!searchQuery && <SearchField
          className="min-w-[220px] flex-1"
          inputClassName="w-full scroll-mt-24"
          ariaLabel="Search live TV"
          placeholder={tab === 'sports' ? 'Search teams, events, broadcasters…' : 'Search channels…'}
          value={query}
          onChange={(value) => {
            setQuery(value);
            setCount(60);
          }}
        />}
        <button
          className={`${button} ${favouritesOnly ? 'text-yellow-400' : ''}`}
          onClick={() => setFavouritesOnly(!favouritesOnly)}
          aria-pressed={favouritesOnly}
        >
          <Star className={`h-4 w-4 ${favouritesOnly ? 'fill-current' : ''}`} /> Favorites
        </button>
        {tab === 'sports' ? (
          <Dropdown
            value={league}
            options={[{ value: 'all', label: 'All leagues' }, ...LEAGUES.map(([value, label]) => ({ value, label }))]}
            onChange={setLeague}
            ariaLabel="League"
          />
        ) : (
          <Dropdown
            value={group}
            options={[{ value: 'all', label: 'All groups' }, ...groups.map((g) => ({ value: g, label: g }))]}
            onChange={(value) => {
              setGroup(value);
              setCount(60);
            }}
            ariaLabel="Channel group"
          />
        )}
      </div>
      <div className="relative">
        <AnimatePresence mode="popLayout" initial={false}>
          <motion.div key={tab} variants={fade} initial="initial" animate="animate" exit="exit" className="w-full">
            {tab === 'sports' ? (
              <>
                <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
                  <div className="flex items-center gap-2">
                    <button className={button} aria-label="Previous day" onClick={() => stepDay(-1)}>
                      <ChevronLeft className="h-4 w-4" />
                    </button>
                    <span className="min-w-36 text-center text-sm font-semibold">{dateLabel(day)}</span>
                    <button className={button} aria-label="Next day" onClick={() => stepDay(1)}>
                      <ChevronRight className="h-4 w-4" />
                    </button>
                    <button
                      className="ml-2 text-xs text-nf-secondary hover:text-white"
                      onClick={() => {
                        const d = new Date();
                        d.setHours(12, 0, 0, 0);
                        setDay(d);
                      }}
                    >
                      Today
                    </button>
                  </div>
                  <div className="flex flex-wrap items-center gap-3">
                    {updated > 0 && (
                      <span className="text-xs text-nf-muted">
                        Updated {new Date(updated).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}
                      </span>
                    )}
                    <button className={button} disabled={loading} onClick={() => setRefresh((v) => v + 1)}>
                      <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} /> Refresh scores
                    </button>
                  </div>
                </div>
                {(scheduleError || stale) && (
                  <p
                    role="status"
                    className="mb-5 rounded border border-nf-warn/30 bg-nf-warn/5 p-3 text-sm text-amber-200"
                  >
                    {scheduleError || 'Showing saved scores and schedules. Refresh to check for changes.'}
                    {updated > 0 && ` Last updated ${new Date(updated).toLocaleString()}.`}
                  </p>
                )}
                {admin && state.ready && !state.playlists.length && (
                  <div className="mb-7 flex flex-wrap items-center justify-between gap-4 rounded-lg border border-white/10 bg-gradient-to-r from-nf-red/15 to-white/5 p-6">
                    <div>
                      <h2 className="text-lg font-bold">Bring your channels</h2>
                      <p className="mt-1 text-sm text-nf-secondary">Add an M3U playlist to find channels for these events.</p>
                    </div>
                    <button className="nf-btn-red" onClick={() => setSourcesOpen(true)}>
                      <Plus className="h-4 w-4" /> Add source
                    </button>
                  </div>
                )}
                {(loading || outdated) && !events.length ? (
                  <SkeletonStatus label="Loading events…" className="mb-9">
                    <div className="mb-4 flex h-7 items-center"><Bone className="h-5 w-28" /></div>
                    <div className={EVENT_GRID}>
                      {Array.from({ length: 8 }, (_, i) => <EventCardSkeleton key={i} />)}
                    </div>
                  </SkeletonStatus>
                ) : filteredEvents.length ? (
                  (['live', 'upcoming', 'finished'] as const).map((status) => {
                    const row = filteredEvents.filter((e) => e.status === status);
                    return (
                      row.length > 0 && (
                        <div key={status} className={`mb-9 transition-opacity duration-300 ${outdated ? 'opacity-50' : ''}`} aria-busy={outdated || undefined}>
                          <h2 className="mb-4 flex items-center gap-2 text-xl font-bold">
                            {status === 'live' && <span className="h-2 w-2 rounded-full bg-nf-red" />}
                            {status === 'live' ? 'Live now' : status === 'upcoming' ? 'Upcoming' : 'Finished'}
                          </h2>
                          <div data-nav-grid="" aria-label={status === 'live' ? 'Live now' : status === 'upcoming' ? 'Upcoming' : 'Finished'} className={EVENT_GRID}>
                            {row.map((event) => (
                              <EventCard
                                key={event.id}
                                event={event}
                                matches={eventMatches(event, playlists, state.preferences.showUnavailable, state.preferences.matches)}
                                onOpen={() => openEvent(event)}
                              />
                            ))}
                          </div>
                        </div>
                      )
                    );
                  })
                ) : (
                  <p className="py-16 text-center text-nf-secondary">
                    {query || favouritesOnly
                      ? 'No events match your filters.'
                      : 'No scheduled events for this league and day. Try another date or league.'}
                  </p>
                )}
              </>
            ) : (
              <>
                <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
                  <p className="text-sm text-nf-secondary">
                    {channels.length.toLocaleString()} {channels.length === 1 ? 'channel' : 'channels'} ·{' '}
                    {state.checking ? `Checking ${state.checked}/${state.total}` : 'Availability updates in the background'}
                  </p>
                  {admin && <div className="flex gap-4">
                    <label className="flex cursor-pointer items-center gap-2 text-sm text-nf-secondary">
                      <input
                        type="checkbox"
                        checked={state.preferences.showUnavailable}
                        onChange={(e) => void setLivePreferences({ showUnavailable: e.target.checked })}
                      />{' '}
                      Show unavailable
                    </label>
                    <button
                      className={button}
                      disabled={!available.length}
                      onClick={() =>
                        void (state.checking ? cancelChecks() : checkChannels(available, true)).catch(() =>
                          toast('Could not check playlist', 'error'),
                        )
                      }
                    >
                      <Activity className="h-4 w-4" /> {state.checking ? 'Stop checking' : 'Check playlist'}
                    </button>
                  </div>}
                </div>
                {!state.ready && (
                  <SkeletonStatus label="Loading channels…">
                    <div className={CHANNEL_GRID}>{Array.from({ length: 12 }, (_, i) => <ChannelTileSkeleton key={i} />)}</div>
                  </SkeletonStatus>
                )}
                <div data-nav-grid="" aria-label="Channels" className={CHANNEL_GRID}>
                  {channels.slice(0, count).map((match) => {
                    const health = match.playlist.health[match.channel.id];
                    return (
                      <div
                        key={match.key} data-nav-tile=""
                        className="group flex min-w-0 items-center gap-3 rounded-md border border-white/10 bg-nf-hover p-4 transition hover:border-white/30"
                      >
                        <button
                          data-nav-primary="" className="flex min-w-0 flex-1 items-center gap-3 text-left"
                          onClick={() => multiview ? addFeed({ match }) : void playLive(match, undefined, channels)}
                          aria-label={multiview ? `Add ${match.channel.name} to multiview` : `Play ${match.channel.name}`}
                          aria-pressed={multiview ? feeds.some((f) => f.match.key === match.key) : undefined}
                        >
                          <LiveArtwork url={match.channel.logo} className="h-12 w-16 rounded bg-black/25 p-1" />
                          <span className="min-w-0">
                            <span className="flex min-w-0 items-center gap-2">
                              <span className="truncate text-sm font-bold">{match.channel.name}</span>
                            </span>
                            <span className="mt-1 block truncate text-xs text-nf-muted">
                              {match.playlist.name} · {health?.state === 'verified'
                                ? 'Played successfully'
                                : health?.state === 'reachable'
                                  ? 'Recently reachable'
                                  : health?.state === 'unavailable'
                                    ? health.reason
                                    : health?.state === 'suspect'
                                      ? 'Rechecking availability'
                                      : 'Not yet verified'}
                            </span>
                          </span>
                        </button>
                        <button
                          aria-label={`Favorite ${match.channel.name}`}
                          aria-pressed={state.preferences.favourites.includes(match.key)}
                          onClick={() => toggleFavourite(match.key)}
                          className="p-1 text-nf-muted hover:text-yellow-400"
                        >
                          <Star
                            className={`h-4 w-4 ${state.preferences.favourites.includes(match.key) ? 'fill-yellow-400 text-yellow-400' : ''}`}
                          />
                        </button>
                        {admin && health?.state === 'unavailable' && (
                          <button
                            title="Retry channel"
                            aria-label={`Retry ${match.channel.name}`}
                            onClick={() => void checkChannels([match], true)}
                          >
                            <RefreshCw className="h-4 w-4" />
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
                {state.ready && !channels.length && (
                  <div className="py-16 text-center text-nf-secondary">
                    {state.playlists.length
                      ? 'No channels match your filters. Try Show unavailable or another source.'
                      : 'Add a source to browse your channels.'}
                  </div>
                )}
                {channels.length > count && (
                  <button className={`${button} mx-auto mt-6 flex`} onClick={() => setCount((c) => c + 60)}>
                    Show more channels
                  </button>
                )}
              </>
            )}
          </motion.div>
        </AnimatePresence>
      </div>
      {admin && sourcesOpen && <Sources onClose={() => setSourcesOpen(false)} />}
      {selectedEvent && (
        <EventFeeds
          event={events.find((event) => event.id === selectedEvent.id) ?? selectedEvent}
          playlists={playlists}
          onClose={() => setSelectedEvent(null)}
          onMultiview={(match, event) => { addFeed({ match, event }); setSelectedEvent(null); }}
        />
      )}
    </section>
  );
}
