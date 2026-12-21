import type { Profile, MediaItem } from '../../types/media';
import { recommendationHistory, recommendationFeedback, listSavedBrowseTitles } from '../db';
import { cachedLogo } from '../catalogArtwork';
import { localDateKey } from '../airdates';
import { discover } from './feed';
import { homeContinuation } from './continuation';
import { rank, type Pool, type Shelf } from './rank';
import { trainingFor } from './profile';
import { ApiError } from '../remotecontrol';

// Rank only against the paired viewer's library and history. The host's active
// profile can be different. Only public card fields leave the server.
export async function serverDiscovery(profile: Profile, kind: 'movie' | 'tv', authorize: () => Profile,
  load: () => Promise<{ items: MediaItem[] }>) {
  const [history, feedback, saved, library] = await Promise.all([
    recommendationHistory(profile.id), recommendationFeedback(profile.id), listSavedBrowseTitles(profile.id), load(),
  ]);
  const { training, owned, suppressed } = trainingFor(kind, history, feedback, saved, library.items);
  let active = true;
  const valid = () => {
    if (!active) return false;
    try {
      const live = authorize();
      return live.id === profile.id && live.created_at === profile.created_at && live.maturity === 'all';
    } catch { return false; }
  };
  let pools: Pool[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // A cold provider can take a long time. Prefer the best available snapshot
    // and let the client use its basic shelves when no pool is ready.
    await Promise.race([
      discover(profile.id, kind, training, valid, snapshot => { pools = snapshot; }),
      new Promise<void>(resolve => { timer = setTimeout(resolve, 5500); }),
    ]);
    if (!valid()) throw new ApiError(403, 'Access changed');
  } finally {
    active = false;
    clearTimeout(timer);
  }
  const input = { kind, seeds: training, owned, suppressed, pools, name: profile.name, today: localDateKey() };
  const rows = rank(input);
  if (!rows.length) return [];
  const cursor = crypto.randomUUID();
  const read = homeContinuation(input, rows, () => streams.has(cursor));
  remember(cursor, { id: profile.id, created: profile.created_at, kind, read, step: 0 });
  return publicRows(rows, kind).map((row, i) => i === 0 ? { ...row, cursor } : row);
}

function publicRows(rows: Shelf[], kind: 'movie' | 'tv') {
  return rows.map(({ key, title, reasons, items }) => ({
    key, title, reasons,
    items: items.slice(0, 32).map(({ id, title, poster, backdrop, genres, overview, voteAverage, year, releaseDate }) => ({
      id, kind, title, poster, backdrop, genres, overview, voteAverage, year, releaseDate,
      logo: cachedLogo(kind + ':' + id)?.logo ?? null,
    })),
  }));
}

// The paired browser receives an opaque cursor, never the ranking inputs.
// Keep one replayable answer per active feed in case a response is lost.
interface Stream {
  id: number; created: string; kind: 'movie' | 'tv'; step: number;
  expiry?: ReturnType<typeof setTimeout>;
  read: ReturnType<typeof homeContinuation>;
  last?: { rows: ReturnType<typeof publicRows>; more: boolean };
}
const streams = new Map<string, Stream>();

function remember(cursor: string, stream: Stream) {
  clearTimeout(stream.expiry);
  streams.delete(cursor);
  if (streams.size >= 8) {
    const oldest = streams.keys().next().value!;
    clearTimeout(streams.get(oldest)?.expiry);
    streams.delete(oldest);
  }
  stream.expiry = setTimeout(() => streams.delete(cursor), 60 * 60 * 1000);
  streams.set(cursor, stream);
}

export async function moreDiscovery(authorize: () => Profile, input: Record<string, unknown>) {
  const cursor = String(input.cursor);
  const step = Number(input.step);
  const stream = streams.get(cursor);
  if (!stream || stream.kind !== input.kind)
    throw new ApiError(410, 'Refresh Home to keep browsing.');
  const check = () => {
    const profile = authorize();
    if (profile.id !== stream.id || profile.created_at !== stream.created || profile.maturity !== 'all')
      throw new ApiError(403, 'Access changed');
  };
  check();
  if (step === stream.step && stream.last) return stream.last;
  if (step !== stream.step + 1 || stream.last?.more === false) throw new ApiError(400, 'Invalid discovery page');
  const batch = await stream.read();
  check();
  stream.step = step;
  remember(cursor, stream);
  return stream.last = { rows: publicRows(batch.rows, stream.kind), more: batch.more };
}
