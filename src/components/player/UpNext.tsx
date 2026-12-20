import { useEffect, useRef, useState } from 'react';
import { Loader2, RotateCcw } from 'lucide-react';
import type { NextInfo, Quality } from '../../lib/following';

// A copy can become ready partway through credits. Give viewers the full
// countdown from the first visible prompt, measured in playing seconds.
export function useCreditsStart(load: string | undefined, visible: boolean, position: number, start: number | undefined) {
  const [shown, set] = useState<{ load?: string; at: number }>();
  useEffect(() => {
    if (!visible || start == null) {
      set(undefined);
      return;
    }
    set({ load, at: Math.max(position, start) });
  }, [load, visible, start]);
  return shown && shown.load === load ? shown.at : position;
}

type Request = (signal: AbortSignal, quality?: Quality) => Promise<NextInfo>;
/** One pending lookup per load. Changing the episode or backing out retires it. */
export function useNext(load: string | undefined, enabled: boolean, request: Request) {
  const fn = useRef(request);
  fn.current = request;
  const [attempt, set] = useState<{ load?: string; quality?: Quality; id: number }>({ id: 0 });
  const [answer, save] = useState<{ load: string; info: NextInfo }>();
  useEffect(() => {
    if (!enabled || !load) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer = 0;
    let retries = 0;
    async function run() {
      const info: NextInfo = await fn
        .current(signal, attempt.load === load ? attempt.quality : undefined)
        .catch(() => ({ message: 'Couldn’t prepare the next episode', retry: true }));
      if (signal.aborted) return;
      save({ load: load!, info });
      if (info.retry && !info.alternative && retries++ < 2) timer = window.setTimeout(run, 60000);
    }
    void run();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [enabled, load, attempt]);
  return {
    info: answer && answer.load === load ? answer.info : undefined,
    retry: (quality?: Quality) => {
      save(undefined);
      set((prev) => ({ load, quality, id: prev.id + 1 }));
    },
  };
}

export function KeepButton({ save }: { save: () => Promise<void> }) {
  const [state, set] = useState('');
  return (
    <button
      className="nf-btn-ghost min-h-9 px-3 text-sm"
      disabled={state === 'Saving…' || state === 'Saved'}
      onClick={(e) => {
        e.stopPropagation();
        set('Saving…');
        void save().then(
          () => set('Saved'),
          () => set('Retry save')
        );
      }}
    >
      {state || 'Keep streamed episodes'}
    </button>
  );
}

export type Suggestion = { title: string; art: string | null; key: string };
export function EndScreen({
  title,
  info,
  retry,
  back,
  replay,
  suggestions,
  open,
  pending,
  keep,
}: {
  title: string;
  info?: NextInfo;
  retry: (quality?: Quality) => void;
  back: () => void;
  replay: () => void;
  suggestions: Suggestion[];
  open: (key: string) => void;
  pending: boolean;
  keep?: () => Promise<void>;
}) {
  return (
    <div
      data-player-menu=""
      role="dialog"
      aria-label="Playback finished"
      className="absolute inset-0 z-30 flex flex-col justify-center overflow-auto bg-gradient-to-t from-black via-black/95 to-black/70 px-[8%] text-white"
      onClick={(e) => e.stopPropagation()}
    >
      <div className="my-auto py-6">
        <p className="mb-2 text-sm font-semibold text-white/65">{title}</p>
        <h2 className="mb-5 flex items-center gap-3 text-2xl font-bold sm:text-4xl">
          {pending && <Loader2 className="animate-spin" />}
          {pending ? 'Preparing your next episode…' : info?.message || 'Playback finished'}
        </h2>
        <div className="flex flex-wrap gap-3">
          {info?.alternative && (
            <button className="nf-btn-play" onClick={() => retry(info.alternative)}>
              Try {info.alternative}
            </button>
          )}
          {info?.retry && (
            <button className="nf-btn-ghost" onClick={() => retry()}>
              Retry
            </button>
          )}
          <button autoFocus className="nf-btn-play" onClick={back}>
            Back
          </button>
          <button className="nf-btn-ghost" onClick={replay}>
            <RotateCcw size={16} />
            Replay
          </button>
          {keep && <KeepButton save={keep} />}
        </div>
        {!!suggestions.length && (
          <section className="mt-9">
            <h3 className="mb-3 text-lg font-bold">More like this</h3>
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
              {suggestions.slice(0, 3).map((s) => (
                <button
                  key={s.key}
                  className="relative aspect-video overflow-hidden rounded-lg bg-white/10 text-left"
                  onClick={() => open(s.key)}
                >
                  {s.art && <img src={s.art} alt="" className="absolute inset-0 size-full object-cover" />}
                  <span className="absolute inset-x-0 bottom-0 truncate bg-gradient-to-t from-black to-transparent px-3 pb-2 pt-7 font-semibold">
                    {s.title}
                  </span>
                </button>
              ))}
            </div>
          </section>
        )}
      </div>
    </div>
  );
}
