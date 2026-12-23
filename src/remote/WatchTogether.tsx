import { useCallback, useEffect, useImperativeHandle, useRef, useState, type Ref, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { api } from './api';
import { useBackToClose } from './backStack';
import { errorMessage } from '../lib/errors';
import type { RemotePlayable, RemoteProfile } from './types';
import { PARTY_MEMBERSHIP_ENDED, type TogetherRoomSummary, type TogetherState, type TogetherTitle } from './together';
import { TogetherClient, type TogetherTransport } from './togetherClient';
import { TogetherButton, TogetherPanel, TogetherToasts } from './TogetherPanel';

type Who = { id: number; key?: string; profile: RemoteProfile };

/** Event toasts that fade after a few seconds. */
export function useTogetherToasts() {
  const [toasts, setToasts] = useState<{ id: number; text: string }[]>([]);
  const next = useRef(0);
  const push = useCallback((text: string) => {
    const id = ++next.current;
    setToasts((t) => [...t.slice(-2), { id, text }]);
    window.setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 4000);
  }, []);
  return { toasts, push };
}

/**
 * "Watch together" for the browser player: a top-bar button with the party popover, a
 * participants chip, and the sync loop that makes this `<video>` follow the party.
 */
export default function WatchTogether({
  who,
  target,
  video,
  offset,
  seek,
  reportSeek,
  onGuest,
  onRoom,
  initiallyOpen = false,
  onSwitch,
}: {
  who: Who;
  target: RemotePlayable;
  video: RefObject<HTMLVideoElement>;
  /** Stream offset: absolute position = offset + video.currentTime. */
  offset: number;
  seek: (absolute: number) => void;
  reportSeek?: Ref<(absolute: number) => void>;
  initiallyOpen?: boolean;
  onRoom?: (active: boolean) => void;
  onGuest?: (guest:boolean) => void;
  onSwitch: (t: RemotePlayable) => void;
}) {
  const [open, setOpen] = useState(initiallyOpen);
  useBackToClose(open, () => setOpen(false));
  useEffect(() => {
    if (!open) return;
    // Joining replaces the focused room button. Back still belongs to this
    // panel while the remote is waiting for the next focusable control.
    const back = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
    };
    document.addEventListener('keydown', back, true);
    return () => document.removeEventListener('keydown', back, true);
  }, [open]);
  const [state, setState] = useState<TogetherState | null>(null);
  useEffect(() => { onRoom?.(!!state); },[!!state,onRoom]);
  useEffect(() => { onGuest?.(!!state?.members.some(m => m.you && !m.host)); },[state,onGuest]);
  const [rooms, setRooms] = useState<TogetherRoomSummary[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const { toasts, push } = useTogetherToasts();

  const live = useRef({ target, offset, seek, onSwitch, who });
  live.current = { target, offset, seek, onSwitch, who };
  const base = () => ({ profile: live.current.who.id, key: live.current.who.key });
  const resumeRoom = useRef<() => boolean>(() => false);

  const client = useRef<TogetherClient | null>(null);
  if (!client.current) {
    const transport: TogetherTransport = {
      poll: (code, r) => api<TogetherState>('/together/poll', { body: { code, ...r } }),
      act: (code, action, value, since, membership) =>
        api<TogetherState>('/together/report', {
          body: { ...base(), code, action, since, membership, position: value.position, rate: value.rate, on: value.on, type: value.title?.type, id: value.title?.id },
        }),
      leave: (code, membership) => api('/together/leave', { body: { code, membership }, keepalive: true }),
    };
    client.current = new TogetherClient(
      transport,
      {
        title: () => ({ type: live.current.target.type, id: live.current.target.id }),
        position: () => live.current.offset + (video.current?.currentTime ?? 0),
        playing: () => !!video.current && !video.current.paused && !video.current.ended,
        buffering: () => !video.current || video.current.seeking || video.current.readyState < 3,
        seeking: () => !!video.current?.seeking,
        rate: () => video.current?.playbackRate ?? 1,
        play: () => {
          const el = video.current;
          if (el) void Promise.resolve(el.play()).catch(() => {});
        },
        pause: () => video.current?.pause(),
        seek: (t) => live.current.seek(t),
        setRate: (r) => {
          if (video.current) video.current.playbackRate = r;
        },
        switchTitle: (t: TogetherTitle, position, label) => live.current.onSwitch({ type: t.type, id: t.id, label, resume: position }),
      },
      {
        onState: setState,
        onEvent: (e) => push(e.text),
        onEnded: (reason) => {
          if (reason === PARTY_MEMBERSHIP_ENDED && resumeRoom.current()) return;
          if (reason) push(reason);
        },
      },
    );
  }

  useImperativeHandle(reportSeek, () => (position: number) => client.current?.requestSeek(position), []);

  // The player's root element, for the popover and toasts.
  const [host, setHost] = useState<HTMLElement | null>(null);
  useEffect(() => setHost(video.current?.parentElement ?? document.body), [video]);

  // Report this player's own play / pause / seek / speed changes.
  useEffect(() => {
    const el = video.current;
    const c = client.current!;
    if (!el) return;
    const onPlay = () => c.localPlaying(true);
    // A phone pauses its video when it locks or the page goes to the background: that isn't this
    // viewer pausing the party for everyone.
    const onPause = () => !document.hidden && c.localPlaying(false);
    const onSeeked = () => c.localSeek();
    const onRate = () => c.localRate(el.playbackRate);
    const onLoad = () => c.settle();
    const onReady = () => c.ready();
    el.addEventListener('play', onPlay);
    el.addEventListener('pause', onPause);
    el.addEventListener('seeked', onSeeked);
    el.addEventListener('ratechange', onRate);
    el.addEventListener('loadstart', onLoad);
    el.addEventListener('emptied', onLoad);
    el.addEventListener('canplay', onReady);
    return () => {
      el.removeEventListener('play', onPlay);
      el.removeEventListener('pause', onPause);
      el.removeEventListener('seeked', onSeeked);
      el.removeEventListener('ratechange', onRate);
      el.removeEventListener('loadstart', onLoad);
      el.removeEventListener('emptied', onLoad);
      el.removeEventListener('canplay', onReady);
    };
  }, [video]);

  // Next episode (or another title) picked here: the party follows.
  useEffect(() => {
    client.current?.localTitle({ type: target.type, id: target.id });
  }, [target.type, target.id]);

  const joinIntent = useRef(0);
  const manualJoin = useRef(false);
  const run = async (fn: () => Promise<TogetherState>, quiet = false) => {
    const intent = ++joinIntent.current;
    if (!quiet) {
      manualJoin.current = true;
      setBusy(true);
      setError('');
    }
    try {
      const next = await fn();
      if (intent === joinIntent.current) client.current!.start(next);
      else if (next.membership != null) {
        void api('/together/leave', { body: { code: next.code, membership: next.membership }, keepalive: true }).catch(() => {});
      }
    } catch (e) {
      if (intent === joinIntent.current && !quiet) setError(errorMessage(e));
    } finally {
      if (intent === joinIntent.current) {
        manualJoin.current = false;
        setBusy(false);
      }
    }
  };

  // Leaving the player also invalidates requests that have not returned a membership yet.
  useEffect(() => () => {
    ++joinIntent.current;
    manualJoin.current = false;
    void client.current?.leave();
  }, [who.id, who.key]);

  // Back from the background: catch up with the room, or join it again if this phone was dropped
  // while it was away.
  const lastCode = useRef<string | null>(null);
  if (state?.code) lastCode.current = state.code;
  const rejoinable = useRef(false);
  resumeRoom.current = () => {
    const code = lastCode.current;
    if (document.hidden || manualJoin.current || !rejoinable.current || !code) return false;
    rejoinable.current = false;
    void run(() => api<TogetherState>('/together/join', { body: { ...base(), code, resume: true } }), true);
    return true;
  };
  useEffect(() => {
    const onVisible = () => {
      if (document.hidden) {
        rejoinable.current = !!client.current?.code;
        return;
      }
      const c = client.current!;
      if (c.code) {
        c.settle();
        void c.tick();
      } else {
        resumeRoom.current();
      }
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const refresh = useCallback(() => {
    setRooms(null);
    api<TogetherRoomSummary[]>(`/together/rooms?profile=${who.id}${who.key ? `&key=${encodeURIComponent(who.key)}` : ''}`)
      .then(setRooms)
      .catch((e) => {
        setRooms([]);
        setError(errorMessage(e));
      });
  }, [who.id, who.key]);

  const create = () =>
    run(() => {
      const el = video.current;
      return api<TogetherState>('/together/create', {
        body: {
          ...base(),
          type: target.type,
          id: target.id,
          position: offset + (el?.currentTime ?? 0),
          playing: !!el && !el.paused,
          rate: el?.playbackRate ?? 1,
        },
      });
    });
  const join = (code: string) => run(() => api<TogetherState>('/together/join', { body: { ...base(), code } }));

  return (
    <div className="relative" onClick={(e) => e.stopPropagation()}>
      <TogetherButton active={open} count={state?.members.length} onClick={() => setOpen((o) => !o)} />
      {open && host && createPortal(
        // In the player root (not the auto-hiding chrome) so it stays put while typing, and in full screen.
        <div className="absolute right-3 top-[calc(max(1rem,env(safe-area-inset-top))+3.5rem)] z-40" onClick={(e) => e.stopPropagation()}>
          <TogetherPanel
            state={state}
            rooms={rooms}
            busy={busy}
            error={error}
            onCreate={() => void create()}
            onJoin={(code) => void join(code)}
            onLeave={() => {
              ++joinIntent.current;
              setBusy(false);
              lastCode.current = null;
              void client.current!.leave();
            }}
            onWait={(on) => client.current!.setWaitForAll(on)}
            onRefresh={refresh}
            onClose={() => setOpen(false)}
          />
        </div>,
        host,
      )}
      {host && createPortal(<TogetherToasts toasts={toasts} />, host)}
    </div>
  );
}
