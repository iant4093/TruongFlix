import { useEffect, useMemo, useState } from 'react';
import type { WatchLogRow } from '../../types/media';
import type { MusicPlayRow } from '../../services/musicdb';
import { useLibraryStore } from '../../store/useLibraryStore';
import { listWatchLog } from '../../services/db';
import {
  computeGameWrapped, computeMusicWrapped, computeWrapped, logYears, playYears,
  profileSessions, sessionYears, type GameSessionRow,
} from '../../services/wrapped';
import { WrappedView } from '../common/WrappedView';
export { MusicWrapped, GamesWrapped } from '../common/WrappedView';

/** Game sessions are recorded on this PC; each notes the profile that started the game. */
function loadGameSessions(): Promise<GameSessionRow[]> {
  if (!__GAMES__) return Promise.resolve([]);
  return import('../../games/library').then((m) => m.listPlaySessions()).catch(() => []);
}

/** This profile's music plays (none when Music has never been used). */
function loadMusicPlays(profileId: number): Promise<MusicPlayRow[]> {
  return import('../../services/musicdb').then((m) => m.listMusicPlays(profileId)).catch(() => []);
}

/** Yearly stats from the viewing history, music plays and game sessions, Spotify-Wrapped style. */
export default function WrappedModal() {
  const setOverlay = useLibraryStore((s) => s.setOverlay);
  const profile = useLibraryStore((s) => s.activeProfile);
  const profileId = profile?.id ?? null;
  const [log, setLog] = useState<WatchLogRow[] | null>(null);
  const [plays, setPlays] = useState<MusicPlayRow[] | null>(null);
  const [sessions, setSessions] = useState<GameSessionRow[] | null>(null);
  const [year, setYear] = useState(new Date().getFullYear());
  const gamesAllowed = __GAMES__ && profile?.maturity === 'all';

  useEffect(() => {
    let active = true;
    setLog(null);
    setPlays(null);
    if (profileId == null) setLog([]);
    else void listWatchLog(profileId).then((l) => active && setLog(l));
    if (profileId == null) setPlays([]);
    else void loadMusicPlays(profileId).then((p) => active && setPlays(p));
    return () => { active = false; };
  }, [profileId]);

  useEffect(() => {
    let active = true;
    setSessions(null);
    if (gamesAllowed && profileId != null) void loadGameSessions().then((s) => { if (active) setSessions(profileSessions(s, profileId)); });
    else setSessions([]);
    return () => { active = false; };
  }, [gamesAllowed, profileId]);

  const years = useMemo(() => {
    const ys = [...new Set([...logYears(log ?? []), ...playYears(plays ?? []), ...sessionYears(sessions ?? [])])].sort((a, b) => b - a);
    return ys.includes(year) ? ys : [year, ...ys];
  }, [log, plays, sessions, year]);
  const stats = useMemo(() => (log ? computeWrapped(log, year) : null), [log, year]);
  const musicStats = useMemo(() => (plays ? computeMusicWrapped(plays, year) : null), [plays, year]);
  const gameStats = useMemo(() => (gamesAllowed && sessions ? computeGameWrapped(sessions, year) : null), [gamesAllowed, sessions, year]);
  const loaded = !!log && !!plays && !!sessions;
  return <WrappedView profile={profile} close={()=>setOverlay(null)} years={years} year={year} setYear={setYear}
    stats={stats} musicStats={musicStats} gameStats={gameStats} loaded={loaded} />;
}
