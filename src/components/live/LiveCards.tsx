import { contextActions, copyText } from '../../lib/contextActions';
import { Children, useLayoutEffect, useRef, type MutableRefObject, type CSSProperties, type ReactNode } from 'react';
import { ChevronLeft, ChevronRight, Info, Play, Plus, RefreshCw, Star } from 'lucide-react';
import { ensureVisible } from '../../lib/spatialNav';
import { BrowseTabs } from '../browse/BrowseNav';
import SearchField from '../common/SearchField';
import EventScoreboard, { type Artwork, type Match } from './LiveEventScoreboard';

export const eventGrid = 'grid gap-4 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4';
export const channelGrid = 'grid gap-3 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4';
export const sections = { live: 'Live now', upcoming: 'Upcoming', finished: 'Finished' };

export function LiveGrid({ title, children, channels = false, offset = 0, total, pageFocus }: {
  title: string; channels?: boolean; children: ReactNode; offset?: number; total?: number; pageFocus?: MutableRefObject<number | null>;
}) {
  const grid = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (pageFocus?.current == null) return;
    const target = grid.current?.children[pageFocus.current]?.querySelector<HTMLElement>('[data-nav-primary]');
    pageFocus.current = null;
    if (!target || (document.activeElement !== document.body && !document.activeElement?.hasAttribute('data-live-page'))) return;
    target.focus({ preventScroll: true });
    ensureVisible(target);
  }, [children, pageFocus]);
  // The position belongs to the focused tile, so it cannot obscure controls
  // above the grid or become stale after a schedule refresh.
  return <div ref={grid} data-nav-grid="" aria-label={title} className={channels ? channelGrid : eventGrid}
    style={{ counterReset: `live-item ${offset}`, '--live-count': `"/ ${total ?? offset + Children.count(children)}"` } as CSSProperties}>
    {children}
  </div>;
}

export function LiveFilters({ sports, onSports, query, onQuery, filters, favorites, toggle, schedule }: {
  sports: boolean; onSports: (sports: boolean) => void; query: string; onQuery?: (query: string) => void;
  filters?: ReactNode; schedule?: ReactNode; favorites: boolean; toggle: () => void;
}) {
  return <div className="mb-5 flex flex-wrap items-center gap-x-3 gap-y-3">
    <div className="mr-auto pr-3 xl:mr-4">
      <BrowseTabs ariaLabel="Live TV view" options={[{ value: 'sports', label: 'Sports' }, { value: 'channels', label: 'Channels' }]}
        value={sports ? 'sports' : 'channels'} onChange={value => onSports(value === 'sports')} />
    </div>
    {schedule}
    {onQuery && <SearchField value={query} onChange={onQuery} ariaLabel="Search live TV"
      className="!rounded-full !border-white/15 !bg-white/[.055] max-lg:order-1 max-lg:w-full lg:w-56"
      placeholder={sports ? 'Search teams or networks' : 'Search channels'} />}
    {filters}
    <button className={`nf-circle-btn h-10 w-10 ${favorites ? '!text-yellow-400' : ''}`} title="Favorites" aria-label="Favorites"
      aria-pressed={favorites} onClick={toggle}><Star size={17} fill={favorites ? 'currentColor' : 'none'} /></button>
  </div>;
}

export function ScheduleBar({ day, change, loading, refresh, updated }: {
  day: Date; change: (day: Date) => void; loading: boolean; refresh: () => void; updated?: number;
}) {
  const today = new Date();
  const current = day.toDateString() === today.toDateString();
  const label = day.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
  const step = (n: number) => change(new Date(day.getFullYear(), day.getMonth(), day.getDate() + n, 12));
  return <div className="order-2 flex w-full items-center gap-1.5 text-sm xl:order-none xl:mr-auto xl:w-auto">
    <button className="nf-circle-btn h-9 w-9" aria-label="Previous day" onClick={() => step(-1)}><ChevronLeft size={17} /></button>
    <span className="min-w-28 text-center font-semibold" title={label}>{current ? 'Today' : label}</span>
    <button className="nf-circle-btn h-9 w-9" aria-label="Next day" onClick={() => step(1)}><ChevronRight size={17} /></button>
    {!current && <button className="nf-btn-ghost !px-2" onClick={() => change(today)}>Today</button>}
    <button className="nf-circle-btn ml-auto h-9 w-9 xl:ml-2" disabled={loading} onClick={refresh} aria-label="Refresh scores"
      title={updated ? 'Updated ' + new Date(updated).toLocaleTimeString() : 'Refresh scores'}>
      <RefreshCw size={16} className={loading ? 'animate-spin' : ''} />
    </button>
  </div>;
}

export function MatchCard({ event, league, artwork, feeds, onOpen, favorite }: {
  event: Match; league: string; artwork: Artwork; feeds: number; onOpen: () => void; favorite: boolean;
}) {
  const broadcast = event.broadcasts.join(' · ');
  return <article data-context-card="" onContextMenu={e => contextActions(e, event.name, [
    { label: 'View event', icon: Info, onSelect: onOpen },
    copyText(event.name, 'Copy event name'),
  ])} data-nav-tile="" className="group relative min-w-0 overflow-hidden rounded-xl transition-shadow hover:ring-2 hover:ring-white/75">
    <button data-nav-primary="" onClick={onOpen} className="block h-full w-full text-left" title={event.name}>
      <EventScoreboard event={event} league={league} artwork={artwork}>
        <div className="flex min-h-14 items-end gap-2">
          <div className="min-w-0 flex-1">
            <h3 className="line-clamp-2 text-base font-semibold leading-tight">{event.name}</h3>
            <p className="mt-1 truncate text-xs text-white/70">{broadcast}
              {' '}<span className="sr-only">{feeds ? `${feeds} matching ${feeds === 1 ? 'feed' : 'feeds'}` : 'No available matching feed'}</span>
            </p>
          </div>
          {favorite && <Star className="h-4 w-4 shrink-0 fill-yellow-400 text-yellow-400" aria-label="Favorite" />}
          {feeds > 0 && event.status === 'live' && <span className="grid h-8 w-8 shrink-0 place-items-center rounded-full bg-white text-black">
            <Play size={15} className="fill-current" aria-hidden />
          </span>}
        </div>
      </EventScoreboard>
    </button>
  </article>;
}

export function ChannelTile({ name, subtitle, artwork, onPlay, favorite, onFavorite, retry, selected }: {
  name: string; subtitle: string; artwork?: ReactNode; onPlay: () => void; favorite: boolean;
  onFavorite: () => void; retry?: () => void; selected?: boolean;
}) {
  const words = name.trim().split(/\s+/);
  const mark = words.length > 1 ? words.slice(0, 3).map(w => /^\d+$/.test(w) ? w : w[0]).join('') : name;
  return <div data-context-card="" onContextMenu={e => contextActions(e, name, [
    { label: selected == null ? 'Play channel' : selected ? 'In multiview' : 'Add to multiview', icon: selected == null ? Play : Plus, disabled: selected, onSelect: onPlay },
    { label: favorite ? 'Remove from favorites' : 'Add to favorites', icon: Star, onSelect: onFavorite },
    retry && { label: 'Retry channel', icon: RefreshCw, onSelect: retry },
    copyText(name, 'Copy channel name'),
  ])} data-nav-tile="" className="group flex min-w-0 items-center gap-1 rounded-xl bg-white/[.065] pr-2 transition-colors hover:bg-white/[.12]">
    <button data-nav-primary="" onClick={onPlay} aria-label={selected == null ? `Play ${name}` : `Add ${name} to multiview`}
      aria-pressed={selected} className="flex min-w-0 flex-1 items-center gap-3 py-3 pl-3 text-left">
      <span className="relative grid h-14 w-16 shrink-0 place-items-center overflow-hidden rounded-lg bg-black/25">
        {artwork ?? <span aria-hidden className="text-sm font-black tracking-tight text-white/80">{mark.slice(0, 5).toUpperCase()}</span>}
        <span className="absolute inset-0 grid place-items-center bg-[#161616] opacity-0 transition-opacity group-hover:opacity-100 [button:focus_&]:opacity-100">
          {selected != null ? <Plus size={21} /> : <Play className="fill-current" size={18} />}
        </span>
      </span>
      <span className="min-w-0">
        <span title={name} className="block truncate font-semibold">{name}</span>
        <span className="mt-1 flex items-center gap-2 text-xs text-white/65">
          <span title={subtitle} className="truncate">{subtitle}</span>
          <span aria-hidden className="live-index shrink-0" />
        </span>
      </span>
    </button>
    <button onClick={onFavorite} aria-label={`Favorite ${name}`} aria-pressed={favorite}
      className="grid h-10 w-10 shrink-0 place-items-center rounded-full text-white/55 hover:bg-white/10 hover:text-white">
      <Star size={17} className={favorite ? 'fill-yellow-400 text-yellow-400' : ''} />
    </button>
    {retry && <button className="nf-circle-btn h-9 w-9" aria-label={`Retry ${name}`} onClick={retry}><RefreshCw size={16} /></button>}
  </div>;
}
