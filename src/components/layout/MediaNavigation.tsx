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

export default function MediaNavigation({ searching }: { searching: boolean }) {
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
    className={`no-scrollbar fixed inset-x-0 top-[68px] z-40 flex h-12 items-center gap-1 overflow-x-auto border-b border-white/[.06] bg-nf-bg px-[4%] pb-2 xl:static xl:ml-6 xl:h-[68px] xl:min-w-0 xl:border-0 xl:bg-transparent xl:p-0 xl:before:mr-4 xl:before:h-6 xl:before:w-px xl:before:shrink-0 xl:before:bg-white/15 ${searching ? 'xl:hidden' : ''}`}>
    {tabs.map(({ label, icon: Icon, active, select }) => <button type="button" key={label} onClick={select}
      aria-current={active ? 'page' : undefined}
      className={`inline-flex shrink-0 items-center gap-2 whitespace-nowrap rounded-full px-3 py-2 text-sm font-medium transition-colors ${active ? 'bg-white/[.13] text-white' : 'text-white/65 hover:bg-white/[.07] hover:text-white'}`}>
      <Icon aria-hidden className="h-4 w-4 xl:hidden 2xl:block" />{label}
    </button>)}
  </nav>;
}
