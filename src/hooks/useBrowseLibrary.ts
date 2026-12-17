import { useEffect, useMemo, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { canStreamTorrent, torrentForFile } from '../services/torrents';
import type { SearchResult } from '../services/tmdb';
import { buildMovieItem, episodeChoices, episodeTarget } from '../store/selectors';
import { useLibraryStore } from '../store/useLibraryStore';
import type { BrowseEpisodeSelection, CatalogDetail } from '../types/browse';
import type { EpisodeRow, PlayTarget, TorrentItem, TorrentMode } from '../types/media';

export interface BrowseLocal {
  target: PlayTarget | null;
  watched: boolean;
  progress: number;
  cached: boolean;
  download: { hash: string; progress: number; paused: boolean; canPlay: boolean; mode: TorrentMode } | null;
}

const missing: BrowseLocal = { target: null, watched: false, progress: 0, cached: false, download: null };
const empty: EpisodeRow[] = [];
const fraction = (n: number, total: number) => total > 0 ? Math.min(1, Math.max(0, n / total)) : 0;

// Unlike the Library, Browse can play episodes we don't own. Don't skip a gap
// in a partial season just because a later episode is already on disk.
function nextSelection(rows: EpisodeRow[], detail: CatalogDetail | null): BrowseEpisodeSelection | null {
  const regular = episodeChoices(rows).episodes.filter(e => e.season_number > 0);
  if (!regular.length) return null;
  const watched = new Set<string>();
  let last: EpisodeRow | undefined;
  for (const e of regular) {
    if (e.watched) watched.add(e.season_number + ':' + e.episode_number);
    if (!e.watched && !e.progress_seconds) continue;
    if (!last || (e.last_watched_at ?? '') >= (last.last_watched_at ?? '')) last = e;
  }
  if (last && !last.watched) return { season: last.season_number, episode: last.episode_number };
  if (!detail) return null;
  const seasons = detail.seasons.filter(s => s.number > 0 && s.count > 0).sort((a, b) => a.number - b.number);
  let first: BrowseEpisodeSelection | null = null;
  for (const { number: season, count } of seasons) {
    for (let episode = 1; episode <= count; episode++) {
      if (watched.has(season + ':' + episode)) continue;
      first ??= { season, episode };
      if (!last || season > last.season_number || (season === last.season_number && episode > last.episode_number)) {
        return { season, episode };
      }
    }
  }
  return first;
}

function transfer(path: string, torrents: TorrentItem[]): BrowseLocal['download'] {
  const t = torrentForFile(path, torrents);
  if (!t || t.finished || t.purpose === 'game') return null;
  const file = t.files.find(f => f.full_path === path);
  if (file && (!file.included || (file.size > 0 && file.downloaded_bytes >= file.size))) return null;
  return {
    hash: t.infoHash, mode: t.mode, paused: t.paused,
    progress: file?.size ? fraction(file.downloaded_bytes, file.size) : fraction(t.progressPct, 100),
    // Playing by hash alone can open a different episode in the same pack.
    canPlay: !!file?.included && t.inSession && !t.paused && !t.error && canStreamTorrent(t),
  };
}

export default function useBrowseLibrary(item: SearchResult, detail: CatalogDetail | null, pickedSeason: number | null = null) {
  const profileId = useLibraryStore(s => !s.profileGate && s.activeProfile?.maturity === 'all' ? s.activeProfile.id : null);
  const items = useLibraryStore(s => s.items);
  const owned = useMemo(() => profileId == null ? undefined : items.find(i => i.kind === item.kind && i.tmdbId === item.id),
    [items, item.kind, item.id, profileId]);
  const rows = useLibraryStore(s => owned?.kind === 'tv' ? s.episodesBySeries.get(owned.id) ?? empty : empty);
  const movies = useLibraryStore(s => owned?.kind === 'movie' ? s.movies : null);
  const torrents = useLibraryStore(s => s.torrents);
  const version = useLibraryStore(s => s.libraryVersion);
  const next = useMemo(() => nextSelection(rows, detail), [rows, detail]);
  const season = pickedSeason ?? next?.season ?? detail?.seasons[0]?.number ?? 1;
  const selected = useMemo(() => rows.filter(e => e.season_number === season), [rows, season]);
  const copies = useMemo(() => movies?.filter(m => m.tmdb_id === item.id) ?? [], [movies, item.id]);
  const paths = useMemo(() => {
    if (owned?.kind === 'movie') return copies.length ? copies.map(m => m.file_path) : owned.filePath ? [owned.filePath] : [];
    return selected.map(e => e.file_path);
  }, [copies, selected, owned]);
  const downloads = new Map(paths.map(path => [path, transfer(path, torrents)]));
  // Check only this title/season. A poll changing transfer percentages or a
  // watch-progress update shouldn't send another batch to a network drive.
  const probe = JSON.stringify(paths.filter(path => !downloads.get(path)));
  const request = useMemo(() => ({ paths: JSON.parse(probe) as string[] }), [probe, version, profileId]);
  const [checked, setChecked] = useState<{ request: typeof request; available: Set<string> }>();
  useEffect(() => {
    if (!request.paths.length) return;
    let live = true;
    void invoke<boolean[]>('check_paths', { paths: request.paths }).catch(() => []).then(ok => {
      if (live) setChecked({ request, available: new Set(request.paths.filter((_, i) => ok?.[i])) });
    });
    return () => { live = false; };
  }, [request]);
  const checking = !!request.paths.length && checked?.request !== request;
  const available = checked?.request === request ? checked.available : null;
  const blocked = new Set(paths.filter(path => !available?.has(path) && !downloads.get(path)?.canPlay));
  function local(target: PlayTarget, watched: boolean, duration: number): BrowseLocal {
    const path = target.filePath;
    return {
      target: blocked.has(path) ? null : target, watched, progress: watched ? 1 : fraction(target.startTime, duration),
      cached: torrentForFile(path, torrents)?.mode === 'stream', download: downloads.get(path) ?? null,
    };
  }
  const episodes = new Map<number, BrowseLocal>();
  for (const e of episodeChoices(selected, blocked).episodes) {
    episodes.set(e.episode_number, local(episodeTarget(e, owned ?? item), !!e.watched, e.duration_seconds || (e.runtime ?? 0) * 60));
  }
  const movie = copies.length ? buildMovieItem(copies, blocked) : owned;
  return {
    owned, next, checking,
    movie: movie?.kind === 'movie' && movie.filePath ? local({
      type: 'movie', id: movie.id, filePath: movie.filePath, startTime: movie.watched ? 0 : movie.progressSeconds, label: movie.title,
    }, movie.watched, movie.durationSeconds || (movie.runtime ?? 0) * 60) : missing,
    episode: (s: number, n: number) => s === season ? episodes.get(n) ?? missing : missing,
  };
}
