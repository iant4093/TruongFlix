import { Copy, type LucideIcon } from 'lucide-react';
import type { MouseEvent } from 'react';

export type ContextAction = {
  label: string;
  icon: LucideIcon;
  onSelect: () => void | Promise<unknown>;
  disabled?: boolean;
  danger?: boolean;
};
export type ContextItem = ContextAction | 'divider';
type Option = ContextItem | false | null | undefined;
type Request = { title: string; items: ContextItem[] };

// A child (e.g. an episode inside a series) gets first choice as the event bubbles.
// Desktop and web listeners consume these requests without importing each other’s app state.
const requests = new WeakMap<Event, Request>();

export function contextActions(event: MouseEvent, title: string, options: Option[]) {
  if (event.shiftKey || event.defaultPrevented || requests.has(event.nativeEvent)) return;
  requests.set(event.nativeEvent, { title, items: options.filter((item): item is ContextItem => !!item) });
}

export function requestedActions(event: Event) {
  return requests.get(event);
}

export function copyText(text: string, label = 'Copy title'): ContextAction {
  return { label, icon: Copy, onSelect: () => {
    if (navigator.clipboard?.writeText) return navigator.clipboard.writeText(text);
    // LAN servers over HTTP do not get the async Clipboard API.
    const input = document.createElement('textarea');
    const focused = document.activeElement;
    input.value = text;
    input.readOnly = true;
    input.style.cssText = 'position:fixed;top:0;opacity:0';
    (focused?.closest('[role="dialog"]') ?? document.body).append(input);
    try {
      input.select();
      if (!document.execCommand?.('copy')) throw new Error('Copy unavailable in this browser.');
    } finally {
      input.remove();
      if (focused instanceof HTMLElement) focused.focus({ preventScroll: true });
    }
  } };
}
