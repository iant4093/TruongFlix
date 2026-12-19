import { Radio } from 'lucide-react';
import type { ReactNode } from 'react';
import type { SportsEvent } from '../../types/live';

export type Match = Omit<SportsEvent, 'sport' | 'teams'> & { teams: Omit<SportsEvent['teams'][number], 'id'>[] };
export type Artwork = (url: string, fallback: ReactNode) => ReactNode;

export const statusLabel = (event: Match) =>
  event.status === 'live'
    ? `● Live${event.detail ? ` · ${event.detail}` : ''}`
    : event.status === 'finished' || /postpon|cancel|delay|suspend/i.test(event.detail)
      ? event.detail || 'Final'
      : new Date(event.date).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });

function glow(color: string | undefined, position: string) {
  const rgb = color && /^#?([0-9a-f]{6})$/i.exec(color.trim())?.[1];
  return `radial-gradient(ellipse 75% 100% at ${position} 35%, #${rgb || '484e59'}80, transparent 92%)`;
}

/** One continuous background across both teams, the score and the caption. */
export default function EventScoreboard({ event, league, artwork, children }: {
  event: Match; league: string; artwork: Artwork; children?: ReactNode;
}) {
  const teams = event.teams.slice(0, 2);
  const showScores = event.status !== 'upcoming' && !/cancel|postpon/i.test(event.detail);
  const label = statusLabel(event);
  const team = (index: number) => {
    const t = teams[index];
    if (!t) return null;
    const code = t.abbreviation || t.name;
    const fallback = <span aria-hidden className="grid h-12 min-w-12 place-items-center rounded-xl bg-white/10 px-2 text-base font-black tracking-tight ring-1 ring-inset ring-white/20">
      {(code || '?').slice(0, 5).toUpperCase()}
    </span>;
    return <span className="flex min-w-0 flex-1 flex-col items-center gap-1.5">
      {t.logo ? <>
        <span className="grid h-12 w-12 place-items-center drop-shadow-lg">{artwork(t.logo, <Radio className="text-white/45" />)}</span>
        <span className="max-w-full truncate text-xs font-bold tracking-wider" title={t.name}>
          {t.rank && <span className="mr-1 text-white/65" aria-label={`Ranked ${t.rank}`}>{t.rank}</span>}{code}
        </span>
      </> : <span className="relative mb-5" title={t.name}>{fallback}
        {t.rank && <span className="absolute inset-x-0 top-full mt-1 text-xs font-semibold">#{t.rank}</span>}
      </span>}
    </span>;
  };
  return <div className="flex h-full flex-col justify-between gap-2 bg-[#212126] p-4 text-white"
    style={{ backgroundImage: `linear-gradient(0deg, #0c0c0ef5, transparent 65%), ${glow(teams[0]?.color, '5%')}, ${glow(teams[1]?.color, '95%')}` }}>
    <div className="flex min-w-0 items-center justify-between gap-3 text-xs font-semibold">
      <span title={label} className={`truncate rounded px-2 py-1 ${event.status === 'live' ? 'bg-nf-red' : 'bg-black/40'}`}>{label}</span>
      <span className="live-index shrink-0" aria-hidden />
      <span className="max-w-[42%] truncate text-white/80">{league}</span>
    </div>
    <div className="flex items-center justify-center text-center">
      {team(0)}
      {teams.length > 1 && (showScores ?
        <span className="mb-5 flex items-center gap-2 text-3xl font-bold tabular-nums tracking-tight">
          <span aria-label={`${teams[0].name} score: ${teams[0].score || 'unavailable'}`}>{teams[0].score || '—'}</span>
          <span aria-hidden className="text-base font-medium text-white/45">–</span>
          <span aria-label={`${teams[1].name} score: ${teams[1].score || 'unavailable'}`}>{teams[1].score || '—'}</span>
        </span> : <span className="mb-5 text-sm font-bold tracking-widest text-white/55">VS</span>)}
      {team(1)}
      {!teams.length && <Radio className="my-3 h-10 w-10 text-white/60" aria-hidden />}
    </div>
    {children}
  </div>;
}
