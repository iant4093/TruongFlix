import { useEffect, useRef, useState, type ComponentProps } from 'react';
import { chooseLanguage } from '../lib/profileSync';
import { currentChoices, editChoices } from '../lib/profileStore';
import { replaceQueue, useVideoQueue } from '../lib/videoQueue';
import { errorMessage } from '../lib/errors';
import { api, ApiStatusError } from './api';
import { useScreenPlayer, type ScreenPlayer } from './playerControl';
import type { PlayerState } from '../lib/players';
import RemotePlayer from './RemotePlayer';
import type { RemoteStream } from './types';
import { desktopQueue, type QueueEdit } from './desktopQueue';
import { browserVideoFormats } from './videoFormats';

type Options = ComponentProps<typeof RemotePlayer> & {
  dock: (target: Options['target'], paused: boolean) => void;
  compatibility: (target: Options['target'], mode: 'web' | 'party' | 'failed') => void;
};
type Position = {
  time: number;
  duration: number;
  paused: boolean;
  eof: boolean;
  speed: number;
  buffering: boolean;
  seeking?: boolean;
};
type Reply = {
  request: string;
  event: string;
  value?: Position &
    QueueEdit & {
      kind?: string;
      lang?: string;
      sidecar?: number;
      segments?: RemoteStream['segments'];
      id?: string;
      path?: string;
      body?: Record<string, unknown>;
    };
};

export function playRequest(s: RemoteStream, request: string, next?: string) {
  // Keep the selected track inside the shell's bounded grant, even on an
  // older server that returns a URL for every subtitle in the directory.
  const sidecars: string[] = [];
  for (const track of s.subTracks) {
    const name = track.url?.split('/').at(-1);
    if (!name || !/^sub-\d{1,10}\.(srt|ass|ssa|vtt)$/.test(name) || !name.startsWith('sub-' + track.id + '.')) continue;
    if (track.id === s.sid) sidecars.unshift(name);
    else if (sidecars.length < 16) sidecars.push(name);
  }
  return {
    request,
    token: s.token,
    title: s.title.slice(0, 160),
    subtitle: s.subtitle?.slice(0, 160),
    next: next?.slice(0, 160),
    start: Math.max(0, s.start),
    speed: s.speed ?? 1,
    aid: s.aid,
    sid: s.sid,
    sidecars: sidecars.slice(0, 16),
    subStyle: s.subStyle && { size: s.subStyle.size, background: s.subStyle.background },
    skip: !!s.skipIntro,
    segments: s.segments.slice(0, 16).map(({ kind, start, end }) => ({ kind, start, end })),
  };
}

function launch(command: 'watch' | 'stop' | 'markers' | 'control' | 'players' | 'queue', data: string) {
  location.assign('/_truongflix/' + command + '?data=' + encodeURIComponent(data));
}

/** The shell can receive a stream grant, never the sign-in token or profile key. */
export default function DesktopViewer(props: Options) {
  const { who, target } = props;
  const latest = useRef(props);
  latest.current = props;
  const [error, fail] = useState('');
  const active = useRef<ScreenPlayer>();
  useScreenPlayer(
    !who.profile.players
      ? undefined
      : {
          native: true,
          busy: !!target.extra || !!target.alternate,
          ready: () => active.current?.ready?.() ?? false,
          state: () => active.current?.state(),
          control: (cmd) => active.current?.control(cmd),
          replace: (target) => active.current?.replace?.(target),
        },
  );
  useEffect(() => {
    const request = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join(
      '',
    );
    const auth = { profile: who.id, key: who.key };
    const controller = new AbortController();
    let movie: RemoteStream | undefined;
    let queuePanel: ReturnType<typeof desktopQueue> | undefined;
    let timeout: number | undefined;
    let sent = false,
      opened = false,
      closing = false,
      reportAt = 0,
      lastAt = 0,
      lastTime = -1,
      watched = 0,
      acknowledged = 0;
    let position: Position | undefined;
    let write = Promise.resolve();
    const release = (token: string) =>
      api('/stop', { body: { token }, keepalive: true, timeout: 5000 }).catch(() => {});
    const report = (final = false) => {
      const p = position;
      const stream = movie;
      if (!stream || !p || !p.duration) return write;
      const total = Math.floor(watched);
      const time = p.eof ? p.duration : p.time;
      const unchanged = time === lastTime;
      const positionAt = Date.now();
      lastTime = time;
      reportAt = positionAt;
      write = write
        .then(async () => {
          const result = await api<{ blocked?: string; token?: string }>('/progress', {
            body: {
              ...auth,
              type: target.type,
              id: target.id,
              token: stream.token,
              duration: p.duration,
              time,
              mediaVersion: stream.mediaVersion,
              totalWatched: total,
              watched: Math.max(0, total - acknowledged),
              unchanged,
              positionAt,
            },
            keepalive: final,
            timeout: 6500,
          });
          acknowledged = total;
          if (result.token) stream.token = result.token;
          if (result.blocked) throw new Error(result.blocked);
        })
        .catch((e) => {
          if (!closing && (!(e instanceof ApiStatusError) || e.status < 500)) {
            fail(errorMessage(e));
            launch('stop', request);
          }
        });
      return write;
    };
    let replacement: typeof target | undefined;
    const direct = (action: string, position?: number) =>
      launch('control', JSON.stringify({ request, action, position }));
    const current = (): PlayerState | undefined =>
      movie && position && !position.eof && !closing
        ? {
            type: target.type,
            id: target.id,
            title: movie.title,
            time: position.time,
            duration: position.duration,
            paused: position.paused,
          }
        : undefined;
    active.current = {
      ready: () => !!position && !position.buffering && !position.seeking,
      state: current,
      control: (cmd) => {
        if (!position || closing) throw Error('Player unavailable');
        if (cmd.action === 'stop') launch('stop', request);
        else direct(cmd.action, cmd.position);
      },
      replace: (next) => {
        if (closing) return;
        if (current() && next.type === target.type && next.id === target.id) {
          if (next.resume >= 0) direct('seek', next.resume);
          direct('resume');
        } else if (sent && opened) {
          replacement = next;
          launch('stop', request);
        } else latest.current.onPlay(next);
      },
    };
    const finish = async (event: string) => {
      if (closing) return;
      closing = true;
      clearTimeout(timeout);
      if (sent && !opened) launch('stop', request);
      await report(true);
      if (movie) await release(movie.token);
      if (controller.signal.aborted) return;
      if (replacement) latest.current.onPlay(replacement);
      else if (event === 'next' && movie?.next) latest.current.onPlay(movie.next);
      else if (event === 'mini' || event === 'failed' || event === 'web' || event === 'party') {
        const copy = {
          ...target,
          queue: queuePanel?.current() ?? target.queue,
          resume: position?.time ?? movie?.start ?? target.resume,
        };
        if (event === 'mini') latest.current.dock(copy, !!position?.paused);
        else latest.current.compatibility(copy, event === 'failed' && !movie?.native ? 'web' : event);
      } else latest.current.onExit();
    };
    const receive = (e: Event) => {
      const { request: id, event, value } = (e as CustomEvent<Reply>).detail;
      if (id !== request || closing || !movie) return;
      if (event === 'open') {
        opened = true;
        clearTimeout(timeout);
        return;
      }
      if (event === 'state' && value) {
        const now = Date.now();
        if (position && !position.paused && !position.buffering) {
          const elapsed = (value.time - position.time) / Math.max(0.25, position.speed);
          if (elapsed > 0 && elapsed <= (now - lastAt) / 1000 + 1) watched += Math.min(elapsed, (now - lastAt) / 1000);
        }
        lastAt = now;
        const previous = position;
        position = value;
        if (!previous) queuePanel?.send();
        if (previous && previous.speed !== value.speed) editChoices({ speed: value.speed });
        if (now - reportAt >= 5000 || previous?.paused !== value.paused || value.eof) void report();
      } else if (event === 'queue' && value) {
        queuePanel?.edit(value);
      } else if (event === 'players' && who.profile.players && value?.id && value.path && value.body) {
        const { path, body, id } = value;
        const reply = (result: unknown) => {
          if (!closing) launch('players', JSON.stringify({ request, id, result }));
        };
        if (!['/players/list', '/players/send', '/players/result'].includes(path)) return reply(null);
        const playing = body.action === 'play' ? { type: target.type, mediaId: target.id } : undefined;
        void api(path, { body: { ...body, ...playing, ...auth }, timeout: 6500 }).then(reply, () => reply(null));
      } else if (event === 'markers' && value && who.profile.admin && value.segments) {
        const reply = (ok: boolean) => {
          if (!closing) launch('markers', JSON.stringify({ request, id: value.id, ok }));
        };
        void api('/admin/markers', {
          body: { ...auth, type: target.type, id: target.id, segments: value.segments },
        }).then(
          () => reply(true),
          () => reply(false),
        );
      } else if (event === 'tracks' && value && movie.trackScope) {
        const scope = movie.trackScope;
        const lang = value.sidecar ? movie.subTracks.find(t => t.id === value.sidecar)?.lang : undefined;
        editChoices(
          chooseLanguage(
            scope,
            currentChoices().languages?.[scope],
            value.kind === 'aid' ? 'audio' : 'sub',
            lang ?? value.lang,
          ),
        );
      } else if (['closed', 'next', 'failed', 'web', 'mini', 'party'].includes(event)) void finish(event);
    };
    window.addEventListener('tf-native-video', receive);
    const start = async () => {
      if (controller.signal.aborted) return;
      const result = await api<RemoteStream>('/play', {
        signal: controller.signal,
        timeout: 190000,
        body: {
          ...auth,
          operation: request,
          native: true,
          formats: browserVideoFormats(),
          type: target.type,
          id: target.id,
          start: target.resume >= 0 ? target.resume : undefined,
        },
      });
      if (controller.signal.aborted || closing) {
        await release(result.token);
        return;
      }
      movie = result;
      if (!result.native || result.mode !== 'direct') return finish('failed');
      const pending = useVideoQueue.getState();
      const queue =
        target.queue ??
        (pending.owner === who.id && pending.tracks.length
          ? pending.tracks.filter((t) => t.id !== target.id || t.type !== target.type)
          : undefined);
      if (queue || pending.owner !== who.id) replaceQueue(who.id, queue ?? []);
      queuePanel = desktopQueue(who.id, movie, queue, (page) => {
        if (!closing && opened && position) launch('queue', JSON.stringify({ request, ...page }));
      });
      sent = true;
      timeout = window.setTimeout(() => void finish('failed'), 10000);
      launch(
        'watch',
        JSON.stringify({
          ...playRequest(movie, request, movie.next?.label),
          players: !!who.profile.players,
          edit: !!who.profile.admin && who.profile.maturity === 'all',
        }),
      );
    };
    queueMicrotask(
      () =>
        void start().catch((e) => {
          if (!controller.signal.aborted) fail(errorMessage(e));
        }),
    );
    return () => {
      queuePanel?.close();
      active.current = undefined;
      window.removeEventListener('tf-native-video', receive);
      clearTimeout(timeout);
      controller.abort();
      if (!closing) {
        closing = true;
        if (sent) launch('stop', request);
        if (movie) void report(true).then(() => release(movie!.token));
        else void api('/play/cancel', { body: { ...auth, operation: request }, keepalive: true }).catch(() => {});
      }
    };
  }, [target, who.id, who.key]);
  return (
    <main className="grid min-h-[100dvh] place-items-center bg-black text-white">
      <div className="flex flex-col items-center gap-5 text-center">
        <p role="status">{error || 'Opening the desktop player…'}</p>
        {error && (
          <button className="nf-btn-play" onClick={() => props.compatibility(target, 'web')}>
            Use compatibility player
          </button>
        )}
        <button className="nf-btn-ghost" onClick={props.onExit}>
          Back
        </button>
      </div>
    </main>
  );
}
