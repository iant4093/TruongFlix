import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { ContextItem } from '../../lib/contextActions';

export interface MenuState {
  x: number;
  y: number;
  items: ContextItem[];
  title?: string;
  keyboard: boolean;
  mode?: 'touch' | 'tv' | 'keyboard';
}

export default function MenuPopup({ menu, extra, closeContextMenu, onError, dismissThen }: {
  extra?: ContextItem[];
  dismissThen?: (after: () => void) => void;
  menu: MenuState | null; closeContextMenu: () => void; onError: (e: unknown) => void;
}) {
  const items = menu && extra?.length ? [...menu.items, 'divider' as const, ...extra] : menu?.items;
  const sheet = menu?.mode === 'touch' || menu?.mode === 'tv';
  const ref = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState(-1);

  useLayoutEffect(() => {
    const host = ref.current;
    if (!menu || !host) return;
    const fit = (point: number, length: number, space: number) =>
      Math.max(8, Math.min(space - length - 8, point + length + 8 > space ? point - length : point));
    host.style.left = sheet ? '' : fit(menu.x, host.offsetWidth, window.innerWidth) + 'px';
    host.style.top = sheet ? '' : fit(menu.y, host.offsetHeight, window.innerHeight) + 'px';
  }, [menu, extra]);

  useLayoutEffect(() => {
    const host = ref.current;
    if (!menu || !host) return;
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
    if (!menu || !items) return;
    const outside = (event: Event) => {
      if (sheet) return;
      if (!ref.current?.contains(event.target as Node)) closeContextMenu();
    };
    const enabled = items.flatMap((it, i) => (it !== 'divider' && !it.disabled ? [i] : []));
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
    if (!sheet) window.addEventListener('resize', closeContextMenu);
    window.addEventListener('wheel', outside, { passive: true });
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      window.removeEventListener('keydown', key, true);
      window.removeEventListener('blur', closeContextMenu);
      window.removeEventListener('resize', closeContextMenu);
      window.removeEventListener('wheel', outside);
    };
  }, [menu, extra]);

  if (!menu || !items) return null;
  const content = (
    <div
      ref={ref}
      role="menu"
      tabIndex={-1}
      data-context-menu={menu.mode ?? 'mouse'}
      aria-label={menu.title ?? 'Menu'}
      aria-activedescendant={active >= 0 ? 'context-item-' + active : undefined}
      onClick={event => event.stopPropagation()}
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
      {items.map((item, i) =>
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
              const invoke = () => { void Promise.resolve().then(item.onSelect).catch(onError); };
              if (dismissThen) dismissThen(invoke);
              else { closeContextMenu(); invoke(); }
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
    </div>
  );
  return createPortal(
    sheet ? <div className="tf-actions-backdrop" data-menu-mode={menu.mode} onClick={closeContextMenu}>
      {content}
    </div> : content,
    document.fullscreenElement ?? document.querySelector('dialog[open]') ?? document.body
  );
}
