import {requestQueue} from '../lib/videoQueue';
import {ListEnd,ListStart} from 'lucide-react';
import { createContext, useCallback, useContext, useEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react';
import { Bookmark, BookmarkMinus, Clapperboard, Eye, EyeOff, Info, ListPlus, Play, RotateCcw } from 'lucide-react';
import { Membership } from '../components/library/Actions';
import { useLibrary } from '../components/library/Provider';
import MenuPopup, { type MenuState } from '../components/common/MenuPopup';
import { contextActions, copyText, requestedActions, type ContextAction } from '../lib/contextActions';
import { installTouchMenus, menuOrigin, requestMenu } from '../lib/cardPress';
import type { SearchResult } from '../services/tmdb';
import type { RemoteItem } from './types';
import type { RemoteWho } from './RemoteBits';
import type { Saved } from './RemoteSaved';
import { RemoteTrailerView } from './RemoteTrailer';
import { useBackToClose } from './backStack';
import { api } from './api';

// Most actions are local. Fetch server capabilities only for the one
// catalog card being inspected, without holding up the rest of its menu.
type Lookup = (item: SearchResult, signal: AbortSignal) => Promise<ContextAction[]>;
export const CatalogActions = createContext<Lookup | undefined>(undefined);
const lookups = new WeakMap<Event, (signal: AbortSignal) => Promise<ContextAction[]>>();

export function RemoteMenus() {
  const [menu, show] = useState<MenuState | null>(null);
  const [error, fail] = useState('');
  const [more, extend] = useState<ContextAction[]>([]);
  const lookup = useRef<AbortController>();
  const close = useCallback(() => {
    lookup.current?.abort();
    show(null);
  }, []);
  const dismissThen = useBackToClose(!!menu, close);
  useEffect(() => {
    if (!error) return;
    const timer = window.setTimeout(() => fail(''), 3500);
    return () => clearTimeout(timer);
  }, [error]);
  useEffect(() => {
    const dispose = installTouchMenus();
    const open = (e: MouseEvent) => {
      const request = requestedActions(e);
      if (!request?.items.length || e.defaultPrevented || e.shiftKey) return;
      if (e.target instanceof Element && e.target.closest('input,textarea,select,[contenteditable="true"]')) return;
      const mode = menuOrigin(e);
      if (!mode && window.getSelection()?.isCollapsed === false) return;
      e.preventDefault();
      lookup.current?.abort();
      extend([]);
      show({ ...request, x: e.clientX, y: e.clientY, mode, keyboard: mode === 'tv' || mode === 'keyboard' });
      const load = lookups.get(e);
      if (load) {
        lookup.current = new AbortController();
        const { signal } = lookup.current;
        void load(signal).then(actions => { if (!signal.aborted) extend(actions); }).catch(() => {});
      }
    };
    const keyboard = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.repeat || !(e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10'))) return;
      const el = document.activeElement;
      if (el?.closest('[data-context-card],[data-context-title]') && requestMenu(el, 'keyboard')) e.preventDefault();
    };
    window.addEventListener('contextmenu', open);
    window.addEventListener('keydown', keyboard);
    return () => {
      lookup.current?.abort();
      dispose();
      window.removeEventListener('contextmenu', open);
      window.removeEventListener('keydown', keyboard);
    };
  }, []);
  return <>
    <MenuPopup menu={menu} extra={more} dismissThen={dismissThen} closeContextMenu={close} onError={e => fail(e instanceof Error ? e.message : 'Couldn’t complete action. Try again.')} />
    {error && <div role="alert" className="fixed inset-x-4 bottom-16 z-[500] mx-auto w-fit rounded-xl bg-nf-menu px-5 py-3">{error}</div>}
  </>;
}

export async function saveLocalTitle(who: RemoteWho, item: RemoteItem, value: boolean) {
  await api('/mylist', { body: { profile: who.id, key: who.key, kind: item.kind, id: Number(item.key.split('-')[1]), value } });
  item.myList = value;
}

type Menu = (event: ReactMouseEvent, item: SearchResult | RemoteItem, open?: () => void, extra?: (ContextAction | false | undefined)[], lookup?: Lookup) => void;
const Cards = createContext<Menu>(() => {});
export function useCardMenu(): Menu {
  const build = useContext(Cards);
  const lookup = useContext(CatalogActions);
  return (e, item, open, extra) => build(e, item, open, extra, lookup);
}

type Watch = (type: 'movie' | 'episode', id: number, watched: boolean) => ContextAction | undefined;
const WatchActions = createContext<Watch>(() => undefined);
export const useWatchAction = () => useContext(WatchActions);

export function CardMenus({ children, who, saved, library, play, onListChange, onWatched }: {
  children: ReactNode; who: RemoteWho & { profile?: { generation?: string } }; onWatched?: () => void; saved?: Saved; library?: RemoteItem[];
  play: (key: string, restart?: boolean) => Promise<void>;
  onListChange: (item: RemoteItem, value: boolean) => void;
}) {
  const lib = useLibrary();
  const [collection, choose] = useState<RemoteItem>();
  const [trailer, watch] = useState<SearchResult>();
  const watchAction: Watch = (type, id, watched) => {
    const generation = who.profile?.generation;
    if (!generation || !onWatched) return;
    return {
      label: watched ? 'Mark as unwatched' : 'Mark as watched', icon: watched ? EyeOff : Eye,
      onSelect: async () => {
        await api('/watched', { body: { profile: who.id, key: who.key, generation, type, id, watched: !watched } });
        onWatched();
      },
    };
  };
  const menu: Menu = (event, item, open, extra = [], lookup) => {
    // Related-title payloads omit watch and list state. Use the library snapshot
    // for those flags, retaining the precise progress on Continue Watching cards.
    const local = 'key' in item ? library?.find(i => i.key === item.key) ?? item :
      library?.find(i => i.kind === item.kind && i.tmdbId === item.id);
    const title = 'key' in item ? { ...item, id: item.tmdbId ?? 0, voteAverage: 0 } : item;
    if (!local && open && saved && lookup) lookups.set(event.nativeEvent, signal => lookup(title, signal));
    const added = local ? local.myList : saved?.items.some(i => i.id === title.id && i.kind === title.kind);
    const toggle = async () => {
      if (local) {
        await saveLocalTitle(who, local, !added);
        if ('key' in item) item.myList = !added;
        onListChange(local, !added);
      } else await saved?.toggle(title, !added);
    };
    const progress = 'key' in item ? item.progress ?? local?.progress : local?.progress;
    const resume = !!progress && progress < 1 && !local?.watched;
    contextActions(event, item.title, [
      local && { label: resume ? 'Resume' : 'Play', icon: Play, onSelect: () => play(local.key) },
      local && resume && { label: 'Play from beginning', icon: RotateCcw, onSelect: () => play(local.key, true) },
      ...extra,
      open && { label: 'More info', icon: Info, onSelect: open },
      saved && !!title.id && { label: 'Watch trailer', icon: Clapperboard, onSelect: () => watch(title) },
      (local || saved) && { label: added ? 'Remove from My List' : 'Add to My List', icon: added ? BookmarkMinus : Bookmark, onSelect: toggle },
      local && lib?.ready && { label:'Play next',icon:ListStart,onSelect:()=>requestQueue(local,true) },
      local && lib?.ready && { label:'Add to queue',icon:ListEnd,onSelect:()=>requestQueue(local,false) },
      local && lib?.ready && { label: 'Add to collection', icon: ListPlus, onSelect: () => choose(local) },
      local?.kind === 'movie' && watchAction('movie', Number(local.key.split('-')[1]), !!local.watched),
      'divider', copyText(item.title),
    ]);
  };
  return <Cards.Provider value={menu}>
    <WatchActions.Provider value={watchAction}>{children}</WatchActions.Provider>
    {collection && <Membership item={collection} close={() => choose(undefined)} />}
    {trailer && <RemoteTrailerView who={who} item={trailer} close={() => watch(undefined)} />}
  </Cards.Provider>;
}
