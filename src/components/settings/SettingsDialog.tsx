import { searchSettings } from './settingsSearch';
import { navigableIn } from '../../lib/spatialNav';
import { useLayoutEffect, useRef, useState, type ComponentType } from 'react';
import { motion } from 'framer-motion';
import { Captions, Home, Info, Library, Magnet, MonitorSmartphone, Music, PlayCircle, Star, Trash2, Users, Volume2, type LucideIcon } from 'lucide-react';
import { useLibraryStore, type SettingsTab } from '../../store/useLibraryStore';
import Dialog from '../common/Dialog';
import Badge from '../common/Badge';
import { useMusicScan } from '../../services/music';
import LibraryPage from './LibraryPage';
import MusicPage from './MusicPage';
import TorrentsPage from './TorrentsPage';
import PlaybackPage from './PlaybackPage';
import AudioPage from './AudioPage';
import SubtitlesPage from './SubtitlesPage';
import RatingsPage from './RatingsPage';
import DevicesPage from './DevicesPage';
import HomePage from './HomePage';
import ProfilesPage from './ProfilesPage';
import TrashPage from './TrashPage';
import AboutPage from './AboutPage';

const PAGES: { id: SettingsTab; label: string; icon: LucideIcon; page: ComponentType }[] = [
  { id: 'library', label: 'Movies & TV', icon: Library, page: LibraryPage },
  { id: 'music', label: 'Music', icon: Music, page: MusicPage },
  { id: 'torrents', label: 'Torrents', icon: Magnet, page: TorrentsPage },
  { id: 'playback', label: 'Playback', icon: PlayCircle, page: PlaybackPage },
  { id: 'audio', label: 'Audio', icon: Volume2, page: AudioPage },
  { id: 'subtitles', label: 'Subtitles', icon: Captions, page: SubtitlesPage },
  { id: 'ratings', label: 'Ratings & data', icon: Star, page: RatingsPage },
  { id: 'devices', label: 'Devices', icon: MonitorSmartphone, page: DevicesPage },
  { id: 'home', label: 'Home', icon: Home, page: HomePage },
  { id: 'profiles', label: 'Profiles', icon: Users, page: ProfilesPage },
  { id: 'trash', label: 'Recently deleted', icon: Trash2, page: TrashPage },
  { id: 'about', label: 'About', icon: Info, page: AboutPage },
];

/** Settings window: categories on the left, one page at a time on the right. */
export default function SettingsDialog() {
  const tab = useLibraryStore((s) => s.settingsTab);
  const setOpen = useLibraryStore((s) => s.setSettingsOpen);
  const scanning = useLibraryStore((s) => s.scan.running);
  const musicScanning = useMusicScan((s) => s.running);
  const activeTorrentCount = useLibraryStore(
    (s) => s.torrents.filter((t) => !t.finished && t.inSession && !t.paused && t.state !== 'error').length,
  );
  const scroller = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState('');
  const [target, setTarget] = useState('');
  const results = searchSettings(query);
  const choose = ({ tab, label }: { tab: SettingsTab; label: string }) => {
    setQuery('');
    setTarget(label);
    setOpen(true, tab);
  };
  const current = PAGES.find((p) => p.id === tab) ?? PAGES[0];
  const Current = current.page;

  useLayoutEffect(() => {
    if (scroller.current) scroller.current.scrollTop = 0;
    if (!target || query || !scroller.current) return;
    const entries = [...scroller.current.querySelectorAll<HTMLElement>('[data-setting], h3, h2')];
    const label = target.toLowerCase();
    const match = entries.find(el => el.dataset.setting?.toLowerCase() === label)
      ?? entries.find(el => el.textContent?.toLowerCase().includes(label));
    if (!match) return;
    const advanced = match.closest('details');
    if (advanced) advanced.open = true;
    // Keep the remote on the highlighted row when the search results unmount.
    const row = match.closest<HTMLElement>('[data-setting], section') ?? match;
    navigableIn(row)[0]?.focus({ preventScroll: true });
    match.scrollIntoView?.({ block: 'center', behavior: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' });
    match.classList.add('tf-setting-match');
    const timer = window.setTimeout(() => match.classList.remove('tf-setting-match'), 2200);
    return () => { window.clearTimeout(timer); match.classList.remove('tf-setting-match'); };
  }, [tab, target, query]);

  return (
    <Dialog
      onClose={() => setOpen(false)}
      priority={66}
      size="window"
      chrome="floating"
      label="Settings"
      className="h-[min(800px,92vh)]"
      bodyClassName="flex min-h-0 flex-1"
    >
        <nav data-nav-tabs="" className="flex w-56 shrink-0 flex-col overflow-y-auto border-r border-white/10 bg-black/25 p-3">
          <h1 className="px-3 pb-4 pt-2 text-xl font-bold">Settings</h1>
          <input type="search" placeholder="Search settings" aria-label="Search settings" className="mb-3 w-full rounded-lg bg-white/10 px-3 py-2 text-sm"
            value={query} onChange={e => { setQuery(e.target.value); setTarget(''); }}
            onKeyDown={e => {
              if (e.key === 'Enter' && results[0]) { e.preventDefault(); choose(results[0]); }
              if (e.key === 'Escape' && query) { e.preventDefault(); e.stopPropagation(); setQuery(''); }
            }} />
          {PAGES.map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              aria-current={id === current.id ? 'page' : undefined}
              data-nav-autofocus={id === current.id ? '' : undefined}
              onClick={() => { setQuery(''); setTarget(''); setOpen(true, id); }}
              className={`flex items-center gap-3 rounded-md px-3 py-2 text-left text-sm transition-colors ${
                id === current.id ? 'bg-white/10 font-semibold text-white' : 'text-nf-secondary hover:bg-white/5 hover:text-white'
              }`}
            >
              <Icon className="h-4 w-4 shrink-0" />
              <span className="flex-1">{label}</span>
              {((id === 'library' && scanning) || (id === 'music' && musicScanning)) && <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-nf-red" title="Scanning" />}
              {id === 'torrents' && activeTorrentCount > 0 && (
                <Badge tone="download" pill title="Active downloads">
                  {activeTorrentCount}
                </Badge>
              )}
            </button>
          ))}
        </nav>

        <div className="relative flex min-w-0 flex-1 flex-col">
          <div ref={scroller} className="flex-1 overflow-y-auto">
            <motion.div
              key={current.id}
              initial={{ opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.18 }}
              data-nav-column=""
              className="settings-compact max-w-3xl px-10 pb-12 pt-8"
            >
              {query.trim() ? <div>
                <h2 className="mb-4 text-xl font-semibold">Search results</h2>
                {!results.length && <p className="text-nf-secondary">No matching settings.</p>}
                {results.map(result => <button key={result.tab + result.label} onClick={() => choose(result)}
                  className="flex w-full items-center justify-between gap-4 rounded-lg px-4 py-3 text-left hover:bg-white/10 focus-visible:bg-white/10">
                  {result.label}<span className="text-sm text-nf-secondary">{PAGES.find(p => p.id === result.tab)?.label}</span>
                </button>)}
              </div> : <Current />}
            </motion.div>
          </div>
        </div>
    </Dialog>
  );
}
