import {playbackDetails} from './mediainfo';
import { permitsVideo,filterVideoLibrary } from '../lib/videoAccess';
import { collectionRows, tvBrowse } from '../lib/library';
import { libraryChoices, playbackChoices, profileSync } from './profileSync';
import { playbackSpeeds, type ProfilePatch } from '../lib/profileSync';
import { libraryClient } from './library';
import { revokeCatalogRequest, serverCatalog } from './serverCatalog';
import { ensureReachable } from './nas';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { useLibraryStore } from '../store/useLibraryStore';
import type { EpisodeRow, MediaItem, MovieRow, PlayTarget, Profile } from '../types/media';
import type {
  RemoteAudioTrack,
  RemoteEpisode,
  RemoteItem,
  RemoteLibrary,
  RemoteLive,
  RemoteLiveChannel,
  RemotePlayable,
  RemoteProfile,
  RemoteStream,
  RemoteSubStyle,
  RemoteSubTrack,
  RemoteTitle,
} from '../remote/types';
import * as db from './db';
import { allowedForMaturity, buildItems, continueWatching, epLabel, episodeChoices, episodeTarget, followingEpisode, formatRemaining, genreBuckets, groupEpisodes, playTargetFor, versionLabel } from '../store/selectors';
import { daysUntil } from './airdates';
import { validateMarkers } from '../lib/markerEdits';
import { blockedMessage, limitStatus } from './limits';
import { verifyPin } from './pin';
import { parseMediaInfo, parseSegments } from './mediainfo';
import { playLive, subtitleOptions } from './player';
import { holdMediaSource } from './mediaUse';
import { PROFILE_LOCKED } from '../remote/types';
import { lookupPublicScores } from '../hooks/usePublicScores';
import { getImdbId, TmdbError } from './tmdb';
import { cachedTitleRating } from './imdb';
import { ApiError, command as remoteCommand, noteController, nowPlaying, rateLimit, startOnPc, type Caller } from './remotecontrol';
import { channelKey, setLivePreferences, eventMatches, findLiveChannel, initLive, LEAGUES, loadLivePlaylists, localDate, sportsSchedule, useLiveStore } from './live';
import type { LiveChannel, LivePlaylist, LivePreferences } from '../types/live';
import {
  qualityOptions,
  downloadStatus,
  durationOf,
  planDownload,
  planStream,
  probeStream,
  qualityChoices,
  registerStream,
  releaseStream,
  remuxMode,
  resolveQuality,
  streamUrl,
  videoFormat,
} from './streaming';
import { estimateBytes, isQualityLevel, isQualityRes, type Quality } from '../lib/quality';
import type { RemoteDownload, RemoteDownloadStatus, RemoteQualities } from '../remote/types';
import { downloadSubtitle, languageName, searchSubtitles, subtitlesEnabled, type SubtitleResult, type SubtitleTarget } from './subtitles';
import { SUBTITLE_LANGUAGES } from '../lib/subtitleLanguages';
import { parseFormats, previewTime } from '../lib/clientVideo';
import { canDownload } from '../lib/downloadAccess';
import { techBadgeList } from '../components/common/TechBadges';
import { downloadBlockingPlayback, stillDownloadingMessage, resolvePlayablePathOrStream, canStreamTorrent, torrentForFile } from './torrents';
import { manageProfiles } from './profileManagement';
import { musicCatalogRoute, revokeMusicStarts } from './musicCatalogRoute';
import { endMusicSession, musicRoute, revokeMusicProfile } from './musicroute';
import { players, syncDesktop, setConnected, acceptsPlayback } from './screenPlayers';
import { endPartySession, revokePartyProfile, togetherRoute, parties } from './watchparty';
import { watchMeta } from './watchMeta';

/**
 * Answers the browser app's `/api/…` requests (forwarded by the Rust media server) with the same
 * library, profile and progress logic the desktop app uses.
 */

const UNLOCK_TTL = 12 * 3600_000;
const PIN_TRIES = 5;
const PIN_LOCKOUT = 15 * 60_000;
/** Match the server’s 32 signed-in browsers. Conversions also need an encoder slot. */
export const MAX_REMOTE_STREAMS = 32;
export const MAX_REMOTE_CONVERSIONS = 4;
/** Playback whose browser stopped reporting (closed tab, lost connection) is released after this. */
export const STREAM_IDLE_MS = 2 * 60_000;

/** Unlock keys for PIN-protected profiles: valid for 12 hours and only while the PIN is unchanged. */
type ProfileUnlock = { manage?: boolean; profile: number; pin: string; expires: number };
const unlocked = new Map<string, Map<string, ProfileUnlock>>();
/**
 * Wrong-PIN lockouts per profile, kept across restarts. Each lockout lasts four times longer than
 * the last (15 min, 1 h, 4 h, 16 h, then a day), so guessing a 4-digit PIN from a paired device
 * would take years instead of days.
 */
interface PinLock {
  fails: number[];
  strikes: number;
  until: number;
}
const PIN_LOCKS = 'tf-pin-lockouts';
const PIN_MAX_LOCK = 24 * 3600_000;
function readPinLocks(): Record<string, PinLock> {
  try {
    return JSON.parse(localStorage.getItem(PIN_LOCKS) ?? '{}') as Record<string, PinLock>;
  } catch {
    return {};
  }
}
function pinLock(profile: number): PinLock {
  return readPinLocks()[profile] ?? { fails: [], strikes: 0, until: 0 };
}
function savePinLock(profile: number, lock: PinLock | null) {
  const all = readPinLocks();
  if (lock) all[profile] = lock;
  else delete all[profile];
  try {
    localStorage.setItem(PIN_LOCKS, JSON.stringify(all));
  } catch {
    /* kept in memory only this session */
  }
}
const waitLabel = (ms: number) => {
  const minutes = Math.max(1, Math.ceil(ms / 60_000));
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? '' : 's'}`;
  const hours = Math.ceil(minutes / 60);
  return `${hours} hour${hours === 1 ? '' : 's'}`;
};
/**
 * Browser playbacks, downloads and offline viewings by token. Only the signed-in browser that
 * started one may control it. Offline viewings play a saved copy, so only they don't count
 * toward `MAX_REMOTE_STREAMS`.
 */
type StreamSummary={activityId?:string; method?:string;reason?:string;extra?:boolean;device:string;title:string;duration:number;progress?:number};
type SessionKind = 'play' | 'download' | 'offline';
interface PlaybackTools {
  target: SubtitleTarget;
  results?: { time: number; items: SubtitleResult[] };
}

function canSearchSubtitles(profile: Profile, type: SubtitleTarget['type']) {
  const { settings } = useLibraryStore.getState();
  return settings.remote_downloads && canDownload(profile, type === 'movie' ? 'movie' : 'tv') && subtitlesEnabled(settings);
}

const sessions = new Map<
  string,
  { tools?: PlaybackTools; summary?:StreamSummary;session: string; profile: number; type: 'movie' | 'episode' | 'live'; id: number; lastProgress: number; lastSeen: number; kind: SessionKind; mediaVersion?: string; convert?: boolean; conversionDone?: boolean; conversionCheck?: Promise<void>; heldBytes?: number; operation?: string; lastTime?: number; totalWatched?: number; watchWrite?: Promise<void>; releaseSource?: () => void }
>();

type CheckStream = (claim?: 'conversion' | 'started') => void;
type StreamReservation = { convert?: boolean; profile: number; expires: number; operation?: string; releaseSource?: () => void };
type HoldStreamSource = (path: string) => () => void;
const preparingStreams = new Map<string, Map<'play' | 'download', StreamReservation>>();
const cancelledOperations = new Map<string, Map<string, number>>();
const pendingPcStarts = new Map<string, Profile>();

function conversionCount() {
  let count = 0;
  for (const s of sessions.values()) if (s.convert && !s.conversionDone) count++;
  for (const jobs of preparingStreams.values()) for (const job of jobs.values()) if (job.convert) count++;
  return count;
}

// A browser can go offline while the PC finishes its MP4. Recheck only
// under pressure, without extending the browser's lease or resuming a hold.
// Concurrent starts share the checks and still claim their slots atomically.
async function refreshConversions() {
  if (conversionCount() < MAX_REMOTE_CONVERSIONS) return;
  const checks: Promise<void>[] = [];
  for (const [token, s] of sessions) {
    if (s.kind !== 'download' || !s.convert || s.conversionDone) continue;
    s.conversionCheck ??= downloadStatus(token).then(status => {
      if (status.state !== 'converting') s.conversionDone = true;
    }).catch(error => {
      // The native server expires idle files before the browser lease ends.
      if (String(error) === 'Unknown stream' && sessions.get(token) === s) stopStream(token);
    }).finally(() => { delete s.conversionCheck; });
    checks.push(s.conversionCheck);
  }
  await Promise.all(checks);
}

async function withStreamSlot<T>(caller: Caller, profile: Profile, kind: 'play' | 'download', operation: string | undefined, prepare: (check: CheckStream, holdSource: HoldStreamSource) => Promise<T>): Promise<T> {
  sweepIdleStreams();
  if (operation && cancelledOperations.get(caller.session)?.has(`${kind}:${operation}`)) throw new ApiError(409, 'This request ended.');
  const pending = preparingStreams.get(caller.session) ?? new Map();
  if (kind === 'play' && operation) {
    pending.get(kind)?.releaseSource?.();
    pending.delete(kind);
  }
  if (pending.has(kind)) throw new ApiError(409, 'This browser is already preparing a video.');
  replaceOwn(caller, kind);
  const active = [...sessions.values()].filter((s) => s.kind !== 'offline').length;
  const preparing = [...preparingStreams.values()].reduce((count, jobs) => count + jobs.size, 0);
  if (active + preparing >= MAX_REMOTE_STREAMS) throw new ApiError(429, TOO_MANY);
  const reservation: StreamReservation = { profile: profile.id, expires: Date.now() + 180_000, operation };
  pending.set(kind, reservation);
  preparingStreams.set(caller.session, pending);
  const check: CheckStream = (claim) => {
    if (!samePermissions(profile, useLibraryStore.getState().profiles.find((p) => p.id === profile.id))) {
      throw new ApiError(403, 'This profile’s permissions changed. Open it again.');
    }
    if (Date.now() >= reservation.expires || preparingStreams.get(caller.session)?.get(kind) !== reservation) throw new ApiError(409, 'This request ended. Try again.');
    // Transfer the slot to sessions in the same turn, before another start
    // can count the reservation and its active session twice.
    if (claim === 'started') pending.delete(kind);
    // Claim before the first native call so racing starts cannot oversubscribe
    // the encoder. Failed or cancelled starts release the reservation as usual.
    if (claim === 'conversion' && !reservation.convert) {
      if (conversionCount() >= MAX_REMOTE_CONVERSIONS) throw new ApiError(429, 'This PC is already converting four videos. Try a compatible original file or wait for a conversion to finish.');
      reservation.convert = true;
    }
  };
  try {
    return await prepare(check, (path) => {
      check();
      const release = holdMediaSource(path);
      if (!release) throw new ApiError(409, 'This video is being moved or removed. Try again from the library.');
      reservation.releaseSource = release;
      return release;
    });
  } catch (error) {
    reservation.releaseSource?.();
    throw error;
  } finally {
    if (pending.get(kind) === reservation) pending.delete(kind);
    if (!pending.size && preparingStreams.get(caller.session) === pending) preparingStreams.delete(caller.session);
  }
}

function cancelPreparation(caller: Caller, kind: 'play' | 'download', operation: unknown) {
  if (typeof operation !== 'string' || !/^[a-f0-9]{32}$/.test(operation)) throw new ApiError(400, 'Unknown request');
  rateLimit(caller, `${kind}-cancel`, 30, 60_000);
  const cancelled = cancelledOperations.get(caller.session) ?? new Map<string, number>();
  cancelled.set(`${kind}:${operation}`, Date.now() + 190_000);
  cancelledOperations.set(caller.session, cancelled);
  const pending = preparingStreams.get(caller.session);
  const reservation = pending?.get(kind);
  if (reservation?.operation === operation) {
    reservation.releaseSource?.();
    pending?.delete(kind);
  }
  for (const [token, s] of sessions) if (s.session === caller.session && s.kind === kind && s.operation === operation) stopStream(token);
  return { ok: true };
}

/** Ends this browser's earlier session of the same kind (one playback, one download, one offline viewing each). */
function replaceOwn(caller: Caller, kind: SessionKind) {
  for (const [token, s] of sessions) if (s.session === caller.session && s.kind === kind && !s.heldBytes) stopStream(token);
}

async function holdDownload(caller: Caller, token: string) {
  const session = ownedStream(token, caller);
  if (session?.kind !== 'download' || !session.convert) throw new ApiError(404, 'This download ended.');
  const status = await downloadStatus(token);
  if (sessions.get(token) !== session) return { ok: false };
  if (status.state !== 'converting') session.conversionDone = true;
  if (status.state === 'failed') return { ok: false };
  const budget = 8 * 1024 ** 3;
  const size = status.state === 'ready' ? status.size : budget;
  if (!size || size > budget) return { ok: false };
  let used = 0;
  for (const [otherToken, other] of sessions) {
    if (!other.heldBytes || other === session) continue;
    if (other.session === caller.session) stopStream(otherToken);
    else used += other.heldBytes;
  }
  if (used + size > budget) return { ok: false };
  session.heldBytes = size;
  session.lastSeen = Date.now();
  return { ok: true };
}

function parseQuality(v: unknown): Partial<Quality> | undefined {
  if (v == null) return undefined;
  const q = (typeof v === 'object' ? v : {}) as Record<string, unknown>;
  if (!isQualityRes(q.res)) throw new ApiError(400, 'Unknown quality');
  if (q.level == null) return { res: q.res };
  if (!isQualityLevel(q.level)) throw new ApiError(400, 'Unknown quality');
  return { res: q.res, level: q.level };
}

function conversionError(error: unknown): never {
  if (error === 'Dolby Vision reshaping unavailable') {
    throw new ApiError(409, 'This server cannot convert Dolby Vision Profile 5. Choose an HDR10 or SDR version.');
  }
  throw error;
}

function requireConversionSupport(formats: string[], options: { format: string }) {
  if (options.format !== 'direct' && !formats.includes('mp4:h264:aac')) {
    throw new ApiError(409, 'This browser cannot play the video format this PC can provide.');
  }
}

function parseType(v: unknown): 'movie' | 'episode' {
  if (v === 'movie' || v === 'episode') return v;
  throw new ApiError(400, 'Unknown title type');
}

function mimeFor(path: string) {
  const e = path.split('.').pop()?.toLowerCase();
  return e === 'webm' ? 'video/webm' : e === 'mkv' ? 'video/x-matroska' : 'video/mp4';
}

const key = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');

function samePermissions(before: Profile, after: Profile | undefined) {
  return before.video_access===after?.video_access && before.role===after?.role && before.pin === after?.pin && before.maturity === after?.maturity && before.daily_limit === after?.daily_limit
    && before.bedtime === after?.bedtime && before.wake_time === after?.wake_time;
}

function revokeProfile(profile: number) {
  players.dropProfile(profile);
  for (const grants of unlocked.values()) {
    for (const [id,grant] of grants) if (grant.profile === profile) grants.delete(id);
  }
  void invoke('revoke_device_links', { profile }).catch(() => {});
  revokeCatalogRequest({ profile });
  void invoke('music_revoke_private_cover_grants', { profile }).catch(() => {});
  for (const [token, s] of sessions) if (s.profile === profile) stopStream(token);
  for (const [session, pending] of preparingStreams) {
    for (const [kind, grant] of pending) if (grant.profile === profile) {
      grant.releaseSource?.();
      pending.delete(kind);
    }
    if (!pending.size) preparingStreams.delete(session);
  }
  revokeMusicStarts({ profile });
  revokeMusicProfile(profile);
  revokePartyProfile(profile);
}

async function assertLibrary(generation: unknown) {
  if (typeof generation !== 'string' || generation !== await db.recoveryGeneration()) {
    // Older browser players also treat 403 as an explicit refusal and keep the local file closed.
    throw new ApiError(403, 'This save belongs to a different library. Open the profile again and download a new copy.');
  }
}

function profileFor(caller: Caller, id: unknown, unlock: unknown, missingStatus = 404, management = false): Profile {
  const profile = useLibraryStore.getState().profiles.find((p) => p.id === Number(id));
  if (!profile) throw new ApiError(missingStatus, 'Unknown profile');
  if (profile.pin) {
    const entry = unlocked.get(caller.session)?.get(String(unlock ?? ''));
    if (!entry || !!entry.manage !== management || entry.profile !== profile.id || entry.expires < Date.now() || entry.pin !== profile.pin) throw new ApiError(403, PROFILE_LOCKED);
  }
  return profile;
}

async function libraryFor(profile: Profile, scope?: db.LibraryScope) {
  const { movies, series, episodes } = filterVideoLibrary(await db.loadLibrary(profile.id, scope),profile);
  const bySeries = groupEpisodes(episodes);
  const items = buildItems(movies, series, bySeries, useLibraryStore.getState().incompleteFiles).filter((i) => allowedForMaturity(i, profile.maturity));
  return { movies, episodes, bySeries, items };
}

/** Whether the profile may see a movie (any version) or an episode (via its show's rating). */
function allowedTitle(items: MediaItem[], episodes: EpisodeRow[], type: 'movie' | 'episode', id: number) {
  if (type === 'movie') return items.some((i) => i.kind === 'movie' && (i.id === id || i.versions.some((v) => v.id === id)));
  const episode = episodes.find((e) => e.id === id);
  return !!episode && items.some((i) => i.kind === 'tv' && i.id === episode.series_id);
}

type MediaIdentity = {
  certification: string | null;
  file_path: string;
  file_mtime: number;
  file_size: number | null;
  tmdb_id: number | null;
  title: string;
  series_tmdb_id?: number | null;
  season_number?: number;
  episode_number?: number;
};

async function mediaIdentity(type: 'movie' | 'episode', id: number) {
  if (!Number.isFinite(id)) return null;
  const conn = await db.getDb();
  const [row] = await conn.select<MediaIdentity[]>(
    type === 'movie'
      ? 'SELECT certification, file_path, file_mtime, file_size, tmdb_id, title FROM movies WHERE id = $1'
      : `SELECT s.certification, e.file_path, e.file_mtime, e.file_size, e.tmdb_episode_id AS tmdb_id, e.title,
           s.tmdb_id AS series_tmdb_id, e.season_number, e.episode_number
         FROM episodes e JOIN tv_series s ON s.id = e.series_id WHERE e.id = $1`,
    [id],
  );
  return row ?? null;
}

function allowsMedia(profile: Profile, media: MediaIdentity) {
  return permitsVideo(profile,media.file_path) && allowedForMaturity({ certification: media.certification || null } as MediaItem, profile.maturity);
}

async function mediaVersion(media: MediaIdentity) {
  const identity = JSON.stringify([media.tmdb_id ?? media.title, media.series_tmdb_id, media.season_number, media.episode_number, media.file_mtime, media.file_size]);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(identity)));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

type SourceIdentity = { fingerprint: string | null; size: number; mtime: number };

async function observeSource(path: string): Promise<SourceIdentity | null> {
  const [file] = await invoke<(SourceIdentity | null)[]>('scan_file_identities', { paths: [path] }).catch(() => null) ?? [];
  return file ?? null;
}

function sourceVersion(file: SourceIdentity | null) {
  return file ? `${file.size}:${file.fingerprint ?? file.mtime}` : undefined;
}

const SAVE_CHANGED = 'This saved video no longer matches the library. Delete it and download it again.';

async function assertMedia(media: MediaIdentity, version: unknown, file: unknown, verifySource: boolean) {
  if (typeof version !== 'string' || version !== await mediaVersion(media)) throw new ApiError(403, SAVE_CHANGED);
  if (verifySource && typeof file === 'string') {
    // A disconnected drive does not prevent playing a saved copy of the verified catalog entry.
    const current = sourceVersion(await observeSource(media.file_path));
    if (current && current !== file) throw new ApiError(403, SAVE_CHANGED);
  }
}

function ownedStream(token: unknown, caller: Caller) {
  const entry = sessions.get(String(token ?? ''));
  return entry && entry.session === caller.session ? entry : null;
}

/** These IDs can stop an activity with owner authorization but cannot fetch media. */
async function remoteAdmin(caller:Caller, path:string, body:Record<string,unknown>, authorize:()=>Profile) {
  const profile=authorize();
  if(profile.role!=='admin' || profile.maturity!=='all')throw new ApiError(403,'Choose the owner profile.');
  const check=()=>{
    if(!samePermissions(profile,authorize()))throw new ApiError(403,PROFILE_LOCKED);
  };
  if(path==='/admin/status') {
    rateLimit(caller,'server-status',40,60_000);
    const [cpu,used,total,sent]=(await invoke<number[]>('server_usage').catch(()=>[])) ?? [];
    check();
    const state=useLibraryStore.getState();
    const streams=Array.from(sessions.values()).flatMap(stream=>{
      const info=stream.summary;
      if(!info || stream.kind==='offline' || stream.type==='live')return [];
      info.activityId ??= crypto.randomUUID();
      return [{id:info.activityId,profile:state.profiles.find(p=>p.id===stream.profile)?.name ?? 'Profile',
        title:info.title,device:info.device,kind:stream.kind,converted:!!stream.convert && info.method !== 'Remux · HLS',
        progress:Math.max(0,Math.min(1,info.progress ?? (info.duration?(stream.lastTime??0)/info.duration:0))),
        method:info.method,reason:info.reason}];
    });
    return {streams,cpu,used,total,sent,scanning:state.scan.running,videoCount:state.movies.length+state.episodes.length};
  }
  if(path==='/admin/stop') {
    if(typeof body.id!=='string' || !body.id)throw new ApiError(400,'Choose a stream.');
    const entry=[...sessions].find(([,s])=>s.summary?.activityId===body.id);
    if(!entry)throw new ApiError(404,'This stream has already ended.');
    stopStream(entry[0]);
    return {ok:true};
  }
  if(path==='/admin/scan') {
    rateLimit(caller,'admin-scan',2,60_000);
    const {runScan}=await import('./scanner');
    check();
    if(!useLibraryStore.getState().scan.running) void runScan({quiet:true}).catch(e=>console.warn('[scan]',e));
    return {ok:true};
  }
  if(path==='/admin/markers') {
    rateLimit(caller,'admin-markers',30,60_000);
    const type=parseType(body.type), id=positiveId(body.id);
    const {movies,episodes,items}=await libraryFor(profile,{type,id});
    const row=(type==='movie'?movies:episodes).find(r=>r.id===id);
    if(!row || !allowedTitle(items,episodes,type,id))throw new ApiError(404,'Not found');
    const duration=Array.from(sessions.values()).find(s=>s.session===caller.session && s.profile===profile.id &&
      s.type===type && s.id===id && s.kind==='play' && !s.summary?.extra)?.summary?.duration || durationOf(row);
    const segments=validateMarkers(body.segments,duration);
    if(!segments)throw new ApiError(400,'Keep each marker inside the video, with no overlaps.');
    check();
    await db.setSegments(type==='movie'?'movies':'episodes',id,segments);
    await useLibraryStore.getState().reload();
    return {segments};
  }
  throw new ApiError(404,'Unknown server action.');
}

export function serverActivity(){
 const state=useLibraryStore.getState();
 if(state.profileGate||state.activeProfile?.role!=='admin'||state.activeProfile.maturity!=='all')return [];
 return [...sessions.entries()].flatMap(([token,s])=>{
  if(!s.summary)return [];
  const info=s.summary;
  return [{profile:state.profiles.find(p=>p.id===s.profile)?.name,device:info.device,title:info.title,kind:s.kind,
    method:info.method,reason:info.reason,converted:s.convert && info.method !== 'Remux · HLS',progress:info.progress??(info.duration?(s.lastTime??0)/info.duration:0),
    stop:()=>{
     const current=useLibraryStore.getState();
     if(current.activeProfile?.role==='admin'&&current.activeProfile.maturity==='all'&&!current.profileGate&&sessions.get(token)===s)stopStream(token)
    }
  }]
 });
}

const preparingNext = new Map<string, AbortController>();
function stopStream(token: string) {
  preparingNext.get(token)?.abort();
  preparingNext.delete(token);
  sessions.get(token)?.releaseSource?.();
  sessions.delete(token);
  releaseStream(token);
}

/** Releases playback nobody has reported progress for in a while (abandoned tabs). */
/** Downloads wait longer: a phone that's locked mid-download stops checking in for a while. */
export const DOWNLOAD_IDLE_MS = 30 * 60_000;

export function sweepIdleStreams(now = Date.now()) {
  for (const [session, pending] of preparingStreams) {
    for (const [kind, grant] of pending) {
      if (now < grant.expires) continue;
      grant.releaseSource?.();
      pending.delete(kind);
    }
    if (!pending.size) preparingStreams.delete(session);
  }
  for (const [session, cancelled] of cancelledOperations) {
    for (const [operation, expires] of cancelled) if (now >= expires) cancelled.delete(operation);
    if (!cancelled.size) cancelledOperations.delete(session);
  }
  for (const [token, s] of [...sessions]) if (now - s.lastSeen > (s.kind === 'download' ? DOWNLOAD_IDLE_MS : STREAM_IDLE_MS)) stopStream(token);

}

/** Ends playback that belonged to a browser that was signed out. */
export function endRemoteSession(session: string) {
  players.drop(session);
  revokeCatalogRequest({ session });
  unlocked.delete(session);
  for (const grant of preparingStreams.get(session)?.values() ?? []) grant.releaseSource?.();
  preparingStreams.delete(session);
  cancelledOperations.delete(session);
  pendingPcStarts.delete(session);
  for (const [token, s] of [...sessions]) if (s.session === session) stopStream(token);
  revokeMusicStarts({ session });
  endMusicSession(session);
  endPartySession(session);
}

/** "S3:E2 · Mar 4" for the next episode to air (today or later). */
function nextAirLabel(i: MediaItem): string | null {
  const n = i.nextEpisode;
  if (!n?.air_date) return null;
  const when = new Date(`${n.air_date}T12:00:00`);
  if (Number.isNaN(when.getTime())) return null;
  if (daysUntil(n.air_date) < 0) return null; // already aired
  return `S${n.season}:E${n.episode} · ${when.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}`;
}

function lite(i: MediaItem, extra: Partial<RemoteItem> = {}): RemoteItem {
  return {
    key: i.key, lastWatchedAt:i.lastWatchedAt,metadata:i.metadata,libraries:i.libraries,
    tmdbId: i.tmdbId,
    kind: i.kind,
    title: i.title,
    year: i.year,
    overview: i.overview,
    poster: i.poster,
    backdrop: i.backdrop,
    logo: i.logo,
    certification: i.certification,
    imdbId: i.imdbId,
    imdbRating: i.imdbRating,
    rtScore: i.rtScore,
    metacritic: i.metacritic,
    stinger: i.stinger,
    runtime: i.runtime,
    seasonCount: i.seasonCount,
    genres: i.genres,
    tagline: i.tagline,
    myList: i.myList,
    watched: i.watched,
    imdbVotes: i.imdbVotes,
    badges: techBadgeList(i.tech, false, true),
    status: i.kind === 'tv' ? i.tmdbStatus : null,
    nextAir: i.kind === 'tv' ? nextAirLabel(i) : null,
    ...extra,
  };
}

/** Up to nine titles from the library that share this one's genres (the desktop's More Like This). */
function similarTo(item: MediaItem, items: MediaItem[]): MediaItem[] {
  const mine = new Set(genreBuckets(item.genres));
  if (!mine.size) return [];
  return items
    .filter((i) => i.key !== item.key && i.matched)
    .map((i) => ({ i, score: genreBuckets(i.genres).filter((g) => mine.has(g)).length * 10 + (i.kind === item.kind ? 3 : 0) + i.voteAverage / 2 }))
    .filter((x) => x.score >= 10)
    .sort((a, b) => b.score - a.score)
    .slice(0, 9)
    .map((x) => x.i);
}

// Paired devices often reconnect together. Share only overlapping Home reads
// for the same profile object, after each caller has passed its own PIN check.
const homeReads = new WeakMap<Profile, Promise<RemoteLibrary>>();
function library(profile: Profile): Promise<RemoteLibrary> {
  const current = homeReads.get(profile);
  if (current) return current;
  const read = buildLibrary(profile).finally(() => homeReads.delete(profile));
  homeReads.set(profile, read);
  return read;
}

async function buildLibrary(profile: Profile, catalog?: Awaited<ReturnType<typeof libraryFor>>): Promise<RemoteLibrary> {
  const { items, bySeries } = catalog ?? await libraryFor(profile);
  const newest = [...items].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const cw = continueWatching(items, bySeries, useLibraryStore.getState().incompleteFiles).map((e) =>
    lite(e.item, {
      progress: e.progress,
      hint: [e.episode ? epLabel(e.episode) : '', e.target.startTime > 0 ? formatRemaining(e.remainingSeconds) : 'Next Up'].filter(Boolean).join(' · '),
    }),
  );
  // Home rows hold a screenful or two each: the TV, Movies and genre rows used to repeat the whole
  // library (several MB for a big one, re-sent on every return to Home), which phones choked on.
  // The full list is `all`, used by the TV and Movies tabs and search.
  const ROW = 40;
  const rows = [
    { title: 'Continue Watching', items: cw },
    { title: 'My List', items: items.filter((i) => i.myList).map((i) => lite(i)) },
    { title: 'Recently Added', items: newest.slice(0, 24).map((i) => lite(i)) },
    { title: 'TV Shows', items: newest.filter((i) => i.kind === 'tv').slice(0, ROW).map((i) => lite(i)) },
    { title: 'Movies', items: newest.filter((i) => i.kind === 'movie').slice(0, ROW).map((i) => lite(i)) },
  ];
  const genres = new Map<string, MediaItem[]>();
  for (const i of items) {
    for (const g of genreBuckets(i.genres)) {
      const list = genres.get(g);
      if (list) list.push(i);
      else genres.set(g, [i]);
    }
  }
  for (const [g, list] of [...genres.entries()].sort((a, b) => b[1].length - a[1].length).slice(0, 6)) {
    rows.push({ title: g, items: [...list].sort((a, b) => b.voteAverage - a.voteAverage).slice(0, ROW).map((i) => lite(i)) });
  }
  const withArt = items.filter((i) => i.backdrop && i.overview);
  return {
    featured: withArt.length ? lite(withArt[Math.floor(Math.random() * withArt.length)]) : null,
    rows: rows.filter((r) => r.items.length),
    all: items.map((i) => lite(i)),
  };
}

function playable(target: { type: 'movie' | 'episode'; id: number; startTime: number; label: string } | null): RemotePlayable | null {
  return target ? { type: target.type, id: target.id, label: target.label, resume: target.startTime } : null;
}

function episodeProgress(episode: EpisodeRow) {
  const duration = episode.duration_seconds || (episode.runtime ?? 0) * 60;
  return {
    id: episode.id,
    progress: episode.watched ? 1 : duration && episode.progress_seconds ? episode.progress_seconds / duration : 0,
    watched: !!episode.watched,
  };
}

async function title(profile: Profile, itemKey: string): Promise<RemoteTitle> {
  const match = /^(movie|tv)-(\d+)$/.exec(itemKey);
  if (!match) throw new ApiError(404, 'Not found');
  const type = match[1] === 'tv' ? 'tv' : 'movie';
  const id = Number(match[2]);
  const { items, bySeries, movies } = await libraryFor(profile, { type, id });
  const item = items.find((i) => i.key === itemKey || (type === 'movie' && i.versions.some((v) => v.id === id)));
  if (!item) throw new ApiError(404, 'Not found');
  const blocked = useLibraryStore.getState().incompleteFiles;
  const { episodes: choices, versions } = episodeChoices(item.kind === 'tv' ? (bySeries.get(item.id) ?? []) : [], blocked);
  const episodes: RemoteEpisode[] = choices.map((e) => ({
    ...episodeProgress(e),
    season: e.season_number,
    episode: e.episode_number,
    title: e.title,
    overview: e.overview,
    still: e.still_path,
    runtime: e.runtime,
    versions: versions.get(e.id)?.map((copy) => ({ ...episodeProgress(copy), label: versionLabel(copy) })),
  }));
  const cast = item.cast.filter((c) => !c.job);
  const crew = item.cast.filter((c) => c.job === 'Director' || c.job === 'Creator');
  const candidates = profile.video_access || useLibraryStore.getState().activeProfile?.video_access
    ? (await libraryFor(profile)).items
    : useLibraryStore.getState().allItems.filter((candidate) => allowedForMaturity(candidate, profile.maturity));
  const related = (candidate: MediaItem) => lite(candidate, { myList: false, watched: false });
  const parts = item.kind === 'movie' && item.collectionId ? candidates.filter((i) => i.kind === 'movie' && i.collectionId === item.collectionId) : [];
  const ratings: Record<number, number> = {};
  for (const [season, r] of Object.entries(item.imdbSeasons ?? {})) if (r?.rating) ratings[Number(season)] = r.rating;
  return {
    item: lite(item),
    versions: item.kind === 'movie' && item.versions.length > 1 ? item.versions.flatMap(v => {
      const row = movies.find(m=>m.id===v.id);
      if (!row || blocked.has(v.filePath)) return [];
      const length = durationOf(row);
      return [{id:v.id,label:v.label,watched:!!row.watched,progress:row.watched ? 1 : length ? row.progress_seconds/length : 0}];
    }) : undefined,
    cast: cast.slice(0, 6).map((c) => c.name),
    play: playable(playTargetFor(item, bySeries, blocked)),
    episodes,
    people: cast.slice(0, 16).map((c) => ({ id: c.id, name: c.name, role: c.character || null, photo: c.profile_path ?? null })),
    crew: crew.map((c) => ({ name: c.name, role: c.job ?? null, photo: c.profile_path ?? null })),
    seasonRatings: ratings,
    similar: similarTo(item, candidates).map(related),
    collection: parts.length > 1 ? { name: item.collectionName ?? 'Collection', items: parts.sort((a, b) => (a.year ?? 0) - (b.year ?? 0)).slice(0, 24).map(related) } : null,
  };
}

function channelTag(channels: number | null): string | null {
  if (!channels) return null;
  if (channels >= 8) return '7.1';
  if (channels >= 6) return '5.1';
  if (channels === 2) return 'Stereo';
  if (channels === 1) return 'Mono';
  return `${channels}ch`;
}

interface PlayOptions {
  native?: boolean;
  alternate?:string;
  forceConversion?: boolean;
  audioDelay?: number;
  subDelay?: number;
  noBFrames?: boolean;
  startAtFrame?: boolean;
  serverSpeed?: number | 'profile';
  start?: number;
  aid?: number;
  sid?: number;
  subtitleId?: number;
  subStyle?: Partial<RemoteSubStyle>;
  quality?: Partial<Quality>;
  operation?: string;
  formats: string[];
}

const TOO_MANY = 'Too many devices are watching or downloading right now. Stop on another device and try again.';

/** Title, episode line, next episode and credits-scene hint shown with a playback or download. */
function describe(row: MovieRow | EpisodeRow, type: 'movie' | 'episode', items: MediaItem[], bySeries: Map<number, EpisodeRow[]>) {
  let titleText = row.title;
  let subtitle: string | null = null;
  let next: RemotePlayable | null = null;
  let stinger: RemoteStream['stinger'] = null;
  let itemKey: string | null = null;
  if (type === 'episode') {
    const e = row as EpisodeRow;
    const show = items.find((i) => i.kind === 'tv' && i.id === e.series_id);
    titleText = show?.title ?? e.title;
    itemKey = show?.key ?? null;
    subtitle = `${epLabel(e)} · ${e.title}`;
    const list = bySeries.get(e.series_id) ?? [];
    const n = followingEpisode(e, list, useLibraryStore.getState().incompleteFiles);
    if (n && (n.season_number === e.season_number || !show?.tmdbId)) next = { type: 'episode', id: n.id, label: `${epLabel(n)} · ${n.title}`, resume: -1 };
  } else {
    const m = row as MovieRow;
    itemKey = items.find((i) => i.kind === 'movie' && (i.id === m.id || i.versions.some((v) => v.id === m.id)))?.key ?? null;
    if (m.stinger === 'during' || m.stinger === 'after' || m.stinger === 'both') stinger = m.stinger;
  }
  return { title: titleText, subtitle, next, stinger, itemKey };
}

async function play(caller: Caller, profile: Profile, type: 'movie' | 'episode', id: number, opts: PlayOptions, check: CheckStream, holdSource: HoldStreamSource): Promise<RemoteStream> {
  const st = await limitStatus(profile);
  if (st.blocked) throw new ApiError(403, blockedMessage(profile, st.blocked));
  const { movies, episodes, bySeries, items } = await libraryFor(profile, { type, id });
  const row: MovieRow | EpisodeRow | undefined = type === 'movie' ? movies.find((m) => m.id === id) : episodes.find((e) => e.id === id);
  if (!row || !allowedTitle(items, episodes, type, id)) throw new ApiError(404, 'Not found');

  const { settings, incompleteFiles } = useLibraryStore.getState();
  const partial = incompleteFiles.has(row.file_path);
  const transfer = partial && torrentForFile(row.file_path, useLibraryStore.getState().torrents);
  if (partial && (!transfer || !canStreamTorrent(transfer) || transfer.paused ||
      !transfer.files.some(f => f.included && f.full_path === row.file_path)))
    throw new ApiError(409, stillDownloadingMessage(row.title));
  const releaseSource = holdSource(row.file_path);
  if (!partial && !(await ensureReachable(row.file_path, true))) throw new ApiError(503, 'The PC couldn’t reconnect to the network folder.');
  check();
  const alternate=opts.alternate?await (await import('./companions')).companion(row.file_path,opts.alternate):undefined;
  const extra=!!alternate&&!alternate.optimized;
  if(extra&&profile.maturity!=='all')throw new ApiError(403,'Extra unavailable');
  const source = alternate?alternate.path:partial ? await resolvePlayablePathOrStream(row.file_path) : row.file_path;
  const probe = await probeStream(source).catch(() => null);
  const defaultAudio = probe?.audio.find((a) => a.selected) ?? probe?.audio.find((a) => a.default) ?? probe?.audio[0] ?? null;
  const prefs = await playbackChoices(profile);
  const trackScope = 'series_id' in row ? 'tv-' + row.series_id : 'movies';
  const pref = extra ? undefined : prefs.languages?.[trackScope];
  const preferredAudio = pref?.audio && probe?.audio.find(a => a.lang?.toLowerCase() === pref.audio?.toLowerCase());
  const preferredSub = pref?.sub && probe?.subs.find(s => s.lang?.toLowerCase() === pref.sub?.toLowerCase());
  const chosenAid = opts.aid != null && opts.aid > 0 ? opts.aid : ((preferredAudio || defaultAudio)?.id ?? null);

  const registeredId = 2147483647;
  const requested = opts.subtitleId && !extra && !partial
    ? (await db.listSubtitles(type, id)).find((s) => s.id === opts.subtitleId) : undefined;
  if (opts.subtitleId && !requested) throw new ApiError(404, 'Subtitle unavailable');
  const savedPath = extra ? null : requested?.file_path ?? await db.getSelectedSubtitlePath(type, id).catch(() => null);
  const matching = savedPath ? probe?.subs.find((sub) => sub.external_filename === savedPath) : undefined;
  const registered = savedPath && !matching
    && (await invoke<boolean[]>('check_paths', { paths: [savedPath] }).catch(() => []))?.[0] ? savedPath : null;
  let chosenSid = 0;
  if (opts.sid != null) {
    chosenSid = opts.sid === registeredId ? (matching?.id ?? (registered ? registeredId : 0)) : Math.max(0, opts.sid);
  } else if (requested) {
    if (!matching && !registered) throw new ApiError(404, 'Subtitle unavailable');
    chosenSid = matching?.id ?? registeredId;
  } else if (pref?.sub === 'off' && trackScope !== 'movies') {
    chosenSid = 0;
  } else if (preferredSub) {
    chosenSid = preferredSub.id;
  } else if (matching) {
    chosenSid = matching.id;
  } else if (registered) {
    chosenSid = registeredId;
  } else {
    const def = probe?.subs.find((s) => s.selected) ?? probe?.subs.find((s) => s.forced && s.default);
    chosenSid = def?.id ?? 0;
  }

  const subStyle: RemoteSubStyle = {
    size: opts.subStyle?.size ?? prefs.subStyle?.size ?? settings.subtitle_style.size,
    background: opts.subStyle?.background ?? prefs.subStyle?.background ?? settings.subtitle_style.background,
  };
  const mpvSubStyle = subtitleOptions({ ...settings.subtitle_style, ...subStyle });

  const defaultAid = defaultAudio?.id ?? null;
  // Direct-play metadata may be stale or omit the transfer function entirely.
  const renderedSpeed = opts.serverSpeed === 'profile' ? (prefs.speed ?? 1) : (opts.serverSpeed ?? 1);
  const delay = (value?: number) => typeof value === 'number' && Number.isFinite(value) ? Math.min(10,Math.max(-10,value)) : 0;
  const audioDelay = delay(opts.audioDelay);
  const subDelay = chosenSid > 0 ? delay(opts.subDelay) : 0;
  const forceConvert = !!audioDelay || !!subDelay || renderedSpeed !== 1 || extra||partial || opts.forceConversion || probe?.colour === 'hdr' || probe?.colour === 'dolbyvision';
  const needsConversion = forceConvert || chosenSid > 0 || (chosenAid != null && defaultAid != null && chosenAid !== defaultAid);
  const playbackRow=alternate?{...row,file_path:source,file_size:null,hdr_format:null,segments:null,media_info:extra?null:JSON.stringify({duration:probe?.duration,width:probe?.width,height:probe?.height,video_codec:'h264',audio:[{codec:'aac',default:true}],subs:[]})}:row;
  const choices = qualityChoices(playbackRow, needsConversion, opts.formats);
  const native = !!opts.native && !alternate && !partial && !opts.forceConversion;
  const remux = !native && !alternate && !opts.noBFrames && !forceConvert && !chosenSid && !choices.asIs
    ? remuxMode(row, opts.formats, chosenAid) : undefined;
  if (remux || native) choices.default = { res: 'original', level: 'high' };
  const quality = native ? choices.default : resolveQuality(opts.quality ?? prefs.playQuality, choices);
  const plan: import('../lib/streamPlan').StreamOptions = native
    ? {format:'direct', width:0,height:0,tone_map:false,aid:null,sid:null,sub_style:[]}
    : planStream(playbackRow, 'browser', {
    formats: opts.formats,
    forceConvert,
    aid: chosenAid,
    defaultAid,
    sid: chosenSid,
    subStyle: mpvSubStyle,
    quality,
  });
  if (plan.format === 'hls' && quality.res === 'original' && remux) plan.remux = remux;
  requireConversionSupport(opts.formats, plan);
  if (native) {
    const subtitles: Record<string, string> = {};
    const add = (id: number, file?: string | null) => {
      const ext = file?.match(/\.(srt|ass|ssa|vtt)$/i)?.[1];
      if (file && ext && Object.keys(subtitles).length < 16) subtitles['sub-' + id + '.' + ext.toLowerCase()] = file;
    };
    add(registeredId, registered);
    for (const sub of probe?.subs ?? []) add(sub.id, sub.external_filename);
    plan.native_subs = subtitles;
  }
  if (audioDelay) plan.audio_delay = audioDelay;
  if (subDelay) plan.sub_delay = subDelay;
  if (opts.noBFrames && plan.format === 'hls') plan.no_b_frames = true;
  if (renderedSpeed !== 1 && plan.format === 'hls') {
    plan.hls_speed = renderedSpeed;
    plan.no_b_frames = true;
  }
  if (!native && chosenSid === registeredId && registered) {
    plan.sid = null;
    plan.subtitle_file = registered;
  }
  const media = await mediaIdentity(type, id);
  if (!media || !allowsMedia(profile, media) || media.file_path !== row.file_path) throw new ApiError(404, 'Not found');
  const version = await mediaVersion(media);
  const convert = plan.format !== 'direct';
  if (convert) await refreshConversions();
  check(convert ? 'conversion' : undefined);
  const resume = opts.start != null ? Math.max(0, opts.start) : row.watched ? 0 : row.progress_seconds;
  if (opts.startAtFrame && plan.format === 'hls' && Number.isFinite(resume) && resume > 0) plan.hls_origin = resume;
  const openStream = async () => {
    const token = await registerStream(source, { ...plan }, caller.session).catch(conversionError);
    try {
      check();
      const url = await streamUrl(token, plan.format === 'direct' ? 0 : resume);
      check();
      return {token, url};
    } catch (e) {
      releaseStream(token);
      throw e;
    }
  };
  // A missing helper, bad track mapping or unusable first keyframe can still
  // play with the normal compatibility encoder. Keep the original reservation.
  const {token, url} = await openStream().catch(e => {
    if (!plan.remux) throw e;
    check();
    delete plan.remux;
    return openStream();
  });
  try { check('started'); } catch (error) { releaseStream(token); throw error; }
  const series = 'series_id' in row ? items.find(i => i.kind === 'tv' && i.id === row.series_id) : undefined;
  const tools: PlaybackTools | undefined = extra || partial ? undefined : {
    target: {
      type, id, filePath: source, fallbackQuery: series?.title ?? row.title,
      ...('series_id' in row
        ? { parentTmdbId: series?.tmdbId, season: row.season_number, episode: row.episode_number }
        : { tmdbId: row.tmdb_id }),
    },
  };
  const method = plan.remux === 'copy' ? 'Remux · HLS' : plan.remux === 'audio' ? 'Audio conversion · HLS' :
    convert ? 'Converted · HLS' : 'Direct play';
  const reason = plan.remux === 'copy' ? 'Original video and audio' :
    plan.remux === 'audio' ? 'Original video, AAC audio' :
    !convert ? '' : extra ? 'Bonus video compatibility' :
    audioDelay || subDelay ? 'Timing adjustment' : renderedSpeed !== 1 ? 'Playback speed' :
    partial ? 'Download in progress' : chosenSid ? 'Rendered subtitles' : chosenAid !== defaultAid ? 'Alternate audio' :
    plan.tone_map ? 'HDR conversion' : opts.forceConversion ? 'Device requested conversion' :
    !choices.asIs ? 'Unsupported source format' : 'Selected quality';
  sessions.set(token, { tools, session: caller.session, profile: profile.id, type, id, lastProgress: Date.now(), lastSeen: Date.now(), kind: 'play',summary:{method,reason,extra,device:caller.device,title:alternate?.label??row.title,duration:probe?.duration||durationOf(row)}, convert, mediaVersion: version, releaseSource, operation: opts.operation });

  const { title: titleText, subtitle, next, stinger } = describe(row, type, items, bySeries);

  const audioTracks: RemoteAudioTrack[] = (probe?.audio ?? []).map((a) => ({
    id: a.id, lang: a.lang,
    label: a.lang ? languageName(a.lang) : a.title || `Track ${a.id}`,
    detail: [a.lang ? a.title : null, channelTag(a.channels)].filter(Boolean).join(' · ') || null,
    selected: a.id === chosenAid,
  }));

  const subTracks: RemoteSubTrack[] = (probe?.subs ?? []).map((s) => ({
    id: s.id, lang: s.lang,
    label: s.lang ? languageName(s.lang) : s.title || `Subtitles ${s.id}`,
    detail: [s.lang ? s.title : null, s.forced ? 'Forced' : null, s.external ? 'Downloaded' : null].filter(Boolean).join(' · ') || null,
    selected: s.id === chosenSid,
  }));

  if (registered) subTracks.push({
    id: registeredId, lang: requested?.language, label: requested?.language ? languageName(requested.language) : 'Downloaded subtitle',
    detail: 'Downloaded', selected: chosenSid === registeredId,
  });

  if (native) {
    for (const name of Object.keys(plan.native_subs ?? {})) {
      const sub = subTracks.find(track => name.startsWith('sub-' + track.id + '.'));
      if (sub) sub.url = '/stream/' + token + '/' + name;
    }
  }
  const chapters = probe?.chapters?.length ? probe.chapters : (parseMediaInfo(row.media_info)?.chapters ?? []);
  const segments = parseSegments(extra?null:row.segments).map(({ kind, start: s, end }) => ({ kind, start: s, end }));
  const duration = probe?.duration || durationOf(row);
  let keepEpisodes = false;
  if (type === 'episode' && settings.remote_downloads && profile.maturity === 'all') {
    const episodes = await import('./nextEpisode');
    episodes.rememberEpisode(profile.id,id,caller.session);
    keepEpisodes = canDownload(profile,'tv') && !!episodes.streamedEpisodes(profile.id,id,caller.session).length;
  }

  return {
    token,
    previews: !!tools && duration > 0,
    ...(tools && canSearchSubtitles(profile, type) && {
      subtitleLanguage: settings.subtitle_language || 'en', subtitleLanguages: SUBTITLE_LANGUAGES,
    }),
    container: !convert ? videoFormat(source, parseMediaInfo(playbackRow.media_info))?.split(':')[0] : undefined,
    mediaVersion: version,
    ...(plan.remux && { remux: plan.remux, growing: true }),
    details:{...playbackDetails(playbackRow,method,reason),
      'Selected audio':audioTracks.find(t=>t.selected)?.label??'Default','Selected subtitles':subTracks.find(t=>t.selected)?.label??'Off'},
    url: url.path,
    offset: url.offset,
    duration,
    skipIntro: prefs.skipIntro ?? settings.skip_intro_auto,
    trackScope: extra ? undefined : trackScope, speed: prefs.speed,
    audioDelay, subDelay, ...(native && {native:true}),
    renderedSpeed: opts.serverSpeed == null ? undefined : renderedSpeed,
    keepEpisodes, askAfter: settings.still_watching_after,
    mode: plan.format === 'direct' ? 'direct' : 'hls',
    title:extra?alternate!.label:titleText,
    subtitle:extra?null:subtitle,
    start: resume,
    next:extra?null:next,
    aid: chosenAid,
    sid: chosenSid,
    audioTracks,
    subTracks,
    chapters,
    segments,
    stinger:extra?null:stinger,
    subStyle,
    quality,
    qualities: qualityOptions(row, choices),
  };
}

/** The quality choices for one title (for the download picker). */
async function qualities(profile: Profile, type: 'movie' | 'episode', id: number, formats: string[]): Promise<RemoteQualities> {
  const { movies, episodes, items } = await libraryFor(profile, { type, id });
  const row: MovieRow | EpisodeRow | undefined = type === 'movie' ? movies.find((m) => m.id === id) : episodes.find((e) => e.id === id);
  if (!row || !allowedTitle(items, episodes, type, id)) throw new ApiError(404, 'Not found');
  const hasSubtitles = Boolean(await db.getSelectedSubtitlePath(type, id)) || Boolean(parseMediaInfo(row.media_info)?.subs?.some((track) => track.forced));
  const choices = qualityChoices(row, hasSubtitles, formats);
  return { options: qualityOptions(row, choices), default: choices.default };
}

/**
 * Prepares a title for saving in the browser: the file itself when browsers play it as it is,
 * otherwise an MP4 the PC converts first. Same rating, limit and device checks as playback.
 */
async function download(caller: Caller, profile: Profile, type: 'movie' | 'episode', id: number, requested: Partial<Quality> | undefined, operation: string | undefined, formats: string[], check: CheckStream, holdSource: HoldStreamSource): Promise<RemoteDownload> {
  rateLimit(caller, 'download', 10, 60_000);
  const st = await limitStatus(profile);
  if (st.blocked) throw new ApiError(403, blockedMessage(profile, st.blocked));
  // A saved copy plays without the PC, so its time can't count toward a daily limit or bedtime.
  if (profile.daily_limit || profile.bedtime) throw new ApiError(403, 'Downloads aren’t available on profiles with a daily limit or bedtime.');
  const { movies, episodes, bySeries, items } = await libraryFor(profile, { type, id });
  const row: MovieRow | EpisodeRow | undefined = type === 'movie' ? movies.find((m) => m.id === id) : episodes.find((e) => e.id === id);
  if (!row || !allowedTitle(items, episodes, type, id)) throw new ApiError(404, 'Not found');
  if (useLibraryStore.getState().incompleteFiles.has(row.file_path)) throw new ApiError(409, stillDownloadingMessage(row.title));
  const releaseSource = holdSource(row.file_path);
  if (!(await ensureReachable(row.file_path, true))) throw new ApiError(503, 'The PC couldn’t reconnect to the network folder.');
  const media = await mediaIdentity(type, id);
  if (!media || !allowsMedia(profile, media) || media.file_path !== row.file_path) throw new ApiError(404, 'Not found');
  const version = await mediaVersion(media);
  const observed = await observeSource(row.file_path);
  if (observed && (observed.mtime !== media.file_mtime || (media.file_size != null && observed.size !== media.file_size))) {
    throw new ApiError(409, 'This file changed. Wait for the PC library to finish scanning and try again.');
  }
  check();

  const style = subtitleOptions(useLibraryStore.getState().settings.subtitle_style);
  const subtitlePath = await db.getSelectedSubtitlePath(type, id);
  let subtitleId: number | null = null;
  if (subtitlePath) {
    const [exists] = await invoke<boolean[]>('check_paths', { paths: [subtitlePath] }).catch(() => []);
    if (!exists) throw new ApiError(409, 'The selected subtitles are unavailable. Choose them again on the PC before downloading.');
  } else if (parseMediaInfo(row.media_info)?.subs?.some((track) => track.forced)) {
    const tracks = (await probeStream(row.file_path).catch(() => null))?.subs ?? [];
    subtitleId = tracks.find((track) => track.forced && (track.selected || track.default))?.id ?? tracks.find((track) => track.forced)?.id ?? null;
    if (subtitleId == null) throw new ApiError(409, 'The PC couldn’t read the forced subtitles for this video.');
  }
  check();
  const colour = qualityChoices(row, false, formats).asIs
    ? (await probeStream(row.file_path).catch(() => null))?.colour : null;
  check();
  const compatible = colour === 'hdr' || colour === 'dolbyvision' ? [] : formats;
  const { options, quality } = planDownload(row, requested, compatible, { sid: subtitleId, path: subtitlePath, style });
  requireConversionSupport(formats, options);
  if (options.format !== 'direct') await refreshConversions();
  check(options.format !== 'direct' ? 'conversion' : undefined);
  const token = await registerStream(row.file_path, options, caller.session).catch(conversionError);
  let path: string;
  try {
    check();
    path = (await streamUrl(token, 0)).path;
    check('started');
  } catch (e) {
    releaseStream(token);
    throw e;
  }
  const convert = options.format !== 'direct';
  sessions.set(token, { session: caller.session, profile: profile.id, type, id, lastProgress: Date.now(), lastSeen: Date.now(), kind: 'download',summary:{device:caller.device,title:row.title,duration:durationOf(row)}, convert, operation, releaseSource });
  const duration = durationOf(row);
  const { title: titleText, subtitle, stinger, itemKey } = describe(row, type, items, bySeries);
  return {
    token,
    mediaVersion: version,
    sourceVersion: sourceVersion(observed),
    url: path,
    mode: convert ? 'convert' : 'file',
    mime: convert ? 'video/mp4' : mimeFor(row.file_path),
    videoFormat: convert ? 'mp4:h264:aac' : videoFormat(row.file_path, parseMediaInfo(row.media_info)) ?? undefined,
    quality,
    itemKey,
    title: titleText,
    subtitle,
    duration,
    estimate: convert ? (duration > 0 ? estimateBytes(options.bitrate ?? 0, duration) : null) : row.file_size || null,
    chapters: parseMediaInfo(row.media_info)?.chapters ?? [],
    segments: parseSegments(row.segments).map(({ kind, start, end }) => ({ kind, start, end })),
    stinger,
  };
}

async function downloadProgress(caller: Caller, token: unknown): Promise<RemoteDownloadStatus> {
  const s = ownedStream(token, caller);
  if (!s || s.kind !== 'download') throw new ApiError(404, 'This download ended. Start it again.');
  delete s.heldBytes;
  s.lastSeen = Date.now();
  if (!s.convert) return { state: 'ready', progress: 1, error: null };
  const st = await downloadStatus(String(token)).catch(() => null);
  if (!st) throw new ApiError(404, 'This download ended. Start it again.');
  if (st.state !== 'converting') s.conversionDone = true;
  // Encoder errors can mention files on the PC; browsers get a plain message.
  const diskError = 'The PC doesn’t have enough free disk space to convert this download. Try a lower quality or free up space.';
  if(s.summary)s.summary.progress=st.progress;
  return { state: st.state, progress: st.progress, error: st.state === 'failed' ? (st.error === diskError ? diskError : 'The PC couldn’t convert this video. Try another quality.') : null };
}

/**
 * Watching a saved copy while the PC is reachable: the same limit and rating checks, and a token
 * so `/progress` credits the watch time.
 */
async function authorizeOffline(profile: Profile) {
  const st = await limitStatus(profile);
  if (st.blocked) throw new ApiError(403, blockedMessage(profile, st.blocked));
  if (profile.daily_limit || profile.bedtime) throw new ApiError(403, 'Downloads aren’t available on profiles with a daily limit or bedtime.');
}

function offlineGrant(caller: Caller, profile: Profile, type: 'movie' | 'episode', id: number, version: string, reuse = false) {
  if (!samePermissions(profile, useLibraryStore.getState().profiles.find((p) => p.id === profile.id))) throw new ApiError(403, 'This profile’s permissions changed. Open it again.');
  if (reuse) {
    for (const [token, session] of sessions) {
      if (session.kind === 'offline' && session.session === caller.session && session.profile === profile.id
        && session.type === type && session.id === id && session.mediaVersion === version) return token;
    }
  } else replaceOwn(caller, 'offline');
  const token = key();
  sessions.set(token, { session: caller.session, profile: profile.id, type, id, lastProgress: Date.now(), lastSeen: Date.now(), kind: 'offline', mediaVersion: version });
  return token;
}

async function offlineStart(caller: Caller, profile: Profile, type: 'movie' | 'episode', id: number, version: unknown, file: unknown) {
  rateLimit(caller, 'offline', 20, 60_000);
  await authorizeOffline(profile);
  const media = await mediaIdentity(type, id);
  if (!media) throw new ApiError(404, 'Not found');
  if (!allowsMedia(profile, media)) throw new ApiError(403, 'This title is restricted on this profile.');
  await assertMedia(media, version, file, true);
  return { token: offlineGrant(caller, profile, type, id, String(version)) };
}

async function progress(caller: Caller, profile: Profile, body: { type: 'movie' | 'episode'; id: number; time: number; duration: number; watched?: number; totalWatched?: number; token?: string; at?: number; generation?: string; mediaVersion?: string; sourceVersion?: string; offline?: boolean; unchanged?: boolean; positionAt?: number }) {
  const localPlayback = body.offline === true && body.at == null;
  let stream = ownedStream(body.token, caller);
  if (!stream || body.at != null || body.generation != null || localPlayback) await assertLibrary(body.generation);
  const type = body.type === 'episode' ? 'episode' : 'movie';
  const id = Number(body.id);
  if (body.token && !stream && !localPlayback) throw new ApiError(403, 'This playback session ended. Open the title again.');
  if (stream && (stream.profile !== profile.id || stream.type !== type || stream.id !== id || stream.kind === 'download')) {
    throw new ApiError(403, 'This playback session ended. Open the title again.');
  }
  const media = await mediaIdentity(type, id);
  if (!media) throw new ApiError(404, 'Not found');
  if (!allowsMedia(profile, media)) throw new ApiError(localPlayback ? 403 : 404, 'This title is restricted on this profile.');
  const version = body.mediaVersion ?? stream?.mediaVersion;
  await assertMedia(media, version, body.sourceVersion, !stream);
  let renewed: string | undefined;
  if (!stream && localPlayback) {
    rateLimit(caller, 'offline', 20, 60_000);
    await authorizeOffline(profile);
    renewed = offlineGrant(caller, profile, type, id, String(version), true);
    stream = ownedStream(renewed, caller);
  }
  if (!samePermissions(profile, useLibraryStore.getState().profiles.find((p) => p.id === profile.id))) {
    throw new ApiError(403, 'This profile’s permissions changed. Open it again.');
  }
  if (stream && sessions.get(renewed ?? String(body.token)) !== stream) throw new ApiError(403, 'This playback session ended. Open the title again.');
  const time = Math.max(0, Number(body.time) || 0);
  const duration = Math.max(0, Number(body.duration) || 0);
  // Progress saved offline arrives later, stamped with when it happened: it never replaces anything
  // watched since (finishing a film on the PC, then reconnecting the phone, used to un-finish it).
  const reportedAt = Number(body.at ?? (localPlayback ? body.positionAt : undefined));
  const receivedAt = Date.now();
  const at = Number.isFinite(reportedAt) && reportedAt > 0 ? Math.min(reportedAt, receivedAt) : receivedAt;
  // A paused browser keeps reporting the same place every few seconds: that isn't new progress, and
  // saving it undid whatever happened since (finishing the film on the PC un-finished it).
  const sameTitle = !!stream && stream.profile === profile.id && stream.type === type && stream.id === id;
  const still = sameTitle && stream!.lastTime != null && Math.abs(time - stream!.lastTime) < 1;
  if (!stream?.summary?.extra&&!still && !(localPlayback && body.unchanged === true)) {
    const outcome = await db.recordProgress(type, id, time, duration, profile.id, at);
    if (outcome !== 'ignored' && useLibraryStore.getState().activeProfile?.id === profile.id) {
      useLibraryStore.getState().patchProgress(type, id, time, duration, undefined, at);
    }
  }
  // Watch time counts toward daily limits; credit no more than the real time since the last report.
  if (stream && sameTitle) {
    const active = stream;
    active.lastSeen = receivedAt;
    // A paused browser fetches nothing: its reports keep the PC from expiring the stream.
    if (active.kind === 'play') void invoke('stream_touch', { token: body.token }).catch(() => {});
    const save = async () => {
      if (sessions.get(renewed ?? String(body.token)) !== active) return;
      const cap = Math.min(Math.max(0, (receivedAt - active.lastProgress) / 1000) + 5, 120);
      const reported = Math.max(0, Number(body.watched) || 0);
      const moved = active.lastTime != null ? Math.abs(time - active.lastTime) : 0;
      const total = Number(body.totalWatched);
      const cumulative = Number.isFinite(total) && total >= 0;
      const previous = active.totalWatched ?? (renewed ? Math.max(0, total - reported) : 0);
      const elapsed = cumulative ? Math.max(0, total - previous) : body.watched == null ? moved : reported;
      if (elapsed > 0) {
        const meta = watchMeta(type, id) ?? { title: '', series_id: null, series_title: null, genres: [], season: null, episode: null, poster: null };
        await db.logWatchTime(type, id, Math.min(elapsed, cap), meta, profile.id);
      }
      if (cumulative) active.totalWatched = Math.max(total, previous);
      active.lastTime = time;
      active.lastProgress = Math.max(receivedAt, active.lastProgress);
    };
    // Update the acknowledgement only after the viewing log commits. Concurrent reports must
    // see the same acknowledgement so a retry cannot double-count an interval.
    const write = (active.watchWrite ?? Promise.resolve()).catch(() => {}).then(save);
    active.watchWrite = write;
    try {
      await write;
    } finally {
      if (active.watchWrite === write) active.watchWrite = undefined;
    }
  }
  const st = await limitStatus(profile);
  // A limit reached during playback stops the stream here too, not just in the browser.
  if (st.blocked) for (const [token, s] of [...sessions]) if (s.profile === profile.id) stopStream(token);
  return { ok: true, blocked: st.blocked ? blockedMessage(profile, st.blocked) : null, ...(renewed && { token: renewed }) };
}

async function unlock(caller: Caller, body: Record<string, unknown>) {
  const profile = useLibraryStore.getState().profiles.find((x) => x.id === Number(body.profile));
  if (!profile) throw new ApiError(404, 'Unknown profile');
  const manage = body.manage === true;
  if (manage && (profile.role !== 'admin' || !profile.pin || profile.maturity !== 'all')) throw new ApiError(403, 'Admin PIN required.');
  const now = Date.now();
  const lock = pinLock(profile.id);
  if (lock.until > now) throw new ApiError(429, `Too many wrong PINs. Try again in ${waitLabel(lock.until - now)}.`);
  if (profile.pin) {
    // Counted before the (slow, async) check so parallel guesses can't slip past the lockout.
    lock.fails = lock.fails.filter((t) => now - t < PIN_LOCKOUT).concat(now);
    if (lock.fails.length >= PIN_TRIES) {
      lock.strikes += 1;
      lock.until = now + Math.min(PIN_MAX_LOCK, PIN_LOCKOUT * 4 ** (lock.strikes - 1));
      lock.fails = [];
    }
    savePinLock(profile.id, lock);
    if (!(await verifyPin(profile.pin, String(body.pin ?? '')))) {
      await new Promise((r) => setTimeout(r, 600));
      // The PC owner hears about it: a child guessing a parent's PIN shouldn't go unnoticed.
      useLibraryStore.getState().toast(`A wrong PIN was entered for ${profile.name} on a connected device`, 'info');
      if (lock.until > now) throw new ApiError(403, `Too many wrong PINs. Try again in ${waitLabel(lock.until - now)}.`);
      const left = PIN_TRIES - lock.fails.length;
      throw new ApiError(403, `Wrong PIN. ${left} ${left === 1 ? 'try' : 'tries'} left.`);
    }
  }
  savePinLock(profile.id, null);
  const keys = unlocked.get(caller.session) ?? new Map<string, ProfileUnlock>();
  for (const [id, grant] of keys) if (grant.expires < now) keys.delete(id);
  const k = key();
  keys.set(k, { profile: profile.id, pin: profile.pin, manage, expires: now + (manage ? 300000 : UNLOCK_TTL) });
  unlocked.set(caller.session, keys);
  return { key: k };
}

/** "Play on PC": the same rating, limit and download checks as browser playback, then the desktop player. */
async function playOnPc(caller: Caller, authorize: () => Profile, type: 'movie' | 'episode', id: number, position?: number) {
  if (!acceptsPlayback()) throw new ApiError(409, 'This computer is unavailable for playback.');
  rateLimit(caller, 'play', 6, 60_000);
  return withPcStart(caller, authorize, (profile, check) => startLibraryOnPc(caller, profile, type, id, check, position));
}

async function startLibraryOnPc(caller: Caller, profile: Profile, type: 'movie' | 'episode', id: number, check: () => void, position?: number) {
  const st = await limitStatus(profile);
  if (st.blocked) throw new ApiError(403, blockedMessage(profile, st.blocked));
  const { movies, episodes, items } = await libraryFor(profile, { type, id });
  const row: MovieRow | EpisodeRow | undefined = type === 'movie' ? movies.find((m) => m.id === id) : episodes.find((e) => e.id === id);
  if (!row || !allowedTitle(items, episodes, type, id)) throw new ApiError(404, 'Not found');
  if (downloadBlockingPlayback(row.file_path, useLibraryStore.getState().torrents)) throw new ApiError(409, stillDownloadingMessage(row.title));
  let target: PlayTarget;
  if (type === 'episode') {
    const e = row as EpisodeRow;
    target = episodeTarget(e, items.find((i) => i.kind === 'tv' && i.id === e.series_id) ?? { title: e.title });
  } else {
    target = { type, id, filePath: row.file_path, startTime: row.watched ? 0 : row.progress_seconds, label: row.title };
  }
  if (position != null) target.startTime = Math.max(0, Math.min(position, durationOf(row) || position));
  return startOnPc(caller, profile, target, check);
}

function liveChannel(playlist: LivePlaylist, channel: LiveChannel): RemoteLiveChannel {
  return {
    playlistId: playlist.id,
    id: channel.id,
    name: channel.name,
    group: channel.group,
    source: playlist.name,
  };
}

function liveProfile(profile: Profile) {
  if (profile.maturity !== 'all') throw new ApiError(403, 'Live channels have no verified age ratings. Use an unrestricted profile for Live TV.');
}

function scheduleDay(value: unknown) {
  if (!value) return localDate();
  if (typeof value !== 'string' || !/^\d{8}$/.test(value) ||
      localDate(new Date(+value.slice(0, 4), +value.slice(4, 6) - 1, +value.slice(6))) !== value) {
    throw new ApiError(400, 'Invalid schedule date');
  }
  return value;
}

async function scheduledEvents(day: string) {
  const results = await Promise.allSettled(LEAGUES.map(([league]) => sportsSchedule(league, day)));
  const events = results
    .flatMap((r) => (r.status === 'fulfilled' ? r.value.events : []))
    .sort((a, b) => Date.parse(a.date) - Date.parse(b.date));
  return { events, partial: results.some((r) => r.status === 'rejected' || r.value.stale) };
}

async function live(profile: Profile, query: Record<string, string>): Promise<RemoteLive> {
  liveProfile(profile);
  const { view, search = '', group } = query;
  const offset = Math.max(0, Math.floor(Number(query.offset) || 0));
  const [playlists, preferences, schedule] = await Promise.all([
    loadLivePlaylists(),
    db.readLiveData<Partial<LivePreferences>>(`profile:${profile.id}`, {}),
    view === 'channels' ? { events: [], partial: false } : scheduledEvents(scheduleDay(query.day)),
  ]);
  const order = { live: 0, upcoming: 1, finished: 2 } as const;
  const channels: RemoteLiveChannel[] = [];
  const favorites = new Set(preferences.favourites);
  const groups = new Set<string>();
  const needle = search.trim().toLowerCase().slice(0, 150);
  let count = 0;
  for (const playlist of view === 'games' ? [] : playlists) {
    for (const channel of playlist.channels) {
      if (playlist.health[channel.id]?.state === 'unavailable') continue;
      for (const category of channel.group.split(';')) if (category) groups.add(category);
      const favorite = favorites.has(channelKey(playlist.id, channel.id));
      if (query.favorites === '1' && !favorite) continue;
      if (group && !channel.group.split(';').includes(group)) continue;
      if (needle && !`${channel.name} ${channel.group} ${playlist.name}`.toLowerCase().includes(needle)) continue;
      if (count++ < offset || channels.length >= 100) continue;
      channels.push({ ...liveChannel(playlist, channel), favorite });
    }
  }
  return {
    events: schedule.events
      .sort((a, b) => order[a.status] - order[b.status])
      .map((event) => ({
        id: event.id,
        name: event.name,
        league: event.league,
        favorite: event.teams.some(team => preferences.teams?.includes(team.id)),
        leagueLabel: LEAGUES.find(([id]) => id === event.league)?.[1] ?? event.league,
        date: event.date,
        status: event.status,
        detail: event.detail,
        broadcasts: event.broadcasts,
        teams: event.teams.map(({ name, abbreviation, score, color, logo, rank }) => ({ name, abbreviation, score, color, logo, rank })),
        channels: eventMatches(event, playlists, false, preferences.matches ?? {}).map((m) => liveChannel(m.playlist, m.channel)),
      })),
    channels,
    channelCount: count,
    moreChannels: count > offset + channels.length,
    groups: [...groups].sort(),
    partial: schedule.partial,
    leagues: LEAGUES.map(([id, label]) => [id, label] as [string, string]),
  };
}

// Resolve IDs against saved sources or the cached schedule. Serialize edits so two
// browsers saving different favorites never write back the same old profile.
let savingFavorite = Promise.resolve();
async function saveLiveFavorite(authorize: () => Profile, body: Record<string, unknown>) {
  const profile = authorize();
  liveProfile(profile);
  if (typeof body.value !== 'boolean') throw new ApiError(400, 'Choose a favorite');
  const field = body.eventId ? 'teams' : 'favourites';
  let ids: string[];
  if (field === 'teams') {
    const event = (await scheduledEvents(scheduleDay(body.day))).events.find(e => e.id === body.eventId);
    if (!event?.teams.length) throw new ApiError(404, 'Game unavailable');
    ids = event.teams.map(t => t.id);
  } else {
    const playlist = (await loadLivePlaylists()).find(p => p.id === body.playlistId);
    const channel = playlist?.channels.find(c => c.id === body.id);
    if (!playlist || !channel) throw new ApiError(404, 'Channel unavailable');
    ids = [channelKey(playlist.id, channel.id)];
  }
  const write = savingFavorite.then(async () => {
    const key = `profile:${profile.id}`;
    const stored = await db.readLiveData<Partial<LivePreferences>>(key, {});
    liveProfile(authorize());
    const state = useLiveStore.getState();
    const active = state.ready && state.profileId === profile.id;
    const prefs = active ? state.preferences : stored;
    const next = new Set(prefs[field]);
    for (const id of ids) body.value ? next.add(id) : next.delete(id);
    const change = { [field]: [...next] };
    if (active) await setLivePreferences(change);
    else await db.writeLiveData(key, { ...prefs, ...change });
  });
  savingFavorite = write.catch(() => {});
  await write;
  return { ok: true };
}

async function withPcStart<T>(caller: Caller, authorize: () => Profile, start: (profile: Profile, check: () => void) => Promise<T>): Promise<T> {
  const profile = authorize();
  const request = { ...profile };
  pendingPcStarts.set(caller.session, request);
  const check = () => {
    if (pendingPcStarts.get(caller.session) !== request) throw new ApiError(409, 'This playback request ended.');
    if (!samePermissions(profile, authorize())) throw new ApiError(403, 'This profile’s permissions changed.');
    const { activeProfile, profileGate } = useLibraryStore.getState();
    if (profileGate || activeProfile?.id !== profile.id) throw new ApiError(403, `Open ${profile.name}’s profile on the PC first.`);
  };
  try {
    return await start(profile, check);
  } finally {
    if (pendingPcStarts.get(caller.session) === request) pendingPcStarts.delete(caller.session);
  }
}

// Resolve only saved feeds. A browser cannot supply a URL or provider headers.
async function liveHere(caller: Caller, profile: Profile, body: Record<string, unknown>) {
  liveProfile(profile);
  const operation = typeof body.operation === 'string' && /^[a-f0-9]{32}$/.test(body.operation) ? body.operation : undefined;
  return withStreamSlot(caller, profile, 'play', operation, async check => {
    const limits = await limitStatus(profile);
    if (limits.blocked) throw new ApiError(403, blockedMessage(profile, limits.blocked));
    const playlist = (await loadLivePlaylists()).find(p => p.id === body.playlistId);
    const channel = playlist?.channels.find(c => c.id === body.id);
    if (!channel || playlist?.health[channel.id]?.state === 'unavailable') throw new ApiError(404, 'Channel unavailable');
    await refreshConversions();
    check('conversion');
    const token = await invoke<string>('stream_live', { source: channel.transport, owner: caller.session }).catch(() => {
      throw new ApiError(503, 'The server could not start this channel.');
    });
    try { check('started'); } catch (error) { releaseStream(token); throw error; }
    sessions.set(token, { session: caller.session, profile: profile.id, type: 'live', id: 0, kind: 'play', convert: true,
      lastProgress: Date.now(), lastSeen: Date.now(), operation });
    return { token, url: `/stream/${token}/index.m3u8` };
  });
}

async function liveProgress(caller: Caller, profile: Profile, body: Record<string, unknown>) {
  const token = String(body.token);
  const current = ownedStream(token, caller);
  if (!current || current.profile !== profile.id || current.type !== 'live') throw new ApiError(404, 'Playback ended');
  const now = Date.now();
  const seconds = Math.min(Math.max(0, Number(body.watched) || 0), Math.max(0, now - current.lastProgress) / 1000);
  current.lastSeen = current.lastProgress = now;
  if (body.stop) stopStream(token);
  if (seconds) await db.logLiveViewing(profile.id, seconds);
  const limits = await limitStatus(profile);
  if (limits.blocked) {
    stopStream(token);
    throw new ApiError(403, blockedMessage(profile, limits.blocked));
  }
  return { ok: true };
}


async function liveOnPc(caller: Caller, authorize: () => Profile, playlistId: string, channelId: string, eventId: string | undefined, day: string) {
  return withPcStart(caller, authorize, async (profile, check) => {
    liveProfile(profile);
    check();
    if (useLiveStore.getState().profileId !== profile.id || !useLiveStore.getState().ready) await initLive(profile.id);
    const match = findLiveChannel(playlistId, channelId);
    if (!match) throw new ApiError(404, 'This channel is no longer in your sources');
    const event = eventId ? (await scheduledEvents(day)).events.find((e) => e.id === eventId) : undefined;
    check();
    const started = await playLive(match, event, undefined, undefined, check);
    check();
    if (!started) throw new ApiError(409, 'Couldn’t confirm that this channel started. Check playback on the PC.');
    noteController(caller);
    return { ok: true };
  });
}

function positiveId(value: unknown) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) throw new ApiError(400, 'Invalid selection');
  return value;
}

async function playbackTool(caller: Caller, path: string, body: Record<string, unknown>, authorize: () => Profile) {
  const profile = authorize();
  const stream = ownedStream(body.token, caller);
  if (!stream?.tools || stream.kind !== 'play' || stream.profile !== profile.id) throw new ApiError(403, 'Playback ended');
  const tools = stream.tools;
  const check = () => {
    if (ownedStream(body.token, caller) !== stream || !samePermissions(profile, authorize())) {
      throw new ApiError(403, 'Playback changed');
    }
  };
  if (path === '/play/preview') {
    rateLimit(caller, 'preview', 50, 10_000);
    const time = previewTime(body.time, stream.summary?.duration ?? 0);
    if (time == null) throw new ApiError(400, 'Invalid playback position');
    const jpeg = await invoke<string>('remote_preview', { path: tools.target.filePath, time }).catch(() => null);
    check();
    if (!jpeg) throw new ApiError(404, 'Preview unavailable');
    return { time, jpeg };
  }

  if (!canSearchSubtitles(profile, tools.target.type)) throw new ApiError(403, 'Subtitle search unavailable');
  const { settings } = useLibraryStore.getState();
  if (path === '/play/subtitles') {
    rateLimit(caller, 'subtitle-search', 12, 60_000);
    const lang = SUBTITLE_LANGUAGES.find(l => l.code === body.language);
    if (!lang) throw new ApiError(400, 'Choose a subtitle language');
    const items = await searchSubtitles(settings, tools.target, lang.code).catch(() => {
      throw new ApiError(502, 'Subtitle search failed. Try again later.');
    });
    check();
    tools.results = { time: Date.now(), items };
    return { results: items };
  }
  rateLimit(caller, 'subtitle-download', 6, 60_000);
  const fileId = positiveId(body.fileId);
  const match = tools.results?.items.find(s => s.fileId === fileId);
  if (!match || !tools.results || Date.now() - tools.results.time > 600_000) throw new ApiError(409, 'Search for subtitles again');
  tools.results = undefined;
  const { rowId } = await downloadSubtitle(settings, tools.target, match, false).catch(() => {
    throw new ApiError(502, 'Couldn’t save the subtitle. Check the server’s OpenSubtitles settings.');
  });
  check();
  return { subtitleId: rowId };
}

export async function route(caller: Caller, method: string, path: string, query: Record<string, string>, body: Record<string, unknown>): Promise<unknown> {
  const p = (missingStatus = 404) => profileFor(caller, query.profile ?? body.profile, query.key ?? body.key, missingStatus);
  if (method === 'POST' && path.startsWith('/players/')) {
    const profile = p(403);
    const busy = path === '/players/sync' && !!parties.current('b:' + caller.session);
    if (path === '/players/list' || path === '/players/send') syncDesktop(caller, profile);
    const result = players.route(caller.session, caller.device, profile.id, path, busy ? { receive: false } : body);
    if (path === '/players/send') syncDesktop(caller, profile, cmd => playOnPc(caller, () => p(403), cmd.type!, cmd.mediaId!, cmd.position));
    return result;
  }
  if (method==='POST' && path.startsWith('/admin/')) return remoteAdmin(caller,path,body,()=>p(403));
  if (method === 'POST' && (path === '/pair/approve' || path === '/pair/inspect')) {
    const owner = p(403);
    if (owner.role !== 'admin' || owner.maturity !== 'all') throw new ApiError(403, 'Choose the owner profile to link a device.');
    rateLimit(caller, 'link-device', 12, 60000);
    if (typeof body.code !== 'string' || !/^\d{6}$/.test(body.code)) throw new ApiError(400, 'Use the six digits shown on the other device.');
    // The host keeps this grant private and rechecks it when the other screen redeems the code.
    const grant = unlocked.get(caller.session)?.get(String(query.key ?? body.key ?? ''));
    const expires = Math.min(Date.now() + 120_000, owner.pin ? grant?.expires ?? 0 : Infinity);
    return { ok: true, profile: owner.id, expires };
  }
  if (method === 'POST' && path === '/tv') {
    const viewer=p(403);
    rateLimit(caller, 'tv-menu', 90, 60_000);
    const auth = {profile: String(viewer.id), key: String(query.key ?? body.key ?? '')};
    const {tvMenu,stringParams}=await import('../lib/tv/index');
    const result=await tvMenu({
      profile:viewer.id, adult:viewer.maturity==='all',admin:viewer.role==='admin'&&viewer.maturity==='all',
      get: <T>(target:string, params={}) => route(caller,'GET',target,{...stringParams(params),...auth},{}) as Promise<T>,
      post: <T>(target:string, params:Record<string,unknown>) => route(caller,'POST',target,{},{...params,...auth,profile:viewer.id}) as Promise<T>,
      fail: (message,status=400) => {throw new ApiError(status,message);},
    },body.intent);
    if(!samePermissions(viewer,p(403))) throw new ApiError(403, PROFILE_LOCKED);
    return result;
  }
  if (method === 'POST' && ['/play/preview', '/play/subtitles', '/play/subtitles/select'].includes(path)) {
    return playbackTool(caller, path, body, () => p(403));
  }
  if (method === 'POST' && path === '/play/keep') {
    const current = ownedStream(body.token,caller);
    if (!current || current.profile !== p().id || current.kind !== 'play' || current.type !== 'episode')
      throw new ApiError(403,'Playback ended');
    await (await import('./nextEpisode')).keepEpisodes(() => p(),current.id,true,caller.session);
    return {ok:true};
  }
  if (method === 'POST' && path === '/play/next') {
    rateLimit(caller, 'next', 10, 60000);
    const token = String(body.token);
    const current = ownedStream(token,caller);
    if (!current || current.profile !== p().id || current.kind !== 'play' || current.type !== 'episode')
      throw new ApiError(403,'Playback ended');
    const ctrl = new AbortController();
    preparingNext.get(token)?.abort();
    preparingNext.set(token,ctrl);
    try {
      const {prepareEpisode} = await import('./nextEpisode');
      return await prepareEpisode(current.id, () => {
        if (ctrl.signal.aborted || ownedStream(token,caller) !== current) throw new ApiError(409,'Playback changed');
        return p();
      }, true, ctrl.signal, body.quality === '4K' || body.quality === '1080p' ? body.quality : 'Auto');
    } catch (error) {
      if (preparingNext.get(token) === ctrl) preparingNext.delete(token);
      ctrl.abort();
      throw error;
    }
  }
  if (method === 'GET' && path === '/catalog/discover') {
    const profile = p(403);
    if (profile.maturity !== 'all') throw new ApiError(403, 'Catalog unavailable for this profile');
    const kind = query.kind;
    if (kind !== 'movie' && kind !== 'tv') throw new ApiError(400, 'Choose movies or TV');
    rateLimit(caller, 'discovery', 16, 60000);
    const { serverDiscovery } = await import('./discovery/server');
    return serverDiscovery(profile, kind, () => p(403), () => libraryFor(profile));
  }
  if (method === 'GET' && path === '/catalog/person') {
    const profile = p(403);
    const id = query.id ? Number(query.id) : undefined;
    const name = (query.name ?? '').trim();
    if (!name || name.length > 160 || (id != null && (!Number.isSafeInteger(id) || id < 1))) throw new ApiError(400, 'Invalid person');
    rateLimit(caller, 'catalog-person', 30, 60000);
    const { items } = await libraryFor(profile);
    const credits = items.flatMap(item => {
      const person = item.cast.find(c => id && c.id ? c.id === id : c.name.toLowerCase() === name.toLowerCase());
      return person ? [{ item: lite(item), role: person.job ?? (person.character ? 'as ' + person.character : '') }] : [];
    }).sort((a, b) => (b.item.year ?? 0) - (a.item.year ?? 0));
    const person = profile.maturity === 'all' ? await (await import('./tmdb')).getPerson({ id, name }).catch(() => null) : null;
    return { person, credits };
  }
  if (path === '/catalog' || path.startsWith('/catalog/')) {
    try {
      return await serverCatalog(caller, () => p(403), method, path, method === 'GET' ? query : body);
    } catch (error) {
      // A provider authentication failure must never sign the viewer out of this server.
      if (error instanceof TmdbError && error.status === 401) {
        throw new ApiError(503, 'Connect TMDB in Settings › Ratings & data on the server to browse the catalog. You can still watch your library.');
      }
      throw error;
    }
  }
  if (path.startsWith('/profiles/')) {
    const admin = profileFor(caller, query.profile ?? body.profile, query.key ?? body.key, 403, true);
    if (!admin.pin || admin.role !== 'admin' || admin.maturity !== 'all')
      throw new ApiError(403, 'Enter the admin PIN to manage profiles.');
    return manageProfiles(caller, method, path, body);
  }
  if (method === 'GET' && path === '/profiles') {
    const generation = await db.recoveryGeneration();
    const { profiles, settings } = useLibraryStore.getState();
    const catalogConfigured = !!settings.tmdb_api_key?.trim();
    return profiles.map<RemoteProfile>(x => ({
      id: x.id, admin: x.role === 'admin', name: x.name, color: x.color, maturity: x.maturity,
      locked: !!x.pin, offlineAllowed: !x.video_access && !x.pin && !x.daily_limit && !x.bedtime,
      generation, catalogConfigured, musicAvailable: true, manageDevices: true, players: true,
    }));
  }
  if (method === 'POST' && path === '/unlock') return unlock(caller, body);
  if (method === 'GET' && path === '/profile/access') {
    const profile = p(403);
    return { maturity: profile.maturity, offlineAllowed: !profile.video_access&&!profile.pin && !profile.daily_limit && !profile.bedtime };
  }
  if (method === 'GET' && path === '/scores') {
    const profile = p(403);
    const id = Number(query.id);
    const kind = query.kind;
    if ((kind !== 'movie' && kind !== 'tv') || !Number.isSafeInteger(id) || id < 1 || id > 2147483647)
      throw new ApiError(400, 'Invalid title');
    rateLimit(caller, 'scores', 40, 60_000);
    if (profile.maturity !== 'all'||profile.video_access) {
      const local = /^(movie|tv)-(\d+)$/.exec(query.item);
      if (!local || local[1] !== kind) throw new ApiError(404, 'Not found');
      const { items } = await libraryFor(profile, { type: kind, id: Number(local[2]) });
      if (!items.some(i => i.key === query.item && i.tmdbId === id)) throw new ApiError(404, 'Not found');
    }
    // Shared with desktop cards. Both lookups coalesce their TMDB external-ID request.
    const { settings } = useLibraryStore.getState();
    const [scores, imdb] = await Promise.all([
      lookupPublicScores(kind, id),
      settings.imdb_enabled && query.imdb === '1'
        ? getImdbId(kind, id).then(async key => key ? { id: key, score: await cachedTitleRating(key) } : null).catch(() => null)
        : null,
    ]);
    return { ...scores, imdb: imdb?.score?.rating ?? null, imdbId: imdb?.id };
  }
  if (method === 'GET' && (path === '/activity' || path === '/wrapped')) {
    const viewer = p(403);
    rateLimit(caller, 'activity', 60, 60000);
    const { activity } = await import('./activity');
    const result = await activity(viewer,query,path === '/wrapped',()=>libraryFor(viewer),()=>db.listWatchLog(viewer.id));
    if (!samePermissions(viewer,p(403))) throw new ApiError(403, PROFILE_LOCKED);
    return result;
  }
  if (method === 'POST' && path === '/activity/hide') {
    const viewer = p(403);
    rateLimit(caller,'activity-hide',60,60000);
    const {type,id,day} = body;
    if ((type !== 'episode' && type !== 'movie') || !Number.isSafeInteger(id) || Number(id) <= 0 ||
      typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new ApiError(400,'Invalid viewing activity');
    await db.deleteWatchLogEntry(type, Number(id), day, viewer.id);
    (await import('../hooks/useDiscovery')).invalidateDiscovery(viewer);
    return {ok:true};
  }
  if (path === '/sync' && (method === 'GET' || method === 'POST')) {
    const auth = () => p(403);
    auth();
    rateLimit(caller, 'profile-sync', 120, 60000);
    const exchange = profileSync(auth, libraryClient(auth, () => libraryFor(auth())));
    return exchange(method === 'GET' ? { since: query.since, queueRevision: query.queueRevision } : {
      changes: body.changes as ProfilePatch, queueRevision: String(body.queueRevision ?? ''),
      expectedQueueRevision: typeof body.expectedQueueRevision==='string'?body.expectedQueueRevision:undefined
    });
  }
  if (path === '/shelves' || path.startsWith('/shelves/')) {
    const auth = () => p(403);
    auth();
    rateLimit(caller, 'library-tools', 120, 60000);
    const client = libraryClient(auth, () => libraryFor(auth()));
    if(method==='POST'&&path==='/shelves/files')return client.files!(String(body.item),body.height as 480|720|undefined);
    if (method === 'GET' && path === '/shelves') return client.read(query.since ?? '');
    if (method === 'GET' && path === '/shelves/index') return client.index();
    if (method === 'POST' && path === '/shelves/browse') {
      const [catalog,index] = await Promise.all([library(auth()),client.index()]);
      const response = await tvBrowse(catalog.all,index,body,client.queue);
      auth();
      return response;
    }
    if (method === 'GET' && path === '/shelves/collections') {
      const [catalog, prefs, index] = await Promise.all([library(auth()), client.read(''), client.index()]);
      auth();
      return collectionRows(catalog.all, prefs, index);
    }
    if (method === 'GET' && path === '/shelves/artwork') return client.artwork(query.item);
    if (method === 'POST' && path === '/shelves/change')
      return client.save(body.change as import('../lib/library').Mutation);
    if (method === 'POST' && path === '/shelves/queue')
      return client.queue(body.query as import('../lib/library').QueueRequest);
  }
  if (method === 'GET' && path === '/library') {
    const viewer = p();
    if (query.tv !== '1') return library(viewer);
    const auth = () => p(403);
    const current = libraryFor(viewer);
    const client = libraryClient(auth, () => current);
    const { tvHome } = await import('../lib/shelfPlan');
    const [home, index, prefs, choices] = await Promise.all([buildLibrary(viewer,await current),client.index(),client.read(''),libraryChoices(viewer)]);
    if (!samePermissions(viewer,auth())) throw new ApiError(403,PROFILE_LOCKED);
    return tvHome(home.all,home.rows.find(r=>r.title==='Continue Watching')?.items??[],index,prefs,home.featured,choices);
  }
  if (method === 'GET' && path === '/title') return title(p(), query.item);
  if (method === 'POST' && path === '/play') {
    const profile = p();
    const operation = typeof body.operation === 'string' && /^[a-f0-9]{32}$/.test(body.operation) ? body.operation : undefined;
    return withStreamSlot(caller, profile, 'play', operation, (check, holdSource) => play(caller, profile, body.type === 'episode' ? 'episode' : 'movie', Number(body.id), {
      alternate:typeof body.alternate==='string'?body.alternate:undefined,
      start: body.start != null ? Number(body.start) : undefined,
      aid: body.aid != null ? Number(body.aid) : undefined,
      sid: body.sid != null ? Number(body.sid) : undefined,
      subtitleId: body.subtitleId != null ? positiveId(body.subtitleId) : undefined,
      subStyle: (body.subStyle as Partial<RemoteSubStyle> | undefined) ?? undefined,
      quality: parseQuality(body.quality),
      formats: parseFormats(body.formats),
      forceConversion: body.forceConversion === true,
      native: body.native === true,
      audioDelay: typeof body.audioDelay === 'number' ? body.audioDelay : 0,
      subDelay: typeof body.subDelay === 'number' ? body.subDelay : 0,
      noBFrames: body.noBFrames === true,
      startAtFrame: body.startAtFrame === true,
      serverSpeed: body.serverSpeed === 'profile' ? 'profile'
        : typeof body.serverSpeed === 'number' && playbackSpeeds.includes(body.serverSpeed) ? body.serverSpeed : undefined,
      operation,
    }, check, holdSource));
  }
  if (method === 'POST' && path === '/play/cancel') return cancelPreparation(caller, 'play', body.operation);
  if (method === 'GET' && path === '/qualities') return qualities(p(), parseType(query.type), Number(query.id), parseFormats(query.formats));
  if (method === 'POST' && path === '/download') {
    await assertLibrary(body.generation);
    const profile = p();
    const operation = typeof body.operation === 'string' && /^[a-f0-9]{32}$/.test(body.operation) ? body.operation : undefined;
    return withStreamSlot(caller, profile, 'download', operation, (check, holdSource) => download(caller, profile, parseType(body.type), Number(body.id), parseQuality(body.quality), operation, parseFormats(body.formats), check, holdSource));
  }
  if (method === 'POST' && path === '/download/cancel') return cancelPreparation(caller, 'download', body.operation);
  if (method === 'POST' && path === '/download/hold') return holdDownload(caller, String(body.token));
  if (method === 'GET' && path === '/download/status') {
    rateLimit(caller, 'download-status', 120, 60_000);
    return downloadProgress(caller, query.token);
  }
  if (method === 'POST' && path === '/offline/start') {
    await assertLibrary(body.generation);
    return offlineStart(caller, p(403), parseType(body.type), Number(body.id), body.mediaVersion, body.sourceVersion);
  }
  if (method === 'POST' && path === '/seek') {
    const s = ownedStream(body.token, caller);
    if (!s || s.kind !== 'play' || s.type === 'live') throw new ApiError(404, 'Playback ended');
    s.lastSeen = Date.now();
    const profile = useLibraryStore.getState().profiles.find((x) => x.id === s.profile);
    const st = profile ? await limitStatus(profile) : null;
    if (!profile || st?.blocked) {
      stopStream(String(body.token));
      throw new ApiError(403, profile && st?.blocked ? blockedMessage(profile, st.blocked) : 'Playback ended');
    }
    const url = await streamUrl(String(body.token), Math.max(0, Number(body.time) || 0));
    return { url: url.path, offset: url.offset };
  }
  if (method === 'POST' && path === '/progress') return progress(caller, p(403), body as never);
  if (method === 'POST' && path === '/watched') {
    const profile = p();
    await assertLibrary(body.generation);
    const { type, id, watched } = body;
    if ((type !== 'movie' && type !== 'episode') || typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0 || typeof watched !== 'boolean')
      throw new ApiError(400, 'Invalid watch status');
    const { items, episodes } = await libraryFor(profile, { type, id });
    if (!allowedTitle(items, episodes, type, id)) throw new ApiError(404, 'Not found');
    await db.setWatched(type, id, watched, profile.id);
    const state = useLibraryStore.getState();
    if (state.activeProfile?.id === profile.id) void state.reload().catch(() => state.toast('Could not refresh watch status.', 'error'));
    return { ok: true };
  }
  if (method === 'POST' && path === '/mylist') {
    const profile = p();
    const kind = body.kind === 'tv' ? 'tv' : 'movie';
    const id = Number(body.id);
    const { items } = await libraryFor(profile, { type: kind, id });
    if (!items.some((i) => i.id === id || i.versions.some((v) => v.id === id))) throw new ApiError(404, 'Not found');
    await db.setMyList(kind, id, !!body.value, profile.id);
    const state = useLibraryStore.getState();
    if (state.activeProfile?.id === profile.id && typeof window !== 'undefined') {
      window.dispatchEvent(new Event('truongflix:list'));
      void state.reload().catch(() => state.toast('Could not refresh My List.', 'error'));
    }
    return { ok: true };
  }
  if (method === 'POST' && path === '/stop') {
    if (ownedStream(body.token, caller)) stopStream(String(body.token));
    return { ok: true };
  }
  if (method === 'GET' && path === '/remote/state') {
    rateLimit(caller, 'state', 40, 10_000);
    return nowPlaying(caller, p());
  }
  if (method === 'POST' && path === '/remote/command') return remoteCommand(caller, p(), body.action as never, body.value, body.expect);
  if (method === 'GET' && path === '/live') {
    rateLimit(caller, 'live', 20, 60_000);
    return live(p(), query);
  }
  if (method === 'POST' && path === '/live/favorite') {
    rateLimit(caller, 'live-favorite', 40, 60_000);
    return saveLiveFavorite(p, body);
  }
  if (method === 'POST' && path === '/live/watch') {
    rateLimit(caller, 'live-watch', 20, 60_000);
    return liveHere(caller, p(), body);
  }
  if (method === 'POST' && path === '/live/progress') {
    rateLimit(caller, 'live-progress', 45, 60_000);
    return liveProgress(caller, p(), body);
  }
  if (method === 'POST' && path === '/live/pc') {
    rateLimit(caller, 'live-pc', 10, 60_000);
    return liveOnPc(caller, p, String(body.playlistId ?? ''), String(body.id ?? ''), body.eventId ? String(body.eventId) : undefined, scheduleDay(body.day));
  }
  if (method === 'POST' && path === '/remote/play') return playOnPc(caller, p, body.type === 'episode' ? 'episode' : 'movie', Number(body.id));
  if (['/music/catalog', '/music/download', '/music/downloads', '/music/cancel'].includes(path))
    return musicCatalogRoute(caller, () => p(403), method, path, method === 'GET' ? query : body);
  if (path.startsWith('/music/')) return musicRoute(caller, p(), method, path, query, body);
  if (path.startsWith('/together/')) {
    const res = await togetherRoute(caller, method, path, query, body, p);
    if (path === '/together/create' || path === '/together/join') players.drop(caller.session);
    if (res !== undefined) return res;
  }
  throw new ApiError(404, 'Unknown endpoint');
}

let started = false;

function describeSecurity(e: { kind: string; device: string; ip: string }) {
  if (e.kind === 'signin') return { message: `${e.device} signed in to TruongFlix in a browser (${e.ip})`, level: 'info' as const };
  if (e.kind === 'locked') return { message: `Blocked browser sign-in from ${e.device} (${e.ip}) after 5 wrong codes`, level: 'error' as const };
  return { message: 'Browser sign-in is paused after too many wrong codes. Make a new code in Settings › Devices.', level: 'error' as const };
}

export async function initRemoteApi() {
  if (started) return;
  started = true;
  useLibraryStore.subscribe((state, previous) => {
    if (state.settings.remote_downloads !== previous.settings.remote_downloads ||
        state.settings.browse_source_url !== previous.settings.browse_source_url) revokeCatalogRequest({});
    if (state.activeProfile?.id !== previous.activeProfile?.id || !!state.profileGate !== !!previous.profileGate ||
        state.settings.remote_access !== previous.settings.remote_access) players.drop('desktop');
    if (state.profiles === previous.profiles) return;
    const current = new Map(state.profiles.map((profile) => [profile.id, profile]));
    for (const profile of previous.profiles) if (!samePermissions(profile, current.get(profile.id))) revokeProfile(profile.id);
  });
  setInterval(() => sweepIdleStreams(), 30_000);
  await listen<{ id: number; method: string; path: string; query: Record<string, string>; body: Record<string, unknown> | null; session: string; device: string; pc?: string }>('remote-api', async ({ payload }) => {
    let status = 200;
    let body: unknown;
    try {
      const caller: Caller = { session: payload.session, device: payload.device, pc: payload.pc };
      const profileId = Number(payload.query?.profile ?? payload.body?.profile);
      const owner = useLibraryStore.getState().profiles.find((profile) => profile.id === profileId);
      body = await route(caller, payload.method, payload.path, payload.query ?? {}, payload.body ?? {});
      if (owner && !samePermissions(owner, useLibraryStore.getState().profiles.find((profile) => profile.id === owner.id))) {
        throw new ApiError(403, PROFILE_LOCKED);
      }
    } catch (e) {
      status = e instanceof ApiError ? e.status : 500;
      // Unexpected errors can contain file paths; browsers only get a generic message.
      body = { error: e instanceof ApiError ? e.message : 'Something went wrong. Try again.' };
      if (!(e instanceof ApiError)) console.warn('[remote]', e);
    }
    await invoke('remote_api_reply', { id: payload.id, status, body: JSON.stringify(body ?? null) }).catch(() => {});
  });
  await listen<boolean>('server-client-active', ({ payload }) => setConnected(payload));
  await listen<string>('remote-session-ended', ({ payload }) => endRemoteSession(payload));
  await listen<{ kind: string; device: string; ip: string }>('remote-security', ({ payload }) => {
    const { message, level } = describeSecurity(payload);
    useLibraryStore.getState().toast(message, level);
  });
}

let markedPrivateCovers: Promise<void> | null = null;

/** Applies the browser-access setting to the media server (at launch and when it changes). */
export async function applyRemoteAccess(requestedPort?: number) {
  if (useLibraryStore.getState().settings.remote_access) {
    markedPrivateCovers ??= import('./musicdb').then((music) => music.privateCoverNames())
      .then((names) => names.length ? invoke<void>('music_mark_private_covers', { names }) : undefined)
      .catch((error) => {
        markedPrivateCovers = null;
        throw error;
      });
    await markedPrivateCovers;
  }
  const { settings, updateSettings } = useLibraryStore.getState();
  let code = settings.remote_code;
  if (settings.remote_access && !/^\d{6}$/.test(code)) {
    code = String(100000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 900000));
    await updateSettings({ remote_code: code });
  }
  return invoke<{ port: number; addresses: string[]; web_enabled: boolean; encoder?: string | null; login_paused?: boolean }>('remote_access_set', {
    enabled: settings.remote_access,
    code,
    port: requestedPort ?? (settings.remote_port || 8732),
    name: settings.server_name,
    discoverable: settings.server_discovery,
  });
}
