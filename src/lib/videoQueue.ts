import { create } from 'zustand';
import { identity, type Entry, type QueueItem } from './library';

type Queue = { owner?: number; tracks: QueueItem[] };
export const useVideoQueue = create<Queue>(() => ({ tracks: [] }));
export function replaceQueue(owner: number, tracks: QueueItem[]) {
  useVideoQueue.setState({ owner, tracks });
}
export function appendQueue(owner: number, additions: QueueItem[], front = false) {
  const state = useVideoQueue.getState();
  const incoming = new Set(additions.map(id));
  const rest = state.owner === owner ? state.tracks.filter((t) => !incoming.has(id(t))) : [];
  replaceQueue(owner, front ? [...additions, ...rest] : [...rest, ...additions]);
}
export const id = (track: QueueItem) => track.type + '-' + track.id;
export function requestQueue(item: Pick<Entry, 'key' | 'kind' | 'tmdbId'> | string, front = false) {
  window.dispatchEvent(
    new CustomEvent('tf-queue', { detail: { key: typeof item === 'string' ? item : identity(item), front } })
  );
}
