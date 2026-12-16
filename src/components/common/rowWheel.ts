import { createContext } from 'react';

// Expanded previews live outside their row. Give them the same gesture handler
// so a swipe that starts on a preview and ends on a poster only pages once.
export const RowWheel = createContext<((event: WheelEvent) => void) | undefined>(undefined);

export function rowWheelHandler(page: (direction: 1 | -1) => void) {
  let last = -Infinity;
  let distance = 0;
  let paged = false;
  return (event: WheelEvent) => {
    if (event.ctrlKey || event.metaKey || event.altKey || event.defaultPrevented) return;
    const { deltaMode, deltaX, deltaY } = event;
    // Trackpads send a little movement on the other axis. Keep normal page
    // scrolling native, and let Shift-wheel stand in for a horizontal swipe.
    const delta = Math.abs(deltaX) > Math.abs(deltaY) ? deltaX : event.shiftKey ? deltaY : 0;
    if (!delta) return;
    event.preventDefault();

    // Momentum packets can keep arriving long after the fingers lift.
    if (event.timeStamp - last > 160 || delta * distance < 0) {
      distance = 0;
      paged = false;
    }
    last = event.timeStamp;
    if (paged) return;
    distance += delta * (deltaMode === 1 ? 16 : deltaMode === 2 ? 100 : 1);
    if (Math.abs(distance) < 40) return;
    paged = true;
    page(distance > 0 ? 1 : -1);
  };
}
