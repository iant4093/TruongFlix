import { useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { BarChart3, ChevronDown, History, Search, Settings, Square, Users, X } from 'lucide-react';
import ProfileAvatar from '../common/ProfileAvatar';
import { guardAdult, isAdmin, switchProfileGuarded } from '../../services/profilelock';
import { formatLeft, limitStatus } from '../../services/limits';
import { useLibraryStore, type View } from '../../store/useLibraryStore';
import MediaNavigation, { isHome } from './MediaNavigation';
import { DownloadsButton } from './Downloads';
import { stopPlayback } from '../../services/player';
import { formatClock } from '../../lib/format';
import { setBarHidden, useMusicPlayer } from '../../music/player';
import { EqBars } from '../../music/components/ui';

const WORDMARK = 'TRUONGFLIX';

/**
 * Netflix-style wordmark: condensed caps whose letters grow taller toward both ends,
 * giving the logo its signature curved "banner" silhouette.
 */
export function Wordmark({ className = '' }: { className?: string }) {
  const mid = (WORDMARK.length - 1) / 2;
  return (
    <span className={`nf-wordmark ${className}`} aria-label="TruongFlix">
      {[...WORDMARK].map((ch, i) => {
        const d = Math.abs(i - mid) / mid;
        return (
          <span key={i} aria-hidden style={{ transform: `scaleY(${(1.12 + 0.2 * d * d).toFixed(3)})` }}>
            {ch}
          </span>
        );
      })}
    </span>
  );
}

export default function Navbar() {
  const view = useLibraryStore((s) => s.view);
  const setView = useLibraryStore((s) => s.setView);
  const search = useLibraryStore((s) => s.search);
  const setSearch = useLibraryStore((s) => s.setSearch);
  const profile = useLibraryStore(s => s.activeProfile);
  const full = profile?.maturity === 'all';
  const header = useRef<HTMLElement>(null);
  useEffect(() => {
    let atTop: boolean | undefined;
    const sync = () => {
      const next = window.scrollY < 32;
      if (atTop === next) return;
      atTop = next;
      header.current?.classList.toggle('at-top', next);
    };
    sync();
    window.addEventListener('scroll', sync, { passive: true });
    return () => window.removeEventListener('scroll', sync);
  }, []);
  const current: View = view === 'mylist' ? 'mylist' : isHome(view) ? 'browse' : 'home';
  const links: { view: View; label: string }[] = [
    ...(full ? [{ view: 'browse' as const, label: 'Home' }] : []),
    { view: 'home', label: 'Library' }, { view: 'mylist', label: 'My List' },
  ];
  const playback = useLibraryStore((s) => s.playback);
  const openSettings = useLibraryStore((s) => s.setSettingsOpen);

  const [searchOpen, setSearchOpen] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const searchButtonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (searchOpen) inputRef.current?.focus();
  }, [searchOpen]);

  useEffect(() => {
    if (search && !searchOpen) setSearchOpen(true);
  }, [search, searchOpen]);

  const closeSearch = () => {
    setSearch('');
    setSearchOpen(false);
    searchButtonRef.current?.focus();
  };

  return (
    <>
    <header ref={header} data-nav-fixed="" className="app-nav fixed inset-x-0 top-0 z-50 flex h-[68px] items-center border-b border-white/[.06] bg-nf-bg px-[4%]">
      <button onClick={() => { setSearchOpen(false); useLibraryStore.getState().returnHome(); }} className="app-wordmark mr-6 shrink-0 xl:mr-8" aria-label="TruongFlix home">
        <Wordmark className="text-[1.9rem]" />
      </button>

      <nav aria-label="Main navigation" data-nav-tabs="" className="flex shrink-0 items-center gap-5 text-sm font-semibold xl:gap-6 xl:text-base">
        {links.map((l) => (
          <button
            key={l.view}
            aria-current={current === l.view && !search ? 'page' : undefined}
            onClick={() => { setSearchOpen(false); setView(l.view); }}
            className={`relative whitespace-nowrap py-2 transition-colors duration-150 ${
              current === l.view && !search ? 'text-white' : 'text-white/65 hover:text-white'
            }`}
          >
            {l.label}
            <span aria-hidden className="tf-indicator absolute inset-x-0 bottom-0 h-0.5 rounded-full bg-nf-red" />
          </button>
        ))}
      </nav>
      {!search.trim() && view !== 'mylist' && <MediaNavigation searching={searchOpen} />}

      <div className="relative ml-auto flex shrink-0 items-center gap-2 pl-3 text-white xl:gap-3">
        <MusicNowPlaying />
        {playback.active && (
          <div className="flex items-center gap-2 rounded-full border border-white/15 bg-black/50 py-1 pl-3 pr-1 text-xs">
            <span className="h-2 w-2 animate-pulse rounded-full bg-nf-red" />
            <span className="hidden text-nf-secondary 2xl:inline">Playing in VLC</span>
            {playback.length > 0 && (
              <span className="hidden tabular-nums text-white/80 2xl:inline">
                {formatClock(playback.time)} / {formatClock(playback.length)}
              </span>
            )}
            <button
              onClick={() => stopPlayback()}
              aria-label="Stop playback" title="Stop playback"
              className="ml-1 rounded-full p-1 text-white/70 hover:bg-white/10 hover:text-white"
            >
              <Square className="h-3 w-3 fill-current" />
            </button>
          </div>
        )}

          <div className={`flex h-9 items-center overflow-hidden rounded-sm border transition-colors duration-200 ${searchOpen ? 'border-white/80 bg-black/75' : 'border-transparent'}`}>
            <button
              ref={searchButtonRef}
              type="button"
              onClick={() => (searchOpen ? (search ? inputRef.current?.focus() : closeSearch()) : setSearchOpen(true))}
              className="flex h-full shrink-0 items-center px-1.5"
              aria-label="Search"
              aria-expanded={searchOpen}
              aria-controls={searchOpen ? 'library-search' : undefined}
            >
              <Search className="h-5 w-5" />
            </button>
            <AnimatePresence initial={false}>
              {searchOpen && (
                <motion.div
                  id="library-search"
                  initial={{ width: 0, opacity: 0 }}
                  animate={{ width: 'min(260px, 22vw)', opacity: 1 }}
                  exit={{ width: 0, opacity: 0 }}
                  transition={{ duration: 0.18 }}
                  className="flex h-full items-center"
                >
                  <input
                    ref={inputRef}
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    aria-label="Search titles and library"
                    onBlur={(e) => { if (!search && e.relatedTarget !== searchButtonRef.current) setSearchOpen(false); }}
                    onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); closeSearch(); } }}
                    placeholder="Search TruongFlix"
                    className="h-full min-w-0 flex-1 bg-transparent pr-1 text-sm text-white placeholder:text-nf-muted outline-none"
                  />
                  {search && (
                    <button type="button" aria-label="Clear search" onClick={closeSearch} className="shrink-0 px-2">
                      <X className="h-4 w-4" />
                    </button>
                  )}
                </motion.div>
              )}
            </AnimatePresence>
          </div>
        {full && <DownloadsButton />}
        {isAdmin(profile) && <button
          onClick={(event) => {
            event.currentTarget.focus();
            openSettings(true);
          }}
          title="Settings"
          aria-label="Settings"
          className="text-nf-light transition-colors hover:text-white"
        >
          <Settings className="h-5 w-5" />
        </button>}
        <ProfileMenu />
      </div>
    </header>
    </>
  );
}

/** After the music bar is closed: shows what's still playing, and brings the bar back. */
function MusicNowPlaying() {
  const track = useMusicPlayer((s) => (s.barHidden ? s.track : null));
  const playing = useMusicPlayer((s) => s.playing);
  if (!track) return null;
  return (
    <button
      type="button"
      onClick={() => setBarHidden(false)}
      title={`${track.title} — ${track.artist}. Show the music player`}
      aria-label={`Music: ${track.title} by ${track.artist}. Show the music player`}
      className="flex max-w-[10rem] items-center gap-2 whitespace-nowrap rounded-full border border-white/15 bg-black/50 px-3 py-1 text-xs text-nf-light transition-colors hover:border-white/30 hover:text-white"
    >
      <EqBars playing={playing} className="shrink-0 text-[#fa2d48]" />
      <span className="hidden min-w-0 truncate 2xl:block">{track.title}</span>
    </button>
  );
}

/** Avatar with a Netflix-style dropdown: switch profile, manage profiles, activity and Wrapped. */
function ProfileMenu() {
  const profiles = useLibraryStore((s) => s.profiles);
  const active = useLibraryStore((s) => s.activeProfile);
  const setGate = useLibraryStore((s) => s.setProfileGate);
  const setOverlay = useLibraryStore((s) => s.setOverlay);
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open || !document.documentElement.classList.contains('tv-focus')) return;
    const items = () => Array.from(menu.current?.querySelectorAll('button:enabled') ?? []) as HTMLButtonElement[];
    items()[0]?.focus({ preventScroll: true });
    const key = (e: KeyboardEvent) => {
      if (!['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Escape'].includes(e.key)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      const list = items();
      const at = list.indexOf(document.activeElement as HTMLButtonElement);
      const next = at + (e.key === 'ArrowDown' ? 1 : -1);
      if (e.key === 'ArrowDown' || (e.key === 'ArrowUp' && next >= 0)) {
        list[Math.min(next, list.length - 1)]?.focus({ preventScroll: true });
      } else {
        setOpen(false);
        trigger.current?.focus({ preventScroll: true });
      }
    };
    window.addEventListener('keydown', key, true);
    return () => window.removeEventListener('keydown', key, true);
  }, [open]);
  const [timeLeft, setTimeLeft] = useState<string | null>(null);
  const timer = useRef<number | null>(null);
  useEffect(() => {
    if (!open || !active || (!active.daily_limit && !active.bedtime)) return setTimeLeft(null);
    void limitStatus(active).then((st) =>
      setTimeLeft(
        st.blocked === 'bedtime'
          ? `Bedtime until ${active.wake_time || '07:00'}`
          : st.blocked === 'limit'
            ? 'No TV time left today'
            : st.remaining != null
              ? `${formatLeft(st.remaining)} of TV left today`
              : active.bedtime
                ? `Bedtime at ${active.bedtime}`
                : null,
      ),
    );
  }, [open, active]);
  if (!active) return null;

  const show = () => {
    if (timer.current) window.clearTimeout(timer.current);
    setOpen(true);
  };
  const hide = () => {
    timer.current = window.setTimeout(() => setOpen(false), 200);
  };
  const pick = (fn: () => void) => () => {
    setOpen(false);
    fn();
  };

  return (
    <div className="relative" onMouseEnter={() => { if (!document.documentElement.classList.contains('tv-focus')) show(); }}
      onMouseLeave={() => { if (!menu.current?.contains(document.activeElement)) hide(); }}>
      <button ref={trigger} aria-expanded={open} onClick={() => setOpen((o) => !o)} className="flex items-center gap-1.5" aria-label={active.name} title={active.name}>
        <ProfileAvatar color={active.color} maturity={active.maturity} size={32} />
        <ChevronDown className={`h-4 w-4 transition-transform duration-300 ${open ? 'rotate-180' : ''}`} />
      </button>
      <AnimatePresence>
        {open && (
          <motion.div
            initial={{ opacity: 0, y: -6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -6 }}
            transition={{ duration: 0.15 }}
            ref={menu} className="absolute right-0 top-full mt-4 w-56 border border-white/15 bg-black/90 py-2 text-sm shadow-2xl backdrop-blur"
          >
            {timeLeft && <div className="border-b border-white/15 px-4 pb-2 text-xs text-nf-secondary">{timeLeft}</div>}
            {profiles
              .filter((p) => p.id !== active.id)
              .map((p) => (
                <button key={p.id} onClick={pick(() => switchProfileGuarded(p.id))} className="flex w-full items-center gap-3 px-4 py-2 hover:underline">
                  <ProfileAvatar color={p.color} maturity={p.maturity} size={28} />
                  {p.name}
                </button>
              ))}
            {isAdmin(active) && <button onClick={pick(() => guardAdult(() => setGate('manage')))} className="flex w-full items-center gap-3 px-4 py-2 hover:underline">
              <Users className="h-5 w-5 text-nf-secondary" /> Manage Profiles
            </button>}
            <div className="my-2 border-t border-white/15" />
            <button onClick={pick(() => setOverlay('history'))} className="flex w-full items-center gap-3 px-4 py-2 hover:underline">
              <History className="h-5 w-5 text-nf-secondary" /> Viewing activity
            </button>
            <button onClick={pick(() => setOverlay('wrapped'))} className="flex w-full items-center gap-3 px-4 py-2 hover:underline">
              <BarChart3 className="h-5 w-5 text-nf-secondary" /> Your TruongFlix Wrapped
            </button>
            {profiles.length > 1 && (
              <>
                <div className="my-2 border-t border-white/15" />
                <button onClick={pick(() => setGate('select'))} className="w-full px-4 py-2 text-center hover:underline">
                  Switch profile
                </button>
              </>
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
