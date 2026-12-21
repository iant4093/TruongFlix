import { localDateKey } from '../airdates';
import type { Shelf } from './rank';

const prefix = 'tf:home-shown:';
const days = 7;
const dailyLimit = 96;
const today = () => Math.floor(Date.parse(localDateKey()) / 86400000);

export function homeScope(profile: number, kind: 'movie' | 'tv', generation = '') {
  return prefix + profile + ':' + kind + ':' + generation;
}

export function clearHomeRotation(storage: Partial<Pick<Storage, 'length' | 'key' | 'removeItem'>>, profile?: number) {
  const match = profile == null ? prefix : prefix + profile + ':';
  try {
    for (let i = (storage.length ?? 0) - 1; i >= 0; i--) {
      const key = storage.key?.(i);
      if (key?.startsWith(match)) storage.removeItem?.(key);
    }
  } catch { /* Storage can be disabled. */ }
}

// Store just public IDs grouped by local day, separately on each device.
// Never add these to viewing history, backups, ratings or catalog requests.
function read(scope: string, day: number) {
  const recent = new Map<number, Set<number>>();
  try {
    const raw = localStorage.getItem(scope);
    if (!raw) return recent;
    const entries: unknown = JSON.parse(raw);
    if (!Array.isArray(entries)) return recent;
    for (const entry of entries.slice(-days)) {
      if (!Array.isArray(entry)) continue;
      const [date, ids] = entry;
      if (!Number.isInteger(date) || date > day || date <= day - days || !Array.isArray(ids)) continue;
      recent.set(date, new Set(ids.slice(0, dailyLimit).filter(id => Number.isSafeInteger(id) && id > 0)));
    }
    if (!recent.size) localStorage.removeItem(scope);
  } catch { /* A missing or damaged cache must never block Home. */ }
  return recent;
}

export function rememberShown(scope: string, ids: number[]) {
  const day = today();
  const recent = read(scope, day);
  const shown = recent.get(day) ?? new Set<number>();
  const before = shown.size;
  for (const id of ids) {
    if (shown.size >= dailyLimit) break;
    if (Number.isSafeInteger(id) && id > 0) shown.add(id);
  }
  if (before === shown.size) return;
  recent.set(day, shown);
  try {
    localStorage.setItem(scope, JSON.stringify([...recent].map(([date, items]) => [date, [...items]])));
  } catch { /* Best effort in private browsing or with a full disk. */ }
}

// Today's impressions only affect later days. Reopening Home, rotating the
// hero, or publishing an updated cache cannot penalize a card mid-session.
export function rotateSuggestions(scope: string, rows: Shelf[]): Shelf[] {
  const day = today();
  const delay = new Map<number, number>();
  for (const [date, ids] of read(scope, day)) {
    if (date === day) continue;
    const age = day - date;
    for (const id of ids) delay.set(id, Math.min(12.5, (delay.get(id) ?? 0) + 8.5 * (days - age) / (days - 1)));
  }
  if (!delay.size) return rows;
  return rows.map(row => {
    if (['returning', 'upcoming', 'new', 'top', 'popular'].includes(row.key)) return row;
    // Move suggestions by a few places within their own shelf. All remain
    // available, even when a very small offline catalog is all we have.
    const items = row.items.map((item, index) => ({ item, order: index + (delay.get(item.id) ?? 0) }))
      .sort((a, b) => a.order - b.order).map(entry => entry.item);
    return { ...row, items };
  });
}
