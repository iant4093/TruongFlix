import { useState } from 'react';

export type Timing = { audioDelay: number; subDelay: number };
export function deviceTiming(): Timing {
  let seconds = 0;
  try {
    seconds = Number(localStorage.getItem('tf-audio-delay'));
  } catch {
    /* Private browsing */
  }
  return { audioDelay: Number.isFinite(seconds) && Math.abs(seconds) <= 10 ? seconds : 0, subDelay: 0 };
}

export function rememberTiming(value: Timing) {
  try {
    localStorage.setItem('tf-audio-delay', String(value.audioDelay));
  } catch {
    /* Current video only */
  }
}

function TimingRow({ label, value, set }: { label: string; value: number; set: (v: number) => void }) {
  const cls = 'rounded bg-white/10 px-3 py-1.5 text-sm hover:bg-white/20';
  return (
    <div className="flex flex-wrap items-center justify-between gap-2" role="group" aria-label={label + ' timing'}>
      <span>{label}</span>
      <div className="flex items-center gap-1">
        <button
          className={cls}
          aria-label={label + ' earlier'}
          disabled={value <= -10}
          onClick={() => set(Math.max(-10, Math.round(value * 10 - 1) / 10))}
        >
          −
        </button>
        <button
          className="w-20 rounded py-1 tabular-nums hover:bg-white/10"
          title="Reset"
          aria-label={'Reset ' + label.toLowerCase() + ' timing'}
          onClick={() => set(0)}
        >
          {value > 0 ? '+' : ''}
          {value.toFixed(1)} s
        </button>
        <button
          className={cls}
          aria-label={label + ' later'}
          disabled={value >= 10}
          onClick={() => set(Math.min(10, Math.round(value * 10 + 1) / 10))}
        >
          +
        </button>
      </div>
    </div>
  );
}

/** Start at most one replacement stream, even if many remote button presses are needed. */
export default function PlaybackTiming({
  active,
  subtitles,
  apply,
}: {
  active: Timing;
  subtitles: boolean;
  apply: (t: Timing) => void;
}) {
  const [open, expand] = useState(false);
  const [audioDelay, audio] = useState(active.audioDelay);
  const [subDelay, sub] = useState(active.subDelay);
  return (
    <div className="space-y-2 border-t border-white/10 pt-2 text-sm">
      <button
        className="w-full rounded px-2 py-2 text-left hover:bg-white/10"
        aria-expanded={open}
        onClick={() => expand(!open)}
      >
        {subtitles ? 'Audio and subtitle timing' : 'Audio timing'}
        {open ? ' −' : ' +'}
      </button>
      {open && (
        <>
          <TimingRow label="Audio" value={audioDelay} set={audio} />
          {subtitles && <TimingRow label="Subtitles" value={subDelay} set={sub} />}
          <p className="text-xs text-nf-secondary">
            Positive values play later. Audio timing is saved on this device. Adjusting timing may require conversion.
          </p>
          <button
            className="nf-btn-play"
            disabled={audioDelay === active.audioDelay && subDelay === active.subDelay}
            onClick={() => apply({ audioDelay, subDelay })}
          >
            Apply timing
          </button>
        </>
      )}
    </div>
  );
}
