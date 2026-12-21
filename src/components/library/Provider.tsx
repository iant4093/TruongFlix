import { appendQueue, replaceQueue, useVideoQueue } from '../../lib/videoQueue';
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { empty, type LibraryClient, type Preferences, type Mutation, type QueueItem } from '../../lib/library';
import { errorMessage } from '../../lib/errors';
import { useBackToClose } from '../../remote/backStack';
import Dialog from '../common/Dialog';
import { createPortal } from 'react-dom';

type Access = {
  route?: { detail?: string; show: (id?: string) => void };
  generation?: string;
  profile: number;
  admin: boolean;
  unrestricted: boolean;
  web?: boolean;
  client: LibraryClient;
  play: (queue: QueueItem[]) => void;
  onArt?: () => void;
};
type Library = Access & { prefs: Preferences; save: (change: Mutation) => Promise<Preferences>; ready: boolean };
export const LibraryContext = createContext<Library | null>(null);
export const useLibrary = () => useContext(LibraryContext);

export function LibraryProvider({ children, ...access }: Access & { children: ReactNode }) {
  const [notice, notify] = useState('');
  useEffect(() => {
    let live = true;
    const owner = access.profile;
    if (useVideoQueue.getState().owner !== owner) replaceQueue(owner, []);
    const add = async (event: Event) => {
      const { key, front } = (event as CustomEvent).detail;
      try {
        const tracks = await access.client.queue({ keys: [key] });
        if (!live) return;
        if (!tracks.length) throw Error('This file is unavailable.');
        appendQueue(owner, tracks, front);
        notify((front ? 'Playing next · ' : 'Added to queue · ') + tracks[0].label);
      } catch (e) {
        if (live) notify(errorMessage(e));
      }
    };
    window.addEventListener('tf-queue', add);
    return () => {
      live = false;
      window.removeEventListener('tf-queue', add);
    };
  }, [access.profile, access.client]);
  useEffect(() => {
    const t = setTimeout(() => notify(''), 3000);
    return () => clearTimeout(t);
  }, [notice]);
  const [prefs, set] = useState(empty);
  const [issue, failed] = useState('');
  const revision = useRef('');
  const pending = useRef(0);
  const artVersion = useRef<string>();
  const art = useRef(access.onArt);
  art.current = access.onArt;
  const accept = useCallback((value: Preferences | null) => {
    if (!value?.revision || value.revision === revision.current) return;
    if (revision.current && value.artVersion !== artVersion.current) art.current?.();
    artVersion.current = value.artVersion;
    revision.current = value.revision;
    set(value);
    failed('');
  }, []);
  useEffect(() => {
    let live = true,
      reading = false;
    const poll = async () => {
      if (document.hidden || reading || pending.current) return;
      const before = revision.current;
      reading = true;
      try {
        const value = await access.client.read(before);
        if (live && !pending.current && revision.current === before) accept(value);
      } catch (e) {
        if (live && !before) failed(errorMessage(e));
      } finally {
        reading = false;
      }
    };
    void poll();
    const timer = setInterval(poll, access.web ? 12000 : 3000);
    window.addEventListener('focus', poll);
    document.addEventListener('visibilitychange', poll);
    return () => {
      live = false;
      clearInterval(timer);
      window.removeEventListener('focus', poll);
      document.removeEventListener('visibilitychange', poll);
    };
  }, [access.client, access.web, accept]);
  const save = async (change: Mutation) => {
    if (pending.current) throw Error('Finishing the previous change. Try again in a moment.');
    pending.current++;
    try {
      const next = await access.client.save(change);
      accept(next);
      return next;
    } finally {
      pending.current--;
    }
  };
  return (
    <LibraryContext.Provider value={{ ...access, prefs, save, ready: !!prefs.revision }}>
      {children}
      {notice &&
        createPortal(
          <div
            role="status"
            className="pointer-events-none fixed bottom-8 left-1/2 z-[200] -translate-x-1/2 rounded-lg bg-nf-menu px-5 py-3 text-white shadow-modal"
          >
            {notice}
          </div>,
          document.body
        )}
      {issue && (
        <button
          type="button"
          className="fixed bottom-6 left-1/2 z-[150] -translate-x-1/2 rounded-xl bg-nf-menu p-3 shadow-modal"
          onClick={() => failed('')}
        >
          Library preferences unavailable · {issue} ×
        </button>
      )}
    </LibraryContext.Provider>
  );
}

/** Escape, controller Back and browser Back all dismiss exactly one layer. */
export function usePanelBack(close: () => void, shown = true) {
  const library = useLibrary();
  return useBackToClose(!!library?.web && shown, close);
}
export function Panel({
  title,
  close,
  children,
  footer,
  large = false,
  priority = 125,
  managed = false,
}: {
  managed?: boolean;
  title: string;
  close: () => void;
  children: ReactNode;
  footer?: ReactNode;
  large?: boolean;
  priority?: number;
}) {
  usePanelBack(close, !managed);
  return createPortal(
    <Dialog
      backdropProps={{ 'data-library-panel': true }}
      title={title}
      priority={priority}
      size={large ? 'lg' : 'md'}
      onClose={close}
      footer={footer}
    >
      {children}
    </Dialog>,
    document.body
  );
}
export function useTask() {
  const [error, set] = useState('');
  const [busy, wait] = useState(false);
  const lock = useRef(false);
  const run = async (task: () => Promise<unknown>) => {
    if (lock.current) return;
    lock.current = true;
    wait(true);
    set('');
    try {
      await task();
    } catch (e) {
      set(errorMessage(e));
    } finally {
      lock.current = false;
      wait(false);
    }
  };
  return {
    busy,
    run,
    issue: error && (
      <p role="alert" className="my-3 text-sm text-red-300">
        {error}
      </p>
    ),
  };
}
