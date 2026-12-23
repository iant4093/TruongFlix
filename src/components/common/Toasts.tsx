import { useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { AlertCircle, CheckCircle2, Info, RefreshCw, X } from 'lucide-react';
import { useLibraryStore } from '../../store/useLibraryStore';
import { cornerPosition, useMiniLayout } from '../../services/miniLayout';
import ProgressBar from './ProgressBar';
import { toast as toastMotion } from '../../lib/motion';

const SCAN_RESULT_MS = 4000;

const enter = toastMotion;

/**
 * Bottom offset of things stacked in the bottom-right corner (toasts, the back-to-top button):
 * above the mini video player when it's in that corner, or above the cast and music bars.
 */
export function useCornerBottom(): number | string {
  const mini = useLibraryStore((s) => s.playerMini);
  const casting = useLibraryStore((s) => !!s.cast);
  const corner = useMiniLayout((s) => s.corner);
  const viewport = useMiniLayout((s) => s.viewport);
  // Only when the mini player rests in this corner; dragged elsewhere, the corner is free again.
  if (mini && corner === 'bottom-right') return viewport.height - cornerPosition(corner, viewport).y + 16;
  return `calc(${casting ? 150 : 24}px + var(--tf-music-bar, 0px))`;
}

/** Notification stack + the scan-progress card (bottom-right). */
export default function Toasts() {
  const toasts = useLibraryStore((s) => s.toasts);
  const dismiss = useLibraryStore((s) => s.dismissToast);
  const scan = useLibraryStore((s) => s.scan);
  const overPlayer = useLibraryStore(s => !s.playerMini && !!s.playerSession && s.playerSession.target.type !== 'live');

  // The scan card stays mounted after a scan and switches to its result state in place
  // (same element, same height), so nothing else in the stack shifts when a scan finishes.
  const [showScan, setShowScan] = useState(false);
  const wasRunning = useRef(false);
  useEffect(() => {
    if (scan.running) {
      wasRunning.current = true;
      setShowScan(true);
      return;
    }
    if (!wasRunning.current) return;
    wasRunning.current = false;
    const t = window.setTimeout(() => setShowScan(false), SCAN_RESULT_MS);
    return () => window.clearTimeout(t);
  }, [scan.running]);

  const finished = !scan.running;
  const failed = finished && scan.phase === 'error';
  // Folder-watcher scans stay silent unless something was actually added or removed.
  const scanVisible = showScan && (!scan.quiet || scan.phase === 'matching' || (finished && !failed && (scan.added > 0 || scan.removed > 0)));
  const bottom = useCornerBottom();
  const title = scan.running
    ? scan.phase === 'ratings'
      ? 'Updating IMDb ratings'
      : scan.phase === 'matching'
        ? 'Updating library'
        : 'Scanning folders'
    : failed
      ? 'Scan failed'
      : scan.added || scan.removed
        ? 'Library updated'
        : 'Library is up to date';

  return (
    <div data-nav-skip="" data-toast-stack="" className={`pointer-events-none fixed right-6 ${overPlayer ? 'z-[250]' : 'z-[180]'} flex w-[360px] flex-col items-end gap-2 transition-[bottom]`} style={{ bottom }}>
      {/* popLayout removes exiting items from the flow immediately, so the stack never jumps. */}
      <AnimatePresence initial={false} mode="popLayout">
        {toasts.map((t) => (
          <motion.div
            key={t.id}
            {...enter}
            className="pointer-events-auto flex w-full items-start gap-3 rounded-md border border-white/10 bg-nf-hover/95 px-4 py-3 text-sm text-white shadow-2xl backdrop-blur"
          >
            {t.kind === 'error' ? (
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-nf-red" />
            ) : t.kind === 'success' ? (
              <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-nf-green" />
            ) : (
              <Info className="mt-0.5 h-4 w-4 shrink-0 text-white/70" />
            )}
            <span className="flex-1 leading-snug">{t.message}</span>
            <button onClick={() => dismiss(t.id)} aria-label="Dismiss" className="text-white/50 hover:text-white">
              <X className="h-4 w-4" />
            </button>
          </motion.div>
        ))}

        {scanVisible && (
          <motion.div
            key="scan"
            {...enter}
            className="pointer-events-auto w-full overflow-hidden rounded-md border border-white/10 bg-nf-surface/95 shadow-2xl backdrop-blur"
          >
            <div className="flex items-center gap-3 px-4 pb-2.5 pt-3">
              {scan.running ? (
                <RefreshCw className="h-4 w-4 shrink-0 animate-spin text-nf-red" />
              ) : failed ? (
                <AlertCircle className="h-4 w-4 shrink-0 text-nf-red" />
              ) : (
                <CheckCircle2 className="h-4 w-4 shrink-0 text-nf-green" />
              )}
              <div className="min-w-0 flex-1">
                <div className="flex items-baseline justify-between text-sm font-semibold">
                  <span>{title}</span>
                  {scan.running && scan.total > 0 && (
                    <span className="text-xs font-normal tabular-nums text-nf-secondary">
                      {scan.current} / {scan.total}
                    </span>
                  )}
                </div>
                <div className="truncate text-xs text-nf-muted">{scan.message}</div>
              </div>
              {finished && (
                <button onClick={() => setShowScan(false)} aria-label="Dismiss" className="self-start text-white/50 hover:text-white">
                  <X className="h-4 w-4" />
                </button>
              )}
            </div>
            <ProgressBar
              value={
                finished
                  ? 1
                  : scan.phase === 'ratings'
                    ? Number(scan.message.match(/(\d+)%/)?.[1] ?? 0) / 100
                    : scan.total
                      ? scan.current / scan.total
                      : 0
              }
              height={3}
              className={finished && !failed ? '[&>div]:bg-nf-green' : ''}
            />
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
