import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { ArrowLeft, Maximize, Pause, Play, RefreshCw, SquarePlay, Volume2, VolumeX } from 'lucide-react';
import type { LivePlayerSession } from '../../types/live';
import { useLibraryStore } from '../../store/useLibraryStore';
import Spinner from '../common/Spinner';
import { useLiveStore } from '../../services/live';
import {
  closeBuiltin,
  dismissPrompt,
  livePanes,
  openLiveMultiviewPane,
  playerSet,
  retryLiveMultiview,
  toggleFullscreen,
  watchLivePane,
  type MultiviewLayout,
} from '../../services/player';
import { button } from './ui';
import { isPlayerShortcut } from '../player/shortcuts';
import useIdle, { isCursorNudge, useHideFrameCursor } from '../../hooks/useIdle';
import { useResizeSettling } from '../../services/resizeSettle';

function box(node: HTMLDivElement | null) {
  if (!node) return;
  const rect = node.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return;
  return {
    x: rect.left, y: rect.top, w: rect.width, h: rect.height,
    viewportWidth: window.innerWidth, viewportHeight: window.innerHeight,
  };
}

/** Two native channels side by side, with one audio source at a time. */
export default function LiveMultiview({ session }: { session: LivePlayerSession & { multiview: NonNullable<LivePlayerSession['multiview']> } }) {
  const primary = useLibraryStore((s) => s.playerState);
  const prompt = useLibraryStore((s) => s.playerPrompt);
  const toast = useLibraryStore((s) => s.toast);
  const primaryError = useLiveStore((s) => s.playbackError);
  const secondary = useLiveStore((s) => s.multiviewState);
  const settling = useResizeSettling();
  const panes = livePanes(session);
  const refs = useRef<(HTMLDivElement | null)[]>([]);
  const { active, wake } = useIdle();
  const [paneId, setPaneId] = useState(() => crypto.randomUUID());
  const [opening, setOpening] = useState(true);
  const [secondError, setSecondError] = useState('');
  const [firstTimedOut, setFirstTimedOut] = useState(false);
  const [secondTimedOut, setSecondTimedOut] = useState(false);
  const [audio, setAudio] = useState(0);
  const [switching, setSwitching] = useState(false);
  const activeSecondary = secondary?.loadId === session.loadId && secondary?.paneId === paneId ? secondary : null;
  const readLayout = (): MultiviewLayout | undefined => {
    const left = box(refs.current[0]);
    const right = box(refs.current[1]);
    if (left && right) return { left, right };
  };

  // Two native channels: open the second native view beside the main one.
  useEffect(() => {
    let disposed = false;
    let frame = 0;
    const applyLayout = () => {
      window.cancelAnimationFrame(frame);
      frame = window.requestAnimationFrame(() => {
        const layout = readLayout();
        if (layout) void invoke('player_multiview_layout', { loadId: session.loadId, ...layout }).catch(() => {});
      });
    };
    setOpening(true);
    setSecondError('');
    setSecondTimedOut(false);
    // Read the layout after React commits the panes. The playback service waits for the main
    // player, so both native views belong to this session even when Back is clicked during startup.
    const start = window.requestAnimationFrame(async () => {
      const layout = readLayout();
      if (!layout) {
        setSecondError('Could not size the video pane.');
        setOpening(false);
        return;
      }
      try {
        await openLiveMultiviewPane(session, paneId, layout);
      } catch (error) {
        if (!disposed) setSecondError(typeof error === 'string' ? error : 'This channel could not start.');
      } finally {
        if (!disposed) {
          setOpening(false);
          applyLayout();
        }
      }
    });
    const observer = new ResizeObserver(applyLayout);
    refs.current.forEach((node) => node && observer.observe(node));
    window.addEventListener('resize', applyLayout);
    return () => {
      disposed = true;
      observer.disconnect();
      window.removeEventListener('resize', applyLayout);
      window.cancelAnimationFrame(start);
      window.cancelAnimationFrame(frame);
    };
  }, [session.loadId, paneId]);

  useEffect(() => {
    if (!primary?.loaded || !activeSecondary?.loaded) return;
    void invoke('player_multiview_audio', { loadId: session.loadId, secondary: audio === 1 })
      .catch(() => toast('Could not switch audio.', 'error'));
  }, [audio, primary?.loaded, activeSecondary?.loaded, session.loadId]);

  useEffect(() => {
    setFirstTimedOut(false);
    if ((primary?.loaded && !primary.buffering) || prompt) return;
    const timer = window.setTimeout(() => setFirstTimedOut(true), 20_000);
    return () => window.clearTimeout(timer);
  }, [session.loadId, primary?.loaded, primary?.buffering, prompt]);

  useEffect(() => {
    setSecondTimedOut(false);
    if ((activeSecondary?.loaded && !activeSecondary.buffering) || prompt) return;
    const timer = window.setTimeout(() => setSecondTimedOut(true), 20_000);
    return () => window.clearTimeout(timer);
  }, [paneId, activeSecondary?.loaded, activeSecondary?.buffering, prompt]);

  const paused = !!primary?.paused;
  const togglePause = () => void playerSet('pause', paused ? 'no' : 'yes');
  const back = async () => {
    const fullscreen = await getCurrentWindow().isFullscreen().catch(() => false);
    if (fullscreen) await toggleFullscreen();
    else await closeBuiltin();
  };
  useEffect(() => {
    const handleKey = (event: KeyboardEvent) => {
      if (!isPlayerShortcut(event)) return;
      wake();
      if (event.code === 'Escape') {
        event.preventDefault();
        event.stopImmediatePropagation();
        void back();
        return;
      }
      if (prompt) return;
      if (event.code === 'Space') {
        event.preventDefault();
        togglePause();
      }
      if (event.code === 'KeyF') void toggleFullscreen();
    };
    window.addEventListener('keydown', handleKey, true);
    return () => window.removeEventListener('keydown', handleKey, true);
  }, [paused, prompt]);

  const switchPlayer = async (action: () => void | Promise<void>) => {
    setSwitching(true);
    try { await action(); }
    finally { setSwitching(false); }
  };
  const nativeFailure = primaryError || (primary?.eof ? 'This stream ended.' : firstTimedOut ? 'This channel did not start in time.' : '');
  const secondFailure = secondError || (activeSecondary?.failed ? 'This stream could not be played.' : secondTimedOut ? 'This channel did not start in time.' : '');
  const paneState = (index: number) => {
    if (index === 0) return { error: nativeFailure, buffering: !primary?.loaded || primary.buffering };
    return { error: secondFailure, buffering: !activeSecondary?.loaded || activeSecondary.buffering };
  };
  const retry = (index: number) => {
    if (index === 1) setPaneId(crypto.randomUUID());
    else void switchPlayer(() => retryLiveMultiview(session));
  };
  const show = active || !!prompt;
  useHideFrameCursor(!show);
  const wakeOnMove = (event: { clientX: number; clientY: number }) => {
    if (!isCursorNudge(event)) wake();
  };
  // While the window settles into a new size the bars hide (they'd flash and jump with each
  // step); the video panes keep showing.
  const fade = `transition-opacity duration-300 ${show ? 'opacity-100' : 'pointer-events-none opacity-0'} ${settling ? 'invisible' : ''}`;

  return (
    <section
      className={`fixed inset-0 z-[110] overflow-hidden text-white ${show ? '' : 'cursor-none'}`}
      aria-label="Live TV multiview"
      onMouseMove={wakeOnMove}
      onClick={wake}
    >
      <div className="absolute inset-0 grid grid-cols-2">
        {panes.map((pane, index) => {
          const { error, buffering } = paneState(index);
          const heard = audio === index;
          return (
            <div
              key={`${pane.playlistId}/${pane.id}`}
              ref={(node) => { refs.current[index] = node; }}
              className={`relative min-h-0 min-w-0 border-black ${index === 0 ? 'border-r-2' : ''}`}
            >
              {error ? (
                <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-4 bg-black/90 p-4 text-center">
                  <p className="text-sm" role="status">{error}</p>
                  <button className={button} disabled={opening || switching || !!prompt} onClick={() => retry(index)}>
                    <RefreshCw className="h-4 w-4" /> {index === 1 ? 'Retry channel' : 'Retry multiview'}
                  </button>
                </div>
              ) : buffering && (
                <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/80" role="status" aria-label={`Buffering ${pane.title}`}>
                  <Spinner className="h-8 w-8" />
                </div>
              )}
              <PaneBar
                className={fade}
                name={pane.title}
                subtitle={pane.subtitle}
                heard={heard}
                disabled={!!prompt}
                busy={switching}
                onListen={() => setAudio(index)}
                onSolo={() => void switchPlayer(() => watchLivePane(session, index))}
              />
            </div>
          );
        })}
      </div>
      {/* Wakes the controls on the first deliberate pointer movement. */}
      {!show && <div className="absolute inset-0 z-30 cursor-none" onMouseMove={wakeOnMove} onMouseDown={wake} aria-hidden />}
      <header className={`absolute inset-x-0 top-0 z-20 flex items-center gap-4 bg-gradient-to-b from-black/90 to-transparent px-[4%] pb-8 pt-4 ${fade}`}>
        <button className={button} disabled={!!prompt} onClick={() => void closeBuiltin()} aria-label="Back to Live TV"><ArrowLeft className="h-5 w-5" /></button>
        <h1 className="flex-1 text-xl font-bold">Live TV multiview</h1>
        <button className={button} disabled={!!prompt} onClick={() => void toggleFullscreen()} aria-label="Toggle fullscreen" title="Toggle fullscreen (F)"><Maximize className="h-5 w-5" /></button>
      </header>
      <footer className={`absolute inset-x-0 bottom-0 z-20 flex items-center gap-3 bg-gradient-to-t from-black/90 to-transparent px-[4%] pb-4 pt-8 ${fade}`}>
        <button className={button} disabled={!!prompt} title={paused ? 'Resume all (Space)' : 'Pause all (Space)'} onClick={togglePause}>
          {paused ? <Play className="h-4 w-4" /> : <Pause className="h-4 w-4" />}
          {paused ? 'Resume all' : 'Pause all'}
        </button>
          <input
            type="range"
            aria-label="Multiview volume"
            min={0}
            max={100}
            value={primary?.volume ?? 100}
            disabled={!!prompt}
            onChange={(event) => void playerSet('volume', event.target.value)}
            className="w-20 accent-white"
          />
        <span className="min-w-0 truncate text-xs text-nf-secondary">Audio: {panes[audio]?.title}</span>
      </footer>
      {prompt && (
        <div key={prompt} role="dialog" aria-modal="true" aria-label="Playback paused" className="absolute inset-0 z-40 flex items-center justify-center bg-black/75">
          <div className="rounded-lg bg-nf-surface p-8 text-center">
            <h2 className="mb-5 text-xl font-bold">
              {prompt === 'limit' ? 'That’s all for today!' : prompt === 'bedtime' ? 'It’s bedtime' : 'Playback paused'}
            </h2>
            <div className="flex justify-center gap-3">
              {prompt !== 'limit' && prompt !== 'bedtime' && <button className="nf-btn-red" autoFocus onClick={dismissPrompt}>Resume</button>}
              <button className={button} autoFocus={prompt === 'limit' || prompt === 'bedtime'} onClick={() => void closeBuiltin()}>Back to Live TV</button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}

function PaneBar(props: {
  className: string;
  name: string;
  subtitle: string;
  heard: boolean;
  disabled: boolean;
  busy: boolean;
  onListen: () => void;
  onSolo: () => void;
}) {
  const { className, name, subtitle, heard, disabled, busy, onListen, onSolo } = props;
  return (
    // Panes in the top row sit below the window's title bar.
    <div className={`absolute inset-x-3 z-20 flex items-center justify-between gap-3 rounded bg-black/70 px-3 py-2 top-20 ${heard ? 'ring-1 ring-nf-red' : ''} ${className}`}>
      <div className="min-w-0">
        <h2 className="truncate text-sm font-bold" title={name}>{name}</h2>
        <p className="flex min-w-0 items-center gap-1.5 truncate text-xs text-nf-secondary" title={subtitle}>
          <span className="truncate">{subtitle}</span>
        </p>
      </div>
      <div className="flex shrink-0 gap-2">
        <button
          className={button}
          onClick={onListen}
          disabled={disabled}
          aria-pressed={heard}
          aria-label={`Listen to ${name}`}
          title={heard ? 'Audio selected' : 'Listen to this channel'}
        >
          {heard ? <Volume2 className="h-4 w-4" /> : <VolumeX className="h-4 w-4" />}
        </button>
        <button className={button} aria-label={`Watch ${name} alone`} title="Watch this channel alone" disabled={busy || disabled} onClick={onSolo}>
          <SquarePlay className="h-4 w-4" />
        </button>
      </div>
    </div>
  );
}

