import { filterVideoLibrary } from '../lib/videoAccess';
import { ownKey, withBuiltInKeys } from '../services/builtInKeys';
import { create } from 'zustand';
import * as db from '../services/db';
import { setApiKey } from '../services/tmdb';
import { guardAdult, isAdmin } from '../services/profilelock';
import { forgetSection } from '../lib/sectionMemory';
import type { BrowseEntry } from '../types/browse';
import type {
  BuiltinPlayerState,
  CastState,
  CollectionRow,
  EpisodeRow,
  MediaItem,
  MovieRow,
  PlaybackState,
  PlayableType,
  PlayTarget,
  PlaybackSession,
  PlayerTrack,
  Profile,
  ScanState,
  SeriesRow,
  Settings,
  SleepTimer,
  TorrentItem,
} from '../types/media';
import type { SearchResult } from '../services/tmdb';
import { allowedForMaturity, buildItems, buildMovieItem, buildSeriesItem, groupEpisodes } from './selectors';

export type View = 'home' | 'tv' | 'movies' | 'mylist' | 'live' | 'music' | 'browse' | 'games' | 'gameLibrary';

export interface HoverState {
  item: MediaItem;
  rect: { top: number; left: number; width: number; height: number };
  /** Optional override (e.g. Continue Watching shows the episode label + progress). */
  subtitle?: string;
  episodeId?: number;
  progress?: number;
}

type CardHover = HoverState | { catalog: symbol; item?: never; rect: HoverState['rect'] };

export interface ConfirmOptions {
  title: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
}

export interface ConfirmRequest extends ConfirmOptions {
  resolve: (ok: boolean) => void;
}

export interface ActorRef {
  /** Close the originating catalog dialog only when navigating to a different title. */
  dismissTitle?: () => void;
  name: string;
  id?: number;
  profile?: string | null;
}

export interface AnalysisState {
  running: boolean;
  message: string;
}

export interface PinRequest {
  title: string;
  subtitle?: string;
  check: (pin: string) => boolean | Promise<boolean>;
  then: () => void;
}

export type SettingsTab = 'library' | 'music' | 'torrents' | 'playback' | 'audio' | 'subtitles' | 'ratings' | 'devices' | 'home' | 'profiles' | 'trash' | 'about';

export type Overlay = 'wrapped' | 'history' | 'rename' | 'health' | null;

export interface Toast {
  id: number;
  message: string;
  kind: 'info' | 'error' | 'success';
}

interface LibraryState {
  ready: boolean;
  settings: Settings;
  movies: MovieRow[];
  series: SeriesRow[];
  episodes: EpisodeRow[];
  episodesBySeries: Map<number, EpisodeRow[]>;
  items: MediaItem[];
  /** Every item, ignoring the active profile's maturity filter. */
  allItems: MediaItem[];
  collections: CollectionRow[];
  libraryVersion: number;

  profiles: Profile[];
  activeProfile: Profile | null;
  /** "Who's watching?" screen (also used for managing profiles). */
  profileGate: 'select' | 'manage' | null;
  actor: ActorRef | null;
  overlay: Overlay;
  playerMini: boolean;
  sleepTimer: SleepTimer | null;
  /** Casting to a TV (Chromecast / DLNA), or null. */
  cast: CastState | null;
  /** The "Cast to…" device picker, with what to cast. */
  castPicker: { target: PlayTarget; start: number } | null;
  pinRequest: PinRequest | null;
  /** The speakers the player is using right now (resolved from "System default"). */
  audioOutput: { key: string; label: string } | null;
  /** What's showing over the player: "Are you still watching?" or "Sleep timer ended". */
  playerPrompt: 'still-watching' | 'sleep-ended' | 'limit' | 'bedtime' | null;
  analysis: AnalysisState;

  view: View;
  homeRevision: number;
  returnHome: () => void;
  browseKind: 'movie' | 'tv' | 'music';
  downloadsOpen: boolean;
  setDownloadsOpen: (open: boolean) => void;
  setBrowseKind: (kind: 'movie' | 'tv' | 'music') => void;
  search: string;
  browseEntry: BrowseEntry | null;
  detailKey: string | null;
  /** When set, the detail modal shows this episode's page instead of the series overview. */
  detailEpisodeId: number | null;
  fixMatchKey: string | null;
  settingsOpen: boolean;
  onboardingOpen: boolean;
  hover: CardHover | null;

  scan: ScanState;
  playback: PlaybackState;
  torrents: TorrentItem[];
  savingStreams: ReadonlySet<string>;
  blockedDownloads: ReadonlySet<string>;
  incompleteFiles: ReadonlySet<string>;
  addTorrentModal: { open: boolean; initialSource?: string; catalogMatch?: SearchResult } | null;
  pendingTorrentLink: string | null;
  toasts: Toast[];
  confirmRequest: ConfirmRequest | null;

  /** Built-in (in-window) player. */
  playerSession: PlaybackSession | null;
  playerState: BuiltinPlayerState | null;
  playerTracks: PlayerTrack[];
  playerChapters: { title: string; time: number }[];
  setPlayerSession: (s: PlaybackSession | null) => void;
  setPlayerState: (s: BuiltinPlayerState | null) => void;
  setPlayerTracks: (t: PlayerTrack[]) => void;
  setPlayerChapters: (c: { title: string; time: number }[]) => void;

  init: () => Promise<void>;
  /** In-app confirmation dialog; resolves true when the user confirms. */
  confirm: (opts: ConfirmOptions) => Promise<boolean>;
  resolveConfirm: (ok: boolean) => void;
  reload: () => Promise<void>;
  updateSettings: (patch: Partial<Settings>) => Promise<void>;
  setView: (v: View) => void;
  setSearch: (q: string) => void;
  openBrowseEntry: (entry: BrowseEntry) => void;
  clearBrowseEntry: () => void;
  openDetail: (key: string | null) => void;
  openEpisode: (id: number | null) => void;
  openFixMatch: (key: string | null) => void;
  setSettingsOpen: (open: boolean, tab?: SettingsTab) => void;
  settingsTab: SettingsTab;
  setOnboardingOpen: (open: boolean) => void;
  setHover: (h: CardHover | null) => void;
  setScan: (patch: Partial<ScanState>) => void;
  setPlayback: (patch: Partial<PlaybackState>) => void;
  openAddTorrent: (initialSource?: string, catalogMatch?: SearchResult) => void;
  openAddTorrentFromSettings: () => void;
  closeAddTorrent: () => void;
  /** Patches one movie/episode (and its card) in memory; `watched` overrides the completion ratio. */
  patchProgress: (type: PlayableType, id: number, time: number, duration: number, watched?: boolean, at?: number) => void;
  toggleMyList: (item: MediaItem) => Promise<void>;
  loadProfiles: () => Promise<void>;
  switchProfile: (id: number) => Promise<void>;
  setProfileGate: (g: 'select' | 'manage' | null) => void;
  openActor: (a: ActorRef | null) => void;
  setOverlay: (o: Overlay) => void;
  setPlayerMini: (mini: boolean) => void;
  setSleepTimer: (t: SleepTimer | null) => void;
  setCast: (c: CastState | null) => void;
  setCastPicker: (p: { target: PlayTarget; start: number } | null) => void;
  patchCast: (p: Partial<CastState>) => void;
  setPinRequest: (r: PinRequest | null) => void;
  setAudioOutput: (o: { key: string; label: string } | null) => void;
  setPlayerPrompt: (p: 'still-watching' | 'sleep-ended' | 'limit' | 'bedtime' | null) => void;
  setAnalysis: (a: AnalysisState) => void;
  toast: (message: string, kind?: Toast['kind']) => void;
  dismissToast: (id: number) => void;
}

const EMPTY_SCAN: ScanState = { running: false, phase: 'idle', current: 0, total: 0, message: '', added: 0, removed: 0 };

let toastId = 0;
let initRun: Promise<void> | null = null;
let libraryRequest = 0;
let profileSave = Promise.resolve<unknown>(undefined);

export const useLibraryStore = create<LibraryState>((set, get) => ({
  ready: false,
  settings: {
    browse_source_url: '',
    tmdb_api_key: '',
    vlc_executable_path: '',
    media_directories: [],
    opensubtitles_api_key: '',
    opensubtitles_username: '',
    opensubtitles_password: '',
    subtitle_language: 'en',
    organize_loose_files: true,
    public_scores: true,
    imdb_enabled: true,
    imdb_last_sync: '',
    player_engine: 'builtin',
    updates_auto_check: true,
    updates_last_check: '',
    subtitle_style: { size: 'medium', color: 'white', background: 'shadow', font: 'sans' },
    audio_night: false,
    audio_dialogue: false,
    intro_detection: true,
    skip_intro_auto: false,
    watch_folders: true,
    trailers_autoplay: true,
    launch_intro: true,
    launch_intro_sound: true,
    hover_stills: true,
    tv_mode: 'auto',
    ask_profile: true,
    active_profile: 0,
    still_watching_after: 3,
    audio_device: 'auto',
    audio_passthrough: false,
    audio_delays: {},
    pause_on_lock: true,
    automation: '',
    keep_running_in_background: false,
    omdb_api_key: '',
    network_shares: {},
    subtitles_auto: false,
    subtitles_auto_sync: true,
    subtitles_auto_paused: '',
    remote_downloads: false,
    remote_access: false,
    remote_code: '',
    remote_port: 8732,
    server_name: '',
    server_discovery: true,
    torrent_default_mode: 'download',
    always_confirm_downloads: false,
    torrent_delete_after_complete: false,
    torrent_history_days: 0,
    torrent_seed_ratio_limit: 0,
    torrent_seed_time_mins: 0,
    torrent_stream_cache_hours: 72,
    torrent_listen_port: 0,
    torrent_upnp: true,
    torrent_dht: true,
    torrent_lsd: true,
    torrent_trackers: true,
    torrent_max_download_kbps: 0,
    torrent_max_upload_kbps: 0,
    torrent_peer_limit: 128,
    torrent_movies_dir: '',
    torrent_tv_dir: '',
    music_directories: [],
    music_lyrics_online: true,
    soulseek_username: '',
    soulseek_password: '',
    soulseek_port: 2234,
    soulseek_quality: 'lossless',
    soulseek_share: false,
    soulseek_made_up: false,
    music_download_dir: '',
  },
  movies: [],
  series: [],
  episodes: [],
  episodesBySeries: new Map(),
  items: [],
  allItems: [],
  collections: [],
  libraryVersion: 0,

  profiles: [],
  activeProfile: null,
  profileGate: null,
  actor: null,
  overlay: null,
  playerMini: false,
  sleepTimer: null,
  cast: null,
  castPicker: null,
  settingsTab: 'library',
  pinRequest: null,
  audioOutput: null,
  playerPrompt: null,
  analysis: { running: false, message: '' },

  view: 'browse',
  homeRevision: 0,
  returnHome: () => {
    const full = get().activeProfile?.maturity === 'all';
    forgetSection(full ? 'browse:' + get().activeProfile?.id + ':movie' : 'home');
    set(s => ({ view: full ? 'browse' : 'home', browseKind: 'movie', search: '', hover: null,
      browseEntry: null, homeRevision: s.homeRevision + 1 }));
  },
  browseKind: 'movie',
  downloadsOpen: false,
  setDownloadsOpen: open => set({ downloadsOpen: open && get().activeProfile?.maturity === 'all' && !get().profileGate, hover: null }),
  setBrowseKind: browseKind => set({ view: 'browse', browseKind, search: '', hover: null, browseEntry: null }),
  search: '',
  browseEntry: null,
  detailKey: null,
  detailEpisodeId: null,
  fixMatchKey: null,
  settingsOpen: false,
  onboardingOpen: false,
  hover: null,

  scan: EMPTY_SCAN,
  playback: { active: false, type: null, id: null, time: 0, length: 0 },
  torrents: [],
  savingStreams: new Set(),
  blockedDownloads: new Set(),
  incompleteFiles: new Set(),
  addTorrentModal: null,
  pendingTorrentLink: null,
  toasts: [],
  confirmRequest: null,

  playerSession: null,
  playerState: null,
  playerTracks: [],
  playerChapters: [],
  setPlayerSession: (playerSession) => set({ playerSession, hover: null }),
  setPlayerState: (playerState) => set({ playerState }),
  setPlayerTracks: (playerTracks) => set({ playerTracks }),
  setPlayerChapters: (playerChapters) => set({ playerChapters }),

  confirm: (opts) =>
    new Promise<boolean>((resolve) => {
      get().confirmRequest?.resolve(false);
      set({ confirmRequest: { ...opts, resolve } });
    }),
  resolveConfirm: (ok) => {
    const req = get().confirmRequest;
    set({ confirmRequest: null });
    req?.resolve(ok);
  },

  // StrictMode runs the startup effect twice in development; a late second run would reopen the profile gate.
  init: () => (initRun ??= (async () => {
    const settings = withBuiltInKeys(await db.getSettings());
    setApiKey(settings.tmdb_api_key);
    set({ settings });
    const profiles = await db.listProfiles();
    const active = profiles.find((p) => p.id === settings.active_profile) ?? profiles[0] ?? null;
    if (active) db.setActiveProfile(active.id);
    set({ profiles, activeProfile: active });
    await get().reload();
    // Setup until there's something to show: video folders (with a TMDB key) or music folders.
    const onboarding = settings.media_directories.length === 0 ? (settings.music_directories ?? []).length === 0 : !settings.tmdb_api_key;
    set({
      ready: true,
      view: active?.maturity === 'all' ? 'browse' : 'home',
      onboardingOpen: onboarding && isAdmin(active),
      // A PIN-protected profile never opens without its PIN, also when setup is due (a restored
      // backup has no API keys, so setup opened and the last profile came up unlocked). The
      // picker sits above setup: the profile is unlocked first.
      profileGate: (settings.ask_profile && profiles.length > 1) || !!active?.pin ? 'select' : null,
    });
  })()),

  reload: async () => {
    const request = ++libraryRequest;
    const profileId = get().activeProfile?.id;
    if (profileId == null && get().profileGate) return;
    const [{ movies, series, episodes }, collections] = await Promise.all([db.loadLibrary(profileId).then(data=>filterVideoLibrary(data,get().activeProfile??undefined)), db.listCollections()]);
    if (request !== libraryRequest || profileId !== get().activeProfile?.id) return;
    const episodesBySeries = groupEpisodes(episodes);
    const all = buildItems(movies, series, episodesBySeries, get().blockedDownloads);
    const maturity = get().activeProfile?.maturity ?? 'all';
    const items = all.filter((i) => allowedForMaturity(i, maturity));
    set((s) => ({
      movies,
      series,
      episodes,
      episodesBySeries,
      allItems: all,
      collections,
      items,
      // Close removed titles in the same update as their rows, so overlays never lose their
      // contents while still locking the page. DetailModal retains its snapshot for the fade-out.
      detailKey: items.some((i) => i.key === s.detailKey) ? s.detailKey : null,
      detailEpisodeId: items.some((i) => i.key === s.detailKey) && episodes.some((e) => e.id === s.detailEpisodeId) ? s.detailEpisodeId : null,
      fixMatchKey: items.some((i) => i.key === s.fixMatchKey) ? s.fixMatchKey : null,
      hover: s.hover?.item && !items.some(i => i.key === s.hover?.item?.key) ? null : s.hover,
      libraryVersion: s.libraryVersion + 1,
    }));
  },

  loadProfiles: async () => {
    const profiles = await db.listProfiles();
    const current = get().activeProfile;
    const activeProfile = profiles.find((p) => p.id === current?.id) ?? null;
    if (activeProfile || !current) {
      set({ profiles, activeProfile });
      return;
    }
    // Deleting the viewer never grants access to a remaining profile.
    forgetSection();
    set({
      profiles, activeProfile: null, profileGate: 'select', pinRequest: null,
      movies: [], series: [], episodes: [], episodesBySeries: new Map(), items: [], allItems: [],
      view: 'home', search: '', actor: null, detailKey: null, detailEpisodeId: null, browseEntry: null,
      hover: null, settingsOpen: false, addTorrentModal: null,
    });
  },

  switchProfile: async (id) => {
    const profile = get().profiles.find((p) => p.id === id);
    if (!profile) return;
    db.setActiveProfile(id);
    const save = profileSave.catch(() => {}).then(() => db.saveSetting('active_profile', id));
    profileSave = save;
    set((s) => ({
      activeProfile: profile, settings: { ...s.settings, active_profile: id }, profileGate: null,
      ...(s.activeProfile?.id !== id ? { movies: [], series: [], episodes: [], episodesBySeries: new Map(), items: [], allItems: [] } : {}),
      view: profile.maturity === 'all' ? 'browse' : 'home', browseKind: 'movie', search: '', actor: null, detailKey: null, detailEpisodeId: null, browseEntry: null,
      onboardingOpen: s.onboardingOpen && isAdmin(profile), downloadsOpen: false, settingsOpen: false, addTorrentModal: null, pinRequest: null,
    }));
    forgetSection();
    await Promise.all([get().reload(), save]);
    if (get().activeProfile?.id !== id) return;
    window.scrollTo({ top: 0 });
    const pending = get().pendingTorrentLink;
    if (pending) {
      set({ pendingTorrentLink: null });
      get().openAddTorrent(pending);
    }
  },

  setProfileGate: (profileGate) => {
    const pending = profileGate ? null : get().pendingTorrentLink;
    set({ profileGate, hover: null, downloadsOpen: false, ...(profileGate ? { settingsOpen: false, addTorrentModal: null } : {}), ...(pending ? { pendingTorrentLink: null } : {}) });
    if (pending) get().openAddTorrent(pending);
  },
  openActor: (actor) => set({ actor, hover: null }),
  setOverlay: (overlay) => set({ overlay, hover: null }),
  setPlayerMini: (playerMini) => set({ playerMini, hover: null }),
  setSleepTimer: (sleepTimer) => set({ sleepTimer }),
  setCast: (cast) => set({ cast }),
  setCastPicker: (castPicker) => set({ castPicker, hover: null }),
  patchCast: (patch) => set((s) => (s.cast ? { cast: { ...s.cast, ...patch } } : {})),
  setPinRequest: (pinRequest) => set({ pinRequest }),
  setAudioOutput: (audioOutput) => set({ audioOutput }),
  setPlayerPrompt: (playerPrompt) => set({ playerPrompt }),
  setAnalysis: (analysis) => set({ analysis }),

  updateSettings: async (patch) => {
    // Only a key of the user's own is ever saved (never the built-in one).
    for (const [k, v] of Object.entries(patch)) await db.saveSetting(k as keyof Settings, ownKey(k, v) as string | string[] | boolean | number | object);
    const settings = withBuiltInKeys({ ...get().settings, ...patch });
    if (patch.tmdb_api_key !== undefined) setApiKey(settings.tmdb_api_key);
    set({ settings });
  },

  // The section frame restores each section's own scroll position (see lib/sectionMemory).
  setView: (view) => set({ view, search: '', hover: null, browseEntry: null }),
  setSearch: (search) => set({ search, hover: null }),
  openBrowseEntry: (browseEntry) => {
    if (get().activeProfile?.maturity !== 'all' || get().profileGate) return;
    // A new Browse entry starts at the top; from another section the frame does that on entry.
    const already = get().view === 'browse';
    forgetSection('browse');
    set({ view: 'browse', browseKind: browseEntry.item.kind, search: '', hover: null, detailKey: null, detailEpisodeId: null, browseEntry });
    if (already) window.scrollTo({ top: 0 });
  },
  clearBrowseEntry: () => set({ browseEntry: null }),
  openDetail: (detailKey) => set({ detailKey, detailEpisodeId: null, hover: null }),
  openEpisode: (detailEpisodeId) => set({ detailEpisodeId, hover: null }),
  // Library housekeeping is for unrestricted profiles (every way in: details, hover card, menu).
  openFixMatch: (fixMatchKey) => {
    if (fixMatchKey && (!isAdmin(get().activeProfile) || get().profileGate)) return;
    set({ fixMatchKey, hover: null });
  },
  setSettingsOpen: (settingsOpen, tab) => {
    const apply = () => set((s) => ({ settingsOpen, hover: null, settingsTab: tab ?? s.settingsTab }));
    if (settingsOpen && !isAdmin(get().activeProfile) && tab === 'torrents') return get().setDownloadsOpen(true);
    if (settingsOpen) guardAdult(apply);
    else apply();
  },
  setOnboardingOpen: (onboardingOpen) => set({ onboardingOpen: onboardingOpen && isAdmin(get().activeProfile) }),
  setHover: (hover) => set({ hover }),
  setScan: (patch) => set((s) => ({ scan: { ...s.scan, ...patch } })),
  setPlayback: (patch) => set((s) => ({ playback: { ...s.playback, ...patch } })),
  openAddTorrent: (initialSource, catalogMatch) => {
    if (get().profileGate) {
      if (initialSource) set({ pendingTorrentLink: initialSource });
      return;
    }
    guardAdult(() => set({ addTorrentModal: { open: true, initialSource, catalogMatch }, hover: null }));
  },
  openAddTorrentFromSettings: () => {
    if (get().settingsOpen && isAdmin(get().activeProfile) && !get().profileGate) set({ addTorrentModal: { open: true }, hover: null });
  },
  closeAddTorrent: () => set({ addTorrentModal: null }),

  /** Live in-memory progress update while VLC is playing (DB is written by the player service). */
  patchProgress: (type, id, time, length, watched, at) => {
    const { movies, episodes, series, episodesBySeries, items, allItems } = get();
    const now = new Date(at ?? Date.now()).toISOString().replace('T', ' ').slice(0, -1);
    const completed = watched ?? (length > 0 && time / length >= db.COMPLETED_RATIO);
    const counts = time > db.CONTINUE_MIN_SECONDS || completed;
    if (!counts) return;
    const savedAt = (row: { watch_changed_at?: string | null; last_watched_at: string | null }) => row.watch_changed_at ?? row.last_watched_at ?? '';
    const stale = (row: Parameters<typeof savedAt>[0]) => savedAt(row) > now || (at !== undefined && savedAt(row) === now);
    const patch = <T extends { progress_seconds: number; duration_seconds: number; watched: number; last_watched_at: string | null; watch_changed_at?: string | null }>(r: T): T => ({
      ...r,
      progress_seconds: completed ? 0 : Math.floor(time),
      duration_seconds: Math.round(length),
      watched: completed ? 1 : 0,
      last_watched_at: now,
      watch_changed_at: now,
    });
    // Swap only the affected card, keeping every other item's identity (and list position).
    const replace = (list: MediaItem[], matches: (i: MediaItem) => boolean, next: MediaItem) => {
      const at = list.findIndex(matches);
      if (at < 0) return list;
      const out = list.slice();
      out[at] = next;
      return out;
    };
    if (type === 'movie') {
      const at = movies.findIndex((m) => m.id === id);
      if (at < 0) return;
      if (stale(movies[at])) return;
      const row = patch(movies[at]);
      const next = movies.slice();
      next[at] = row;
      const group = row.tmdb_id == null ? [row] : next.filter((m) => m.tmdb_id === row.tmdb_id);
      const groupIds = new Set(group.map((m) => m.id));
      const item = buildMovieItem(group, get().blockedDownloads);
      const matches = (i: MediaItem) => i.kind === 'movie' && groupIds.has(i.id);
      set({ movies: next, allItems: replace(allItems, matches, item), items: replace(items, matches, item) });
    } else {
      const at = episodes.findIndex((e) => e.id === id);
      if (at < 0) return;
      if (stale(episodes[at])) return;
      const row = patch(episodes[at]);
      const nextEps = episodes.slice();
      nextEps[at] = row;
      const sAt = series.findIndex((s) => s.id === row.series_id);
      const nextSeries = series.slice();
      if (sAt >= 0 && savedAt(series[sAt]) < now) nextSeries[sAt] = { ...series[sAt], last_watched_at: now, watch_changed_at: now };
      const grouped = new Map(episodesBySeries);
      const list = (grouped.get(row.series_id) ?? []).map((e) => (e.id === id ? row : e));
      grouped.set(row.series_id, list);
      if (sAt < 0) {
        set({ episodes: nextEps, series: nextSeries, episodesBySeries: grouped });
        return;
      }
      const item = buildSeriesItem(nextSeries[sAt], list);
      const matches = (i: MediaItem) => i.kind === 'tv' && i.id === row.series_id;
      set({ episodes: nextEps, series: nextSeries, episodesBySeries: grouped, allItems: replace(allItems, matches, item), items: replace(items, matches, item) });
    }
  },

  toggleMyList: async (item) => {
    await db.setMyList(item.kind, item.id, !item.myList);
    window.dispatchEvent(new Event('truongflix:list'));
    await get().reload();
    get().toast(item.myList ? `Removed “${item.title}” from My List` : `Added “${item.title}” to My List`, 'success');
  },

  toast: (message, kind = 'info') => {
    const id = ++toastId;
    set((s) => ({ toasts: [...s.toasts, { id, message, kind }] }));
    setTimeout(() => get().dismissToast(id), kind === 'error' ? 6000 : 3500);
  },
  dismissToast: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),
}));

/** Updates one item's progress in memory without reloading the library (the caller persists it). */
export function patchProgress(type: PlayableType, id: number, time: number, duration: number, watched?: boolean, at?: number) {
  useLibraryStore.getState().patchProgress(type, id, time, duration, watched, at);
}

export const selectItem = (key: string | null) => (s: LibraryState) => (key ? (s.items.find((i) => i.key === key) ?? null) : null);
