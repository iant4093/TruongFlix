import type { TogetherTitle } from '../remote/together';
import { WatchParties, partyRoutes, type TitleInfo } from '../lib/watchParties';
import * as db from './db';
import { rateLimit } from './remotecontrol';

export * from '../lib/watchParties';

/** Label and rating of a movie or episode, read from just that row. */
export async function lookupTitle(title: TogetherTitle): Promise<TitleInfo | null> {
  const conn = await db.getDb();
  if (title.type === 'movie') {
    const rows = await conn.select<{ title: string; certification: string | null }[]>('SELECT title, certification FROM movies WHERE id = $1', [title.id]);
    return rows.length ? { label: rows[0].title, certification: rows[0].certification } : null;
  }
  const rows = await conn.select<{ title: string; season_number: number; episode_number: number; show: string; certification: string | null }[]>(
    'SELECT e.title, e.season_number, e.episode_number, s.title AS show, s.certification FROM episodes e JOIN tv_series s ON s.id = e.series_id WHERE e.id = $1',
    [title.id],
  );
  if (!rows.length) return null;
  const r = rows[0];
  return { label: `${r.show} · S${r.season_number}:E${r.episode_number} · ${r.title}`, certification: r.certification };
}

/** The rooms of this app session. */
export const parties = new WatchParties({ lookup: lookupTitle });

export const { endPartySession, revokePartyProfile, togetherRoute } = partyRoutes(parties, rateLimit);
