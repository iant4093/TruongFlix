import { Film, Gamepad2, Layers, Music, Radio, Tv } from 'lucide-react';
import { useLibraryStore, type View } from '../../store/useLibraryStore';

export function isHome(view: View) {
  return view === 'browse' || view === 'live' || view === 'games';
}

const sections = [
  { id: 'movie', label: 'Movies', icon: Film, library: 'movies' },
  { id: 'tv', label: 'TV shows', icon: Tv, library: 'tv' },
  { id: 'music', label: 'Music', icon: Music, library: 'music' },
] as const;

export default function MediaNavigation() {
  const view = useLibraryStore(s => s.view);
  const unrestricted = useLibraryStore(s => s.activeProfile?.maturity === 'all');
  const kind = useLibraryStore(s => s.browseKind);
  const setKind = useLibraryStore(s => s.setBrowseKind);
  const setView = useLibraryStore(s => s.setView);
  const home = isHome(view);
  const tabs = [
    ...(!home ? [{ label: 'Overview', icon: Layers, active: view === 'home', select: () => setView('home') }] : []),
    ...sections.map(({ id, label, icon, library }) => ({
      label, icon, active: home ? view === 'browse' && kind === id : view === library,
      select: () => home ? setKind(id) : setView(library),
    })),
    ...(home && unrestricted ? [{ label: 'Live TV', icon: Radio, active: view === 'live', select: () => setView('live') }] : []),
    ...(__GAMES__ && unrestricted ? [{ label: 'Games', icon: Gamepad2, active: view === 'games' || view === 'gameLibrary',
      select: () => setView(home ? 'games' : 'gameLibrary') }] : []),
  ];
  return <nav aria-label={home ? 'Discover' : 'Library sections'} data-nav-fixed="" data-media-tabs=""
    className="no-scrollbar fixed inset-x-0 top-[68px] z-40 flex h-12 items-stretch gap-6 overflow-x-auto border-b border-white/[.07] bg-nf-bg px-[4%] sm:gap-8">
    {tabs.map(({ label, icon: Icon, active, select }) => <button type="button" key={label} onClick={select}
      aria-current={active ? 'page' : undefined}
      className={`relative inline-flex shrink-0 items-center gap-2 whitespace-nowrap text-sm font-semibold transition-colors lg:text-base ${active ? 'text-white' : 'text-white/60 hover:text-white'}`}>
      <Icon aria-hidden className="hidden h-[18px] w-[18px] sm:block" />{label}
      {active && <span className="absolute inset-x-0 bottom-0 h-0.5 rounded-full bg-nf-red" />}
    </button>)}
  </nav>;
}
