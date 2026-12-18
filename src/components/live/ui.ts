import { LEAGUES } from '../../services/live';
import type { SportsEvent } from '../../types/live';

export const button =
  'nf-btn-ghost font-semibold disabled:cursor-wait';
export const leagueLabel = (league: string) => LEAGUES.find(([id]) => id === league)?.[1] ?? league;
export const timeLabel = (date: string) =>
  new Date(date).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
export const eventStatusLabel = (event: SportsEvent) =>
  event.status === 'live'
    ? `● Live${event.detail ? ` · ${event.detail}` : ''}`
    : event.status === 'finished' || /postpon|cancel|delay|suspend/i.test(event.detail)
      ? event.detail || 'Final'
      : timeLabel(event.date);
