import { convertFileSrc, invoke } from '@tauri-apps/api/core';
import { create } from 'zustand';
import { readLiveData, writeLiveData } from './db';
import { useLibraryStore } from '../store/useLibraryStore';
import type { ChannelHealth, LiveChannel, LiveMultiviewState, LivePlaylist, LivePreferences, SportsEvent } from '../types/live';

export const LEAGUES = [
  ['football/nfl', 'NFL'],
  ['football/college-football', 'College football'],
  ['basketball/nba', 'NBA'],
  ['basketball/wnba', 'WNBA'],
  ['basketball/mens-college-basketball', 'College basketball'],
  ['baseball/mlb', 'MLB'],
  ['hockey/nhl', 'NHL'],
  ['soccer/usa.1', 'MLS'],
  ['soccer/eng.1', 'Premier League'],
  ['soccer/uefa.champions', 'Champions League'],
] as const;

export const localDate = (date = new Date()) =>
  `${date.getFullYear()}${String(date.getMonth() + 1).padStart(2, '0')}${String(date.getDate()).padStart(2, '0')}`;
export const channelKey = (playlist: string, channel: string) => `${playlist}/${channel}`;
const defaults = (): LivePreferences => ({
  playlist: '',
  favourites: [],
  teams: [],
  matches: {},
  showUnavailable: false,
});

interface LiveState {
  playlists: LivePlaylist[];
  preferences: LivePreferences;
  profileId: number;
  ready: boolean;
  checking: boolean;
  checked: number;
  total: number;
  playbackError: string;
  multiviewState: LiveMultiviewState | null;
  /** A web player channel was stopped (screen locked) and waits for Resume. */
  webPaused: boolean;
  set: (patch: Partial<LiveState>) => void;
}
export const useLiveStore = create<LiveState>((set) => ({
  playlists: [],
  preferences: defaults(),
  profileId: 0,
  ready: false,
  checking: false,
  checked: 0,
  total: 0,
  playbackError: '',
  multiviewState: null,
  webPaused: false,
  set,
}));

let loadGeneration = 0;
let saveQueue: Promise<unknown> = Promise.resolve();
let savedPlaylists: Promise<LivePlaylist[]> | undefined;

export function loadLivePlaylists() {
  savedPlaylists ??= saveQueue.catch(() => {}).then(() => readLiveData<LivePlaylist[]>('playlists', []));
  const pending = savedPlaylists;
  void pending.catch(() => { if (savedPlaylists === pending) savedPlaylists = undefined; });
  return pending;
}

function persistPlaylists() {
  const value = useLiveStore.getState().playlists;
  const save = saveQueue.catch(() => {}).then(() => writeLiveData('playlists', value));
  saveQueue = save;
  savedPlaylists = save.then(() => value);
  const pending = savedPlaylists;
  void pending.catch(() => { if (savedPlaylists === pending) savedPlaylists = undefined; });
  return save;
}
export async function initLive(profileId: number) {
  const generation = ++loadGeneration;
  useLiveStore.setState({ ready: false });
  await saveQueue.catch(() => {});
  savedPlaylists = undefined;
  const [playlists, preferences] = await Promise.all([
    loadLivePlaylists(),
    readLiveData<LivePreferences>(`profile:${profileId}`, defaults()),
  ]);
  if (generation !== loadGeneration) return;
  useLiveStore.setState({ playlists, preferences: { ...defaults(), ...preferences }, profileId, ready: true });
}
export async function setLivePreferences(patch: Partial<LivePreferences>) {
  const state = useLiveStore.getState();
  const preferences = { ...state.preferences, ...patch };
  useLiveStore.setState({ preferences });
  await writeLiveData(`profile:${state.profileId}`, preferences);
}
const text = (value: unknown, max = 200) => (typeof value === 'string' ? value.trim().slice(0, max) : '');
const httpsUrl = (value: string, base?: string) => {
  try {
    const url = new URL(value, base);
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : '';
  } catch {
    return '';
  }
};

/**
 * Reads a web channel list: `{ baseUrl?, channels: [{ id, name, url?, region?, quality?, sport?, live? }] }`.
 * Each channel needs an HTTPS player link (its `url`, or `baseUrl` + `id`).
 */
export function parseWebList(data: unknown): LiveChannel[] {
  const list = data as { baseUrl?: unknown; channels?: unknown };
  if (!list || !Array.isArray(list.channels)) throw new Error('This address did not return a channel list with a "channels" array');
  const base = httpsUrl(text(list.baseUrl, 2000)) || undefined;
  const seen = new Set<string>();
  const channels = list.channels.slice(0, 5000).flatMap((raw): LiveChannel[] => {
    const entry = (raw ?? {}) as Record<string, unknown>;
    const id = text(entry.id, 120);
    const given = text(entry.url, 2000);
    const url = given ? httpsUrl(given) : id && base ? httpsUrl(encodeURIComponent(id), base) : '';
    const key = `web:${id || url}`;
    if (!url || seen.has(key)) return [];
    seen.add(key);
    const region = text(entry.region, 40) || text(entry.flag, 8).toUpperCase();
    return [{
      id: key,
      tvgId: '',
      name: text(entry.name) || id || 'Channel',
      logo: httpsUrl(text(entry.logo, 2000)),
      group: text(entry.sport, 60) || text(entry.category, 60) || 'Channels',
      transport: { url, referrer: '', userAgent: '' },
      web: { url, region, quality: text(entry.quality, 20), live: entry.live !== false },
    }];
  });
  if (!channels.length) throw new Error('This channel list has no channels with an HTTPS player link');
  return channels;
}

/** The web player link, styled to match TruongFlix's own player. */
export function webPlayerUrl(url: string, { muted = false, compact = false } = {}) {
  const link = new URL(url);
  // Multiview picks which channel is heard; small players get smaller controls.
  if (muted) link.searchParams.set('muted', '1');
  if (compact && !link.searchParams.has('scale')) link.searchParams.set('scale', '0.8');
  const style: Record<string, string> = {
    accent: 'e50914',
    bg: '000000',
    radius: '4',
    frame: '0',
    brand: '0',
    title: '0',
    fullscreen: '0',
    autoplay: '1',
  };
  for (const [key, value] of Object.entries(style)) if (!link.searchParams.has(key)) link.searchParams.set(key, value);
  return link.href;
}

export async function importPlaylist(name: string, input: string, existing?: string, kind: 'm3u' | 'web' = 'm3u') {
  const channels =
    kind === 'web'
      ? parseWebList(await invoke<unknown>('live_web_list', { url: input.trim() }))
      : await invoke<LiveChannel[]>('live_import', { input });
  const state = useLiveStore.getState();
  const old = state.playlists.find((p) => p.id === existing);
  const previousChannels = new Map(old?.channels.map((channel) => [channel.id, channel]));
  const health: Record<string, ChannelHealth> = {};
  const now = Date.now();
  for (const channel of channels) {
    const previous = previousChannels.get(channel.id);
    if (channel.web) {
      // Web lists say which channels are on air; there is no stream to check.
      if (!channel.web.live)
        health[channel.id] = { state: 'unavailable', reason: 'Off the air', checkedAt: now, retryAt: now, failures: 0 };
      else if (old?.health[channel.id]?.state === 'verified') health[channel.id] = old.health[channel.id];
    } else if (previous && JSON.stringify(previous.transport) === JSON.stringify(channel.transport) && old?.health[channel.id])
      health[channel.id] = old.health[channel.id];
  }
  const playlist: LivePlaylist = {
    id: existing || crypto.randomUUID(),
    ...(kind === 'web' && { kind }),
    name: name.trim() || (kind === 'web' ? 'My channels' : 'My playlist'),
    input: kind === 'web' ? input.trim() : input,
    channels,
    health,
    updatedAt: Date.now(),
  };
  useLiveStore.setState({ playlists: [...state.playlists.filter((p) => p.id !== playlist.id), playlist] });
  await persistPlaylists();
  await setLivePreferences({ playlist: playlist.id });
  return playlist;
}
export async function removePlaylist(id: string) {
  await cancelChecks();
  const state = useLiveStore.getState();
  const playlists = state.playlists.filter((p) => p.id !== id);
  useLiveStore.setState({ playlists });
  await persistPlaylists();
  if (state.preferences.playlist === id) await setLivePreferences({ playlist: playlists[0]?.id ?? '' });
}

/** Strict aliases preserve network identities: CBS Sports HQ is never a match for CBS. */
const ALIASES: Record<string, string> = {
  fox: 'fox',
  'fox sports 1': 'fs1',
  fs1: 'fs1',
  'fox sports 2': 'fs2',
  fs2: 'fs2',
  espn: 'espn',
  espn2: 'espn2',
  'espn 2': 'espn2',
  espnu: 'espnu',
  'espn u': 'espnu',
  abc: 'abc',
  cbs: 'cbs',
  nbc: 'nbc',
  'nfl network': 'nflnetwork',
  nflnetwork: 'nflnetwork',
  'nba tv': 'nbatv',
  nbatv: 'nbatv',
  'nhl network': 'nhlnetwork',
  nhlnetwork: 'nhlnetwork',
  'nhl net': 'nhlnetwork',
  tnt: 'tnt',
  tbs: 'tbs',
  'sec network': 'secnetwork',
  secnetwork: 'secnetwork',
  'big ten network': 'bigtennetwork',
  btn: 'bigtennetwork',
  'acc network': 'accnetwork',
  accn: 'accnetwork',
  'usa network': 'usanetwork',
  usa: 'usanetwork',
  'cbs sports network': 'cbssportsnetwork',
  cbssn: 'cbssportsnetwork',
  espnews: 'espnews',
  'espn news': 'espnews',
  'the cw': 'cw',
  cw: 'cw',
  trutv: 'trutv',
  'tru tv': 'trutv',
  'golf channel': 'golf',
  golf: 'golf',
  'tennis channel': 'tennis',
  'mlb network': 'mlbnetwork',
  'nba tv canada': 'nbatv',
  'big ten': 'bigtennetwork',
  'pac 12 network': 'pac12network',
  'longhorn network': 'longhornnetwork',
  lhn: 'longhornnetwork',
  'sec network+': 'secnetworkplus',
  'acc network extra': 'accnx',
};
const normalized = (s: string) =>
  s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9+]+/g, ' ')
    .trim();
const compactAliases = new Map(Object.entries(ALIASES).map(([alias, key]) => [alias.replace(/ /g, ''), key]));
const channelNetworks = new WeakMap<LiveChannel, string>();
export function broadcasterKey(name: string) {
  const key = normalized(name)
    // Schedules shorten names ("USA Net", "CBS Sports Ntwk"); feeds add feed labels.
    .replace(/\b(net|ntwk|nw)\b/g, 'network')
    .replace(/\s+(east|west|feed|backup( \d+)?|alt|alternate)$/g, '')
    .replace(/\s+(hd|sd|fhd|uhd|4k|us|usa)$/g, '')
    .trim();
  return ALIASES[key] ?? compactAliases.get(key.replace(/ /g, '')) ?? key.replace(/ /g, '');
}
function identifyBroadcaster(channel: LiveChannel): string {
  const canonical = channel.tvgId.split('@')[0];
  if (canonical.toLowerCase().endsWith('.us')) return broadcasterKey(canonical.slice(0, -3));
  if (/\.[a-z]{2}$/i.test(canonical)) return `foreign:${canonical.toLowerCase()}`;
  const clean = channel.name
    .replace(/\([^)]*\)|\[[^\]]*\]/g, '')
    .replace(/\b(HD|SD|FHD|UHD|4K)\b/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  const exact = broadcasterKey(clean);
  if (Object.values(ALIASES).includes(exact)) return exact;
  // Common affiliate labels, including a call sign, are candidates requiring a regional choice.
  const affiliate = clean.match(/^(ABC|CBS|NBC|FOX)\s+(K[A-Z0-9-]{2,8}|W[A-Z0-9-]{2,8})$/i);
  return affiliate ? affiliate[1].toLowerCase() : exact;
}
export function channelBroadcaster(channel: LiveChannel): string {
  let key = channelNetworks.get(channel);
  if (key == null) {
    key = identifyBroadcaster(channel);
    channelNetworks.set(channel, key);
  }
  return key;
}
export interface ChannelMatch {
  playlist: LivePlaylist;
  channel: LiveChannel;
  key: string;
}

export interface LiveFeed {
  match: ChannelMatch;
  event?: SportsEvent;
}

export function sameLiveFeed(a: ChannelMatch, b: ChannelMatch) {
  const first = a.channel.transport;
  const second = b.channel.transport;
  return first.url === second.url && first.referrer === second.referrer && first.userAgent === second.userAgent;
}

export function findLiveChannel(playlistId: string, id: string): ChannelMatch | undefined {
  const playlist = useLiveStore.getState().playlists.find((p) => p.id === playlistId);
  const channel = playlist?.channels.find((c) => c.id === id);
  if (playlist && channel) return { playlist, channel, key: channelKey(playlistId, id) };
}
export const eventMappingKey = (event: SportsEvent) =>
  event.broadcasts.length ? event.broadcasts.map(broadcasterKey).sort().join('|') : `event:${event.id}`;
export function eventMatches(
  event: SportsEvent,
  playlists: LivePlaylist[],
  showUnavailable = false,
  mappings: Record<string, string> = {},
): ChannelMatch[] {
  const networks = new Set(event.broadcasts.map(broadcasterKey));
  const manual = mappings[eventMappingKey(event)];
  return playlists.flatMap((playlist) => {
    // Look the networks up in the playlist's index rather than reading every channel for every
    // event: a big playlist and a busy day of games otherwise made Live TV lag on each update.
    const index = playlistIndex(playlist);
    const found = new Set<number>();
    for (const network of networks) for (const i of index.byNetwork.get(network) ?? []) found.add(i);
    if (manual) for (const i of index.byKey.get(manual) ?? []) found.add(i);
    return [...found]
      .sort((a, b) => a - b)
      .map((i) => playlist.channels[i])
      .filter((channel) => showUnavailable || playlist.health[channel.id]?.state !== 'unavailable')
      .map((channel) => ({ playlist, channel, key: channelKey(playlist.id, channel.id) }));
  });
}

interface PlaylistIndex {
  id: string;
  byNetwork: Map<string, number[]>;
  byKey: Map<string, number[]>;
  byId: Map<string, LiveChannel>;
}
// Keyed by the channel list, which health updates keep (they only replace the playlist object).
const playlistIndexes = new WeakMap<LiveChannel[], PlaylistIndex>();
function playlistIndex(playlist: LivePlaylist): PlaylistIndex {
  const cached = playlistIndexes.get(playlist.channels);
  if (cached?.id === playlist.id) return cached;
  const index: PlaylistIndex = { id: playlist.id, byNetwork: new Map(), byKey: new Map(), byId: new Map() };
  const add = (map: Map<string, number[]>, key: string, i: number) => {
    const list = map.get(key);
    if (list) list.push(i);
    else map.set(key, [i]);
  };
  playlist.channels.forEach((channel, i) => {
    add(index.byNetwork, channelBroadcaster(channel), i);
    add(index.byKey, channelKey(playlist.id, channel.id), i);
    index.byId.set(channel.id, channel);
  });
  playlistIndexes.set(playlist.channels, index);
  return index;
}

interface RawTeam {
  id?: string;
  displayName?: string;
  abbreviation?: string;
  color?: string;
  logo?: string;
}
interface RawEvent {
  id?: string;
  name?: string;
  date?: string;
  status?: { type?: { state?: string; completed?: boolean; shortDetail?: string; detail?: string } };
  competitions?: {
    date?: string;
    status?: RawEvent['status'];
    competitors?: { team?: RawTeam; score?: string | number; curatedRank?: { current?: number } }[];
    broadcasts?: { names?: string[] }[];
    geoBroadcasts?: { region?: string; lang?: string; media?: { shortName?: string } }[];
  }[];
}
export function parseSports(data: unknown, league: string): SportsEvent[] {
  const events = (data as { events?: RawEvent[] })?.events;
  if (!Array.isArray(events)) throw new Error('Sports provider returned an invalid schedule');
  return events.flatMap((event) => {
    const competition = event.competitions?.[0];
    const date = competition?.date ?? event.date ?? '';
    if (!event.id || !event.name || !Number.isFinite(Date.parse(date))) return [];
    const status = competition?.status?.type ?? event.status?.type;
    const regional = competition?.geoBroadcasts
      ?.filter((b) => b.region?.toLowerCase() === 'us' && (!b.lang || b.lang === 'en'))
      .map((b) => b.media?.shortName)
      .filter((b): b is string => !!b);
    const broadcasts = regional?.length ? regional : (competition?.broadcasts?.flatMap((b) => b.names ?? []) ?? []);
    return [
      {
        id: `espn:${league}:${event.id}`,
        name: event.name,
        league,
        sport: league.split('/')[0],
        date,
        status:
          status?.completed || status?.state === 'post'
            ? ('finished' as const)
            : status?.state === 'in'
              ? ('live' as const)
              : ('upcoming' as const),
        detail: status?.shortDetail || status?.detail || '',
        broadcasts: [...new Set(broadcasts)],
        teams: (competition?.competitors ?? []).map(({ team, score, curatedRank }) => ({
          id: `${league}:${team?.id ?? team?.displayName}`,
          name: team?.displayName ?? '',
          abbreviation: team?.abbreviation ?? '',
          score: /^(?:\d+)(?:\.\d+)?$/.test(String(score ?? '').trim()) ? String(score).trim() : '',
          color: /^[0-9a-f]{6}$/i.test(team?.color ?? '') ? `#${team!.color}` : '#303030',
          logo: team?.logo ?? '',
          // ESPN uses 99 for unranked teams.
          ...(Number.isInteger(curatedRank?.current) && curatedRank!.current! >= 1 && curatedRank!.current! <= 25 && { rank: curatedRank!.current }),
        })),
      },
    ];
  });
}

const schedules = new Map<string, Promise<{ events: SportsEvent[]; stale: boolean; fetchedAt: number }>>();
export function sportsSchedule(league: string, date: string, force = false) {
  const key = `${league}:${date}`;
  if (schedules.has(key)) return schedules.get(key)!;
  const promise = (async () => {
    const old = await readLiveData<{ events: SportsEvent[]; fetchedAt: number } | null>(`sports:${key}`, null);
    const ttl = old?.events.some((e) => e.status === 'live') ? 30_000 : date === localDate() ? 60_000 : 600_000;
    if (!force && old && Date.now() - old.fetchedAt < ttl)
      return { ...old, stale: false };
    try {
      const data = await invoke<unknown>('live_sports', { league, date });
      const next = { events: parseSports(data, league), fetchedAt: Date.now() };
      await writeLiveData(`sports:${key}`, next);
      return { ...next, stale: false };
    } catch (error) {
      if (old) return { ...old, stale: true };
      throw error;
    }
  })().finally(() => schedules.delete(key));
  schedules.set(key, promise);
  return promise;
}

interface CheckResult {
  state: 'reachable' | 'failed' | 'unknown' | 'rate_limited' | 'cancelled';
  reason: string;
  retryAfter: number;
}
export function applyHealth(
  previous: ChannelHealth | undefined,
  result: CheckResult,
  now = Date.now(),
): ChannelHealth | undefined {
  if (result.state === 'cancelled') return previous;
  if (result.state === 'reachable')
    return {
      state: previous?.state === 'verified' ? 'verified' : 'reachable',
      reason: '',
      checkedAt: now,
      retryAt: now + 30 * 60_000,
      failures: 0,
    };
  if (result.state !== 'failed') {
    // The same inconclusive answer again (a provider refusing checks, an encrypted stream) is asked
    // less and less often: 5 min, 15, 45… up to 6 h. Every 5 minutes forever could push an IPTV
    // account over its connection limit.
    const base = Math.max(60, result.retryAfter || 300) * 1000;
    const before = previous && previous.reason === result.reason ? previous.retryAt - previous.checkedAt : 0;
    return {
      state: previous?.state ?? 'unknown',
      failures: previous?.failures ?? 0,
      checkedAt: now,
      retryAt: now + Math.min(Math.max(base, before * 3), 6 * 3600_000),
      reason: result.reason,
    };
  }
  const failures = (previous?.failures ?? 0) + 1;
  return {
    state: failures >= 2 ? 'unavailable' : 'suspect',
    reason: result.reason,
    checkedAt: now,
    failures,
    retryAt: now + [30_000, 300_000, 900_000, 3_600_000][Math.min(failures - 1, 3)],
  };
}
function setHealth(playlistId: string, channelId: string, health: ChannelHealth) {
  useLiveStore.setState((s) => ({
    playlists: s.playlists.map((p) =>
      p.id === playlistId ? { ...p, health: { ...p.health, [channelId]: health } } : p,
    ),
  }));
}
let scan = 0;
export async function cancelChecks() {
  scan++;
  useLiveStore.setState({ checking: false });
  await invoke('live_check_begin');
}
export async function checkChannels(matches: ChannelMatch[], force = false) {
  const ticket = ++scan;
  const generation = await invoke<number>('live_check_begin');
  if (ticket !== scan) return;
  const queue = [...new Map(matches.map((m) => [m.key, m])).values()].filter(
    ({ playlist, channel }) =>
      !channel.web && (force || !playlist.health[channel.id] || playlist.health[channel.id].retryAt <= Date.now()),
  );
  if (!queue.length) return;
  useLiveStore.setState({ checking: true, checked: 0, total: queue.length });
  let next = 0;
  const updates = new Map<string, Map<string, { channel: LiveChannel; health: ChannelHealth }>>();
  let completed = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const flush = () => {
    clearTimeout(timer);
    timer = undefined;
    if (!completed) return;
    useLiveStore.setState((s) => ({
      checked: ticket === scan ? s.checked + completed : s.checked,
      playlists: updates.size ? s.playlists.map((p) => {
        const changes = updates.get(p.id);
        if (!changes) return p;
        const health = { ...p.health };
        const channels = playlistIndex(p).byId;
        for (const [id, change] of changes) {
          if (channels.get(id) === change.channel && (health[id]?.checkedAt ?? 0) <= change.health.checkedAt) {
            health[id] = change.health;
          }
        }
        return { ...p, health };
      }) : s.playlists,
    }));
    updates.clear();
    completed = 0;
  };
  try {
    await Promise.all(
      Array.from({ length: Math.min(4, queue.length) }, async () => {
        while (next < queue.length && ticket === scan) {
          const match = queue[next++];
          if (navigator.onLine === false) break;
          const target = useLibraryStore.getState().playerSession?.target;
          if (target?.type === 'live') {
            const playlist = useLiveStore.getState().playlists.find((p) => p.id === target.playlistId);
            const active = playlist && playlistIndex(playlist).byId.get(target.id);
            if (active && new URL(active.transport.url).host === new URL(match.channel.transport.url).host) continue;
          }
          const response = await invoke<CheckResult>('live_check', {
            transport: match.channel.transport,
            generation,
          }).catch(() => ({ state: 'unknown' as const, reason: 'Check unavailable', retryAfter: 300 }));
          if (ticket !== scan) return;
          const current = useLiveStore.getState().playlists.find((p) => p.id === match.playlist.id);
          const channel = current && playlistIndex(current).byId.get(match.channel.id);
          if (!current || !channel || (channel !== match.channel && JSON.stringify(channel.transport) !== JSON.stringify(match.channel.transport))) continue;
          const health = applyHealth(current.health[match.channel.id], response);
          if (health) {
            let changes = updates.get(current.id);
            if (!changes) updates.set(current.id, (changes = new Map()));
            changes.set(channel.id, { channel, health });
          }
          completed++;
          timer ??= setTimeout(flush, 150);
        }
      }),
    );
  } finally {
    flush();
    if (ticket === scan) useLiveStore.setState({ checking: false });
    await persistPlaylists();
  }
}
export function verifiedChannel(playlistId: string, channelId: string) {
  setHealth(playlistId, channelId, {
    state: 'verified',
    checkedAt: Date.now(),
    retryAt: Date.now() + 30 * 60_000,
    failures: 0,
    reason: '',
  });
  void persistPlaylists();
}

const artwork = new Map<string, Promise<string>>();
export function liveArtwork(url: string) {
  if (!/^https?:\/\//.test(url)) return Promise.reject(new Error('No artwork'));
  if (!artwork.has(url)) {
    if (artwork.size >= 256) artwork.delete(artwork.keys().next().value!);
    artwork.set(
      url,
      invoke<string>('live_artwork', { url })
        .then(convertFileSrc)
        .catch((error) => {
          artwork.delete(url);
          throw error;
        }),
    );
  }
  return artwork.get(url)!;
}
