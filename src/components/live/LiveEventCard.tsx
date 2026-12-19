import { memo } from 'react';
import { useLiveStore, type ChannelMatch } from '../../services/live';
import type { SportsEvent } from '../../types/live';
import { LiveArtwork } from './LiveArtwork';
import { MatchCard } from './LiveCards';
import { leagueLabel } from './ui';

export const teamArtwork = (url: string, fallback: React.ReactNode) =>
  <LiveArtwork url={url} fallback={fallback} className="h-12 w-12" />;

// Live TV re-renders on every channel check; a card only changes with its event or feed count.
export default memo(EventCard, (a, b) => a.event === b.event && a.matches.length === b.matches.length);

function EventCard({ event, matches, onOpen }: { event: SportsEvent; matches: ChannelMatch[]; onOpen: () => void }) {
  const teams = useLiveStore(s => s.preferences.teams);
  return <MatchCard event={event} league={leagueLabel(event.league)} artwork={teamArtwork}
    favorite={event.teams.some(t => teams.includes(t.id))} feeds={matches.length} onOpen={onOpen} />;
}
