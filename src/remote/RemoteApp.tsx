import { useRemoteFollowing } from './following';
import { ListSections } from '../components/common/Following';
import RemoteCatalog from './RemoteCatalog';
import { Fragment, useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { forgetScroll, restoreScroll, saveScroll } from './scrollMemory';
import { leavingClass, useLeaving } from '../lib/leaving';
import { Download, Lock, Search, X } from 'lucide-react';
import SlidingPill from '../components/common/SlidingPill';
import ProfileAvatar from '../components/common/ProfileAvatar';
import type { RemoteItem, RemoteLibrary, RemotePlayable, RemoteProfile, RemoteTitle } from './types';
import { PROFILE_LOCKED } from './types';
import { Featured, Poster, Row } from './RemoteBits';
import TitlePage from './RemoteTitle';
import { api, ApiStatusError, AuthError, getToken, login, qs, SIGNED_OUT } from './api';
import RemotePlayer from './RemotePlayer';
import { NowPlayingBar, RemoteSheet, useNowPlaying } from './RemoteControl';
import { errorMessage } from '../lib/errors';
import RemoteLiveSection from './RemoteLive';
import { RemoteMusicPlayer, RemoteMusicSection, selectRemoteMusic } from './RemoteMusic';
import { pause as pauseMusic, setBarHidden, useMusicPlayer } from '../music/player';
import { EqBars } from '../music/components/ui';
import type { RemoteRow } from './types';
import { DownloadsPage } from './RemoteDownloads';
import { flushProgress, initOffline, rekeyProgress, selectOfflineLibrary } from './offline';
import type { OfflineItem } from './offlineLogic';
import { consumeBack, useBackToClose } from './backStack';

type Tab = 'catalog' | 'home' | 'tv' | 'movies' | 'live' | 'music' | 'mylist';
const TABS: { tab: Tab; label: string }[] = [
  { tab: 'catalog', label: 'Home' },
  { tab: 'home', label: 'Library' },
  { tab: 'mylist', label: 'My List' },
  { tab: 'music', label: 'Music' },
  { tab: 'live', label: 'Live TV' },
];

/** Rows for the TV Shows or Movies section, built from the library the PC sent. */
const SECTION_PAGE_SIZE = 60;

function videoSection(lib: RemoteLibrary, kind: 'movie' | 'tv') {
  const pick = (row?: RemoteRow) => row?.items.filter((i) => i.kind === kind) ?? [];
  const all = lib.all.filter((i) => i.kind === kind);
  const rows: RemoteRow[] = [
    { title: 'Continue Watching', items: pick(lib.rows.find((r) => r.title === 'Continue Watching')) },
    { title: 'Recently Added', items: pick(lib.rows.find((r) => r.title === 'Recently Added')) },
  ];
  const genres = new Map<string, RemoteItem[]>();
  for (const item of all) {
    for (const genre of item.genres.slice(0, 2)) {
      const row = genres.get(genre);
      if (row) row.push(item);
      else genres.set(genre, [item]);
    }
  }
  for (const [title, items] of [...genres.entries()].sort((a, b) => b[1].length - a[1].length).slice(0, 8)) {
    rows.push({ title, items: items.slice(0, 40) });
  }
  return {
    rows: rows.filter((row) => row.items.length),
    all: all.sort((a, b) => a.title.localeCompare(b.title)),
  };
}

type Who = { id: number; key?: string; profile: RemoteProfile };
type Screen =
  | { name: 'home' }
  | { name: 'title'; key: string; position?: { season: number | null; scrollTop: number } }
  | { name: 'downloads' }
  | { name: 'play'; target: RemotePlayable; offline?: OfflineItem; from?: Screen };

/** The last screen shown, so coming back from a title or Downloads slides in like Back (not a fade). */
let lastScreen: Screen['name'] = 'home';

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
      className="nf-pop-in nf-press flex max-w-[9rem] items-center gap-2 rounded-full border border-white/15 bg-black/50 px-3 py-1.5 text-xs text-white/85 sm:max-w-[14rem]"
    >
      <EqBars playing={playing} className="shrink-0 text-[#fa2d48]" />
      <span className="min-w-0 truncate">{track.title}</span>
    </button>
  );
}

/** A section's content: slides in from the left when you came back to it, else fades in (decided once, as it appears). */
function Entrance({ back, children }: { back: boolean; children: React.ReactNode }) {
  const [className] = useState(back ? 'nf-pop' : 'nf-fade');
  return <div className={className}>{children}</div>;
}

function Wordmark({ className = '' }: { className?: string }) {
  return <span className={`nf-wordmark ${className}`}>TRUONGFLIX</span>;
}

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
  const [signedIn, setSignedIn] = useState(!!getToken());
  const [who, setWho] = useState<Who | null>(() => {
    try {
      if (offlineEntry) return offlineProfile();
      return getToken() ? JSON.parse(sessionStorage.getItem('tf-remote-who') ?? 'null') : null;
    } catch {
      return null;
    }
  });
  const [screen, setScreen] = useState<Screen>(offlineEntry ? { name: 'downloads' } : { name: 'home' });
  const [offlineReady, setOfflineReady] = useState(!offlineEntry);
  const [offlineProblem, setOfflineProblem] = useState('');
  const cameBack = screen.name === 'home' && (lastScreen === 'title' || lastScreen === 'downloads');

  // The phone's own Back button (and the swipe-back gesture) goes back one screen, as in an app,
  // instead of leaving the browser app: each screen away from Home has a history entry to return to.
  const pushed = useRef(false);
  const popped = useRef(false);
  useEffect(() => {
    const onPop = () => {
      if (consumeBack()) return; // an overlay (the PC remote, the Live player) closed instead
      if (!pushed.current) return;
      pushed.current = false;
      popped.current = true;
      setScreen((cur) => (cur.name === 'play' ? (cur.from ?? { name: 'home' }) : { name: 'home' }));
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);
  useEffect(() => {
    if (offlineEntry) return;
    if (screen.name !== 'home' && !pushed.current) {
      history.pushState({ tf: true }, '');
      pushed.current = true;
    } else if (screen.name === 'home' && pushed.current && !popped.current) {
      // Back inside the app: drop the entry, so the phone's Back doesn't need pressing twice.
      pushed.current = false;
      history.back();
    }
    popped.current = false;
  }, [screen.name]);
  useEffect(() => {
    lastScreen = screen.name;
  }, [screen.name]);
  // A video takes over from the music.
  useEffect(() => {
    if (screen.name === 'play') pauseMusic();
  }, [screen.name]);
  useEffect(() => {
    selectRemoteMusic(signedIn ? who : null);
  }, [signedIn, who]);

  const choose = (w: Who | null) => {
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
    selectRemoteMusic(null);
    selectOfflineLibrary();
    setWho(null);
    sessionStorage.removeItem('tf-remote-who');
    localStorage.removeItem(OFFLINE_PROFILE);
    setScreen({ name: 'home' });
  }, []);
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
        if (current.maturity !== who.profile.maturity || current.offlineAllowed !== who.profile.offlineAllowed) clearProfile();
      } catch (error) {
        if (!controller.signal.aborted) onAuthError(error);
      } finally {
        checking = false;
      }
    };
    void check();
    const timer = window.setInterval(check, 15_000);
    window.addEventListener('online', check);
    document.addEventListener('visibilitychange', check);
    return () => {
      controller.abort();
      window.clearInterval(timer);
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
      setOfflineProblem('Open an unlocked profile in the secure browser app before using Downloads away from the PC.');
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
          setOfflineProblem('This profile has changed. Open it on your PC connection to view its downloads.');
        }
      } catch (error) {
        if (controller.signal.aborted) return;
        if (error instanceof AuthError || (error instanceof ApiStatusError && error.status < 500)) {
          revoked = true;
          clearProfile();
          setOfflineProblem('Sign in to your PC again to view these downloads.');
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

  if (offlineEntry && (!offlineReady || offlineProblem || !who)) return (
    <main className="flex min-h-[100dvh] flex-col items-center justify-center gap-5 px-6 text-center">
      <Wordmark className="text-5xl" />
      <p role="status">{offlineReady ? offlineProblem || 'Connect to your PC to open this profile.' : 'Opening Downloads…'}</p>
      <a className="nf-btn-red" href="/">Open the library</a>
    </main>
  );
  if (!signedIn) return <Login onDone={() => { clearProfile(); setSignedIn(true); }} />;
  if (!who) return <Profiles onPick={choose} onAuthError={onAuthError} />;
  if (screen.name === 'play')
    return (
      <RemotePlayer
        key={screen.offline ? `offline-${screen.offline.id}` : 'stream'}
        who={who}
        onRecommendation={key => setScreen({ name:'title', key })}
        target={screen.target}
        offline={screen.offline}
        onExit={() => setScreen(screen.from ?? { name: 'home' })}
        onPlay={(t) => setScreen({ name: 'play', target: t, from: screen.from })}
      />
    );
  if (screen.name === 'downloads')
    return (
      <DownloadsPage
        who={who}
        back={() => { if (offlineEntry) location.assign('/'); else setScreen({ name: 'home' }); }}
        offlineEntry={offlineEntry}
        allowReopen={!!who.profile.offlineAllowed}
        play={(item) =>
          setScreen({
            name: 'play',
            target: { type: item.type, id: item.mediaId, label: item.subtitle ?? item.title, resume: item.position },
            offline: item,
            from: { name: 'downloads' },
          })
        }
      />
    );
  return (
    <Browse
      who={who}
      screen={screen}
      cameBack={cameBack}
      open={(key) => setScreen({ name: 'title', key })}
      play={(target, season = null) => {
        const from = screen.name === 'title' ? { ...screen, position: { season, scrollTop: window.scrollY } } : screen;
        setScreen({ name: 'play', target, from });
      }}
      back={() => setScreen({ name: 'home' })}
      switchProfile={() => choose(null)}
      openDownloads={() => setScreen({ name: 'downloads' })}
      onAuthError={onAuthError}
    />
  );
}

function Login({ onDone }: { onDone: () => void }) {
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    setBusy(true);
    setError('');
    try {
      await login(code.trim());
      onDone();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="nf-fade flex min-h-[100dvh] flex-col items-center justify-center px-6 text-center">
      <Wordmark className="text-5xl" />
      <p className="mt-6 max-w-sm text-nf-secondary">Enter the access code shown in TruongFlix on your computer, under Settings › Devices.</p>
      {!window.isSecureContext && <p className="mt-3 max-w-sm text-sm text-amber-200">This connection uses HTTP. Sign in only on a network you trust.</p>}
      <input
        value={code}
        onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
        onKeyDown={(e) => e.key === 'Enter' && code.length === 6 && submit()}
        inputMode="numeric"
        autoFocus
        placeholder="••••••"
        className="mt-6 w-56 rounded border border-white/30 bg-black/50 px-4 py-3 text-center text-3xl tracking-[0.4em] outline-none focus:border-white"
      />
      {error && <p className="mt-3 text-sm text-nf-red">{error}</p>}
      <button onClick={() => void submit()} disabled={code.length !== 6 || busy} className="nf-btn-red mt-6 w-56 py-3 text-lg disabled:opacity-50">
        Continue
      </button>
    </div>
  );
}

function Profiles({ onPick, onAuthError }: { onPick: (w: Who) => void; onAuthError: (e: unknown) => void }) {
  const [profiles, setProfiles] = useState<RemoteProfile[] | null>(null);
  const [locked, setLocked] = useState<RemoteProfile | null>(null);
  const pinFor = useLeaving(locked, 240);
  const [pin, setPin] = useState('');
  const [error, setError] = useState('');
  const [failed, setFailed] = useState('');
  const [tries, setTries] = useState(0);
  useEffect(() => {
    setFailed('');
    api<RemoteProfile[]>('/profiles', { timeout: 12000 })
      .then(setProfiles)
      .catch((e) => {
        onAuthError(e);
        if (!(e instanceof AuthError)) setFailed(errorMessage(e));
      });
  }, [onAuthError, tries]);
  const unlock = async (p: RemoteProfile, value: string) => {
    try {
      const { key } = await api<{ key: string }>('/unlock', { body: { profile: p.id, pin: value } });
      onPick({ id: p.id, key, profile: p });
    } catch (e) {
      setError(errorMessage(e));
      setPin('');
    }
  };
  return (
    <div className="nf-fade flex min-h-[100dvh] flex-col items-center justify-center px-6">
      <h1 className="mb-10 text-3xl font-medium sm:text-5xl">Who’s watching?</h1>
      <div className="flex flex-wrap justify-center gap-6">
        {profiles?.map((p) => (
          <button key={p.id} onClick={() => (p.locked ? (setLocked(p), setError(''), setPin('')) : onPick({ id: p.id, profile: p }))} className="group flex w-24 flex-col items-center gap-2 sm:w-32">
            <ProfileAvatar color={p.color} maturity={p.maturity} size={128} className="!h-24 !w-24 ring-white group-hover:ring-2 sm:!h-32 sm:!w-32" />
            <span className="flex items-center gap-1 text-nf-secondary group-hover:text-white">
              {p.name}
              {p.locked && <Lock className="h-3.5 w-3.5" />}
            </span>
          </button>
        ))}
      </div>
      {failed && !profiles && (
        <div className="nf-fade mt-2 flex flex-col items-center gap-4 text-center">
          <p className="text-nf-secondary">{failed}</p>
          <button type="button" onClick={() => setTries((n) => n + 1)} className="nf-press nf-btn-play px-5 py-2 text-sm">
            Try again
          </button>
        </div>
      )}
      {pinFor.shown && (
        <div role="dialog" className={`nf-fade fixed inset-0 z-50 flex items-center justify-center bg-black/85 px-6 ${leavingClass(pinFor.closing)}`} onClick={() => setLocked(null)}>
          <div className="nf-pop-in w-full max-w-xs text-center" onClick={(e) => e.stopPropagation()}>
            <h2 className="text-2xl font-medium">Enter {pinFor.shown.name}’s PIN</h2>
            <input
              value={pin}
              autoFocus
              inputMode="numeric"
              type="password"
              onChange={(e) => {
                const v = e.target.value.replace(/\D/g, '').slice(0, 4);
                setPin(v);
                if (v.length === 4 && locked) void unlock(locked, v);
              }}
              className="mt-6 w-40 rounded border border-white/30 bg-black/50 px-4 py-3 text-center text-3xl tracking-[0.5em] outline-none focus:border-white"
            />
            {error && <p className="mt-3 text-sm text-nf-red">{error}</p>}
          </div>
        </div>
      )}
    </div>
  );
}

function Browse({
  who,
  screen,
  cameBack,
  open: openTitle,
  play: playTitle,
  back,
  switchProfile,
  openDownloads: showDownloads,
  onAuthError,
}: {
  who: Who;
  screen: Screen;
  cameBack: boolean;
  open: (key: string) => void;
  play: (t: RemotePlayable, season?: number | null) => void;
  back: () => void;
  switchProfile: () => void;
  openDownloads: () => void;
  onAuthError: (e: unknown) => void;
}) {
  const [lib, setLib] = useState<RemoteLibrary | null>(null);
  const [retry, refreshLibrary] = useState(0);
  const [error, setError] = useState('');
  const [query, setQuery] = useState<string | null>(null);
  // Picks each section's billboard once per visit.
  const [featuredSeed] = useState(() => Math.floor(Math.random() * 1e6));
  const follow = useRemoteFollowing(who);
  const [followed, showFollowed] = useState<import('../lib/following').Rule>();
  const catalog = who.profile.maturity === 'all';
  const [tab, setTabState] = useState<Tab>(() => {
    const saved = sessionStorage.getItem('tf-remote-tab:' + who.id) as Tab | null;
    return saved && (saved !== 'catalog' || catalog) ? saved : catalog ? 'catalog' : 'home';
  });
  const [catalogKind, chooseKind] = useState<'movie' | 'tv'>('movie');
  const onCatalog = catalog && tab === 'catalog' && query == null;
  const [homeRevision, resetHome] = useState(0);
  const [sectionPage, setSectionPage] = useState(0);
  const section = useMemo(() => lib && (tab === 'movies' || tab === 'tv') ? videoSection(lib, tab === 'tv' ? 'tv' : 'movie') : null, [lib, tab]);
  const catalogRef = useRef<HTMLElement>(null);
  const pageCount = Math.ceil((section?.all.length ?? 0) / SECTION_PAGE_SIZE);
  const catalogPage = Math.min(sectionPage, Math.max(0, pageCount - 1));
  // Each section remembers where you were: in it, and when you come back from a title, the
  // player or Downloads.
  const page = `tab:${tab}`;
  const setTab = (next: Tab) => {
    if (next === 'music') setBarHidden(false);
    saveScroll(page);
    setTabState(next);
    setSectionPage(0);
    sessionStorage.setItem('tf-remote-tab:' + who.id, next);
    setQuery(null);
  };
  useLayoutEffect(() => {
    if (screen.name === 'home') restoreScroll(page);
  }, [screen.name, page]);
  useLayoutEffect(() => { if (homeRevision) window.scrollTo({ top: 0, behavior: 'instant' }); }, [homeRevision]);
  const open = (key: string) => {
    if (screen.name === 'home') saveScroll(page);
    openTitle(key);
    window.scrollTo({ top: 0, behavior: 'instant' });
  };
  const play = (target: RemotePlayable) => {
    if (screen.name === 'home') saveScroll(page);
    playTitle(target);
  };
  const openDownloads = () => {
    if (screen.name === 'home') saveScroll(page);
    showDownloads();
  };
  const playKey = async (key: string) => {
    try {
      const t = await api<RemoteTitle>(`/title${qs({ profile: who.id, key: who.key, item: key })}`);
      if (t.play) play(t.play);
      else open(key);
    } catch (e) {
      onAuthError(e);
      open(key);
    }
  };
  // The header turns solid once the page scrolls, like the desktop navbar.
  const [scrolled, setScrolled] = useState(false);
  useEffect(() => {
    const on = () => setScrolled(window.scrollY > 24);
    on();
    window.addEventListener('scroll', on, { passive: true });
    return () => window.removeEventListener('scroll', on);
  }, []);
  const now = useNowPlaying(who, true, onAuthError);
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
    listChanges.current.set(item.key, { item, added });
    setLib((current) => current && applyListChanges(current));
  };
  useEffect(() => {
    const stale = fetchedAt.current.who !== who || (screen.name === 'home' && Date.now() - fetchedAt.current.at > 20_000);
    if (!stale) return;
    setError('');
    const sent = new Map(listChanges.current);
    fetchedAt.current = { who, at: Date.now() };
    api<RemoteLibrary>(`/library${qs({ profile: who.id, key: who.key })}`)
      .then((library) => {
        for (const [key, change] of sent) {
          if (listChanges.current.get(key) === change) listChanges.current.delete(key);
        }
        setLib(applyListChanges(library));
      })
      .catch((e) => {
        fetchedAt.current.at = 0;
        onAuthError(e);
        setError(errorMessage(e));
      });
  }, [who, screen.name, onAuthError, retry]);

  // Every word must match the title, year or a genre; accents and case don't matter ("amelie 2001").
  // Typed ahead of the results (deferred), title matches first, and shown 60 at a time: one letter
  // used to draw thousands of posters on every keystroke.
  const searching = useDeferredValue(query);
  const [shownResults, setShownResults] = useState(60);
  useEffect(() => setShownResults(60), [searching]);
  const results = useMemo(() => {
    const fold = (s: string) => s.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
    const words = fold(searching ?? '').split(/\s+/).filter(Boolean);
    if (!words.length || !lib) return [];
    const hits = lib.all.filter((i) => {
      const hay = fold(`${i.title} ${i.year ?? ''} ${(i.genres ?? []).join(' ')}`);
      return words.every((w) => hay.includes(w));
    });
    const inTitle = (i: RemoteItem) => words.every((w) => fold(i.title).includes(w));
    return [...hits.filter(inTitle), ...hits.filter((i) => !inTitle(i))];
  }, [searching, lib]);

  // Keep the current section's tab in view on phones, where the tabs scroll sideways.
  const tabsRef = useRef<HTMLElement>(null);
  const tabsPlaced = useRef(false);
  useLayoutEffect(() => {
    const nav = tabsRef.current;
    const el = nav?.querySelector<HTMLElement>('[aria-current="page"]');
    if (!nav || !el) return;
    // Centre the tab within the row only (scrollIntoView would also scroll the page).
    const left = el.offsetLeft - (nav.clientWidth - el.offsetWidth) / 2;
    nav.scrollTo({ left: Math.max(0, left), behavior: tabsPlaced.current ? 'smooth' : 'instant' });
    tabsPlaced.current = true;
  }, [tab, query, screen.name]);

  if (screen.name === 'title')
    return (
      <>
        <TitlePage who={who} itemKey={screen.key} position={screen.position} back={back} open={open} play={playTitle} now={now} pad={pad} openRemote={() => setRemoteOpen(true)} openDownloads={openDownloads} onListChange={updateList}
          searchPerson={catalog ? name => { setQuery(name); back(); } : undefined} />
        {remote}
      </>
    );

  return (
    <div data-browser-app="" className={`min-h-[100dvh] ${pad}`}>
      <header data-nav-fixed=""
        className={`sticky top-0 z-30 flex flex-wrap items-center gap-x-4 gap-y-3 px-4 pt-[max(.75rem,env(safe-area-inset-top))] md:gap-x-5 lg:gap-x-7 lg:px-[4%] transition-[background-color,padding,box-shadow] duration-300 ${
          scrolled ? 'bg-[#141414]/95 pb-3 shadow-[0_4px_20px_rgba(0,0,0,0.5)] backdrop-blur-md' : onCatalog ? 'bg-nf-bg pb-3 lg:bg-transparent lg:bg-gradient-to-b lg:from-black/85 lg:to-transparent' : 'bg-nf-bg pb-3'
        }`}
      >
        <button onClick={() => { setTab(catalog ? 'catalog' : 'home'); resetHome(n => n + 1); }} aria-label="TruongFlix home" >
          <Wordmark className="text-3xl" />
        </button>
        {/* On phones the sections wrap onto their own scrolling line under the logo. */}
        <nav
          ref={tabsRef}
          aria-label="Sections"
          className="relative order-last -mx-4 flex w-[calc(100%+2rem)] scroll-px-4 gap-2 overflow-x-auto px-4 pr-8 [scrollbar-width:none] max-md:[mask-image:linear-gradient(to_right,#000_calc(100%-2.5rem),transparent)] md:order-none md:mx-0 md:w-auto md:gap-5 md:px-0 lg:gap-7"
        >
          {/* The current section's highlight slides sideways from tab to tab (a pill on phones, a line on wider screens). */}
          <SlidingPill row={tabsRef} watch={`${tab}:${query == null}`} className="rounded-full border border-white bg-white/15 md:hidden" />
          <SlidingPill row={tabsRef} watch={`${tab}:${query == null}`} line className="hidden bg-nf-red md:block" />
          {TABS.filter(t => t.tab !== 'catalog' || catalog).map(({ tab: t, label }) => (
            <Fragment key={t}>
            {t === 'music' && onCatalog && <div className="hidden items-center gap-1 border-l border-white/20 pl-5 lg:flex">
              {(['movie', 'tv'] as const).map(k => <button key={k} aria-pressed={catalogKind === k}
                className={'whitespace-nowrap rounded-full px-4 py-2 text-sm font-medium ' + (catalogKind === k ? 'bg-white/15' : 'text-white/70 hover:bg-white/10')}
                onClick={() => { chooseKind(k); window.scrollTo({ top: 0, behavior: 'instant' }); }}>
                {k === 'movie' ? 'Movies' : 'TV shows'}
              </button>)}
            </div>}
            <button
              onClick={() => setTab(t)}
              aria-current={(tab === t || (t === 'home' && !!section)) && query == null ? 'page' : undefined}
              className={`relative shrink-0 whitespace-nowrap text-sm transition-colors [-webkit-tap-highlight-color:transparent] max-md:rounded-full max-md:border max-md:px-3 max-md:py-1 ${
                (tab === t || (t === 'home' && !!section)) && query == null ? 'font-semibold text-white max-md:border-transparent' : 'text-white/70 hover:text-white max-md:border-white/30'
              }`}
            >
              <span className="relative">{label}</span>
            </button>
            </Fragment>
          ))}
        </nav>
        <div className="flex-1" />
        <MusicPill />
        <button onClick={() => setQuery(query == null ? '' : null)} aria-label={query == null ? 'Search' : 'Close search'} className="p-2">
          {query == null ? <Search className="h-6 w-6" /> : <X className="h-6 w-6" />}
        </button>
        <button onClick={openDownloads} aria-label="Downloads" title="Offline downloads" className="p-2">
          <Download className="h-6 w-6" />
        </button>
        <button onClick={switchProfile} title="Switch profile" aria-label="Switch profile">
          <ProfileAvatar color={who.profile.color} maturity={who.profile.maturity} size={30} />
        </button>
      </header>
      {query != null && (
        <div className="nf-fade mb-6 px-4 md:px-[4%]">
          <input
            autoFocus
            type="search"
            enterKeyHint="search"
            aria-label={catalog ? "Search Library and Home" : "Search your library"}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => e.key === 'Escape' && setQuery(null)}
            placeholder={catalog ? "Search Library and Home" : "Titles, years, genres"}
            className="w-full rounded-lg border border-white/15 bg-white/[.06] px-4 py-3 outline-none placeholder:text-white/50 focus:border-white/60"
          />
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
          {!catalog && query.trim() && lib && !results.length && <p className="py-10 text-center text-nf-secondary">Nothing in your library matches “{query.trim()}”.</p>}
        </div>
      )}
      {error && <div role="alert" className="mx-4 mb-4 flex items-center gap-3 text-sm text-red-200 md:mx-[4%]">{error}
        <button className="nf-btn-ghost" onClick={() => { fetchedAt.current.at = 0; refreshLibrary(n => n + 1); }}>Retry</button>
      </div>}
      {!lib && !error && ['home', 'movies', 'tv', 'mylist'].includes(tab) &&
        <div role="status" aria-label="Loading library" className="mx-4 h-[46vh] rounded-xl bg-white/5 motion-safe:animate-pulse md:mx-[4%]" />}
      {catalog && query?.trim() && <RemoteCatalog startStream={play} play={key => void playKey(key)} who={who} library={lib?.all ?? []} open={open} search={query} onAuthError={onAuthError} />}
      <Entrance key={query == null ? tab + homeRevision : 'search'} back={cameBack}>
      {query == null && tab === 'catalog' && catalog &&
        <RemoteCatalog startStream={play} media={catalogKind} setMedia={chooseKind} resume={lib?.rows.find(r => r.title === 'Continue Watching')}
          onListChange={updateList} play={key => void playKey(key)} who={who} library={lib?.all ?? []} open={open} onAuthError={onAuthError} />}
      {query == null && (tab === 'home' || tab === 'movies' || tab === 'tv') &&
        <div className="mb-4 flex gap-2 px-4 md:px-[4%]">{(['home', 'movies', 'tv'] as const).map(id =>
          <button key={id} className={'rounded-full px-4 py-2 text-sm font-semibold ' + (tab === id ? 'bg-white text-black' : 'bg-white/10')}
            onClick={() => setTab(id)}>{id === 'home' ? 'All' : id === 'movies' ? 'Movies' : 'TV Shows'}</button>)}</div>}
      {query == null && tab === 'live' && (
        <RemoteLiveSection who={who} onAuthError={onAuthError} onPlayedOnPc={() => { now.refresh(); setRemoteOpen(true); }} />
      )}
      {query == null && tab === 'music' && <RemoteMusicSection />}
      {query == null && lib && tab === 'mylist' && (
        <div className="px-4 md:px-[4%]">
          <h1 className="mb-4 text-2xl font-bold">My List</h1>
          {catalog && followed && <RemoteCatalog startStream={play} initial={{...followed,overview:'',backdrop:null,voteAverage:0}} dismiss={() => showFollowed(undefined)}
            who={who} play={key => void playKey(key)} library={lib.all} open={open} onAuthError={onAuthError} />}
          <ListSections client={follow} enabled={catalog} open={r => {
            const found = lib.all.find(i => i.kind === r.kind && i.tmdbId === r.id);
            if (found) open(found.key); else showFollowed(r);
          }}>
          {(lib.rows.find((r) => r.title === 'My List')?.items.length ?? 0) > 0 ? (
            <div className="grid grid-cols-3 gap-3 sm:grid-cols-5 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">
              {lib.rows.find((r) => r.title === 'My List')!.items.map((i) => <Poster key={i.key} item={i} onClick={() => open(i.key)} className="w-full" />)}
            </div>
          ) : (
            <p className="py-10 text-center text-nf-secondary">Titles you add to My List show up here.</p>
          )}
          </ListSections>
        </div>
      )}
      {query == null && section && (() => {
        const kind = tab === 'tv' ? 'tv' : 'movie';
        const pool = section.all.filter((i) => i.backdrop && i.overview);
        const featured = pool.length ? pool[featuredSeed % pool.length] : null;
        const showPage = (page: number) => {
          setSectionPage(page);
          catalogRef.current?.scrollIntoView({ block: 'start' });
        };
        return (
          <>
            {featured && <Featured who={who} item={featured} open={open} play={(k) => void playKey(k)} />}
            {!featured && <h1 className="mb-4 px-4 text-2xl font-bold">{tab === 'tv' ? 'TV Shows' : 'Movies'}</h1>}
            {section.rows.map((row, i) => <Row key={row.title} row={row} open={open} scope={tab} index={i} />)}
            {!!pageCount && (
              <section ref={catalogRef} className="scroll-mt-32 px-4 md:px-[4%]">
                <h2 className="mb-3 text-lg font-bold">{kind === 'tv' ? 'All TV Shows' : 'All Movies'}</h2>
                <div className="grid grid-cols-3 gap-3 sm:grid-cols-5 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">
                  {section.all.slice(catalogPage * SECTION_PAGE_SIZE, (catalogPage + 1) * SECTION_PAGE_SIZE).map((item) => (
                    <Poster key={item.key} item={item} onClick={() => open(item.key)} className="w-full" />
                  ))}
                </div>
                {pageCount > 1 && (
                  <nav aria-label="Catalog pages" className="mt-4 flex items-center justify-center gap-4 text-sm">
                    <button disabled={catalogPage === 0} onClick={() => showPage(catalogPage - 1)} className="nf-btn-info disabled:opacity-40">Previous</button>
                    <span aria-live="polite">Page {catalogPage + 1} of {pageCount}</span>
                    <button disabled={catalogPage + 1 === pageCount} onClick={() => showPage(catalogPage + 1)} className="nf-btn-info disabled:opacity-40">Next</button>
                  </nav>
                )}
              </section>
            )}
          </>
        );
      })()}
      {query == null && lib && tab === 'home' && (
        <>
          {lib.featured && <Featured who={who} item={lib.featured} open={open} play={(k) => void playKey(k)} />}
          {lib.rows.map((row, i) => <Row key={row.title} row={row} open={open} scope="home" index={i} />)}
        </>
      )}
      </Entrance>
      {remote}
    </div>
  );
}
