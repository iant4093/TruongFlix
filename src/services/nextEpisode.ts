import { invoke } from '@tauri-apps/api/core';
import { useLibraryStore } from '../store/useLibraryStore';
import { episodeChoices, epLabel } from '../store/selectors';
import type { Profile, EpisodeRow } from '../types/media';
import type { NextInfo, Quality } from '../lib/following';
import { episodeInput } from '../lib/streamPlan';
import { localMedia } from './libraryHost';
import { canDownload } from '../lib/downloadAccess';
import { acquire, automation, copies, lookup } from './automation';
import { canStreamTorrent, torrentForFile, resolvePlayablePathOrStream } from './torrents';
import { getCatalogSeason } from './tmdb';
import { airDayLabel } from './airdates';
import { probeStream } from './streaming';

const store = useLibraryStore.getState;
const warming = new Map<string, Promise<void>>();
async function warm(ep: EpisodeRow, web: boolean, signal: AbortSignal) {
  const transfer = torrentForFile(ep.file_path, store().torrents);
  const file = transfer?.files.find((f) => f.included && f.full_path === ep.file_path);
  if (!transfer || !file || !canStreamTorrent(transfer) || transfer.paused || signal.aborted) return;
  const seconds = automation().prefs.buffer;
  let job = warming.get(ep.file_path);
  if (!job) {
    const bytes = Math.min(64 * 1024 ** 2, Math.ceil((file.size * seconds) / ((ep.runtime || 45) * 60)));
    job = invoke<void>('torrent_prime', { infoHash: transfer.infoHash, fileIndex: file.index, bytes }).finally(() =>
      warming.delete(ep.file_path)
    );
    warming.set(ep.file_path, job);
  }
  await job;
  if (web && !signal.aborted) await probeStream(await resolvePlayablePathOrStream(ep.file_path));
}

export async function prepareEpisode(
  id: number,
  profile: () => Profile,
  web: boolean,
  signal: AbortSignal,
  requested?: Quality
): Promise<NextInfo> {
  const p = profile();
  const s = store();
  const current = s.episodes.find((e) => e.id === id);
  const series = current && s.series.find((t) => t.id === current.series_id);
  if (!current || !series || current.season_number < 1 || current.episode_number < 1 || p.video_access || p.maturity !== 'all') return {};
  const session = torrentForFile(current.file_path, s.torrents);
  const allowed = () => {
    const settings = automation().prefs;
    return (
      settings.prepare &&
      (session?.mode === 'stream' || settings.library) &&
      (!web || store().settings.remote_downloads) &&
      canDownload(profile(), 'tv')
    );
  };
  const authorize = () => {
    if (signal.aborted || profile().id !== p.id || !allowed()) throw Error('Preparation cancelled');
    return p.id;
  };
  const client = localMedia(() => {
    if (profile().id !== p.id) throw Error('Playback ended');
    return p.id;
  });
  const input = episodeInput(current, s.episodesBySeries.get(series.id) ?? [], s.blockedDownloads, !!series.tmdb_id);
  // Check the adjacent copy even when the catalog provider is offline.
  if (input.candidate && !input.candidate.blocked) {
    const { nextId } = await client.post<{ nextId: number | null }>('/play/next', { current: input }, { signal });
    const live = store();
    const local = nextId && live.episodesBySeries.get(series.id)?.find(e => e.id === nextId);
    if (local && !live.blockedDownloads.has(local.file_path)) return ready(local);
  }
  if (!series.tmdb_id) return {};
  const detail = await lookup({ kind: 'tv', id: series.tmdb_id });
  const guide = { status: detail.status, seasons: detail.seasons
    .filter(s => s.number === input.season || s.number === input.season + 1).map(({ number, count }) => ({ number, count })) };
  const choice = await client.post<NextInfo & { slot?: { season: number; episode: number } }>(
    '/play/next', { current: input, guide }, { signal });
  const { slot } = choice;
  if (!slot) return choice;
  const name = 'S' + slot.season + ' E' + slot.episode;
  const playable = () => {
    const live = store();
    const rows = (copies(detail, slot) as EpisodeRow[]).filter((e) => !live.blockedDownloads.has(e.file_path));
    return episodeChoices(rows).episodes[0];
  };
  async function ready(next: EpisodeRow) {
    if (signal.aborted || profile().id !== p.id) throw Error('Playback ended');
    if (automation().prefs.prepare) await warm(next, web, signal);
    if (signal.aborted || profile().id !== p.id) throw Error('Playback ended');
    return { ready: { id: next.id, label: epLabel(next) + ' · ' + next.title } };
  }
  const found = playable();
  if (found) return ready(found);
  const season = await getCatalogSeason(detail, slot.season);
  const entry = season.episodes.find((e) => e.episode_number === slot.episode && e.season_number === slot.season);
  const available = playable();
  if (available) return ready(available);
  const result = await client.post<NextInfo & { acquire?: boolean }>('/play/next', {
    current: input, guide, entry: entry ? { air_date: entry.air_date, airTime: entry.airTime } : null,
    now: Date.now(), blocked: !!copies(detail, slot).length, allowed: allowed(),
  }, { signal });
  if (result.upcoming && entry?.air_date)
    return {
      message:
        name +
        ' arrives ' +
        airDayLabel(entry.air_date) +
        (entry.airTime ? ' · ' + new Date(entry.airTime).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : ''),
      upcoming: true,
    };
  if (!result.acquire) return result;
  const q = requested ?? (web ? 'Auto' : localStorage.getItem('browse-quality:' + p.id));
  const quality = q === '4K' || q === '1080p' ? q : 'Auto';
  const group = /-([\w]+)\.[^.]+$/.exec(current.raw_filename)?.[1]?.toLowerCase();
  try {
    const hash = await acquire(detail, slot, quality, true, authorize, { signal, group });
    discardUnused(hash, signal);
  } catch (error) {
    if (signal.aborted) throw error;
    const shared = playable();
    if (shared) return ready(shared);
    if ((error as Error).name === 'NoReleaseMatch' && quality !== 'Auto')
      return {
        message: name + ' isn’t available in ' + quality + ' yet',
        retry: true,
        alternative: quality === '4K' ? '1080p' : '4K',
      };
    return { message: name + ' isn’t ready yet', retry: true };
  }
  const next = playable();
  return next ? ready(next) : { message: name + ' is connecting', retry: true };
}

// An idle session expires so saving tonight's run won't pull in a previous binge.
const viewed = new Map<string, { series: number; hashes: Set<string>; last: number }>();
const sessionKey = (profile: number, device: string) => profile + '/' + device;
const speculative = new Map<string, symbol>();
function discardUnused(hash: string, signal: AbortSignal) {
  const ticket = Symbol();
  speculative.set(hash, ticket);
  const discard = () =>
    window.setTimeout(async () => {
      if (speculative.get(hash) !== ticket) return;
      speculative.delete(hash);
      const t = store().torrents.find((t) => t.infoHash === hash);
      if (!t || t.mode !== 'stream' || t.paused || t.filePaths.length !== 1) return;
      const { removeTorrent } = await import('./torrents');
      // Recheck the cache record under the normal playback and promotion locks.
      await removeTorrent(hash, true, Date.parse(t.expiresAt ?? '')).catch(() => {});
    }, 180000);
  if (signal.aborted) discard();
  else signal.addEventListener('abort', discard, { once: true });
}
export function rememberEpisode(profile: number, id: number, device = 'local') {
  const s = store();
  const ep = s.episodes.find((e) => e.id === id);
  if (!ep) return;
  const key = sessionKey(profile, device);
  for (const [k, entry] of viewed) if (Date.now() - entry.last > 4 * 3600000) viewed.delete(k);
  const last = viewed.get(key);
  const hashes = last?.series === ep.series_id ? last.hashes : new Set<string>();
  const t = torrentForFile(ep.file_path, s.torrents);
  if (t?.mode === 'stream') {
    speculative.delete(t.infoHash);
    hashes.add(t.infoHash);
  }
  viewed.set(key, { series: ep.series_id, hashes, last: Date.now() });
}
export function streamedEpisodes(profile: number, id: number, device = 'local') {
  const s = store();
  const watched = viewed.get(sessionKey(profile, device));
  const series = s.episodes.find((e) => e.id === id)?.series_id;
  if (!watched || watched.series !== series) return [];
  return s.torrents.filter((t) => watched.hashes.has(t.infoHash) && t.mode === 'stream' && t.seriesId === series);
}
export async function keepEpisodes(profile: () => Profile, id: number, web: boolean, device = 'local') {
  const owner = profile().id;
  const authorize = () => {
    const p = profile();
    if (p.id !== owner || !canDownload(p, 'tv') || (web && !store().settings.remote_downloads)) throw Error('Downloads disabled');
    return owner;
  };
  const { keepStreamPermanently } = await import('./torrents');
  const list = streamedEpisodes(authorize(), id, device);
  if (!list.length) throw Error('No streams');
  for (const item of list) {
    await keepStreamPermanently(item.infoHash, undefined, authorize);
    if (!store().torrents.some((t) => t.infoHash === item.infoHash && t.mode === 'download')) throw Error('Check Downloads');
  }
}
