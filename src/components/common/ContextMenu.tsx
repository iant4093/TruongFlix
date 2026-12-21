import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { create } from 'zustand';
import {
  ArrowLeft,
  ArrowUp,
  Check,
  Clapperboard,
  ClipboardPaste,
  Copy,
  Download,
  Eye,
  EyeOff,
  FolderOpen,
  Info,
  ListVideo,
  Play,
  Plus,
  RotateCcw,
  Scissors,
  Search,
  Settings,
  TextSelect,
  Wrench,
} from 'lucide-react';
import { useLibraryStore } from '../../store/useLibraryStore';
import { episodeTarget, epLabel, playTargetFor } from '../../store/selectors';
import { isAdmin } from '../../services/profilelock';
import { play } from '../../services/player';
import { setWatched } from '../../services/db';
import { FILE_MANAGER_NAME, revealInFileManager } from '../../services/files';
import { copyText, requestedActions, type ContextAction, type ContextItem } from '../../lib/contextActions';
import type { MediaItem, EpisodeRow } from '../../types/media';
import type { SearchResult } from '../../services/tmdb';
import TrailerPlayer from '../player/TrailerPlayer';

interface MenuState {
  x: number;
  y: number;
  items: ContextItem[];
  title?: string;
  keyboard: boolean;
}

const useMenu = create<{ menu: MenuState | null; trailer: SearchResult | null }>(() => ({ menu: null, trailer: null }));

export function watchTrailer(item: SearchResult): ContextAction {
  return { label: 'Watch trailer', icon: Clapperboard, onSelect: () => useMenu.setState({ trailer: item }) };
}

export function listAction(saved: boolean, toggle: ContextAction['onSelect']): ContextAction {
  return { label: saved ? 'Remove from My List' : 'Add to My List', icon: saved ? Check : Plus, onSelect: toggle };
}

function closeContextMenu() {
  if (useMenu.getState().menu) useMenu.setState({ menu: null });
}

function titleItems(item: MediaItem, episode?: EpisodeRow): ContextItem[] {
  const s = useLibraryStore.getState();
  const target = episode ? episodeTarget(episode, item) : playTargetFor(item, s.episodesBySeries, s.blockedDownloads);
  const items: ContextItem[] = [];
  const ep = target?.type === 'episode' ? s.episodesBySeries.get(item.id)?.find((e) => e.id === target.id) : null;
  if (target && !s.blockedDownloads.has(target.filePath)) {
    const action = target.startTime > 0 ? 'Resume' : 'Play';
    items.push({ label: ep ? action + ' ' + epLabel(ep) : action, icon: Play, onSelect: () => play(target) });
    if (target.startTime > 0) {
      items.push({ label: 'Play from beginning', icon: RotateCcw, onSelect: () => play({ ...target, startTime: 0 }) });
    }
  }
  if (episode && s.detailEpisodeId !== episode.id) {
    items.push({
      label: 'Episode details',
      icon: Info,
      onSelect: () => {
        if (s.detailKey !== item.key) s.openDetail(item.key);
        s.openEpisode(episode.id);
      },
    });
  }
  if (s.detailKey !== item.key || s.detailEpisodeId != null) {
    items.push({
      label: episode ? 'View series' : 'More info',
      icon: episode ? ListVideo : Info,
      onSelect: () => s.openDetail(item.key),
    });
  }
  if (!episode && item.tmdbId) items.push(watchTrailer({ ...item, id: item.tmdbId }));
  const save = listAction(item.myList, () => s.toggleMyList(item));
  if (episode) save.label = item.myList ? 'Remove series from My List' : 'Add series to My List';
  items.push('divider', save);
  if (target && (episode || item.kind === 'movie')) {
    const watched = episode ? !!episode.watched : item.watched;
    items.push({
      label: watched ? 'Mark as unwatched' : 'Mark as watched',
      icon: watched ? EyeOff : Eye,
      onSelect: async () => {
        await setWatched(target.type, target.id, !watched);
        await s.reload();
        s.toast(watched ? 'Marked as unwatched' : 'Marked as watched', 'success');
      },
    });
  }
  items.push(copyText(episode ? item.title + ' · ' + epLabel(episode) + ' · ' + episode.title : item.title));
  if (isAdmin(s.activeProfile)) {
    items.push('divider');
    if (target?.filePath)
      items.push({
        label: 'Show in ' + FILE_MANAGER_NAME,
        icon: FolderOpen,
        onSelect: () => revealInFileManager(target.filePath),
      });
    if (!episode) items.push({ label: 'Fix match', icon: Wrench, onSelect: () => s.openFixMatch(item.key) });
  }
  return items;
}

const isEditable = (el: Element | null): el is HTMLInputElement | HTMLTextAreaElement | HTMLElement =>
  !!el &&
  (el instanceof HTMLTextAreaElement ||
    (el instanceof HTMLInputElement &&
      !['checkbox', 'radio', 'range', 'button', 'submit', 'color', 'file'].includes(el.type)) ||
    (el as HTMLElement).isContentEditable);

/** Cut, copy, paste and select all for text fields. */
function editItems(field: HTMLElement): ContextItem[] {
  const input = field as HTMLInputElement;
  const hasSelection =
    typeof input.selectionStart === 'number'
      ? input.selectionStart !== input.selectionEnd
      : !!window.getSelection()?.toString();
  const readOnly = input.readOnly || input.disabled;
  const exec = (cmd: string) => () => {
    field.focus();
    document.execCommand(cmd);
  };
  return [
    { label: 'Cut', icon: Scissors, onSelect: exec('cut'), disabled: !hasSelection || readOnly },
    { label: 'Copy', icon: Copy, onSelect: exec('copy'), disabled: !hasSelection },
    {
      label: 'Paste',
      icon: ClipboardPaste,
      disabled: readOnly,
      onSelect: async () => {
        field.focus();
        try {
          const text = await navigator.clipboard.readText();
          if (text) document.execCommand('insertText', false, text);
        } catch {
          useLibraryStore
            .getState()
            .toast(`Press ${navigator.userAgent.includes('Mac') ? '⌘' : 'Ctrl+'}V to paste`, 'info');
        }
      },
    },
    'divider',
    { label: 'Select all', icon: TextSelect, onSelect: exec('selectAll') },
  ];
}

function appItems(target: Element | null): ContextItem[] {
  const s = useLibraryStore.getState();
  if (
    target?.closest('[role="dialog"]') ||
    s.detailKey ||
    s.fixMatchKey ||
    s.actor ||
    s.settingsOpen ||
    s.overlay ||
    s.downloadsOpen ||
    s.addTorrentModal?.open
  ) {
    return [
      {
        label: 'Back',
        icon: ArrowLeft,
        onSelect: () => {
          (document.activeElement ?? document.body).dispatchEvent(
            new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true })
          );
        },
      },
    ];
  }
  const items: ContextItem[] = [];
  const search =
    document.querySelector<HTMLInputElement>('header input[aria-label^="Search"], main input[aria-label^="Search"]') ??
    document.querySelector<HTMLButtonElement>('header button[aria-label="Search"]');
  if (search)
    items.push({
      label: 'Search',
      icon: Search,
      onSelect: () => {
        if (search instanceof HTMLInputElement) search.focus();
        else search.click();
      },
    });
  if (window.scrollY > 0)
    items.push({ label: 'Back to top', icon: ArrowUp, onSelect: () => window.scrollTo({ top: 0 }) });
  if (s.view !== 'mylist') items.push({ label: 'My List', icon: ListVideo, onSelect: () => s.setView('mylist') });
  if (s.activeProfile?.maturity === 'all')
    items.push({ label: 'Downloads', icon: Download, onSelect: () => s.setDownloadsOpen(true) });
  if (isAdmin(s.activeProfile)) {
    const tab = s.view === 'music' ? 'music' : ['home', 'movies', 'tv'].includes(s.view) ? 'library' : undefined;
    items.push('divider', {
      label: tab === 'music' ? 'Music settings' : tab === 'library' ? 'Library settings' : 'Settings',
      icon: Settings,
      onSelect: () => s.setSettingsOpen(true, tab),
    });
  }
  return items;
}

/** Keep text editing and component-owned menus ahead of the surrounding card or page. */
export function initContextMenu(): () => void {
  let keyboardEvent: MouseEvent | null = null;
  const onMenu = (event: MouseEvent) => {
    if (event.defaultPrevented || event.shiftKey) return;
    event.preventDefault();
    const target = event.target instanceof Element ? event.target : null;
    const s = useLibraryStore.getState();
    const open = (items: ContextItem[], title?: string) => {
      if (!items.length) return closeContextMenu();
      if (s.hover) s.setHover(null);
      useMenu.setState({
        menu: { x: event.clientX, y: event.clientY, keyboard: event === keyboardEvent, items, title },
      });
    };
    const field = target?.closest('input, textarea, [contenteditable]:not([contenteditable="false"])') ?? null;
    if (isEditable(field)) return open(editItems(field));
    if (s.profileGate || s.pinRequest || s.onboardingOpen || s.playerPrompt || !s.activeProfile)
      return closeContextMenu();
    const selected = window.getSelection()?.toString() ?? '';
    if (selected.trim())
      return open([
        {
          label: 'Copy',
          icon: Copy,
          onSelect: async () => {
            try {
              await navigator.clipboard.writeText(selected);
            } catch {
              document.execCommand('copy');
            }
          },
        },
      ]);
    const request = requestedActions(event);
    if (request) return open(request.items, request.title);
    if (document.documentElement.classList.contains('player-mode')) return closeContextMenu();
    const card = target?.closest<HTMLElement>('[data-item-key], [data-context-title]');
    const key = card?.dataset.contextTitle ?? card?.dataset.itemKey;
    const item = key && s.items.find((i) => i.key === key);
    if (item) {
      const id = card?.dataset.contextEpisode;
      const episode = id ? s.episodesBySeries.get(item.id)?.find((e) => e.id === Number(id)) : undefined;
      if (id && !episode) return closeContextMenu();
      return open(
        titleItems(item, episode),
        episode ? item.title + ' · ' + epLabel(episode) + ' · ' + episode.title : item.title
      );
    }
    open(appItems(target));
  };
  const onKey = (event: KeyboardEvent) => {
    if (event.defaultPrevented || event.repeat || useMenu.getState().menu) return;
    if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
    const target = document.activeElement;
    if (!(target instanceof HTMLElement)) return;
    event.preventDefault();
    const rect = target.getBoundingClientRect();
    keyboardEvent = new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
      clientX: rect.left + Math.min(24, rect.width / 2),
      clientY: rect.top + Math.min(32, rect.height / 2),
    });
    target.dispatchEvent(keyboardEvent);
    keyboardEvent = null;
  };
  const unsubscribe = useLibraryStore.subscribe((s, prev) => {
    if (
      s.activeProfile !== prev.activeProfile ||
      s.profileGate !== prev.profileGate ||
      s.pinRequest !== prev.pinRequest
    ) {
      useMenu.setState({ menu: null, trailer: null });
    } else if (
      s.view !== prev.view ||
      s.detailKey !== prev.detailKey ||
      s.detailEpisodeId !== prev.detailEpisodeId ||
      s.actor !== prev.actor ||
      s.settingsOpen !== prev.settingsOpen ||
      s.overlay !== prev.overlay ||
      s.downloadsOpen !== prev.downloadsOpen ||
      s.playerPrompt !== prev.playerPrompt ||
      s.playerSession !== prev.playerSession
    ) {
      closeContextMenu();
    }
  });
  window.addEventListener('contextmenu', onMenu);
  window.addEventListener('keydown', onKey, true);
  return () => {
    unsubscribe();
    window.removeEventListener('contextmenu', onMenu);
    window.removeEventListener('keydown', onKey, true);
    useMenu.setState({ menu: null, trailer: null });
  };
}

export default function ContextMenu() {
  const trailer = useMenu((s) => s.trailer);
  return (
    <>
      <MenuPopup />
      {trailer && <TrailerPlayer item={trailer} onClose={() => useMenu.setState({ trailer: null })} />}
    </>
  );
}

function MenuPopup() {
  const menu = useMenu((s) => s.menu);
  const ref = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState(-1);

  useLayoutEffect(() => {
    const host = ref.current;
    if (!menu || !host) return;
    const fit = (point: number, length: number, space: number) =>
      Math.max(8, Math.min(space - length - 8, point + length + 8 > space ? point - length : point));
    host.style.left = fit(menu.x, host.offsetWidth, window.innerWidth) + 'px';
    host.style.top = fit(menu.y, host.offsetHeight, window.innerHeight) + 'px';
    host.scrollTop = 0;
    setActive(menu.keyboard ? menu.items.findIndex((item) => item !== 'divider' && !item.disabled) : -1);
    const previous = document.activeElement;
    if (menu.keyboard) host.focus({ preventScroll: true });
    return () => {
      if (
        menu.keyboard &&
        previous instanceof HTMLElement &&
        previous.isConnected &&
        (document.activeElement === document.body || host.contains(document.activeElement))
      ) {
        previous.focus({ preventScroll: true });
      }
    };
  }, [menu]);

  useLayoutEffect(() => {
    if (active >= 0) ref.current?.querySelector('[data-active]')?.scrollIntoView?.({ block: 'nearest' });
  }, [active]);

  useEffect(() => {
    if (!menu) return;
    const outside = (event: Event) => {
      if (!ref.current?.contains(event.target as Node)) closeContextMenu();
    };
    const enabled = menu.items.flatMap((it, i) => (it !== 'divider' && !it.disabled ? [i] : []));
    const key = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return closeContextMenu();
      e.stopImmediatePropagation();
      e.preventDefault();
      if (e.key === 'Escape' || e.key === 'Tab' || e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10'))
        closeContextMenu();
      else if (e.key === 'Enter' || e.key === ' ') {
        if (!e.repeat) ref.current?.querySelector<HTMLButtonElement>('[data-active]')?.click();
      } else if (e.key === 'Home' || e.key === 'End') {
        setActive(enabled[e.key === 'Home' ? 0 : enabled.length - 1] ?? -1);
      } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        setActive((a) => {
          const at = enabled.indexOf(a);
          const next = e.key === 'ArrowDown' ? at + 1 : at <= 0 ? enabled.length - 1 : at - 1;
          return enabled[next % enabled.length] ?? -1;
        });
      }
    };
    document.addEventListener('pointerdown', outside, true);
    window.addEventListener('keydown', key, true);
    window.addEventListener('blur', closeContextMenu);
    window.addEventListener('resize', closeContextMenu);
    window.addEventListener('wheel', outside, { passive: true });
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      window.removeEventListener('keydown', key, true);
      window.removeEventListener('blur', closeContextMenu);
      window.removeEventListener('resize', closeContextMenu);
      window.removeEventListener('wheel', outside);
    };
  }, [menu]);

  if (!menu) return null;
  return createPortal(
    <div
      ref={ref}
      role="menu"
      tabIndex={-1}
      data-context-menu=""
      aria-label={menu.title ?? 'Menu'}
      aria-activedescendant={active >= 0 ? 'context-item-' + active : undefined}
      onContextMenu={(e) => e.preventDefault()}
      onMouseDown={(e) => e.preventDefault()}
      className="nf-menu-enter fixed z-[400] w-64 max-w-[calc(100vw-16px)] max-h-[calc(100dvh-16px)] overflow-y-auto overscroll-contain rounded-xl border border-white/15 bg-nf-menu/95 p-1.5 text-sm text-white shadow-modal outline-none backdrop-blur-md"
    >
      {menu.title && (
        <div
          title={menu.title}
          className="my-2 line-clamp-2 break-words px-2.5 text-xs font-semibold text-nf-secondary"
        >
          {menu.title}
        </div>
      )}
      {menu.items.map((item, i) =>
        item === 'divider' ? (
          <div key={i} className="mx-2 my-1 border-t border-white/10" role="separator" />
        ) : (
          <button
            key={i}
            id={'context-item-' + i}
            type="button"
            role="menuitem"
            tabIndex={-1}
            disabled={item.disabled}
            data-active={active === i || undefined}
            onMouseMove={() => setActive(i)}
            onClick={() => {
              closeContextMenu();
              void Promise.resolve()
                .then(item.onSelect)
                .catch((e) => useLibraryStore.getState().toast(String(e instanceof Error ? e.message : e), 'error'));
            }}
            className={`flex w-full items-center gap-3 rounded-lg px-2.5 py-2 text-left transition-colors disabled:cursor-default disabled:opacity-40 ${
              active === i && !item.disabled ? 'bg-white/15' : ''
            } ${item.danger ? 'text-[#ff7777]' : ''}`}
          >
            <item.icon className="h-4 w-4 shrink-0" />
            <span>{item.label}</span>
          </button>
        )
      )}
    </div>,
    document.body
  );
}
