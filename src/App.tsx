import { openSavedServer } from './services/serverClient';
import DesktopChecks from './components/layout/DesktopChecks';
import { isAdmin } from './services/profilelock';
import { lazy, Suspense, useEffect, useLayoutEffect, useState, type ReactNode } from 'react';
import { AnimatePresence, MotionConfig } from 'framer-motion';
import { SectionMemory, forgetSection } from './lib/sectionMemory';
import { useLibraryStore } from './store/useLibraryStore';
import Downloads from './components/layout/Downloads';
import { BrowseTabs } from './components/browse/BrowseNav';
import Navbar, { Wordmark } from './components/layout/Navbar';
import DesktopLibrary from './components/library/DesktopLibrary';
import { BrowseView, MyListView, SearchView } from './components/home/Browse';
import HoverPreview from './components/home/HoverPreview';
import Toasts from './components/common/Toasts';
import BackToTop from './components/common/BackToTop';
import OverlayScrollbars from './components/common/OverlayScrollbars';
import TvNavigation from './components/common/TvNavigation';
import ContextMenu, { initContextMenu } from './components/common/ContextMenu';
import ConfirmDialog from './components/common/ConfirmDialog';
import MiniPlayer from './components/player/MiniPlayer';
import ProfileGate from './components/profiles/ProfileGate';
import PinPrompt from './components/profiles/PinPrompt';
import LaunchIntro from './components/layout/LaunchIntro';
import GamesUnavailable from './components/games/GamesUnavailable';
import { autoPurgeTrash } from './services/files';
import { finishRestore, restoredMessage } from './services/backup';
import { pendingRemovedMediaFolders } from './services/db';
import { basename } from './lib/path';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { engineStatus, initPlayerEvents, playBuiltin, syncAudioFilters, syncMiniLayout, syncSubtitleStyle } from './services/player';
import { fileToBase64TorrentSource, initTorrentService } from './services/torrents';
import { autoCheckForUpdates, listenForIdleCheck } from './services/updates';
import { startBackgroundAnalysis } from './services/enrich';
import { startFolderWatch } from './services/watch';
import { reportFailure } from './services/diagnostics';
import { initMediaSession } from './services/mediasession';
import { listenForTray } from './services/tray';
import { initCastEvents } from './services/cast';
import { applyRemoteAccess, initRemoteApi } from './services/remoteapi';
import { CastBar, CastPicker } from './components/cast/CastUI';
import { reconnectOfflineShares, refreshShares } from './services/nas';
import { initDesktopMusic } from './services/music';
import MusicMiniBar from './music/components/MiniBar';
import MusicOverlays from './music/components/Overlays';
import { errorMessage } from './lib/errors';

// Windows-only; other builds compile this to null and drop the Games code.
const GamesView = __GAMES__ ? lazy(() => import('./games/components/GamesView')) : null;

// Screens and dialogs that aren't on the first paint load in their own chunks.
const loaders = {
  discover: () => import('./components/browse/Discover'),
  live: () => import('./components/live/LiveTV'),
  music: () => import('./components/music/MusicView'),
  musicPlayer: () => import('./music/components/FullPlayer'),
  settings: () => import('./components/settings/SettingsDialog'),
  detail: () => import('./components/modals/DetailModal'),
  fixMatch: () => import('./components/modals/FixMatchModal'),
  onboarding: () => import('./components/modals/OnboardingModal'),
  player: () => import('./components/player/PlayerScreen'),
  actor: () => import('./components/modals/ActorModal'),
  wrapped: () => import('./components/modals/WrappedModal'),
  history: () => import('./components/modals/HistoryModal'),
  rename: () => import('./components/modals/RenameModal'),
  health: () => import('./components/modals/HealthModal'),
  addTorrent: () => import('./components/torrents/AddTorrentModal'),
};
const TitleSearch = lazy(() => import('./components/browse/TitleSearch'));
const MusicBrowse = lazy(() => import('./components/browse/music/MusicBrowse'));
const Discover = lazy(loaders.discover);
const LiveTV = lazy(loaders.live);
const MusicView = lazy(loaders.music);
const MusicFullPlayer = lazy(loaders.musicPlayer);
const Reconnect = lazy(() => import('./components/settings/ServerConnection').then(m => ({default: m.Reconnect})));
const SettingsDialog = lazy(loaders.settings);
const DetailModal = lazy(loaders.detail);
const FixMatchModal = lazy(loaders.fixMatch);
const OnboardingModal = lazy(loaders.onboarding);
const PlayerScreen = lazy(loaders.player);
const ActorModal = lazy(loaders.actor);
const WrappedModal = lazy(loaders.wrapped);
const HistoryModal = lazy(loaders.history);
const RenameModal = lazy(loaders.rename);
const HealthModal = lazy(loaders.health);
const AddTorrentModal = lazy(loaders.addTorrent);

/** Warms every lazy chunk once the app is idle, so the first open never waits on the network/disk. */
function prefetchLazyChunks() {
  for (const load of Object.values(loaders)) void load().catch(() => {});
}

/** Start in the current media category and keep the query when changing categories. */
function UnifiedSearch({ query }: { query: string }) {
  const profile = useLibraryStore(s => s.activeProfile);
  const gate = useLibraryStore(s => s.profileGate);
  const [scope, setScope] = useState(() => {
    const { view, browseKind } = useLibraryStore.getState();
    if (view === 'music' || (view === 'browse' && browseKind === 'music')) return 'music';
    if (view === 'games' || view === 'gameLibrary') return 'games';
    return view === 'live' ? 'live' : 'video';
  });
  if (!profile || gate) return null;
  if (profile.maturity !== 'all') return <SearchView query={query} />;
  return <div className="pt-[68px]">
    <nav aria-label="Search categories" data-nav-fixed="" data-media-tabs="" className="sticky top-[68px] z-40 flex h-12 bg-nf-bg px-[4%]">
      <BrowseTabs ariaLabel="Search in" value={scope} onChange={setScope} options={[
        { value: 'video', label: 'Movies & TV' }, { value: 'music', label: 'Music' }, { value: 'live', label: 'Live TV' },
        ...(GamesView ? [{ value: 'games', label: 'Games' }] : []),
      ]} />
    </nav>
    <Suspense fallback={null}>
      {scope === 'music' ? <MusicBrowse searchQuery={query} />
        : scope === 'live' ? <LiveTV searchQuery={query} />
        : scope === 'games' && GamesView ? <GamesView searchQuery={query} />
        : <TitleSearch key={profile.id} query={query} profileId={profile.id} />}
    </Suspense>
  </div>;
}

function SectionFrame({ section, children }: { section: string; children: ReactNode }) {
  return <div className="tf-section">
    <SectionMemory section={section} active={section !== 'browse'}>{children}</SectionMemory>
  </div>;
}

function browseMusic() {
  forgetSection('music');
  useLibraryStore.getState().setView('music');
}

export default function App() {
  const ready = useLibraryStore((s) => s.ready);
  const init = useLibraryStore((s) => s.init);
  const view = useLibraryStore((s) => s.view);
  const homeRevision = useLibraryStore(s => s.homeRevision);
  const search = useLibraryStore((s) => s.search);
  const detailKey = useLibraryStore((s) => s.detailKey);
  const fixMatchKey = useLibraryStore((s) => s.fixMatchKey);
  const settingsOpen = useLibraryStore((s) => s.settingsOpen);
  const onboardingOpen = useLibraryStore((s) => s.onboardingOpen);
  const addTorrentOpen = useLibraryStore((s) => !!s.addTorrentModal?.open);
  const [fatal, setFatal] = useState<string | null>(null);
  const [connectionError, setConnectionError] = useState<string>();
  useEffect(() => {
    const unlisten = listen('choose-server', () => {
      const state = useLibraryStore.getState();
      if (!state.profileGate && isAdmin(state.activeProfile)) setConnectionError('');
    });
    return () => { void unlisten.then(stop => stop()); };
  }, []);
  const [introDone, setIntroDone] = useState(false);
  const launchIntro = useLibraryStore((s) => s.settings.launch_intro);
  const introSound = useLibraryStore((s) => s.settings.launch_intro_sound);

  useEffect(listenForIdleCheck, []);

  useEffect(() => {
    init()
      .then(async () => {
        try {
          const restored = await finishRestore();
          if (restored) useLibraryStore.getState().toast(restoredMessage(restored), restored.missing.length ? 'info' : 'success');
        } catch (error) {
          useLibraryStore.getState().toast(`Backup restore failed: ${String(error)}`, 'error');
        }
      })
      .then(async () => {
        void import('./services/maintenance').then(m=>m.startMaintenance()).catch(e=>console.warn('Cannot start server tasks',e));
        void autoPurgeTrash().catch((e) => console.warn('[trash] auto-purge failed', e));
        void import('./services/playlistImport').then((m) => m.initPlaylistImports()).catch((e) => console.warn('[playlist imports]', e));
        void initTorrentService()
          .then(() => import('./services/automation').then(m => m.startFollowing()))
          .then(() => (__GAMES__ ? import('./games/jobs').then((m) => m.initGames()) : undefined))
          .catch((e) => console.warn('[torrents]', e));
        void applyRemoteAccess().catch((e) => console.warn('[remote]', e));
        // A stalled NAS shouldn't hold up local startup work.
        void reconnectOfflineShares().then(refreshShares).then(startFolderWatch).catch((e) => console.warn('[nas]', e));
        // Files added or deleted while TruongFlix was closed: the folder watcher only sees changes
        // from now on. Music needs no TMDB key, so a music-only library is checked too.
        const s = useLibraryStore.getState().settings;
        const videos = !!s.tmdb_api_key && s.media_directories.length > 0;
        if (s.watch_folders && (videos || (s.music_directories ?? []).length > 0) && !useLibraryStore.getState().onboardingOpen) {
          window.setTimeout(() => void import('./services/scanner').then((m) => m.runScan({ quiet: true })), 5000);
        } else {
          void pendingRemovedMediaFolders().then((removed) => {
            if (removed.length) return import('./services/scanner').then((m) => m.runScan({ quiet: true }));
          }).catch((error) => console.warn('[scan] pending folder cleanup', error));
        }
        // Fill in anything missing (media info, ratings, trailers, intros) without blocking startup.
        window.setTimeout(() => void startBackgroundAnalysis(), 3000);
      })
      .then(() => void autoCheckForUpdates())
      .then(async () => {
        // TRUONGFLIX_AUTOPLAY=<file> (CI smoke test): start playing right away.
        const path = await invoke<string | null>('startup_autoplay').catch(() => null);
        if (!path) return;
        const label = basename(path).replace(/\.[^.]+$/, '');
        setTimeout(() => void playBuiltin({ type: 'movie', id: -1, filePath: path, startTime: 0, label }), 1500);
      })
      .catch((e) => {
        reportFailure('startup', e);
        setFatal(errorMessage(e));
      });
    // Warm up the player engine so the first Play starts instantly.
    void engineStatus();
    initPlayerEvents().catch((e) => console.warn('Player events unavailable', e));
    initMediaSession().catch((e) => console.warn('Media keys unavailable', e));
    initCastEvents().catch((e) => console.warn('Casting unavailable', e));
    initRemoteApi().catch((e) => console.warn('Browser access unavailable', e));
    initDesktopMusic().catch((e) => console.warn('Music unavailable', e));
  }, [init]);

  // Lock page scroll behind overlays (always on documentElement so body never becomes a nested scroller).
  const actorOpen = useLibraryStore((s) => !!s.actor);
  const unrestricted = useLibraryStore(s => s.activeProfile?.maturity === 'all');
  const downloadsOpen = useLibraryStore(s => s.downloadsOpen);
  const profileGateOpen = useLibraryStore((s) => !!s.profileGate);
  const pageOverlay = useLibraryStore((s) => s.overlay);
  useEffect(() => {
    if (!ready || profileGateOpen) return;
    const state = useLibraryStore.getState();
    void openSavedServer(isAdmin(state.activeProfile)).catch(error => setConnectionError(errorMessage(error)));
  }, [ready, profileGateOpen]);
  const overlay = connectionError !== undefined || downloadsOpen || !!detailKey || !!fixMatchKey || settingsOpen || onboardingOpen || addTorrentOpen || actorOpen || profileGateOpen || !!pageOverlay;
  useEffect(() => {
    document.documentElement.style.overflowY = overlay ? 'hidden' : '';
  }, [overlay]);

  // Built-in player: make the page transparent over the native video surface (not in the mini-player).
  const playerActive = useLibraryStore((s) => !!s.playerSession && !s.playerMini);
  const videoOpen = useLibraryStore((s) => !!s.playerSession);
  // Before paint, so the library never shows for a frame under the player as it opens.
  useLayoutEffect(() => {
    if (!playerActive) return;
    const shell = document.getElementById('app-shell');
    if (shell) shell.style.setProperty('--library-height', `${shell.offsetHeight}px`);
    document.documentElement.classList.add('player-mode');
    return () => {
      document.documentElement.classList.remove('player-mode');
      shell?.style.removeProperty('--library-height');
    };
  }, [playerActive]);

  // Live-apply player settings and keep the mini-player glued to its corner.
  const subtitleStyle = useLibraryStore((s) => s.settings.subtitle_style);
  const audioNight = useLibraryStore((s) => s.settings.audio_night);
  const audioDialogue = useLibraryStore((s) => s.settings.audio_dialogue);
  useEffect(() => syncSubtitleStyle(), [subtitleStyle]);
  useEffect(() => syncAudioFilters(), [audioNight, audioDialogue]);
  useEffect(() => {
    window.addEventListener('resize', syncMiniLayout);
    return () => window.removeEventListener('resize', syncMiniLayout);
  }, []);

  useEffect(() => {
    if (!ready) return;
    const id = window.setTimeout(prefetchLazyChunks, 1500);
    return () => window.clearTimeout(id);
  }, [ready]);

  // Settings → Devices → Keep running when closed: the tray / menu bar icon, and what closing does.
  const keepRunning = useLibraryStore((s) => s.settings.keep_running_in_background);
  useEffect(() => {
    if (ready && keepRunning) return listenForTray();
  }, [ready, keepRunning]);
  useEffect(() => {
    if (!ready) return;
    invoke('background_mode_set', { enabled: keepRunning }).catch((e) => {
      if (keepRunning) useLibraryStore.getState().toast(errorMessage(e), 'error');
      else console.warn('[background]', e);
    });
  }, [ready, keepRunning]);

  // Restart folder watching when the folders or the setting change.
  const dirsKey = useLibraryStore((s) => `${s.settings.watch_folders}|${s.settings.tmdb_api_key ? 1 : 0}|${s.settings.media_directories.join('|')}|${(s.settings.music_directories ?? []).join('|')}`);
  useEffect(() => {
    if (ready) {
      void startFolderWatch().catch((e) => console.warn('[watch]', e));
      void refreshShares().then(startFolderWatch).catch((e) => console.warn('[nas]', e));
    }
  }, [ready, dirsKey]);

  // Escape closes the top-most overlay; global drag-and-drop opens .torrent files & magnet links.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      const s = useLibraryStore.getState();
      if (s.addTorrentModal?.open) s.closeAddTorrent();
      else if (s.fixMatchKey) s.openFixMatch(null);
      else if (s.actor) s.openActor(null);
      else if (s.detailEpisodeId != null) s.openEpisode(null);
      else if (s.detailKey) s.openDetail(null);
      else if (s.settingsOpen) s.setSettingsOpen(false);
      else if (s.overlay) s.setOverlay(null);
      else if (s.hover) s.setHover(null);
      else return;
      // Handled: TV mode's Back falls through to the navbar/Home only when nothing closed.
      e.preventDefault();
    };
    const onDragOver = (e: DragEvent) => {
      if (e.dataTransfer?.types.includes('Files') || e.dataTransfer?.types.includes('text/uri-list')) {
        e.preventDefault();
      }
    };
    const onDrop = async (e: DragEvent) => {
      const s = useLibraryStore.getState();
      if (!s.ready || s.addTorrentModal?.open) return;
      const file = Array.from(e.dataTransfer?.files ?? []).find((f) => f.name.toLowerCase().endsWith('.torrent'));
      if (file) {
        e.preventDefault();
        if (!isAdmin(s.activeProfile) || s.profileGate) return;
        try {
          const b64 = await fileToBase64TorrentSource(file);
          const current = useLibraryStore.getState();
          if (current.activeProfile?.id === s.activeProfile?.id && !current.profileGate) current.openAddTorrent(b64);
        } catch (error) {
          s.toast(error instanceof Error ? error.message : String(error), 'error');
        }
        return;
      }
      const text = (e.dataTransfer?.getData('text/uri-list') || e.dataTransfer?.getData('text/plain') || '').trim();
      if (text.toLowerCase().startsWith('magnet:')) {
        e.preventDefault();
        if (!s.profileGate && isAdmin(s.activeProfile)) s.openAddTorrent(text);
      }
    };
    let unlistenDrop: (() => void) | null = null;
    void listen<{ paths?: string[] }>('tauri://drag-drop', ({ payload }) => {
      const torrentPath = payload?.paths?.find((p) => p.toLowerCase().endsWith('.torrent'));
      const s = useLibraryStore.getState();
      if (torrentPath && s.ready && !s.profileGate && isAdmin(s.activeProfile)) s.openAddTorrent(torrentPath);
    })
      .then((fn) => {
        unlistenDrop = fn;
      })
      .catch(() => {});

    const stopMenu = initContextMenu();
    window.addEventListener('keydown', onKey);
    window.addEventListener('dragover', onDragOver);
    window.addEventListener('drop', onDrop);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('dragover', onDragOver);
      window.removeEventListener('drop', onDrop);
      stopMenu();
      unlistenDrop?.();
    };
  }, []);

  if (fatal) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-4 p-10 text-center">
        <Wordmark className="text-5xl" />
        <p className="max-w-lg text-nf-secondary">TruongFlix couldn’t open its library database.</p>
        <pre className="selectable max-w-2xl whitespace-pre-wrap rounded bg-black/40 p-4 text-left text-xs text-nf-muted">{fatal}</pre>
        {/* Often temporary (the database locked by another copy of the app, or a busy disk). */}
        <button type="button" autoFocus onClick={() => window.location.reload()} className="nf-btn-red px-6 py-2 font-semibold">
          Try again
        </button>
      </div>
    );
  }

  if (!ready) {
    return (
      <div className="fixed inset-0 grid place-items-center bg-black" role="status" aria-label="Starting TruongFlix">
        <span className="h-6 w-6 animate-spin rounded-full border-2 border-white/20 border-t-white opacity-0 [animation:spin_1s_linear_infinite,tf-starting_250ms_2s_forwards]" />
      </div>
    );
  }

  const section = search.trim() ? 'search' : view;

  return (
    <MotionConfig reducedMotion="user">
      <div id="app-root" className="relative min-h-screen bg-nf-bg">
        {/* Stays mounted (just hidden) during playback so scroll position and open pages survive. */}
        <DesktopChecks quiet={overlay || videoOpen || (launchIntro && !introDone)}>
        <DesktopLibrary>
        <div id="app-shell">
          <Navbar />
          {/* Pages scroll clear of the music bar while it shows. */}
          <main className={section === 'browse' || section === 'mylist' || section === 'search' ? '' : 'pt-12 xl:pt-0'} style={{ paddingBottom: 'var(--tf-music-bar, 0px)' }}>
            {/* One short fade between sections; each section restores where you left it. */}
              <SectionFrame key={section + homeRevision} section={section}>
                {search.trim() ? <UnifiedSearch query={search} /> : view === 'browse' || (view === 'mylist' && unrestricted) ? (
                  <Suspense fallback={null}><Discover /></Suspense>
                ) : view === 'games' || view === 'gameLibrary' ? (
                  GamesView ? <Suspense fallback={null}><GamesView library={view === 'gameLibrary'} /></Suspense> : <GamesUnavailable />
                ) : view === 'live' ? (
                  <Suspense fallback={null}><LiveTV /></Suspense>
                ) : view === 'music' ? (
                  <Suspense fallback={null}><MusicView /></Suspense>
                ) : view === 'mylist' ? (
                  <MyListView />
                ) : (
                  <BrowseView view={view} />
                )}
              </SectionFrame>
          </main>

          <HoverPreview />
          {downloadsOpen && unrestricted && !profileGateOpen && <Downloads />}
          {/* Each dialog gets its own boundary so loading one never blanks the others. */}
          <Suspense fallback={null}><AnimatePresence>{detailKey && <DetailModal key="detail" />}</AnimatePresence></Suspense>
          <Suspense fallback={null}><AnimatePresence>{fixMatchKey && <FixMatchModal key={fixMatchKey} />}</AnimatePresence></Suspense>
          <Suspense fallback={null}><AnimatePresence>{settingsOpen && <SettingsDialog key="settings" />}</AnimatePresence></Suspense>
          <Suspense fallback={null}><AnimatePresence>{addTorrentOpen && <AddTorrentModal key="add-torrent" />}</AnimatePresence></Suspense>
          <Suspense fallback={null}><AnimatePresence>{onboardingOpen && <OnboardingModal key="onboarding" />}</AnimatePresence></Suspense>
          <Suspense fallback={null}><ActorModal /></Suspense>
          <Suspense fallback={null}>
            <AnimatePresence>
              {pageOverlay === 'wrapped' && <WrappedModal key="wrapped" />}
              {pageOverlay === 'history' && <HistoryModal key="history" />}
              {pageOverlay === 'rename' && <RenameModal key="rename" />}
              {pageOverlay === 'health' && <HealthModal key="health" />}
            </AnimatePresence>
          </Suspense>
        </div>
        </DesktopLibrary>
        </DesktopChecks>
        <MiniPlayer />
        {/* A video (full screen or in the mini player) has the bottom of the window to itself. */}
        {!videoOpen && <MusicMiniBar onBrowse={browseMusic} />}
        <Suspense fallback={null}><MusicFullPlayer onBrowse={browseMusic} /></Suspense>
        <MusicOverlays />
        <CastBar />
        <CastPicker />
        <Suspense fallback={null}><PlayerScreen /></Suspense>
        {connectionError !== undefined && !profileGateOpen && isAdmin(useLibraryStore.getState().activeProfile) && !videoOpen && (
          <Suspense fallback={null}><Reconnect error={connectionError} close={() => setConnectionError(undefined)} /></Suspense>
        )}
        <ProfileGate />
        <PinPrompt />
        <BackToTop />
        <OverlayScrollbars />
        <Toasts />
        <ConfirmDialog />
        <TvNavigation />
        <ContextMenu />
        {launchIntro && !introDone && !onboardingOpen && <LaunchIntro sound={introSound} onDone={() => setIntroDone(true)} />}
      </div>
    </MotionConfig>
  );
}
