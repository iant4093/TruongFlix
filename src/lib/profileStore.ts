import { useLayoutEffect } from 'react';
import { create } from 'zustand';
import { mergeChoices, type ProfileChoices, type ProfilePatch, type SyncClient } from './profileSync';
import { queueKey } from './library';
import { replaceQueue, useVideoQueue } from './videoQueue';

type State = { owner?: number; choices: ProfileChoices; edit?: (patch: ProfilePatch) => void };
export const useProfileChoices = create<State>(() => ({ choices: {} }));
export const editChoices = (patch: ProfileChoices) => useProfileChoices.getState().edit?.(patch);
export const currentChoices = () => useProfileChoices.getState().choices;

// One connection per signed-in profile, above the browser/player switch. Queue
// mutations and player changes are optimistic and coalesced while a read is in
// flight. Applying a server response must never echo it back as a local edit.
export function connectProfile(owner: number, client: SyncClient) {
  let closed = false,
    receiving = false,
    running = false;
  let since = '',
    queueRevision = '';
  let pending: ProfilePatch = {};
  const dirty = () => Object.keys(pending).length > 0;
  async function exchange() {
    if (running || closed) return;
    running = true;
    const changes = dirty() ? pending : undefined;
    pending = {};
    let success = false;
    try {
      const reply = await client({ since, queueRevision, changes });
      success = true;
      if (closed || !reply?.revision) return;
      since = reply.revision;
      queueRevision = reply.queueRevision;
      const { queue: waiting, ...local } = pending;
      useProfileChoices.setState({ choices: mergeChoices(reply.choices, local) });
      if (!waiting && reply.queue) {
        const tracks = useVideoQueue.getState().tracks;
        if (
          tracks.length !== reply.queue.length ||
          reply.queue.some(
            (t, i) =>
              t.id !== tracks[i].id ||
              t.type !== tracks[i].type ||
              t.label !== tracks[i].label ||
              t.resume !== tracks[i].resume
          )
        ) {
          receiving = true;
          try {
            replaceQueue(owner, reply.queue);
          } finally {
            receiving = false;
          }
        }
      }
    } catch {
      // A sleeping server shouldn't discard a local edit, spin, or overwrite a
      // later edit when the connection comes back.
      if (changes) pending = mergeChoices(changes, pending);
    } finally {
      running = false;
      if (success && dirty()) void exchange();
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
    // Extras are specific to the session which opened them.
    edit({
      queue: tracks
        .filter((t) => !t.alternate)
        .slice(0, 10000)
        .map(queueKey),
    });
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
      useVideoQueue.setState({ owner: undefined, tracks: [] });
    }
  };
}

export function useProfileSync(owner: number | undefined, client: SyncClient) {
  useLayoutEffect(() => (owner != null ? connectProfile(owner, client) : undefined), [owner, client]);
}
