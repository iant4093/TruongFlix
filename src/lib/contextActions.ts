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
// Only the desktop listener consumes requests. Shared cards keep normal browser menus on the web.
const requests = new WeakMap<Event, Request>();

export function contextActions(event: MouseEvent, title: string, options: Option[]) {
  if (event.shiftKey || event.defaultPrevented || requests.has(event.nativeEvent)) return;
  requests.set(event.nativeEvent, { title, items: options.filter((item): item is ContextItem => !!item) });
}

export function requestedActions(event: Event) {
  return requests.get(event);
}

export function copyText(text: string, label = 'Copy title'): ContextAction {
  return { label, icon: Copy, onSelect: () => navigator.clipboard.writeText(text) };
}
