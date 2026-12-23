import type { ReactNode } from 'react';
import { FastForward, Maximize, Maximize2, Pause, Play, Rewind, RotateCcw, SkipForward, Volume2, VolumeX, X } from 'lucide-react';
import type { ContextAction } from '../../lib/contextActions';

interface Transport {
  paused: boolean;
  toggle: () => void;
  seekBy: (seconds: number) => void;
}

export function transportActions({ paused, toggle, seekBy, muted, mute }: Transport & {
  muted: boolean;
  mute: () => void;
}): ContextAction[] {
  return [
    { label: paused ? 'Play' : 'Pause', icon: paused ? Play : Pause, onSelect: toggle },
    { label: 'Back 10 seconds', icon: Rewind, onSelect: () => seekBy(-10) },
    { label: 'Forward 10 seconds', icon: FastForward, onSelect: () => seekBy(10) },
    { label: muted ? 'Unmute' : 'Mute', icon: muted ? Volume2 : VolumeX, onSelect: mute },
  ];
}

interface MiniActions {
  expand: () => void;
  stop: () => void;
  next?: () => void;
}

export function miniActions({ expand, stop, next }: MiniActions): ContextAction[] {
  const items: ContextAction[] = [];
  if (next) items.push({ label: 'Next', icon: SkipForward, onSelect: next });
  items.push({ label: 'Expand', icon: Maximize, onSelect: expand }, { label: 'Stop', icon: X, onSelect: stop });
  return items;
}

export const nativeMiniButton = 'flex h-9 w-9 items-center justify-center rounded-full text-white/90 transition hover:bg-white/15 hover:text-white';

/** The host supplies its own title and frame. Keep the controls in the same order for both engines. */
export function MiniTransport({ paused, toggle, seekBy, goLive, next, expand, stop, native, children }:
  Transport & MiniActions & { native?: boolean; goLive?: () => void; children: ReactNode }) {
  const button = (label: string, onClick: () => void, icon: ReactNode) => (
    <button type="button" className={native ? nativeMiniButton : 'nf-circle-btn size-9'}
      aria-label={label} title={label} onClick={onClick}>{icon}</button>
  );
  const Toggle = paused ? Play : Pause;
  const Back = native ? RotateCcw : Rewind;
  const Expand = native ? Maximize2 : Maximize;
  return <>
    {button(paused ? 'Play' : 'Pause', toggle, native ? <Toggle className="h-5 w-5 fill-white" strokeWidth={0} /> : <Toggle size={17} />)}
    {button(goLive ? 'Go live' : 'Back 10 seconds', goLive ?? (() => seekBy(-10)), <Back size={native ? 18 : 17} />)}
    {children}
    {next && button('Next', next, <SkipForward size={17} />)}
    {button('Expand', expand, <Expand size={native ? 18 : 17} />)}
    {button('Stop', stop, <X size={native ? 20 : 17} />)}
  </>;
}
