import { useShallow } from 'zustand/react/shallow';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  PanelsTopLeft,
  Plus,
  Radio,
  Settings2,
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
import { LiveGrid, ScheduleBar, LiveFilters, ChannelTile, channelGrid, eventGrid, sections } from './LiveCards';
import { RestrictedProfileNotice } from '../common/States';
import { Bone, ChannelTileSkeleton, EventCardSkeleton, SkeletonStatus } from '../common/Skeleton';
import { useSectionState } from '../../lib/sectionMemory';
import { fade } from '../../lib/motion';
import { AnimatePresence, motion } from 'framer-motion';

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
  const pageFocus = useRef<number | null>(null);
  const [count, setCount] = useState(60);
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
  const groups = useMemo(() => [...new Set(available.flatMap((m) => m.channel.group.split(';')).filter(Boolean))].sort(), [available]);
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
    <section data-live-browser="" className={`min-h-screen px-[4%] pb-20 ${searchQuery ? 'pt-7' : 'pt-28'}`}>
      <div className="mb-6 flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-3xl font-bold tracking-tight md:text-4xl">Live TV</h1>
        <div className="flex flex-wrap items-center gap-2">
          {state.playlists.length > 1 && <Dropdown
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
            ariaLabel="Live TV source" className="max-w-56"
          />}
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
      <LiveFilters sports={tab === 'sports'} onSports={sports => setTab(sports ? 'sports' : 'channels')}
        query={query} onQuery={searchQuery ? undefined : value => { setQuery(value); setCount(60); }}
        favorites={favouritesOnly} toggle={() => setFavouritesOnly(!favouritesOnly)}
        schedule={tab === 'sports' && <ScheduleBar day={day} change={setDay} loading={loading} updated={updated} refresh={() => setRefresh(v => v + 1)} />}
        filters={tab === 'sports' ? (
          <Dropdown value={league} ariaLabel="League" className="max-w-48"
            options={[{ value: 'all', label: 'All leagues' }, ...LEAGUES.map(([value, label]) => ({ value, label }))]}
            onChange={setLeague} />
        ) : groups.length > 1 && (
          <Dropdown value={group} ariaLabel="Channel group" className="max-w-48"
            options={[{ value: 'all', label: 'All groups' }, ...groups.map(value => ({ value, label: value }))]}
            onChange={value => { setGroup(value); setCount(60); }} />
        )} />
      <div className="relative">
        <AnimatePresence mode="popLayout" initial={false}>
          <motion.div key={tab} variants={fade} initial="initial" animate="animate" exit="exit" className="w-full">
            {tab === 'sports' ? (
              <>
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
                    <div className={eventGrid}>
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
                            {sections[status]}
                          </h2>
                          <LiveGrid title={sections[status]}>
                            {row.map((event) => (
                              <EventCard
                                key={event.id}
                                event={event}
                                matches={eventMatches(event, playlists, state.preferences.showUnavailable, state.preferences.matches)}
                                onOpen={() => openEvent(event)}
                              />
                            ))}
                          </LiveGrid>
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
                    {channels.length.toLocaleString()} {channels.length === 1 ? 'channel' : 'channels'}
                    {state.checking && ` · Checking ${state.checked}/${state.total}`}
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
                    <div className={channelGrid}>{Array.from({ length: 12 }, (_, i) => <ChannelTileSkeleton key={i} />)}</div>
                  </SkeletonStatus>
                )}
                <LiveGrid title="Channels" channels total={channels.length} pageFocus={pageFocus}>
                  {channels.slice(0, count).map(match => {
                    const { channel, playlist, key } = match;
                    const health = playlist.health[channel.id];
                    const unavailable = health?.state === 'unavailable';
                    const subtitle = unavailable ? health.reason || 'Unavailable' :
                      [channel.group, playlists.length > 1 && playlist.name].filter(Boolean).join(' · ') || playlist.name;
                    return <ChannelTile key={key} name={channel.name} subtitle={subtitle}
                      artwork={channel.logo ? <LiveArtwork url={channel.logo} className="h-12 w-14 p-1" /> : undefined}
                      selected={multiview ? feeds.some(f => f.match.key === key) : undefined}
                      onPlay={() => multiview ? addFeed({ match }) : void playLive(match, undefined, channels)}
                      favorite={state.preferences.favourites.includes(key)} onFavorite={() => toggleFavourite(key)}
                      retry={admin && unavailable ? () => void checkChannels([match], true) : undefined} />;
                  })}
                </LiveGrid>
                {state.ready && !channels.length && (
                  <div className="py-16 text-center text-nf-secondary">
                    {state.playlists.length
                      ? 'No channels match your filters. Try Show unavailable or another source.'
                      : 'Add a source to browse your channels.'}
                  </div>
                )}
                {channels.length > count && (
                  <button className={`${button} mx-auto mt-6 flex`} data-live-page="" onClick={() => { pageFocus.current = count; setCount(count + 60); }}>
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
