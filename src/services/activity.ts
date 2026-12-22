import type { MediaItem, Profile, WatchLogRow } from '../types/media';
import type { MusicPlayRow } from './musicdb';
import {
  computeGameWrapped,
  computeMusicWrapped,
  computeWrapped,
  logYears,
  playYears,
  sessionYears,
  type GameSessionRow,
} from './wrapped';
import { historyPage, type YearSummary } from '../lib/activity';

export function visibleActivity(profile: Profile, rows: WatchLogRow[], items: MediaItem[], episodeIds: Set<number>) {
  const keys = new Map<string, string>();
  for (const i of items) {
    keys.set(i.key, i.key);
    if (i.kind === 'movie') for (const v of i.versions) keys.set('movie-' + v.id, i.key);
  }
  const restricted = profile.maturity !== 'all' || (!!profile.video_access && profile.role !== 'admin');
  return rows.flatMap((r) => {
    if (r.profile_id !== profile.id) return [];
    const key =
      r.media_type === 'movie'
        ? keys.get('movie-' + r.media_id)
        : episodeIds.has(r.media_id)
          ? keys.get('tv-' + r.series_id)
          : undefined;
    // Unrestricted profiles keep their own historical totals for removed files.
    if (!key && restricted) return [];
    const poster = r.poster && /^https:\/\/image\.tmdb\.org\/t\/p\//i.test(r.poster) ? r.poster : null;
    return [{ ...r, poster, key, available: !!key }];
  });
}

export function summary(
  year: number,
  rows: WatchLogRow[],
  music: MusicPlayRow[],
  games: GameSessionRow[] = []
): YearSummary {
  const years = [...new Set([year, ...logYears(rows), ...playYears(music), ...sessionYears(games)])].sort(
    (a, b) => b - a
  );
  return {
    year,
    years,
    stats: computeWrapped(rows, year),
    musicStats: computeMusicWrapped(music, year),
    gameStats: computeGameWrapped(games, year),
  };
}

export async function activity(
  profile: Profile,
  query: Record<string, string>,
  wrapped: boolean,
  catalog: () => Promise<{ items: MediaItem[]; episodes: { id: number }[] }>,
  readLog: () => Promise<WatchLogRow[]>
) {
  const [log, library] = await Promise.all([readLog(), catalog()]);
  const rows = visibleActivity(profile, log, library.items, new Set(library.episodes.map((e) => e.id)));
  if (!wrapped) return historyPage(rows, (query.q ?? '').slice(0, 250), Math.max(0, Number(query.offset) | 0));
  const year = /^\d{4}$/.test(query.year) ? Number(query.year) : new Date().getFullYear();
  const [music, games] = await Promise.all([
    import('./musicdb').then((m) => m.listMusicPlays(profile.id)).catch(() => []),
    __GAMES__ && profile.maturity === 'all'
      ? import('../games/library').then((m) => m.listPlaySessions()).catch(() => [])
      : [],
  ]);
  return summary(
    year,
    rows,
    music.map((r) => ({ ...r, art: r.art && /^[\w-]+\.(jpg|jpeg|png|webp)$/i.test(r.art) ? r.art : null })),
    games.filter((s) => s.profileId === profile.id).map((s) => ({ ...s, cover: null }))
  );
}
