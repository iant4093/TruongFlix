import { nextFromQueue } from '../lib/videoQueue';
import { useRemoteSync } from './profileSync';
import { CardMenus, RemoteMenus } from './RemoteMenus';
import AutoChecks, { CheckBadge } from '../components/common/AutoChecks';
import type { CheckClient } from '../lib/following';
import RemoteVerification from './RemoteVerification';
import { useRemoteFollowing } from './following';
import { ListSections } from '../components/common/Following';
import RemoteCatalog from './RemoteCatalog';
import { useLibraryResults } from '../hooks/useCatalogSearch';
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { forgetScroll, restoreScroll, saveScroll } from './scrollMemory';
import Profiles from './Profiles';
import { LinkDevice, PairScreen, readPairCode } from './PairDevice';
import { nativeTv, useTvHomeBack } from './nativeTv';
import ServerActions, { desktopClient, desktopPlayback, useNumberPad } from './ServerActions';
import { ReconnectingLibrary, ServerUnavailable, useServerConnection } from './ServerConnection';
import TvDigits from './TvDigits';
import TvControls from './TvControls';
import { useLeaving } from '../lib/leaving';
import { Download } from 'lucide-react';
import Dropdown from '../components/common/Dropdown';
import Navigation, { Wordmark } from '../components/layout/Navigation';
import { openTab } from '../music/nav';
import ProfileAvatar from '../components/common/ProfileAvatar';
import type { RemoteItem, RemoteLibrary, RemotePlayable, RemoteProfile, RemoteTitle } from './types';
import { PROFILE_LOCKED } from './types';
import { Poster } from './RemoteBits';
import TitlePage from './RemoteTitle';
import { api, ApiStatusError, AuthError, getToken, login, qs, SERVER_RECOVERED, SIGNED_OUT } from './api';
import RemotePlayer from './RemotePlayer';
import { handoffSignal, useScreenReceiver } from './playerControl';
import DesktopViewer from './DesktopViewer';
import { nextPlaybackMode, type CompatibilityMode } from './desktopPlayback';
import { NowPlayingBar, RemoteSheet, useNowPlaying } from './RemoteControl';
import { errorMessage } from '../lib/errors';
import RemoteLiveSection from './RemoteLive';
import RemoteMusicBrowse from './RemoteMusicBrowse';
import { RemoteMusicPlayer, RemoteMusicSection, selectRemoteMusic } from './RemoteMusic';
import { pause as pauseMusic, setBarHidden, useMusicPlayer } from '../music/player';
import { EqBars } from '../music/components/ui';
import { LibraryProvider } from '../components/library/Provider';
import { browserLibrary } from './libraryClient';
import Library from './RemoteLibrary';
import LibraryPicks from './LibraryPicks';
import { useRatings, Ratings } from './RemoteRatings';
import { useSaved } from './RemoteSaved';
import { asTitle } from './RemoteFeatured';
import { DownloadsPage } from './RemoteDownloads';
import { flushProgress, initOffline, rekeyProgress, selectOfflineLibrary } from './offline';
import type { OfflineItem } from './offlineLogic';
import { consumeBack, useBackToClose } from './backStack';

type Tab = 'catalog' | 'home' | 'tv' | 'movies' | 'live' | 'music' | 'mylist' | 'listen';

type Who = { id: number; key?: string; profile: RemoteProfile };
type Screen =
  | { name: 'home' }
  | { name: 'title'; key: string; position?: { season: number | null; scrollTop: number } }
  | { name: 'downloads' }
  | { name: 'play'; mode?: CompatibilityMode; target: RemotePlayable; offline?: OfflineItem; from?: Screen };

/**
 * While the music bar is closed (music still playing or paused on a song), a small pill in the
 * header shows the song with its now-playing bars; tapping it brings the bar back. Like the
 * desktop's navbar pill.
 */
function MusicPill() {
  const track = useMusicPlayer((s) => (s.barHidden ? s.track : null));
  const playing = useMusicPlayer((s) => s.playing);
  if (!track) return null;
  return (
    <button
      type="button"
      onClick={() => setBarHidden(false)}
      aria-label={`Music: ${track.title} by ${track.artist}. Show the music player`}
      className="nf-pop-in nf-press flex max-w-[9rem] max-sm:!px-2 items-center gap-2 rounded-full border border-white/15 bg-black/50 px-3 py-1.5 text-xs text-white/85 sm:max-w-[14rem]"
    >
      <EqBars playing={playing} className="shrink-0 text-[#fa2d48]" />
      <span className="min-w-0 truncate max-sm:hidden">{track.title}</span>
    </button>
  );
}

const RemoteActivity = lazy(()=>import('./RemoteActivity'));
const OFFLINE_PROFILE = 'tf-offline-profile';
const offlineEntry = location.pathname === '/offline';
function offlineProfile(): Who | null {
  try {
    if (!window.isSecureContext || !getToken()) return null;
    const who = JSON.parse(localStorage.getItem(OFFLINE_PROFILE) ?? 'null') as Who | null;
    return who?.profile.generation && who.profile.offlineAllowed && !who.profile.locked && !who.key ? who : null;
  } catch {
    return null;
  }
}

/** The library in a phone/tablet/computer browser on the home network. */
export default function RemoteApp() {
  const connection = useServerConnection(import.meta.env.PROD && !offlineEntry && !nativeTv && !desktopClient());
  const verified = useRef<Who | null>(null);
  const [pairCode, link] = useState(readPairCode);
  useEffect(() => {
    if (readPairCode()) history.replaceState(history.state, '', location.pathname + location.search);
  }, []);
  const [handoff, setHandoff] = useState(() => location.hash.match(/^#verify=([a-f0-9-]{36})$/i)?.[1]);
  useEffect(() => {
    if (handoff && location.hash.startsWith('#verify=')) history.replaceState(history.state, '', location.pathname + location.search);
  }, [handoff]);
  const [signedIn, setSignedIn] = useState(!!getToken());
  useEffect(() => {
    document.documentElement.dataset.tfSignedIn = String(signedIn);
    return () => { delete document.documentElement.dataset.tfSignedIn; };
  }, [signedIn]);
  const [who, setWho] = useState<Who | null>(() => {
    try {
      if (offlineEntry) return offlineProfile();
      return getToken() ? JSON.parse(sessionStorage.getItem('tf-remote-who') ?? 'null') : null;
    } catch {
      return null;
    }
  });
  useRemoteSync(signedIn && !offlineEntry ? who : null);
  const [mini, dock] = useState<{target:RemotePlayable;paused:boolean}>();
  const [screen, setScreen] = useState<Screen>(offlineEntry ? { name: 'downloads' } : { name: 'home' });
  const [offlineReady, setOfflineReady] = useState(!offlineEntry);
  const [offlineProblem, setOfflineProblem] = useState('');
  // The phone's own Back button (and the swipe-back gesture) goes back one screen, as in an app,
  // instead of leaving the browser app: each screen away from Home has a history entry to return to.
  const [detail, setDetail] = useState<string>();
  const atHome = useRef(true);
  atHome.current = screen.name === 'home';
  const away = screen.name !== 'home' || !!detail;
  const pushed = useRef(false);
  const popped = useRef(false);
  useEffect(() => {
    const onPop = () => {
      if (consumeBack()) return; // an overlay (the PC remote, the Live player) closed instead
      if (!pushed.current) return;
      pushed.current = false;
      popped.current = true;
      if (atHome.current) setDetail(undefined);
      else setScreen((cur) => (cur.name === 'play' ? (cur.from ?? { name: 'home' }) : { name: 'home' }));
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);
  useEffect(() => {
    if (offlineEntry) return;
    if (away && !pushed.current) {
      history.pushState({ tf: true }, '');
      pushed.current = true;
    } else if (!away && pushed.current && !popped.current) {
      // Back inside the app: drop the entry, so the phone's Back doesn't need pressing twice.
      pushed.current = false;
      history.back();
    }
    popped.current = false;
  }, [screen.name, away, detail]);
  // A video takes over from the music.
  useEffect(() => {
    if (screen.name === 'play') { pauseMusic(); dock(undefined); }
  }, [screen.name]);
  useEffect(() => {
    selectRemoteMusic(signedIn ? who : null);
  }, [signedIn, who]);

  const choose = (w: Who | null) => {
    verified.current = w;
    dock(undefined);
    setDetail(undefined);
    selectRemoteMusic(w);
    setWho(w);
    // Progress saved offline while this profile's unlock had expired goes out with the new one.
    if (w?.profile.generation) void rekeyProgress(w.id, w.key, w.profile.generation).then(() => flushProgress()).catch(() => {});
    if (w) sessionStorage.setItem('tf-remote-who', JSON.stringify(w));
    else sessionStorage.removeItem('tf-remote-who');
    if (w?.profile.generation && w.profile.offlineAllowed && !w.profile.locked && !w.key && window.isSecureContext) {
      localStorage.setItem(OFFLINE_PROFILE, JSON.stringify(w));
    } else {
      localStorage.removeItem(OFFLINE_PROFILE);
    }
    setScreen({ name: 'home' });
  };
  const clearProfile = useCallback(() => {
    verified.current = null;
    setDetail(undefined);
    selectRemoteMusic(null);
    selectOfflineLibrary();
    dock(undefined);
    setWho(null);
    sessionStorage.removeItem('tf-remote-who');
    localStorage.removeItem(OFFLINE_PROFILE);
    setScreen({ name: 'home' });
  }, []);
  useTvHomeBack(!!who && signedIn && !away && !handoff, clearProfile);
  const onAuthError = useCallback((e: unknown) => {
    if (e instanceof AuthError) {
      clearProfile();
      setSignedIn(false);
    } else if (e instanceof ApiStatusError && (e.message === PROFILE_LOCKED || e.message === 'Unknown profile')) {
      clearProfile();
    }
  }, [clearProfile]);

  useEffect(() => {
    if (!signedIn || !who || offlineEntry) return;
    const controller = new AbortController();
    let checking = false;
    const check = async () => {
      if (checking || document.hidden) return;
      checking = true;
      try {
        const current = await api<Pick<RemoteProfile, 'maturity' | 'offlineAllowed'>>(
          `/profile/access${qs({ profile: who.id, key: who.key })}`, { signal: controller.signal, timeout: 5000 },
        );
        if (controller.signal.aborted) return;
        if (current.maturity !== who.profile.maturity || current.offlineAllowed !== who.profile.offlineAllowed) clearProfile();
        else verified.current = who;
      } catch (error) {
        if (!controller.signal.aborted) onAuthError(error);
      } finally {
        checking = false;
      }
    };
    void check();
    const timer = window.setInterval(check, 15_000);
    window.addEventListener(SERVER_RECOVERED, check);
    window.addEventListener('online', check);
    document.addEventListener('visibilitychange', check);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      window.removeEventListener(SERVER_RECOVERED, check);
      window.removeEventListener('online', check);
      document.removeEventListener('visibilitychange', check);
    };
  }, [signedIn, who, offlineEntry, clearProfile, onAuthError]);
  useEffect(() => {
    void initOffline();
  }, []);
  useEffect(() => {
    if (who?.profile.generation) selectOfflineLibrary(who.profile.generation);
  }, [who?.profile.generation]);
  // Any request refused for the sign-in (a revoked device, a new code) goes back to signing in.
  useEffect(() => {
    const out = () => {
      clearProfile();
      setSignedIn(!!getToken());
    };
    const onStorage = (e: StorageEvent) => {
      if (e.key === 'tf-remote-token' || e.key === null) out();
    };
    window.addEventListener(SIGNED_OUT, out);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener(SIGNED_OUT, out);
      window.removeEventListener('storage', onStorage);
    };
  }, [clearProfile]);

  useEffect(() => {
    if (!offlineEntry) return;
    const saved = offlineProfile();
    if (!saved) {
      setOfflineProblem('Open an unlocked profile in the secure browser app before using Downloads away from your server.');
      setOfflineReady(true);
      return;
    }
    const controller = new AbortController();
    let checking = false;
    let revoked = false;
    const check = async () => {
      if (checking || revoked || document.hidden) return;
      checking = true;
      try {
        const profiles = await api<RemoteProfile[]>('/profiles', { signal: controller.signal, timeout: 3500 });
        if (controller.signal.aborted) return;
        const profile = profiles.find((p) => p.id === saved.id);
        if (!profile?.offlineAllowed || profile.locked || profile.maturity !== saved.profile.maturity || profile.generation !== saved.profile.generation) {
          revoked = true;
          clearProfile();
          setOfflineProblem('This profile has changed. Reconnect to your server to view its downloads.');
        }
      } catch (error) {
        if (controller.signal.aborted) return;
        if (error instanceof AuthError || (error instanceof ApiStatusError && error.status < 500)) {
          revoked = true;
          clearProfile();
          setOfflineProblem('Sign in to your server again to view these downloads.');
        }
      } finally {
        checking = false;
        if (!controller.signal.aborted) setOfflineReady(true);
      }
    };
    void check();
    window.addEventListener('online', check);
    document.addEventListener('visibilitychange', check);
    const timer = window.setInterval(check, 30_000);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      window.removeEventListener('online', check);
      document.removeEventListener('visibilitychange', check);
    };
  }, [clearProfile]);

  const check = useCallback<CheckClient>(async (action, request) => {
    try {
      return await api('/catalog/auto-check', {
        body: { profile: who?.id, key: who?.key, action, request }, timeout: 8000, keepalive: action === 'cancel',
      });
    } catch (e) { onAuthError(e); throw e; }
  }, [who, onAuthError]);

  const listening = useMusicPlayer((s) => s.playing);
  useEffect(() => {
    if (!mini) return;
    if (listening) { dock(undefined); return; }
    const observer = new MutationObserver(() => {
      if (document.querySelector('dialog[data-tv-player],video.trailer-video')) dock(undefined);
    });
    observer.observe(document.body, {childList:true, subtree:true});
    return () => observer.disconnect();
  },[!!mini,listening]);
  useScreenReceiver(
    !offlineEntry && signedIn && who?.profile.players ? { profile: who.id, key: who.key } : undefined,
    !!handoff || !!pairCode || listening || (screen.name === 'play' && !!screen.offline),
    target => setScreen(current => ({ name: 'play', target, from: current.name === 'play' ? current.from : current })),
  );

  const transfer = screen.name === 'play' ? handoffSignal(screen.target) : mini && handoffSignal(mini.target);
  useLayoutEffect(() => {
    if (!transfer) return;
    const cancel = () => {
      setScreen(cur => cur.name === 'play' && handoffSignal(cur.target) === transfer
        ? cur.from ?? { name: 'home' } : cur);
      dock(cur => cur && handoffSignal(cur.target) === transfer ? undefined : cur);
    };
    if (transfer.aborted) cancel();
    else transfer.addEventListener('abort', cancel);
    return () => transfer.removeEventListener('abort', cancel);
  }, [transfer]);

  let unavailable;
  // Don't unmount a running player, a dialog or Downloads on a network change.
  if (connection.unavailable && screen.name !== 'play' && screen.name !== 'downloads' &&
      !listening && !mini && !handoff && !pairCode && !document.querySelector('video, dialog[open], [aria-modal="true"]')) {
    // An open tab can retain its current viewer on HTTP. A fresh launch has
    // to use the same secure, unrestricted profile checks as /offline.
    const current = who && verified.current === who;
    unavailable = <ServerUnavailable checking={connection.checking} retry={connection.retry}
      viewer={current ? who : offlineProfile()}
      openDownloads={() => current ? setScreen({ name: 'downloads' }) : location.assign('/offline')} />;
    if (!current || !signedIn) return unavailable;
  }
  if (offlineEntry && (!offlineReady || offlineProblem || !who)) return (
    <main className="flex min-h-[100dvh] flex-col items-center justify-center gap-5 px-6 text-center">
      <Wordmark className="text-5xl" />
      <p role="status">{offlineReady ? offlineProblem || 'Connect to your server to open this profile.' : 'Opening Downloads…'}</p>
      <a className="nf-btn-red" href="/">Open the library</a>
    </main>
  );
  if (!signedIn) return <Login standalone={document.documentElement.hasAttribute('data-standalone')} onDone={() => { clearProfile(); setSignedIn(true); }} />;
  if (!who) return <Profiles onPick={choose} onAuthError={onAuthError} />;
  if (pairCode) return <LinkDevice initial={pairCode} auth={{profile:who.id,key:who.key}}
    chooseOwner={who.profile.admin && who.profile.maturity === 'all' ? undefined : clearProfile}
    close={() => link(undefined)} />;
  if (handoff) return <RemoteVerification key={who.id} token={handoff} who={who} companion onAuthError={onAuthError}
    switchProfile={clearProfile} close={() => setHandoff(undefined)} />;
  if (screen.name === 'play') {
    const Viewer = desktopPlayback() && !screen.mode && !screen.offline && (!screen.target.alternate || (window as Window & {__TRUONGFLIX_TOOLS__?:boolean}).__TRUONGFLIX_TOOLS__) ? DesktopViewer : RemotePlayer;
    return (
      <>
        <RemoteMenus />
        <Viewer
          key={Viewer === DesktopViewer ? screen.target.type + screen.target.id : screen.offline ? `offline-${screen.offline.id}` : 'stream'}
          who={who}
          onRecommendation={key => setScreen({ name:'title', key })}
          target={screen.target}
          offline={screen.offline}
          initialConversion={screen.mode === 'failed'}
          initialParty={screen.mode === 'party'}
          dock={(target,paused) => {
            setScreen(screen.from ?? {name:'home'});
            dock({target,paused});
          }}
          compatibility={(target,mode)=>setScreen({...screen,target,mode})}
          onExit={() => setScreen(screen.from ?? { name: 'home' })}
          onPlay={(t, inRoom) => setScreen({ name: 'play', target: t, from: screen.from, mode: nextPlaybackMode(screen.mode, screen.target, t, inRoom) })}
        />
      </>
    );
  }
  return <AutoChecks key={who.id} web profile={!offlineEntry && who.profile.maturity === 'all' ? who.id : undefined}
    client={check} panel={({ status, close }) => <RemoteVerification parentHandlesBack who={who} token={status.token!} close={close} onAuthError={onAuthError} />}>
    <RemoteMenus />
    {mini && <RemotePlayer who={who} target={mini.target} initialPause={mini.paused}
      expand={target=>{dock(undefined);setScreen({name:'play',target,from:screen});}}
      onExit={()=>dock(undefined)} onPlay={target=>dock({target,paused:false})}/>}
    {screen.name === 'downloads' ?
      <DownloadsPage
        who={who}
        back={() => { if (offlineEntry) location.assign('/'); else setScreen({ name: 'home' }); }}
        offlineEntry={offlineEntry}
        allowReopen={!!who.profile.offlineAllowed}
        play={(item) =>
          setScreen({
            name: 'play',
            target: { type: item.type, id: item.mediaId, label: item.subtitle ?? item.title, resume: -1 },
            offline: item,
            from: { name: 'downloads' },
          })
        }
      /> :
    <ReconnectingLibrary fallback={unavailable}>
    <Browse key={who.id} detail={detail} showDetail={setDetail}
      who={who}
      screen={screen}
      open={(key) => setScreen({ name: 'title', key })}
      play={(target, season = null, scrollTop = 0) => {
        const from = screen.name === 'title' ? { ...screen, position: { season, scrollTop } } : screen;
        setScreen({ name: 'play', target, from });
      }}
      back={() => setScreen({ name: 'home' })}
      switchProfile={choose}
      openDownloads={() => setScreen({ name: 'downloads' })}
      onAuthError={onAuthError}
    />
    </ReconnectingLibrary>}
  </AutoChecks>;
}

export function Login({ onDone,standalone=false }: { onDone: () => void;standalone?:boolean }) {
  const keypad = useNumberPad();
  const [code, setCode] = useState('');
  const [pair, requestPair] = useState(false);
  const proceed = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (keypad && code.length === 6) proceed.current?.focus({ preventScroll: true });
  }, [code, keypad]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    setBusy(true);
    setError('');
    try {
      await login(code.trim());
      onDone();
    } catch (e) {
      if (keypad) setCode('');
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  if (pair) return <PairScreen done={onDone} close={() => requestPair(false)} />;
  return (
    <div data-tv-entry={nativeTv ? 'login' : undefined} className="nf-fade flex min-h-[100dvh] flex-col items-center justify-center px-6 text-center">
      <Wordmark className="text-5xl" />
      <p className="mt-6 max-w-sm text-nf-secondary">{standalone?'Enter the six-digit access code for this server.':'Enter the access code shown in TruongFlix on your computer, under Settings › Devices.'}</p>
      {!window.isSecureContext && <p className="mt-3 max-w-sm text-sm text-amber-200">This connection uses HTTP. Sign in only on a network you trust.</p>}
      {keypad ? <div className="mt-5"><TvDigits label="Access code" length={6} value={code} disabled={busy}
        onChange={(value) => { setCode(value); setError(''); }} /></div> : <input
        value={code}
        onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
        onKeyDown={(e) => e.key === 'Enter' && code.length === 6 && submit()}
        inputMode="numeric"
        autoFocus
        placeholder="••••••"
        className="mt-6 w-56 rounded border border-white/30 bg-black/50 px-4 py-3 text-center text-3xl tracking-[0.4em] outline-none focus:border-white"
      />}
      {error && <p className="mt-3 text-sm text-nf-red">{error}</p>}
      <button ref={proceed} onClick={() => void submit()} disabled={code.length !== 6 || busy} className="nf-btn-red mt-6 w-56 py-3 text-lg disabled:opacity-50">
        Continue
      </button>
      <button className="nf-btn-ghost mt-3" disabled={busy} onClick={() => requestPair(true)}>Sign in with your phone</button>
      <ServerActions root/>
      <TvControls />
    </div>
  );
}

function Browse({
  detail, showDetail,
  who,
  screen,
  open: openTitle,
  play: playTitle,
  back,
  switchProfile,
  openDownloads: showDownloads,
  onAuthError,
}: {
  who: Who;
  screen: Screen;
  detail?: string;
  showDetail: (key?:string) => void;
  open: (key: string) => void;
  play: (t: RemotePlayable, season?: number | null, scrollTop?: number) => void;
  back: () => void;
  switchProfile: (w: Who) => void;
  openDownloads: () => void;
  onAuthError: (e: unknown) => void;
}) {
  const libraryClient = useMemo(() => browserLibrary(who), [who]);
  const [switching, switcher] = useState(false);
  const [activity, showActivity] = useState<'history'|'wrapped'>();
  const [lib, setLib] = useState<RemoteLibrary | null>(null);
  const [retry, refreshLibrary] = useState(0);
  const [error, setError] = useState('');
  const [query, setQuery] = useState<string | null>(null);
  const follow = useRemoteFollowing(who);
  const [followed, showFollowed] = useState<import('../services/tmdb').SearchResult>();
  const catalog = who.profile.maturity === 'all';
  const onlineCatalog = catalog && who.profile.catalogConfigured !== false;
  const [tab, setTabState] = useState<Tab>(() => {
    const saved = sessionStorage.getItem('tf-remote-tab:' + who.id) as Tab | null;
    if (saved && ['home', 'movies', 'tv', 'music', 'mylist'].includes(saved)) return saved;
    if (!catalog) return 'home';
    if ((!who.profile.standalone && saved === 'live') || saved === 'listen' || saved === 'catalog') return saved;
    return who.profile.catalogConfigured === false ? 'home' : 'catalog';
  });
  const kindKey = 'tf-remote-kind:' + who.id;
  const [catalogKind, chooseKind] = useState<'movie' | 'tv'>(() => sessionStorage.getItem(kindKey) === 'tv' ? 'tv' : 'movie');
  const [homeRevision, resetHome] = useState(0);
  const inLibrary = tab === 'home' || tab === 'movies' || tab === 'tv';
  const [listFilter, setListFilter] = useState('all');
  const listed = lib?.rows.find(r => r.title === 'My List')?.items ?? [];
  const ratings = useRatings(who, catalog, onAuthError);
  const saved = useSaved(who, catalog, tab === 'mylist', onAuthError);
  const missing = useMemo(() => {
    if (!lib || !catalog) return [];
    const local = new Set(lib.all.map(i => i.kind + ':' + i.tmdbId));
    return saved.items.filter(i => !local.has(i.kind + ':' + i.id));
  }, [lib, catalog, saved.items]);
  // Each section remembers where you were: in it, and when you come back from a title, the
  // player or Downloads.
  const page = query ? (tab === 'listen' ? 'music-search' : 'search') : tab === 'catalog' ? 'catalog:' + catalogKind : 'tab:' + tab;
  const setTab = (next: Tab) => {
    if (detail) showDetail(undefined);
    if (next === 'music' || next === 'listen') setBarHidden(false);
    saveScroll(page);
    setTabState(next);
    sessionStorage.setItem('tf-remote-tab:' + who.id, next);
    setQuery(null);
  };
  useLayoutEffect(() => { restoreScroll(page); }, [page]);
  useLayoutEffect(() => { if (homeRevision) window.scrollTo({ top: 0, behavior: 'instant' }); }, [homeRevision]);
  const open = (key: string) => {
    if (screen.name === 'home') saveScroll(page);
    openTitle(key);
  };
  const play = (target: RemotePlayable) => {
    if (screen.name === 'home') saveScroll(page);
    playTitle(target);
  };
  const openDownloads = () => {
    if (screen.name === 'home') saveScroll(page);
    showDownloads();
  };
  const playKey = async (key: string, restart = false) => {
    try {
      const t = await api<RemoteTitle>(`/title${qs({ profile: who.id, key: who.key, item: key })}`);
      if (t.play) play(restart ? { ...t.play, resume: 0 } : t.play);
      else open(key);
    } catch (e) {
      onAuthError(e);
      open(key);
    }
  };
  const now = useNowPlaying(who, !who.profile.standalone, onAuthError);
  const [remoteOpen, setRemoteOpen] = useState(false);
  const closeRemote = useCallback(() => setRemoteOpen(false), []);
  const remoteSheet = useLeaving(remoteOpen);
  useBackToClose(remoteOpen, closeRemote);
  const musicPlaying = useMusicPlayer((state) => !!state.track);
  const remote = (
    <>
      {!remoteOpen && <NowPlayingBar now={now} onOpen={() => setRemoteOpen(true)} />}
      {remoteSheet.shown && <RemoteSheet now={now} onClose={closeRemote} closing={remoteSheet.closing} />}
      <RemoteMusicPlayer lifted={!!now.np && !remoteOpen} onBrowse={() => {
        if (screen.name === 'title') back();
        setTab('music');
        forgetScroll('tab:music');
      }} />
    </>
  );
  const pad = now.np && musicPlaying ? 'pb-48' : now.np || musicPlaying ? 'pb-28' : 'pb-16';
  // Loaded for the profile, and again on coming back Home if it's been a little while (progress and
  // My List may have changed): not on every screen change, which re-sent the whole library each
  // time a title was opened or closed.
  const fetchedAt = useRef<{ who: typeof who | null; at: number }>({ who: null, at: 0 });
  useEffect(() => {
    const reconnect = () => {
      fetchedAt.current.at = 0;
      refreshLibrary(n => n + 1);
    };
    window.addEventListener(SERVER_RECOVERED, reconnect);
    return () => window.removeEventListener(SERVER_RECOVERED, reconnect);
  }, []);
  const listChanges = useRef(new Map<string, { item: RemoteItem; added: boolean }>());
  const applyListChanges = (library: RemoteLibrary) => {
    if (!listChanges.current.size) return library;
    const patch = (item: RemoteItem) => {
      const change = listChanges.current.get(item.key);
      return change ? { ...item, myList: change.added } : item;
    };
    const rows = [...library.rows];
    if (!rows.some((row) => row.title === 'My List') && [...listChanges.current.values()].some((change) => change.added)) {
      rows.splice(rows[0]?.title === 'Continue Watching' ? 1 : 0, 0, { title: 'My List', items: [] });
    }
    return {
      featured: library.featured && patch(library.featured),
      all: library.all.map(patch),
      rows: rows.map((row) => {
        if (row.title !== 'My List') return { ...row, items: row.items.map(patch) };
        const items = new Map(row.items.map((item) => [item.key, item]));
        for (const { item, added } of listChanges.current.values()) {
          if (added) items.set(item.key, patch(item));
          else items.delete(item.key);
        }
        return { ...row, items: [...items.values()] };
      }),
    };
  };
  const updateList = (item: RemoteItem, added: boolean) => {
    if (catalog && item.tmdbId) saved.changed(asTitle(item), added);
    listChanges.current.set(item.key, { item, added });
    setLib((current) => current && applyListChanges(current));
  };
  useEffect(() => {
    const stale = !fetchedAt.current.at || fetchedAt.current.who !== who || (screen.name === 'home' && Date.now() - fetchedAt.current.at > 20_000);
    if (!stale) return;
    setError('');
    const sent = new Map(listChanges.current);
    const read = { who, at: Date.now() };
    fetchedAt.current = read;
    api<RemoteLibrary>(`/library${qs({ profile: who.id, key: who.key })}`)
      .then((library) => {
        if (read !== fetchedAt.current) return;
        for (const [key, change] of sent) {
          if (listChanges.current.get(key) === change) listChanges.current.delete(key);
        }
        setLib(applyListChanges(library));
      })
      .catch((e) => {
        if (read !== fetchedAt.current) return;
        fetchedAt.current.at = 0;
        onAuthError(e);
        setError(errorMessage(e));
      });
  }, [who, screen.name, onAuthError, retry]);

  const { results, query: searching } = useLibraryResults(query, lib?.all, 'compact');
  const [shownResults, setShownResults] = useState(60);
  useEffect(() => setShownResults(60), [searching]);

  const current = tab === 'catalog' || tab === 'listen' ? 'browse' : tab;
  return (
    <LibraryProvider web route={{detail, show:showDetail}} generation={who.profile.generation} profile={who.id} admin={!!who.profile.admin&&catalog} unrestricted={catalog} client={libraryClient}
      onArt={() => { fetchedAt.current.at=0; refreshLibrary(n=>n+1); }}
      play={tracks => { const first = nextFromQueue(tracks); if (first) play(first); }}>
    <Ratings.Provider value={ratings}>
    <CardMenus who={who} saved={catalog ? saved : undefined} library={lib?.all} play={playKey} onListChange={updateList}
      onWatched={() => { fetchedAt.current.at = 0; refreshLibrary(n => n + 1); }}>
    <div data-browser-app="" className={`min-h-[100svh] ${pad}`}>
      <Navigation view={current} standalone={who.profile.standalone} unrestricted={catalog} kind={tab === 'listen' ? 'music' : catalogKind}
        search={query ?? ''} setSearch={value => {
          if (!query && value) {
            saveScroll(page);
            forgetScroll(tab === 'listen' ? 'music-search' : 'search');
          }
          setQuery(value || null);
        }}
        returnHome={() => { chooseKind('movie'); sessionStorage.removeItem(kindKey); setTab(catalog ? 'catalog' : 'home'); resetHome(n => n + 1); }}
        setView={next => {
          if (next === 'games' || next === 'gameLibrary') return;
          if (next === 'music' && tab !== 'music') openTab('albums');
          setTab(next === 'browse' ? 'catalog' : next);
        }}
        setKind={next => {
          if (next === 'music') {
            if (tab !== 'listen') openTab('listen');
            setTab('listen');
          } else {
            chooseKind(next);
            sessionStorage.setItem(kindKey, next);
            setTab('catalog');
          }
        }}
        status={<MusicPill />}>
        <TvControls compact />
        <button onClick={openDownloads} aria-label="Downloads" title="Downloads" className="relative p-1.5">
          <CheckBadge />
          <Download className="h-5 w-5" />
        </button>
        <button onClick={() => switcher(true)} title="Switch profile" aria-label="Switch profile">
          <ProfileAvatar color={who.profile.color} maturity={who.profile.maturity} size={30} />
        </button>
      </Navigation>
      {activity && <Suspense fallback={null}><RemoteActivity who={who} kind={activity} onAuthError={onAuthError} close={()=>showActivity(undefined)} open={open} /></Suspense>}
      {switching && <Profiles activity={showActivity} viewer={who} current={who.id} onAuthError={onAuthError} onPick={w => { switcher(false); switchProfile(w); }} close={() => switcher(false)} />}
      <main className="tf-browser-main">
      <div key={page + homeRevision} className="tf-section">
      {query != null && tab !== 'listen' && (
        <div className="mb-6 px-4 md:px-[4%]">
          {!!results.length && <h2 className="mt-6 text-lg font-bold">In your library</h2>}
          <div className="mt-3 grid grid-cols-3 gap-3 sm:grid-cols-5 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">
            {results.slice(0, shownResults).map((i) => (
              <Poster key={i.key} item={i} onClick={() => open(i.key)} className="w-full" />
            ))}
          </div>
          {results.length > shownResults && (
            <button onClick={() => setShownResults((n) => n + 120)} className="nf-press mx-auto mt-4 block rounded-full bg-white/10 px-5 py-2 text-sm font-semibold hover:bg-white/20">
              Show more ({results.length - shownResults})
            </button>
          )}
          {!onlineCatalog && query.trim() && lib && !results.length && <p className="py-10 text-center text-nf-secondary">Nothing in your library matches “{query.trim()}”.</p>}
        </div>
      )}
      {error && <div role="alert" className="mx-4 mb-4 flex items-center gap-3 text-sm text-red-200 md:mx-[4%]">{error}
        <button className="nf-btn-ghost" onClick={() => { fetchedAt.current.at = 0; refreshLibrary(n => n + 1); }}>Retry</button>
      </div>}
      {!lib && !error && ['home', 'movies', 'tv', 'mylist', 'catalog'].includes(tab) &&
        <div role="status" aria-label="Loading library" className="mx-4 h-[46vh] rounded-xl bg-white/5 motion-safe:animate-pulse md:mx-[4%]" />}
      {onlineCatalog && tab !== 'listen' && query?.trim() && <RemoteCatalog saved={saved} onListChange={updateList} startStream={play} play={key => void playKey(key)} who={who} library={lib?.all ?? []} open={open} search={query} onAuthError={onAuthError} />}
      {query == null && tab === 'catalog' && catalog && !onlineCatalog && lib &&
        <LibraryPicks lib={lib} kind={catalogKind} who={who} open={open} play={key => void playKey(key)}
          blocked={screen.name === 'title'} onListChange={updateList} />}
      {query == null && tab === 'catalog' && onlineCatalog &&
        <RemoteCatalog saved={saved} onListChange={updateList} startStream={play} media={catalogKind} resume={lib?.rows.find(r => r.title === 'Continue Watching')}
          play={key => void playKey(key)} who={who} library={lib?.all ?? []} open={open} onAuthError={onAuthError} />}
      {query == null && tab === 'live' && (
        <RemoteLiveSection who={who} onAuthError={onAuthError} onPlayedOnPc={() => { now.refresh(); setRemoteOpen(true); }} />
      )}
      {catalog && tab === 'listen' && <RemoteMusicBrowse who={who} query={query ?? ''} toLibrary={() => setTab('music')} />}
      {query == null && tab === 'music' && <RemoteMusicSection standalone={who.profile.standalone} />}
      {query == null && lib && tab === 'mylist' && (
        <div className="px-4 md:px-[4%]">
          <ListSections client={follow} enabled={catalog}
            filter={<Dropdown ariaLabel="Filter My List" align="right" value={listFilter} onChange={setListFilter} options={[
              { value: 'all', label: 'All titles' }, { value: 'movie', label: 'Movies' }, { value: 'tv', label: 'TV shows' },
              { value: 'local', label: 'In Library' },
            ]} />} open={r => {
            const found = lib.all.find(i => i.kind === r.kind && i.tmdbId === r.id);
            if (found) open(found.key); else showFollowed({ ...r, overview: '', backdrop: null, voteAverage: 0 });
          }}>
          {catalog && saved.error && <button className="nf-btn-ghost mb-4" onClick={saved.retry}>Retry loading saved titles</button>}
          {missing.length || listed.length ? (
            <div className="grid grid-cols-3 gap-3 sm:grid-cols-5 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">
              {missing.filter(i => listFilter === 'all' || listFilter === i.kind).map(i =>
                <Poster key={i.kind + ':' + i.id} item={i} className="w-full" onClick={() => showFollowed(i)} />)}
              {listed.filter(i => listFilter === 'all' || listFilter === 'local' || listFilter === i.kind).map(i =>
                <Poster key={i.key} item={i} onClick={() => open(i.key)} className="w-full" />)}
              <p className="col-span-full hidden py-10 text-center text-white/65 only:block">No saved titles match this filter.</p>
            </div>
          ) : (
            <p className="py-10 text-center text-nf-secondary">Titles you add to My List show up here.</p>
          )}
          </ListSections>
        </div>
      )}
      {query == null && lib && inLibrary && <Library trailers={catalog} blocked={screen.name === 'title'} lib={lib} tab={tab} select={catalog?showFollowed:undefined} who={who}
        play={key => void playKey(key)} open={open} onListChange={updateList}
      />}
      </div>
      </main>
          {catalog && followed && <RemoteCatalog saved={saved} onListChange={updateList} startStream={play} initial={followed} dismiss={() => showFollowed(undefined)}
            who={who} play={key => void playKey(key)} library={lib?.all ?? []} open={open} onAuthError={onAuthError} />}
      {screen.name === 'title' && (
        <TitlePage revision={retry} key={screen.key} who={who} itemKey={screen.key} position={screen.position} back={back} open={open} play={playTitle}
          now={now} active={!remoteOpen} openRemote={() => setRemoteOpen(true)} openDownloads={openDownloads} onListChange={updateList}
          searchPerson={catalog ? item => { back(); showFollowed(item); } : undefined} />
      )}
      {remote}
    </div>
    </CardMenus>
    </Ratings.Provider></LibraryProvider>
  );
}
