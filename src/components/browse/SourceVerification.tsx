import { useEffect, useRef } from 'react';
import { RefreshCw, ShieldCheck } from 'lucide-react';
import useSourcePane from '../../hooks/useSourcePane';
import { reveal } from '../../lib/scroll';

export default function SourceVerification({ requestId, onRetry, onCancel }: {
  requestId: string; onRetry: () => void; onCancel: () => void;
}) {
  const slot = useRef<HTMLDivElement>(null);
  const retry = useRef<HTMLButtonElement>(null);
  const { error, retry: redisplay } = useSourcePane(slot, requestId);
  useEffect(() => {
    if (document.documentElement.classList.contains('tv-focus')) retry.current?.focus({ preventScroll: true });
    reveal(slot.current?.parentElement ?? null, 'center');
  }, [requestId]);
  return <section aria-label="Source verification" className="my-5 overflow-hidden rounded-lg border border-white/15 bg-[#111]">
    <div className="flex flex-wrap items-center gap-3 border-b border-white/10 px-4 py-3">
      <ShieldCheck className="h-5 w-5 shrink-0 text-nf-red" />
      <div className="min-w-48 flex-1">
        <h3 role="status" className="text-sm font-semibold">Verify to continue</h3>
        {error ? <p role="alert" className="mt-1 text-sm text-red-300">{error}</p> :
          <p className="mt-1 text-xs text-nf-secondary">The search resumes when you pass the check. If it fails, retry here.</p>}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <button ref={retry} type="button" className="nf-btn-info text-sm" onClick={error ? redisplay : onRetry}><RefreshCw size={16} />Retry verification</button>
        <button type="button" className="nf-btn-ghost text-sm" onClick={onCancel}>Cancel search</button>
      </div>
    </div>
    <div ref={slot} className="h-[clamp(200px,calc(100dvh-18rem),360px)] w-full bg-nf-surface" />
  </section>;
}
