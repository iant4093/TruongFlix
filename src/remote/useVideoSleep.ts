import { useEffect, useRef, useState, type RefObject } from 'react';
import type { SleepTimer } from '../types/media';

/** Keep elapsed time across episodes, stream restarts and background timer throttling. */
export function useVideoSleep(video: RefObject<HTMLVideoElement | null>, target: string, guest: boolean, initial?: SleepTimer | null) {
  const [timer, set] = useState<SleepTimer | null>(initial ?? null);
  const previous = useRef(target);
  const [expired, setExpired] = useState(false);
  function pick(choice: number | 'episode' | null) {
    setExpired(false);
    set(
      choice == null
        ? null
        : choice === 'episode'
          ? { mode: 'episode' }
          : { mode: 'minutes', minutes: choice, endsAt: Date.now() + choice * 60000 }
    );
  }
  useEffect(() => {
    if (previous.current === target) return;
    previous.current = target;
    setExpired(false);
    set((t) => (t?.mode === 'episode' ? null : t));
  }, [target]);
  useEffect(() => {
    if (guest) pick(null);
  }, [guest]);
  useEffect(() => {
    const el = video.current;
    if (timer?.mode !== 'minutes' || !el || guest) return;
    let original: number | undefined;
    const tick = () => {
      const ms = timer.endsAt - Date.now();
      if (ms <= 0) {
        el.pause();
        setExpired(true);
        set(null);
      } else if (ms <= 10000) {
        original ??= el.volume;
        try {
          el.volume = (original * ms) / 10000;
        } catch {
          /* Hardware-managed volume. */
        }
      }
    };
    tick();
    const handle = window.setInterval(tick, 500);
    document.addEventListener('visibilitychange', tick);
    return () => {
      window.clearInterval(handle);
      document.removeEventListener('visibilitychange', tick);
      if (original != null) {
        try {
          el.volume = original;
        } catch {
          /* Hardware-managed volume. */
        }
      }
    };
  }, [timer, guest, video]);
  return { timer, pick, expired, resume: () => setExpired(false), stopAtEnd: expired || timer?.mode === 'episode' };
}
