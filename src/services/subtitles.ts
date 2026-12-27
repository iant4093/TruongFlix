import { invoke } from '@tauri-apps/api/core';
import type { PlayableType, Settings, SubtitleRow } from '../types/media';
import * as db from './db';

import { normalizeLang, subtitleMatches, type SubtitleResult } from '../lib/subtitleLanguages';
export { SUBTITLE_LANGUAGES, normalizeLang, languageName, type SubtitleResult } from '../lib/subtitleLanguages';

export const subtitlesEnabled = (settings: Settings) => settings.opensubtitles_api_key.trim().length > 0;

/** What we know about the file whose subtitles we're looking for. */
export interface SubtitleTarget {
  type: PlayableType;
  id: number;
  filePath: string;
  /** Movies: the movie's TMDB id. */
  tmdbId?: number | null;
  /** Episodes: the series' TMDB id plus season/episode numbers. */
  parentTmdbId?: number | null;
  season?: number;
  episode?: number;
  fallbackQuery: string;
}

function credentials(settings: Settings) {
  return {
    apiKey: settings.opensubtitles_api_key.trim(),
    username: settings.opensubtitles_username.trim() || null,
    password: settings.opensubtitles_password || null,
  };
}

export async function verifyOpenSubtitles(apiKey: string, username?: string, password?: string) {
  return invoke<{ logged_in: boolean; allowed_downloads: number | null }>('opensubtitles_verify', {
    apiKey: apiKey.trim(),
    username: username?.trim() || null,
    password: password || null,
  });
}

/**
 * Searches OpenSubtitles using the file's moviehash (exact-release, perfectly synced matches)
 * plus the TMDB ids, falling back to a text query for unmatched files.
 */
export async function searchSubtitles(settings: Settings, target: SubtitleTarget, language: string): Promise<SubtitleResult[]> {
  const params: Record<string, string> = { languages: language };
  try {
    params.moviehash = await invoke<string>('subtitle_hash', { videoPath: target.filePath });
  } catch {
    /* tiny or unreadable file: search without the hash */
  }
  if (target.type === 'episode' && target.parentTmdbId) {
    params.parent_tmdb_id = String(target.parentTmdbId);
    if (target.season != null) params.season_number = String(target.season);
    if (target.episode != null) params.episode_number = String(target.episode);
  } else if (target.type === 'movie' && target.tmdbId) {
    params.tmdb_id = String(target.tmdbId);
  } else {
    params.query = target.fallbackQuery;
  }

  const res = await invoke<Parameters<typeof subtitleMatches>[0]>('opensubtitles_search', { apiKey: credentials(settings).apiKey, params });
  return subtitleMatches(res, language);
}

/** Save the track without changing the desktop selection when requested by a remote viewer. */
export async function downloadSubtitle(settings: Settings, target: SubtitleTarget, result: SubtitleResult, select = true) {
  const { apiKey, username, password } = credentials(settings);
  const res = await invoke<{ path: string; download_hash: string; remaining: number | null; message: string | null }>('opensubtitles_download', {
    apiKey,
    username,
    password,
    fileId: result.fileId,
    videoPath: target.filePath,
    language: result.language,
  });
  const rowId = await db.addSubtitle(target.type, target.id, {
    language: result.language,
    file_path: res.path,
    source: 'opensubtitles',
    release_name: result.release,
    hash_match: result.hashMatch,
    opensubtitles_file_id: result.fileId,
    download_hash: res.download_hash,
  });
  if (select) await db.selectSubtitle(target.type, target.id, rowId);
  return { ...res, rowId };
}

export interface LocalSubtitle {
  path: string;
  file_name: string;
  language: string | null;
}

export function listLocalSubtitles(filePath: string) {
  return invoke<LocalSubtitle[]>('list_local_subtitles', { videoPath: filePath });
}

/** Selects a subtitle file that already sits next to the video. */
export async function selectLocalSubtitle(target: SubtitleTarget, local: LocalSubtitle) {
  const rowId = await db.addSubtitle(target.type, target.id, {
    language: normalizeLang(local.language ?? 'und'),
    file_path: local.path,
    source: 'local',
    release_name: local.file_name,
    hash_match: false,
    opensubtitles_file_id: null,
  });
  await db.selectSubtitle(target.type, target.id, rowId);
}

/** Forgets a subtitle; files TruongFlix downloaded are deleted, the user's own files are kept. */
export async function removeSubtitle(row: SubtitleRow) {
  if (row.source === 'opensubtitles' && !(await db.subtitleUsedByAnotherTitle(row.file_path, row.media_type, row.media_id))) {
    await invoke('delete_subtitle_file', { path: row.file_path, downloadHash: row.download_hash ?? null });
  }
  await db.deleteSubtitle(row.id);
}
