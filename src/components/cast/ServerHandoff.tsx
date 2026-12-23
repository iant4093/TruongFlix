import { useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Cast, MonitorPlay, Pause, Play, RotateCcw, RotateCw, Square, Tv } from 'lucide-react';
import { formatClock } from '../../lib/format';
import { topDialogRoot } from '../../hooks/useModalDialog';
import { closeBuiltin } from '../../services/player';
import { handoffControl, returnToPlayer, useServerHandoff } from '../../services/serverHandoff';
import type { ServerVideo } from '../../services/serverVideo';
import Dialog from '../common/Dialog';
import IconButton from '../common/IconButton';
import Spinner from '../common/Spinner';

const phaseLabel = { connecting: 'Connecting…', buffering: 'Loading…', playing: 'Playing', paused: 'Paused', stopping: 'Stopping…' };

/** Keep controls with the connected title. Its library, queue and profile
 * still belong to the server, so leaving this title also ends the handoff. */
export default function ServerHandoff({ movie }: { movie: ServerVideo }) {
  const view = useServerHandoff(s => s.current);
  const first = useRef<HTMLButtonElement>(null);
  const lastControl = useRef<HTMLElement | null>(null);
  const [scrub, setScrub] = useState<number | null>(null);
  const busy = view?.phase !== 'playing' && view?.phase !== 'paused';
  useLayoutEffect(() => {
    // Seeking converted DLNA restarts the receiver. WebKit drops focus
    // when a transport control becomes disabled during that interval.
    if (busy) return;
    const control = lastControl.current;
    const dialog = topDialogRoot();
    if (control && dialog?.contains(control) && (document.activeElement === document.body || document.activeElement === dialog)) {
      control.focus({ preventScroll: true });
    }
  }, [busy]);
  if (!view || view.request !== movie.request) return null;
  const { phase, duration, time, kind } = view;
  const Icon = kind === 'vlc' ? MonitorPlay : kind === 'dlna' ? Tv : Cast;
  const playing = phase === 'playing';
  const stopping = phase === 'stopping';
  const toggle = () => !busy && handoffControl(movie, playing ? 'pause' : 'resume');
  const seek = (seconds: number) => !busy && handoffControl(movie, 'seek', seconds);
  const apply = () => {
    if (scrub != null) seek(scrub);
    setScrub(null);
  };
  return createPortal(
    <div
      onFocusCapture={e => {
        if (e.target.matches('button, input')) lastControl.current = e.target;
      }}
      onClick={e => e.stopPropagation()} onDoubleClick={e => e.stopPropagation()}
      onContextMenu={e => e.stopPropagation()}
      onPointerDown={e => e.stopPropagation()} onMouseDown={e => e.stopPropagation()}
      onKeyDown={e => {
        if (e.ctrlKey || e.altKey || e.metaKey) return;
        if (e.key === 'MediaPlayPause' || e.key.toLowerCase() === 'k') toggle();
        else if (e.key === 'MediaRewind' || e.key.toLowerCase() === 'j') seek(time - 10);
        else if (e.key === 'MediaFastForward' || e.key.toLowerCase() === 'l') seek(time + 10);
        else return;
        e.preventDefault();
        e.stopPropagation();
      }}
    >
      <Dialog
        priority={240} size="sm" initialFocus={first}
        backdropProps={{ 'data-cast-dialog': 'controls' }}
        icon={<Icon className="size-5 shrink-0" />}
        title={<span className="block truncate">{view.name}</span>}
        description={<span className="line-clamp-2">{[movie.title, movie.subtitle].filter(Boolean).join(' · ')}</span>}
        onClose={() => void returnToPlayer(movie, false)} closeLabel="Return to TruongFlix" closeDisabled={stopping}
        footer={<>
          <button type="button" className="nf-btn-ghost text-sm" onClick={() => void closeBuiltin()} disabled={stopping}>
            <Square className="size-4" /> Stop playback
          </button>
          <button type="button" ref={first} className="nf-btn-red text-sm" onClick={() => void returnToPlayer(movie)} disabled={stopping}>
            <MonitorPlay className="size-4" /> Play here
          </button>
        </>}
      >
        <div className="text-center text-sm text-nf-secondary" role="status">
          {phaseLabel[phase]}{view.converting && ' · Converted for TV'}
        </div>
        <div className="my-4 flex items-center justify-center gap-4">
          <IconButton aria-label="Back 10 seconds" disabled={busy} onClick={() => seek(time - 10)}>
            <RotateCcw className="size-5" />
          </IconButton>
          <IconButton aria-label={busy ? phaseLabel[phase] : playing ? 'Pause' : 'Play'} variant="filled" size="lg"
            disabled={busy} onClick={toggle}>
            {busy ? <Spinner tone="inherit" /> : playing ? <Pause className="size-5 fill-current" /> : <Play className="size-5 fill-current" />}
          </IconButton>
          <IconButton aria-label="Forward 10 seconds" disabled={busy} onClick={() => seek(time + 10)}>
            <RotateCw className="size-5" />
          </IconButton>
        </div>
        <div className="flex items-center gap-3 text-xs tabular-nums text-nf-secondary">
          <span>{formatClock(scrub ?? time)}</span>
          <input type="range" min={0} max={Math.max(1, Math.floor(duration))} disabled={busy}
            aria-label="Playback position" aria-valuetext={formatClock(scrub ?? time)}
            value={Math.floor(scrub ?? time)} className="min-w-0 flex-1 accent-nf-red"
            onChange={e => setScrub(Number(e.target.value))}
            onKeyDown={e => {
              if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
              e.preventDefault();
              seek(time + (e.key === 'ArrowRight' ? 10 : -10));
            }}
            onPointerUp={apply} onPointerCancel={() => setScrub(null)} onKeyUp={apply} onBlur={apply} />
          <span>{formatClock(duration)}</span>
        </div>
      </Dialog>
    </div>, document.body,
  );
}
