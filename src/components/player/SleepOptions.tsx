import { useState, useEffect } from 'react';
import { formatClock } from '../../lib/format';
import type { SleepTimer } from '../../types/media';

const SLEEP_CHOICES = [15, 30, 45, 60, 90];

export function SleepOptions({
  timer,
  isEpisode,
  pick,
}: {
  timer: SleepTimer | null;
  isEpisode: boolean;
  pick: (choice: number | 'episode' | null) => void;
}) {
  const remaining = useCountdown(timer?.mode === 'minutes' ? timer.endsAt : null);
  const chip = (on: boolean) =>
    `rounded-full border px-4 py-2 text-sm font-semibold transition-colors ${on ? 'border-white bg-white text-black' : 'border-white/30 text-white hover:border-white'}`;

  return (
    <>
      <p className="mb-5 mt-1 text-sm text-nf-dim">
        {timer?.mode === 'minutes'
          ? `Pausing in ${formatClock(remaining)}. The sound fades out first.`
          : timer?.mode === 'episode'
            ? `Stopping when this ${isEpisode ? 'episode' : 'movie'} ends.`
            : 'Fade out and pause after a while, or stop at the end.'}
      </p>
      <div className="flex flex-wrap gap-2">
        <button type="button" aria-pressed={!timer} onClick={() => pick(null)} className={chip(!timer)}>
          Off
        </button>
        {SLEEP_CHOICES.map((m) => (
          <button
            key={m}
            aria-pressed={timer?.mode === 'minutes' && timer.minutes === m}
            type="button"
            onClick={() => pick(m)}
            className={chip(timer?.mode === 'minutes' && timer.minutes === m)}
          >
            {m} min
          </button>
        ))}
        <button
          type="button"
          aria-pressed={timer?.mode === 'episode'}
          onClick={() => pick('episode')}
          className={chip(timer?.mode === 'episode')}
        >
          End of {isEpisode ? 'episode' : 'movie'}
        </button>
      </div>
    </>
  );
}

/** Seconds left until `endsAt` (updates every second). */
export function useCountdown(endsAt: number | null) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (endsAt == null) return;
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [endsAt]);
  return endsAt == null ? 0 : Math.max(0, (endsAt - now) / 1000);
}
