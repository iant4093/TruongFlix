import { listen } from '@tauri-apps/api/event';
import { useLibraryStore } from '../store/useLibraryStore';
import { invoke } from '@tauri-apps/api/core';
import type { BuiltinPlayerState, PlaybackSession, PlayerTrack, PlayTarget } from '../types/media';
import type { QueuePage } from '../remote/desktopQueue';
import type { RemoteSegment, RemoteSubStyle } from '../remote/types';

/** Only validated, per-play data from the native bridge. No server credentials or local row IDs. */
export interface ServerVideo {
  request: string;
  path: string;
  title: string;
  subtitle?: string;
  start: number;
  next?: string;
  skip: boolean;
  edit?: boolean;
  players?: boolean;
  tools?: boolean;
  changing?: boolean;
  hls?: boolean;
  paused?: boolean;
  delay?: number;
  renderedDelay?: number;
  mediaId?: number;
  mediaType?: 'movie' | 'episode';
  partyFrom?: string;
  playback?: import('../remote/desktopPlayback').PlaybackDetails;
  aid?: number;
  sid: number;
  speed: number;
  subStyle?: RemoteSubStyle;
  segments: RemoteSegment[];
  queue?: QueuePage;
  sidecars: string[];
}

/** mpv numbers external subtitles in load order. Only an exact match with
 * a file granted for this video identifies its track on the server. */
export function serverSidecarId(movie: ServerVideo, track?: PlayerTrack) {
  const external = track?.['external-filename'];
  if (!external || track.type !== 'sub') return;
  const name = movie.sidecars?.find(file => new URL(file, movie.path).href === external);
  return name ? Number(name.slice(4).split('.')[0]) : undefined;
}

export function serverSubtitleDelay(movie: ServerVideo, state?: BuiltinPlayerState | null, choice?: number) {
  const delay = choice ?? (movie.hls ? movie.renderedDelay : state?.sub_delay);
  return delay != null && Number.isFinite(delay) ? Math.max(-10, Math.min(10, delay)) : 0;
}

export function serverVideo(session?: PlaybackSession | null) {
  return session && session.target.type !== 'live' ? session.target.serverVideo : undefined;
}

export function desktopTarget(movie: ServerVideo): PlayTarget {
  return {
    type: movie.mediaType ?? (movie.subtitle ? 'episode' : 'movie'),
    id: -2,
    label: movie.title,
    filePath: movie.path,
    startTime: movie.start,
    serverVideo: movie,
  };
}

export function nativeReply(
  movie: ServerVideo,
  event:
    | 'state'
    | 'tracks'
    | 'closed'
    | 'open'
    | 'next'
    | 'failed'
    | 'web'
    | 'mini'
    | 'party'
    | 'tool'
    | 'markers'
    | 'players'
    | 'queue',
  value?: unknown,
) {
  return invoke('server_video_event', { request: movie.request, event, value }).catch(() => {});
}

let last: { request: string; time: number; paused: boolean; at: number } | undefined;
export function nativePosition(movie: ServerVideo, state: BuiltinPlayerState | null, force = false) {
  if (!state?.loaded || !(state.duration > 0) || (!force && state.rendered === false)) return;
  const now = Date.now();
  if (
    !force &&
    !state.eof &&
    last?.request === movie.request &&
    last.paused === state.paused &&
    now - last.at < 1000 &&
    Math.abs(last.time - state.time) < 3
  )
    return;
  last = { request: movie.request, time: state.time, paused: state.paused, at: now };
  return nativeReply(movie, 'state', {
    time: state.time,
    duration: state.duration,
    paused: state.paused,
    speed: state.speed,
    eof: state.eof,
    buffering: state.buffering,
    seeking: state.seeking,
  });
}

/** Only this video's viewer can exchange player lists/tickets with its server. */
export function serverPlayers(movie: ServerVideo): import('../remote/PlayerPicker').ControlClient {
  return async <T>(path: string, body: Record<string, unknown>) => {
    const id = crypto.randomUUID();
    return new Promise<T>((resolve, reject) => {
      let stop: (() => void) | undefined;
      const fail = () => {
        stop?.();
        reject(Error('The server could not confirm this player. Try again.'));
      };
      const timer = window.setTimeout(fail, 9000);
      void listen<{ request: string; id: string; result: unknown }>('server-players', ({ payload }) => {
        if (payload.request !== movie.request || payload.id !== id) return;
        clearTimeout(timer);
        stop?.();
        const response = payload.result as Record<string, unknown> | undefined;
        if (!response || typeof response !== 'object') return fail();
        if (path === '/players/list') {
          if (
            !Array.isArray(response.players) ||
            response.players.some(
              (p) =>
                !p ||
                typeof p.id !== 'string' ||
                typeof p.name !== 'string' ||
                (p.state &&
                  (typeof p.state.title !== 'string' ||
                    !Number.isFinite(p.state.time) ||
                    !Number.isFinite(p.state.duration) ||
                    !Number.isSafeInteger(p.state.id))),
            )
          )
            return fail();
        } else if (path === '/players/send' && typeof response.command !== 'string') return fail();
        resolve(response as T);
      })
        .then((unlisten) => {
          stop = unlisten;
          void nativeReply(movie, 'players', { path, body, id });
        })
        .catch(() => {
          clearTimeout(timer);
          fail();
        });
    });
  };
}

export function updateServerQueue(page: QueuePage & { request: string }) {
  const store = useLibraryStore.getState();
  const session = store.playerSession;
  if (!session || session.target.type === 'live' || session.target.serverVideo?.request !== page.request) return;
  const current = session.target.serverVideo;
  if (current.queue && page.revision < current.queue.revision) return;
  const target = { ...session.target, serverVideo: { ...current, next: page.next, queue: page } };
  store.setPlayerSession({
    ...session,
    target,
    next: page.next ? { ...target, serverNext: true, label: page.next } : null,
    nextLabel: page.next || null,
  } as PlaybackSession);
}

export async function saveServerMarkers(movie: ServerVideo, segments: RemoteSegment[]) {
  if (!movie.edit) throw Error('Choose an owner profile to edit skip markers.');
  const id = crypto.randomUUID();
  await new Promise<void>((resolve, reject) => {
    let stop: (() => void) | undefined;
    const timer = window.setTimeout(() => {
      stop?.();
      reject(Error('The server did not confirm the edit.'));
    }, 14000);
    void listen<{ request: string; id: string; ok: boolean }>('server-markers', ({ payload }) => {
      if (payload.request !== movie.request || payload.id !== id) return;
      clearTimeout(timer);
      stop?.();
      if (!payload.ok) return reject(Error('Check the marker times and your owner profile.'));
      const store = useLibraryStore.getState();
      const session = store.playerSession;
      if (!session || session.target.type === 'live' || session.target.serverVideo?.request !== movie.request)
        return resolve();
      store.setPlayerSession({
        ...session,
        target: { ...session.target, serverVideo: { ...session.target.serverVideo, segments } },
      } as PlaybackSession);
      resolve();
    })
      .then((unlisten) => {
        stop = unlisten;
        void nativeReply(movie, 'markers', { segments, id });
      })
      .catch((e) => {
        clearTimeout(timer);
        reject(e);
      });
  });
}
