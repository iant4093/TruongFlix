import { useEffect, useRef } from 'react';

/**
 * Overlays (the PC remote, the Live TV player) that the phone's Back button or swipe-back closes,
 * as in an app, instead of leaving the screen underneath. Each open overlay has a history entry;
 * the app's own Back handler asks `consumeBack()` first.
 */
const open: { close: () => void }[] = [];
let skip = 0;

/** For the app's popstate handler: true when the Back was an overlay's, so the screen stays. */
export function consumeBack(): boolean {
  if (skip > 0) {
    skip--;
    return true;
  }
  const top = open.pop();
  if (!top) return false;
  top.close();
  return true;
}

/** While `shown`, Back calls `close` (and closing it another way removes its history entry). */
export function useBackToClose(shown: boolean, close: () => void, blocked?: () => boolean) {
  const current = useRef<{ close: () => void; after?: () => void }>();
  const latest = useRef({close, blocked});
  latest.current = {close, blocked};
  useEffect(() => {
    if (!shown) return;
    const entry: NonNullable<typeof current.current> = { close: () => {
      // A handoff keeps the source paused until the receiving player confirms.
      // Restore the popped entry if closing would abandon that transaction.
      if (latest.current.blocked?.()) {
        open.push(entry);
        history.pushState({ tf: 'overlay' }, '');
        return;
      }
      latest.current.close();
      entry.after?.();
    } };
    current.current = entry;
    // A dialog can mount and immediately unmount in the same React commit.
    // Don't push a phantom entry and send an asynchronous Back into its replacement.
    let mounted = true;
    queueMicrotask(() => {
      if (!mounted) return;
      open.push(entry);
      history.pushState({ tf: 'overlay' }, '');
    });
    return () => {
      mounted = false;
      current.current = undefined;
      const i = open.indexOf(entry);
      if (i < 0) return; // closed by Back: its entry is already gone
      open.splice(i, 1);
      skip++;
      history.back();
    };
  }, [shown]);

  // A menu action may push another route. Let the browser finish popping
  // the menu first, or the pending Back can pop that new route instead.
  return (after: () => void) => {
    const entry = current.current;
    if (entry && open.at(-1) === entry && history.state?.tf === 'overlay') {
      if (entry.after) return;
      entry.after = after;
      history.back();
    } else {
      latest.current.close();
      after();
    }
  };
}
