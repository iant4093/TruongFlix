import { useRef, useState } from 'react';
import { Check, PanelsTopLeft, Play, Star } from 'lucide-react';
import type { LivePlaylist, SportsEvent } from '../../types/live';
import { channelKey, eventMatches, eventMappingKey, setLivePreferences, useLiveStore, type ChannelMatch } from '../../services/live';
import { playLive } from '../../services/player';
import Modal from './LiveDialog';
import { LiveArtwork } from './LiveArtwork';
import { teamArtwork } from './LiveEventCard';
import { button, leagueLabel } from './ui';
import EventScoreboard from './LiveEventScoreboard';

export default function EventFeeds({
  event,
  playlists,
  onClose,
  onMultiview,
}: {
  event: SportsEvent;
  playlists: LivePlaylist[];
  onClose: () => void;
  onMultiview?: (match: ChannelMatch, event: SportsEvent) => void;
}) {
  const preferences = useLiveStore((s) => s.preferences);
  const key = eventMappingKey(event);
  const [manual, setManual] = useState(false);
  const [filter, setFilter] = useState('');
  const automatic = eventMatches(event, playlists, preferences.showUnavailable, preferences.matches);
  const matches = manual
    ? playlists.flatMap((playlist) =>
        playlist.channels
          .filter(
            (channel) =>
              (preferences.showUnavailable || playlist.health[channel.id]?.state !== 'unavailable') &&
              channel.name.toLocaleLowerCase().includes(filter.toLocaleLowerCase()),
          )
          .map((channel) => ({ playlist, channel, key: channelKey(playlist.id, channel.id) })),
      )
    : automatic;
  const preferred = preferences.matches[key];
  const [choice, setChoice] = useState(
    matches.some((m) => m.key === preferred) ? preferred : matches.length === 1 ? matches[0].key : '',
  );
  const chosen = matches
    .find(
      (m) =>
        m.key === choice && (preferences.showUnavailable || m.playlist.health[m.channel.id]?.state !== 'unavailable'),
    );
  const [busy, setBusy] = useState(false);
  const favorite = event.teams.some(t => preferences.teams.includes(t.id));
  const watch = useRef<HTMLButtonElement>(null);
  const footer = !!matches.length && (
    <div className="flex w-full flex-wrap items-center justify-end gap-3">
      {event.status === 'upcoming' && <span className="text-xs text-nf-muted">Event starts later</span>}
      {onMultiview && (
        <button className={button} disabled={!chosen || busy} onClick={() => chosen && onMultiview(chosen, event)}>
          <PanelsTopLeft className="h-4 w-4" /> Add to multiview
        </button>
      )}
      <button ref={watch}
        data-nav-autofocus={chosen ? '' : undefined}
        className="nf-btn-play"
        disabled={!chosen || busy}
        onClick={async () => {
          if (!chosen) return;
          setBusy(true);
          try {
            await setLivePreferences({ matches: { ...preferences.matches, [key]: chosen.key } });
            await playLive(chosen, event, matches);
            onClose();
          } finally {
            setBusy(false);
          }
        }}
      >
        <Play className="h-4 w-4 fill-current" /> Watch channel
      </button>
    </div>
  );
  return (
    <Modal title={event.name} onClose={onClose} footer={footer}>
      <div className="mb-4 overflow-hidden rounded-xl">
        <EventScoreboard event={event} league={leagueLabel(event.league)} artwork={teamArtwork}>
          <p className="text-center text-sm text-white/70">
            {[new Date(event.date).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' }),
              ...event.broadcasts].join(' · ')}
          </p>
        </EventScoreboard>
      </div>
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <button className={button} aria-pressed={manual} onClick={() => {
            setManual(!manual);
            setChoice(!manual ? '' : automatic.find(m => m.key === preferred)?.key ?? (automatic.length === 1 ? automatic[0].key : ''));
          }}>
          {manual ? 'Show suggested channels' : 'Choose any channel'}
        </button>
        {event.teams.length > 0 && <button className={button} aria-pressed={favorite}
          onClick={() => void setLivePreferences({
            teams: favorite ? preferences.teams.filter(id => !event.teams.some(t => t.id === id)) :
              [...new Set([...preferences.teams, ...event.teams.map(t => t.id)])],
          })}>
          <Star size={16} className={favorite ? 'fill-yellow-400 text-yellow-400' : ''} /> Favorite teams
        </button>}
        {manual && (
          <input
            aria-label="Find a channel to match"
            className="nf-input min-w-48 flex-1"
            placeholder="Search all selected channels…"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
        )}
      </div>
      {matches.length ? (
        <div className="space-y-2">
          {matches.slice(0, 100).map((m) => (
            <button
              key={m.key}
              aria-label={`Choose ${m.channel.name} from ${m.playlist.name}`}
              aria-pressed={choice === m.key}
              data-nav-autofocus={!choice && m === matches[0] ? '' : undefined}
              onClick={() => {
                setChoice(m.key);
                if (document.documentElement.classList.contains('tv-focus')) {
                  requestAnimationFrame(() => watch.current?.focus({ preventScroll: true }));
                }
              }}
              className={`flex w-full items-center gap-3 rounded-xl border p-3 text-left ${choice === m.key ? 'border-white bg-white/10' : 'border-white/10 bg-white/5 hover:bg-white/10'}`}
            >
              <LiveArtwork url={m.channel.logo} className="h-9 w-12" />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm font-semibold">{m.channel.name}</span>
                <span className="block text-xs text-nf-muted">
                  {m.playlist.name}
                  {m.playlist.health[m.channel.id]?.state === 'unavailable' ? ' · Unavailable' : ''}
                </span>
              </span>
              {choice === m.key && <Check className="h-4 w-4" />}
            </button>
          ))}
        </div>
      ) : (
        <p className="rounded bg-white/5 p-5 text-sm text-nf-secondary">
          {manual ? 'No channels match your search.' : event.broadcasts.length
            ? 'No available channel in the selected playlist matches this broadcaster.'
            : 'You can browse Channels to choose a feed manually.'}
        </p>
      )}
    </Modal>
  );
}
