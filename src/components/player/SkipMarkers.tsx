import { useState } from 'react';
import { formatClock } from '../../lib/format';
import { errorMessage } from '../../lib/errors';
import type { Segment } from '../../types/media';

export default function SkipMarkers({
  type,
  segments,
  time,
  duration,
  divided,
  onSave,
}: {
  type: 'movie' | 'episode';
  segments: Segment[];
  time: number;
  duration: number;
  divided: boolean;
  onSave: (segments: Segment[], message: string) => Promise<void>;
}) {
  const [busy, wait] = useState(false);
  const [error, fail] = useState('');
  async function save(next: Segment[], message: string) {
    if (busy) return;
    wait(true);
    fail('');
    try {
      await onSave(next, message);
    } catch (e) {
      fail(errorMessage(e));
    } finally {
      wait(false);
    }
  }
  const intro = segments.find((x) => x.kind === 'intro');
  const credits = segments.find((x) => x.kind === 'credits');
  const others = (kind: Segment['kind']) => segments.filter((x) => x.kind !== kind);
  const setIntro = (edge: 'start' | 'end') => {
    const t = Math.round(time * 10) / 10;
    const start = edge === 'start' ? t : intro && intro.start < t ? intro.start : Math.max(0, t - 60);
    const end = edge === 'end' ? t : intro && intro.end > t ? intro.end : Math.min(duration, t + 60);
    void save(
      [...others('intro'), { kind: 'intro', start, end, source: 'manual' }],
      edge === 'start' ? `Intro starts at ${formatClock(start)}` : `Intro ends at ${formatClock(end)}`,
    );
  };
  const setCredits = () => {
    const t = Math.round(time * 10) / 10;
    void save(
      [...others('credits'), { kind: 'credits', start: t, end: duration, source: 'manual' }],
      `Credits start at ${formatClock(t)}`,
    );
  };
  const markerBtn =
    'rounded bg-white/10 px-3 py-1.5 text-xs font-semibold text-white hover:bg-white/20 disabled:opacity-40';

  return (
    <fieldset disabled={busy} className="min-w-0">
      <h3 className={`${divided ? 'border-t border-white/10 pt-4' : ''} mb-1 text-lg font-bold`}>Skip markers</h3>
      <p className="mb-3 text-xs text-nf-faint">
        Wrong or missing? Pause where it starts or ends and set it here. Saved for this {type}.
      </p>
      <div className="space-y-3 text-sm">
        <div className="flex flex-wrap items-center gap-2">
          <span className="w-16 text-nf-dim">Intro</span>
          <span className="w-32 tabular-nums">
            {intro ? `${formatClock(intro.start)} – ${formatClock(intro.end)}` : 'Not set'}
          </span>
          <button type="button" className={markerBtn} onClick={() => setIntro('start')}>
            Starts here
          </button>
          <button type="button" className={markerBtn} onClick={() => setIntro('end')}>
            Ends here
          </button>
          {intro && (
            <button
              type="button"
              className="text-xs text-nf-faint hover:text-white"
              onClick={() => void save(others('intro'), 'Intro marker removed')}
            >
              Remove
            </button>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span className="w-16 text-nf-dim">Credits</span>
          <span className="w-32 tabular-nums">{credits ? `from ${formatClock(credits.start)}` : 'Not set'}</span>
          <button type="button" className={markerBtn} onClick={setCredits}>
            Start here
          </button>
          {credits && (
            <button
              type="button"
              className="text-xs text-nf-faint hover:text-white"
              onClick={() => void save(others('credits'), 'Credits marker removed')}
            >
              Remove
            </button>
          )}
        </div>
      </div>
      {error && (
        <p role="alert" className="mt-2 text-sm text-red-300">
          {error}
        </p>
      )}
    </fieldset>
  );
}
