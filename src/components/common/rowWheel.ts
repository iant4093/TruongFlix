import { createContext } from 'react';

// A preview lives outside its row. Forward its wheel events to the same track.
export const RowWheel = createContext<((event: WheelEvent) => void) | undefined>(undefined);

export function rowWheelHandler(move: (delta: number, mode: number) => void) {
  return (event: WheelEvent) => {
    if (event.ctrlKey || event.metaKey || event.altKey || event.defaultPrevented) return;
    const { deltaMode, deltaX, deltaY } = event;
    // Preserve individual trackpad deltas, including momentum and slow reversals.
    const delta = Math.abs(deltaX) > Math.abs(deltaY) ? deltaX : event.shiftKey ? deltaY : 0;
    if (!delta) return;
    event.preventDefault();
    move(delta, deltaMode);
  };
}
