import { create } from 'zustand';
import { identity, type Entry, type QueueItem } from './library';

type Queue = { owner?: number; tracks: QueueItem[]; conflict?: boolean; front?: boolean };
export const useVideoQueue = create<Queue>(() => ({ tracks: [] }));
export function replaceQueue(owner: number, tracks: QueueItem[], options?: Pick<Queue, 'conflict' | 'front'>) {
  useVideoQueue.setState({ owner, tracks, ...options }, true);
}
export function appendQueue(owner: number, additions: QueueItem[], front = false) {
  const state = useVideoQueue.getState();
  const incoming = new Set(additions.map(id));
  const rest = state.owner === owner ? state.tracks.filter((t) => !incoming.has(id(t))) : [];
  replaceQueue(owner, front ? [...additions, ...rest] : [...rest, ...additions], { front });
}
export const id = (track: QueueItem) => track.type + '-' + track.id;

const sameOrder = (a: QueueItem[], b: QueueItem[]) =>
  a.length === b.length && a.every((t, i) => id(t) === id(b[i]));

// Replay removals and additions at either end without resurrecting played tracks
// or moving anything the other viewer reordered. An ambiguous move needs a retry.
export function rebaseQueue(base: QueueItem[], local: QueueItem[], remote: QueueItem[], front = false) {
  if (sameOrder(local, remote)) return remote;
  if (sameOrder(base, remote)) return local;
  const original = new Set(base.map(id));
  const wanted = new Set(local.map(id));
  const kept = base.filter((t) => wanted.has(id(t)));
  // On an empty queue the order alone can't distinguish Play next from Add to end.
  const start = kept.length ? local.findIndex((t) => original.has(id(t))) : front ? local.length : 0;
  if (!sameOrder(kept, local.slice(start, start + kept.length))) return null;

  const existing = new Set(remote.map(id));
  const added = (t: QueueItem) => !existing.has(id(t));
  const merged = [
    ...local.slice(0, start).filter(added),
    ...remote.filter((t) => !original.has(id(t)) || wanted.has(id(t))),
    ...local.slice(start + kept.length).filter(added),
  ];
  if (merged.length > 10000) return null;
  return sameOrder(merged, remote) ? remote : merged;
}

// Queue revisions track the order, not another device's watch progress.
// -1 asks the player to resolve the position when opening this exact file.
// A zero-position episode may be an explicit shuffle from the beginning.
export function queuedStart(track: QueueItem) {
  return track.type === 'episode' && track.resume === 0 ? 0 : -1;
}

export function nextFromQueue([first, ...queue]: QueueItem[]) {
  return first ? { ...first, resume: queuedStart(first), queue } : null;
}

export function requestQueue(item: Pick<Entry, 'key' | 'kind' | 'tmdbId'> | string, front = false) {
  window.dispatchEvent(
    new CustomEvent('tf-queue', { detail: { key: typeof item === 'string' ? item : identity(item), front } })
  );
}
