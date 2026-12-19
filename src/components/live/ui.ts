import { LEAGUES } from '../../services/live';

export const button =
  'nf-btn-ghost font-semibold disabled:cursor-wait';
export const leagueLabel = (league: string) => LEAGUES.find(([id]) => id === league)?.[1] ?? league;
