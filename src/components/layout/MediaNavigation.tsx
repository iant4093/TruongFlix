import { Film, Gamepad2, Layers, Music, Radio, Tv } from 'lucide-react';
import type { View } from '../../store/useLibraryStore';

export function isHome(view: View) {
  return view === 'browse' || view === 'live' || view === 'games';
}

const sections = [
  { id: 'movie', label: 'Movies', icon: Film, library: 'movies' },
  { id: 'tv', label: 'TV shows', icon: Tv, library: 'tv' },
  { id: 'music', label: 'Music', icon: Music, library: 'music' },
] as const;

export type NavigationTarget = {
  view: View;
  kind: 'movie' | 'tv' | 'music';
  setKind: (kind: NavigationTarget['kind']) => void;
  setView: (view: View) => void;
  unrestricted: boolean;
  games?: boolean;
  standalone?: boolean;
};

export default function MediaNavigation({ searching, view, unrestricted, kind, setKind, setView, games, standalone }: NavigationTarget & { searching: boolean }) {
  const home = isHome(view);
  const tabs = [
    ...(!home ? [{ label: 'Overview', icon: Layers, active: view === 'home', select: () => setView('home') }] : []),
    ...sections.map(({ id, label, icon, library }) => ({
      label, icon, active: home ? view === 'browse' && kind === id : view === library,
      select: () => home ? setKind(id) : setView(library),
    })),
    ...(home && unrestricted && !standalone ? [{ label: 'Live TV', icon: Radio, active: view === 'live', select: () => setView('live') }] : []),
    ...(games && unrestricted ? [{ label: 'Games', icon: Gamepad2, active: view === 'games' || view === 'gameLibrary',
      select: () => setView(home ? 'games' : 'gameLibrary') }] : []),
  ];
  // A new scope gets fresh buttons. Reusing Movies here would animate its active
  // background into the second slot while Library's Overview is already selected.
  return <nav key={home ? 'discover' : 'library'} aria-label={home ? 'Discover' : 'Library sections'} data-nav-fixed="" data-media-tabs=""
    className={`no-scrollbar fixed inset-x-0 top-[68px] z-40 flex h-12 items-center gap-1 overflow-x-auto border-b border-white/[.06] bg-nf-bg px-[4%] pb-2 xl:static xl:ml-6 xl:h-[68px] xl:min-w-0 xl:border-0 xl:bg-transparent xl:p-0 xl:before:mr-4 xl:before:h-6 xl:before:w-px xl:before:shrink-0 xl:before:bg-white/15 ${searching ? 'xl:hidden' : ''}`}>
    {tabs.map(({ label, icon: Icon, active, select }) => <button type="button" key={label} onClick={select}
      aria-current={active ? 'page' : undefined}
      className={`inline-flex shrink-0 items-center gap-2 whitespace-nowrap rounded-full px-3 py-2 text-sm font-medium ${active ? 'bg-white/[.13] text-white' : 'text-white/65 hover:bg-white/[.07] hover:text-white'}`}>
      <Icon aria-hidden className="h-4 w-4 max-sm:hidden xl:hidden 2xl:block" />{label}
    </button>)}
  </nav>;
}
