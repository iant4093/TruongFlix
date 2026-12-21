import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import Hls from 'hls.js';
import { ArrowLeft, Maximize, Pause, Play, Volume2, VolumeX } from 'lucide-react';
import Spinner from '../components/common/Spinner';
import { lockPageScroll } from '../lib/scrollLock';
import { errorMessage } from '../lib/errors';
import { pause, setVideoOwnsMediaSession, useMusicPlayer } from '../music/player';
import { api } from './api';
import type { RemoteLiveChannel } from './types';
import type { RemoteWho } from './RemoteBits';
import './remoteVideo.css';

export default function BrowserLivePlayer({ who, channel, title, close, onAuthError }: {
  who: RemoteWho; channel: RemoteLiveChannel; title?: string; close: () => void; onAuthError: (e: unknown) => void;
}) {
  const frame = useRef<HTMLDialogElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const [error, fail] = useState('');
  const [attempt, retry] = useState(0);
  const [paused, setPaused] = useState(true);
  const [loading, setLoading] = useState(true);
  const [muted, mute] = useState(false);
  const [visible, show] = useState(true);
  const timer = useRef<number>();
  const reveal = () => {
    show(true);
    clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      // Never leave OK pointing at an invisible exit or fullscreen button.
      if (video.current && !video.current.paused && document.documentElement.classList.contains('tv-focus')) {
        frame.current?.querySelector<HTMLElement>('[data-nav-autofocus]')?.focus({ preventScroll: true });
      }
      show(false);
    }, 3000);
  };
  useEffect(() => {
    if (!loading && !error && document.documentElement.classList.contains('tv-focus')) {
      frame.current?.querySelector<HTMLElement>('[data-nav-autofocus]')?.focus({ preventScroll: true });
    }
  }, [loading, error]);
  useLayoutEffect(() => {
    const dialog = frame.current!;
    const unlock = lockPageScroll();
    dialog.showModal();
    setVideoOwnsMediaSession(true);
    return () => { clearTimeout(timer.current); dialog.close(); unlock(); setVideoOwnsMediaSession(false); };
  }, []);
  useEffect(() => {
    const el = video.current!;
    const operation = Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('');
    const profile = { profile: who.id, key: who.key };
    const controller = new AbortController();
    let hls: Hls | undefined;
    let token = '';
    let started = false;
    let ended = false;
    let interval = 0;
    let watched = 0;
    let last = 0;
    const tally = () => {
      const now = performance.now();
      if (last) watched += (now - last) / 1000;
      last = el.paused || el.readyState < 3 ? 0 : now;
    };
    const report = (stop = false) => {
      if (!token) return;
      tally();
      const body = { ...profile, token, watched, stop };
      watched = 0;
      void api('/live/progress', { body, keepalive: stop, timeout: 9000 }).catch(e => {
        if (!ended) { onAuthError(e); finish(errorMessage(e)); }
      });
    };
    const finish = (message?: string) => {
      if (ended) return;
      ended = true;
      clearInterval(interval);
      clearTimeout(timeout);
      controller.abort();
      if (token) report(true);
      else if (started) void api('/play/cancel', { body: { operation }, keepalive: true }).catch(() => {});
      hls?.destroy();
      el.pause();
      el.removeAttribute('src');
      el.load();
      if (message) fail(message);
    };
    const stopped = () => finish('The channel stopped. Try reconnecting or choose another feed.');
    let timeout = window.setTimeout(stopped, 40000);
    const stalled = () => {
      if (ended) return;
      clearTimeout(timeout);
      timeout = window.setTimeout(stopped, 30000);
    };
    const ready = () => { clearTimeout(timeout); if (!ended) setLoading(false); };
    const start = async () => {
      fail('');
      setLoading(true);
      started = true;
      try {
        const source = await api<{ url: string; token: string }>('/live/watch', {
          body: { ...profile, operation, playlistId: channel.playlistId, id: channel.id }, signal: controller.signal,
        });
        if (ended) return;
        token = source.token;
        interval = window.setInterval(report, 15000);
        if (el.canPlayType('application/vnd.apple.mpegurl')) el.src = source.url;
        else if (Hls.isSupported()) {
          hls = new Hls({ liveSyncDurationCount: 3, backBufferLength: 12, maxBufferLength: 12 });
          hls.on(Hls.Events.ERROR, (_, data) => { if (data.fatal) stopped(); });
          hls.loadSource(source.url);
          hls.attachMedia(el);
        } else return finish('This browser cannot play live video. Choose On PC to watch there.');
        await el.play().catch(e => {
          if (ended || e.name === 'AbortError') return;
          if (e.name === 'NotAllowedError') ready();
          else stopped();
        });
      } catch (e) {
        if (!ended) { onAuthError(e); finish(errorMessage(e)); }
      }
    };
    const begin = window.setTimeout(() => { if (!ended) void start(); }, 0);
    const exit = () => finish('Playback stopped when you left the page.');
    window.addEventListener('pagehide', exit);
    el.addEventListener('error', stopped);
    el.addEventListener('ended', stopped);
    el.addEventListener('canplay', ready);
    el.addEventListener('playing', ready);
    el.addEventListener('waiting', stalled);
    const events = ['playing', 'waiting', 'pause'];
    events.forEach(event => el.addEventListener(event, tally));
    return () => {
      clearTimeout(begin);
      window.removeEventListener('pagehide', exit);
      el.removeEventListener('error', stopped);
      el.removeEventListener('ended', stopped);
      el.removeEventListener('canplay', ready);
      el.removeEventListener('playing', ready);
      el.removeEventListener('waiting', stalled);
      events.forEach(event => el.removeEventListener(event, tally));
      finish();
    };
  }, [who.id, who.key, channel, attempt, onAuthError]);

  const toggle = () => {
    const el = video.current!;
    if (el.paused) {
      const ranges = el.seekable;
      if (ranges.length && ranges.end(ranges.length - 1) - el.currentTime > 6)
        el.currentTime = Math.max(ranges.start(ranges.length - 1), ranges.end(ranges.length - 1) - 3);
      void el.play().catch(() => setPaused(true));
    } else el.pause();
    reveal();
  };
  const expand = () => {
    const el = video.current as HTMLVideoElement & { webkitEnterFullscreen?(): void };
    if (document.fullscreenElement) void document.exitFullscreen();
    else if (document.fullscreenEnabled) void frame.current?.querySelector('div')?.requestFullscreen().catch(() => el.webkitEnterFullscreen?.());
    else el.webkitEnterFullscreen?.();
  };
  const chrome = visible || paused || error || loading ? 'opacity-100' : 'opacity-0';
  return createPortal(<dialog ref={frame} data-tv-player="" aria-label={channel.name}
    onCancel={e => { e.preventDefault(); close(); }} onPointerMove={reveal} onFocusCapture={reveal} onKeyDown={reveal}
    className="fixed inset-0 m-0 h-[100dvh] max-h-none w-full max-w-none overflow-hidden bg-black p-0 text-white backdrop:bg-black">
    <div className="relative h-full w-full bg-black">
      <video ref={video} playsInline muted={muted} className="tf-inline-video h-full w-full object-contain"
        onPlaying={() => { if (useMusicPlayer.getState().playing) pause(); setPaused(false); setLoading(false); reveal(); }}
        onPause={() => setPaused(true)} onWaiting={() => setLoading(true)}
        onClick={() => { if (!visible) reveal(); else if (!error && !loading) toggle(); }} />
      {error ? <div className="absolute inset-0 grid place-content-center gap-4 p-8 text-center">
        <p role="alert">{error}</p><button className="nf-btn-red mx-auto" onClick={() => retry(n => n + 1)}>Reconnect</button>
      </div> : loading && <div className="pointer-events-none absolute inset-0 grid place-items-center"><Spinner className="h-10 w-10" label="Tuning channel" /></div>}
      <div className={`absolute inset-x-0 top-0 flex items-center gap-4 bg-gradient-to-b from-black/90 to-transparent px-[4%] pb-12 pt-[max(1rem,env(safe-area-inset-top))] transition-opacity ${chrome}`}>
        <button className="nf-circle-btn h-11 w-11" aria-label="Stop Live TV" onClick={close}><ArrowLeft /></button>
        <div className="min-w-0"><h2 className="truncate font-bold sm:text-xl">{title || channel.name}</h2>
          {title && <p className="truncate text-sm text-white/70">{channel.name}</p>}</div>
      </div>
      {!error && <div data-nav-row="" className={`absolute inset-x-0 bottom-0 flex items-center gap-3 bg-gradient-to-t from-black/90 to-transparent px-[4%] pb-[max(1rem,env(safe-area-inset-bottom))] pt-12 transition-opacity ${chrome}`}>
        <button data-nav-autofocus="" className="nf-circle-btn h-11 w-11" aria-label={paused ? 'Play live' : 'Pause'} onClick={toggle} disabled={loading}>
          {paused ? <Play fill="currentColor" /> : <Pause fill="currentColor" />}</button>
        <button className="nf-circle-btn h-11 w-11" aria-label={muted ? 'Unmute' : 'Mute'} onClick={() => mute(!muted)}>{muted ? <VolumeX /> : <Volume2 />}</button>
        <span className="ml-auto flex items-center gap-2 text-xs font-bold uppercase tracking-widest"><span className="h-2 w-2 rounded-full bg-nf-red" />Live</span>
        <button className="nf-circle-btn h-11 w-11" aria-label="Fullscreen" onClick={expand}><Maximize size={20} /></button>
      </div>}
    </div>
  </dialog>, document.body);
}
