import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { Search, X } from 'lucide-react';
import MediaNavigation, { isHome, type NavigationTarget } from './MediaNavigation';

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

type Props = NavigationTarget & {
  search: string;
  setSearch: (value: string) => void;
  returnHome: () => void;
  status?: ReactNode;
  children: ReactNode;
};

export default function Navigation({ search, setSearch, returnHome, status, children, ...target }: Props) {
  const { view, setView, unrestricted: full } = target;
  const header = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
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
  const current: NavigationTarget['view'] = view === 'mylist' ? 'mylist' : isHome(view) ? 'browse' : 'home';
  const links: { view: NavigationTarget['view']; label: string }[] = [
    ...(full ? [{ view: 'browse' as const, label: 'Home' }] : []),
    { view: 'home', label: 'Library' },
    { view: 'mylist', label: 'My List' },
  ];
  const [searchOpen, setSearchOpen] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const searchButtonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (searchOpen) inputRef.current?.focus();
  }, [searchOpen]);

  useEffect(() => {
    if (search && !searchOpen) setSearchOpen(true);
  }, [search, searchOpen]);

  const closeSearch = useCallback(() => {
    setSearch('');
    setSearchOpen(false);
    searchButtonRef.current?.focus();
  }, [setSearch]);

  // Remote and controller Back also arrives as Escape after focus has
  // moved to a result. Handle it before the window's profile-level Back.
  useEffect(() => {
    if (!searchOpen) return;
    const back = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || history.state?.tf ||
          document.querySelector('dialog[open], [aria-modal="true"], [role="menu"]:not([hidden]), [data-tv-keyboard], [data-tv-test], [data-tv-player]')) return;
      event.preventDefault();
      closeSearch();
    };
    document.addEventListener('keydown', back);
    return () => document.removeEventListener('keydown', back);
  }, [searchOpen, closeSearch]);

  return (
    <header
      ref={header}
      data-nav-fixed=""
      data-search-open={searchOpen || undefined}
      className="app-nav fixed inset-x-0 top-0 z-50 flex h-[68px] items-center border-b border-white/[.06] bg-nf-bg px-[4%]"
    >
      <button
        onClick={() => {
          setSearchOpen(false);
          returnHome();
        }}
        className="app-wordmark mr-6 shrink-0 xl:mr-8"
        aria-label="TruongFlix home"
      >
        <Wordmark className="text-[1.9rem]" />
      </button>

      <nav
        aria-label="Main navigation"
        data-nav-tabs=""
        className="flex shrink-0 items-center gap-5 text-sm font-semibold xl:gap-6 xl:text-base"
      >
        {links.map((l) => (
          <button
            key={l.view}
            aria-current={current === l.view && !search ? 'page' : undefined}
            onClick={() => {
              setSearchOpen(false);
              setView(l.view);
            }}
            className={`relative whitespace-nowrap py-2 transition-colors duration-150 ${
              current === l.view && !search ? 'text-white' : 'text-white/65 hover:text-white'
            }`}
          >
            {l.label}
            <span aria-hidden className="tf-indicator absolute inset-x-0 bottom-0 h-0.5 rounded-full bg-nf-red" />
          </button>
        ))}
      </nav>
      {!search.trim() && view !== 'mylist' && <MediaNavigation {...target} searching={searchOpen} />}

      <div className="relative ml-auto flex shrink-0 items-center gap-2 pl-3 text-white xl:gap-3">
        {status}
        <div
          data-nav-search=""
          className={`flex h-9 items-center overflow-hidden rounded-sm border transition-colors duration-200 ${searchOpen ? 'border-white/80 bg-black/75' : 'border-transparent'}`}
        >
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
                animate={{ width: 'var(--nav-search-width, min(260px, 22vw))', opacity: 1 }}
                exit={{ width: 0, opacity: 0 }}
                transition={{ duration: 0.18 }}
                className="flex h-full items-center"
              >
                <input
                  ref={inputRef}
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  aria-label="Search titles and library"
                  onBlur={(e) => {
                    if (!search && e.relatedTarget !== searchButtonRef.current &&
                      !(e.relatedTarget instanceof Element && e.relatedTarget.closest('[data-tv-keyboard]'))) setSearchOpen(false);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') {
                      e.preventDefault();
                      e.stopPropagation();
                      closeSearch();
                    }
                  }}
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
        {children}
      </div>
    </header>
  );
}
