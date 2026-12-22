import { useLayoutEffect } from 'react';
import { create } from 'zustand';
import { mergeChoices, type ProfileChoices, type ProfilePatch, type SyncClient } from './profileSync';
import { queueKey, type QueueItem } from './library';
import { rebaseQueue, replaceQueue, useVideoQueue } from './videoQueue';

type State = { owner?: number; choices: ProfileChoices; edit?: (patch: ProfilePatch) => void };
export const useProfileChoices = create<State>(() => ({ choices: {} }));
export const editChoices = (patch: ProfileChoices) => useProfileChoices.getState().edit?.(patch);
export const currentChoices = () => useProfileChoices.getState().choices;

// Extras are specific to the session which opened them.
const queueKeys = (tracks: QueueItem[]) => tracks.filter((t) => !t.alternate).slice(0, 10000).map(queueKey);

// One connection per signed-in profile, above the browser/player switch. Queue
// mutations and player changes are optimistic and coalesced while a read is in
// flight. Applying a server response must never echo it back as a local edit.
export function connectProfile(owner: number, client: SyncClient) {
  let closed = false,
    receiving = false,
    running = false;
  let since = '',
    queueRevision = '';
  let confirmed: QueueItem[] = [];
  let pending: ProfilePatch = {};
  const dirty = () => Object.keys(pending).length > 0;
  async function exchange(retry = true) {
    if (running || closed) return;
    running = true;
    // Hydrate first if the first read failed, or another device won a write.
    const readFirst = pending.queue && !queueRevision;
    const changes = !readFirst && dirty() ? pending : undefined;
    if (changes) pending = {};
    // Edits during a write are relative to that write, not the older snapshot.
    const base = changes?.queue ? useVideoQueue.getState().tracks : confirmed;
    let followUp = false;
    try {
      const reply = await client({
        since,
        queueRevision,
        expectedQueueRevision: changes?.queue ? queueRevision : undefined,
        changes,
      });
      followUp = !readFirst || !!reply?.queue;
      if (closed || !reply?.revision) return;
      since = reply.revision;
      queueRevision = reply.queueRevision;
      const { queue: waiting, ...local } = pending;
      useProfileChoices.setState({ choices: mergeChoices(reply.choices, local) });
      if (reply.queue) {
        const { tracks, front } = useVideoQueue.getState();
        confirmed = reply.queue;
        const merged = waiting ? rebaseQueue(base, tracks, confirmed, front) : confirmed;
        const next = merged ?? confirmed;
        if (next === confirmed) delete pending.queue;
        else pending.queue = queueKeys(next);
        if (
          !merged ||
          tracks.length !== next.length ||
          next.some(
            (t, i) =>
              t.id !== tracks[i].id ||
              t.type !== tracks[i].type ||
              t.label !== tracks[i].label ||
              t.resume !== tracks[i].resume
          )
        ) {
          receiving = true;
          try {
            replaceQueue(owner, next, merged ? undefined : { conflict: true });
          } finally {
            receiving = false;
          }
        }
      }
    } catch (error) {
      // A sleeping server shouldn't discard a local edit, spin, or overwrite a
      // later edit when the connection comes back.
      if (changes) pending = mergeChoices(changes, pending);
      if (changes?.queue && error instanceof Error && 'status' in error && error.status === 409) {
        since = queueRevision = '';
        // Bound retries under sustained contention. The next poll can resume.
        followUp = retry;
        retry = false;
      }
    } finally {
      running = false;
      if (followUp && dirty()) void exchange(retry);
    }
  }
  const edit = (patch: ProfilePatch) => {
    if (closed) return;
    pending = mergeChoices(pending, patch);
    const { queue, ...rest } = patch;
    if (Object.keys(rest).length) useProfileChoices.setState({ choices: mergeChoices(currentChoices(), rest) });
    void exchange();
  };
  useProfileChoices.setState({ owner, choices: {}, edit });
  if (useVideoQueue.getState().owner !== owner) replaceQueue(owner, []);
  const unsubscribe = useVideoQueue.subscribe(({ owner: id, tracks }) => {
    if (id !== owner || receiving) return;
    edit({ queue: queueKeys(tracks) });
  });
  const refresh = () => {
    if (!document.hidden) void exchange();
  };
  window.addEventListener('focus', refresh);
  window.addEventListener('online', refresh);
  document.addEventListener('visibilitychange', refresh);
  const timer = window.setInterval(refresh, 10000);
  void exchange();
  return () => {
    closed = true;
    unsubscribe();
    window.clearInterval(timer);
    document.removeEventListener('visibilitychange', refresh);
    window.removeEventListener('online', refresh);
    window.removeEventListener('focus', refresh);
    if (useProfileChoices.getState().edit === edit) {
      useProfileChoices.setState({ owner: undefined, choices: {}, edit: undefined });
      useVideoQueue.setState({ tracks: [] }, true);
    }
  };
}

export function useProfileSync(owner: number | undefined, client: SyncClient) {
  useLayoutEffect(() => (owner != null ? connectProfile(owner, client) : undefined), [owner, client]);
}
