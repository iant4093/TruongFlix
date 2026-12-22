import { queueKey, shuffled, type QueueItem, type QueueRequest } from '../library.ts';
import type { SyncReply } from '../profileSync';
import { action, folder, line, link, refresh, text, type Page, type Reply, type Row, type TvApi } from './menu.ts';

const same = (a: QueueItem, b: Page) => a.type === b.type && a.id === b.id;
const unique = (queue: QueueItem[]) => {
  const seen = new Set<string>();
  return queue.filter((t) => {
    const k = t.type + '-' + t.id;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
};
export function enqueue(key: string) {
  return folder('Add to queue', [
    action('Play next', 'queue.add', { keys: [key], front: true }),
    action('Add to end', 'queue.add', { keys: [key] }),
  ]);
}

export async function queueMenu(api: TvApi, input: Page): Promise<Reply> {
  const { view } = input;
  const observing = view === 'queue.observe';
  let current = await api.get<SyncReply | null>(
    '/sync',
    observing ? { since: text(input.since), queueRevision: text(input.queueRevision) } : {}
  );
  if (!current) return { unchanged: true };
  const queue = current.queue ?? [];
  const version = current.queueRevision;
  const save = (items: QueueItem[]) =>
    api.post<SyncReply>('/sync', { changes: { queue: unique(items).map(queueKey) }, expectedQueueRevision: version });
  if (observing) {
    if (input.start === true && queue.some((t) => same(t, input)))
      current = await save(queue.filter((t) => !same(t, input)));
    return {
      revision: current.revision,
      queueRevision: current.queueRevision,
      queue: current.queue?.slice(0, 80),
      count: current.queue?.length,
    };
  }
  if (input.version != null && version !== input.version)
    return api.fail('Queue changed on another device. Refresh and try again.', 409);
  if (view === 'queue.add' || view === 'queue.play') {
    const keys = Array.isArray(input.keys) ? input.keys.slice(0, 10000) : [];
    const query: QueueRequest = { keys };
    if (input.episodes === 'all' || input.episodes === 'watched' || input.episodes === 'unwatched')
      query.episodes = input.episodes;
    if (typeof input.season === 'number') query.season = input.season;
    const found = await api.post<QueueItem[]>('/shelves/queue', { query });
    if (!found.length) return api.fail('No playable titles in this selection', 404);
    const tracks = input.shuffle ? shuffled(found) : found;
    if (view === 'queue.play') {
      const [play, ...rest] = tracks;
      await save(rest);
      return { play: { ...play, queue: rest.slice(0, 1) } };
    }
    const ids = new Set(tracks.map((t) => t.type + '-' + t.id));
    const rest = queue.filter((t) => !ids.has(t.type + '-' + t.id));
    await save(input.front ? [...tracks, ...rest] : [...rest, ...tracks]);
    return refresh(input.front ? 'Playing next' : 'Added to queue');
  }
  if (view === 'queue.edit') {
    const items = queue.slice();
    const index = Number(input.index);
    if (input.move === 'clear') await save([]);
    else if (input.move === 'shuffle') await save(shuffled(items));
    else {
      if (!items[index] || !Number.isInteger(index) || !same(items[index], input))
        return api.fail('Choose this title again', 409);
      const [item] = items.splice(index, 1);
      if (input.move === 'play') {
        await save(items);
        return { play: { ...item, queue: items.slice(0, 1) } };
      }
      if (input.move === 'first') items.unshift(item);
      else if (input.move === 'up') items.splice(Math.max(0, index - 1), 0, item);
      else if (input.move === 'down') items.splice(index + 1, 0, item);
      else if (input.move !== 'remove') return api.fail('Unknown queue action');
      await save(items);
    }
    return refresh('Queue updated');
  }
  if (view !== 'queue.home') return api.fail('Unknown queue view');
  const offset = Math.min(Math.max(0, Number(input.offset) | 0), Math.max(0, Math.floor((queue.length - 1) / 80) * 80));
  const rows: Row[] = [];
  if (!queue.length)
    rows.push({ label: 'Queue is empty', info: 'Open a title or episode and choose Library options to add it here.' });
  if (queue.length) rows.push(action('Play queue', 'queue.edit', { version, ...pick(queue[0], 0), move: 'play' }));
  if (queue.length > 1) rows.push(action('Shuffle queue', 'queue.edit', { move: 'shuffle', version }));
  if (offset > 0) rows.push(link('Previous page', 'queue.home', { offset: offset - 80 }));
  for (const [i, item] of queue.slice(offset, offset + 80).entries()) {
    const index = i + offset;
    const move = (label: string, move: string) => action(label, 'queue.edit', { version, ...pick(item, index), move });
    const options = [move('Play now', 'play')];
    if (index > 0) options.push(move('Play next', 'first'), move('Move up', 'up'));
    if (index < queue.length - 1) options.push(move('Move down', 'down'));
    options.push(move('Remove from queue', 'remove'));
    rows.push(folder(line(index + 1, item.label), options));
  }
  if (offset + 80 < queue.length) rows.push(link('Next page', 'queue.home', { offset: offset + 80 }));
  if (queue.length)
    rows.push({
      ...action('Clear queue', 'queue.edit', { move: 'clear', version }),
      confirm: 'Clear the queue on all devices for this profile?',
    });
  return { title: line('Queue', String(queue.length)), rows, hint: '✱   Refresh from your other devices' };
}
const pick = (t: QueueItem, index: number) => ({ index, type: t.type, id: t.id });
