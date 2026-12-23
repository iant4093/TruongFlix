import type { QueueItem } from '../lib/library';
import { id, replaceQueue, useVideoQueue } from '../lib/videoQueue';
import type { RemoteStream } from './types';

// The desktop shell sees a bounded page of labels. The server's viewer retains
// the actual targets, the profile session and ownership of queue persistence.
export type QueuePage = {
  revision: number;
  offset: number;
  total: number;
  tracks: { key: string; label: string }[];
  conflict: boolean;
  next?: string;
  details: Record<string, string>;
};
export type QueueEdit = { revision: number; offset?: number; order?: string[]; clear?: boolean };

export const pageSize = 32;
export function desktopQueue(
  owner: number,
  stream: RemoteStream,
  queue: QueueItem[] | undefined,
  update: (page: QueuePage) => void,
) {
  let offset = 0;
  let revision = 0;
  const refreshNext = () => {
    if (queue) {
      const [next, ...tail] = queue;
      stream.next = next ? { ...next, queue: tail } : null;
    }
  };
  refreshNext();
  const send = (conflict = false) => {
    const tracks = queue ?? [];
    offset = Math.min(offset, Math.max(0, tracks.length - pageSize));
    update({
      revision,
      offset,
      conflict,
      total: tracks.length,
      next: stream.next?.label.slice(0, 160),
      details: { ...stream.details, Playback: stream.mode === 'hls' ? 'Converted · Desktop player' : 'Direct play · Desktop player' },
      tracks: tracks.slice(offset, offset + pageSize).map((t) => ({ key: id(t), label: t.label.slice(0, 160) })),
    });
  };
  const close = useVideoQueue.subscribe((state) => {
    if (state.owner !== owner) return;
    queue = state.tracks;
    revision++;
    refreshNext();
    send(!!state.conflict);
  });
  const edit = (change: QueueEdit) => {
    const current = useVideoQueue.getState();
    if (current.owner !== owner || revision !== change.revision) return send(true);
    if (change.offset != null) {
      offset = Math.max(0, change.offset);
      revision++;
      return send();
    }
    if (!queue) return send();
    if (change.clear) return replaceQueue(owner, []);
    const order = change.order;
    const page = queue.slice(offset, offset + pageSize);
    const byId = new Map(page.map((item) => [id(item), item]));
    // Accept only a reorder or a single removal from the displayed page.
    if (
      !order ||
      order.length < page.length - 1 ||
      new Set(order).size !== order.length ||
      order.some((key) => !byId.has(key))
    )
      return send(true);
    replaceQueue(owner, [
      ...queue.slice(0, offset),
      ...order.map((key) => byId.get(key)!),
      ...queue.slice(offset + pageSize),
    ]);
  };
  return { edit, send, close, current: () => queue };
}
