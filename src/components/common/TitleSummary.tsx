import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';

export function TitleSummary({ text }: { text: string }) {
  const ref = useRef<HTMLParagraphElement>(null);
  const [more, setMore] = useState(false);
  const [expanded, setExpanded] = useState(false);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node || expanded) return;
    const measure = () => setMore(node.scrollHeight > node.clientHeight + 1);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [text, expanded]);
  return <div className="text-[15px] leading-relaxed text-white/90">
    <p ref={ref} className={expanded ? '' : 'line-clamp-3'}>{text}</p>
    {more && <button type="button" aria-expanded={expanded} className="mt-1 text-sm font-semibold hover:underline"
      onClick={() => setExpanded(!expanded)}>{expanded ? 'Show less' : 'Read more'}</button>}
  </div>;
}

export function ExtraDetails({ label, children }: { label: string; children: ReactNode }) {
  return <details className="text-sm">
    <summary className="cursor-pointer rounded-sm font-medium text-white/70 hover:text-white">{label}</summary>
    <div className="tf-enter mt-2 space-y-2 text-white/80">{children}</div>
  </details>;
}
