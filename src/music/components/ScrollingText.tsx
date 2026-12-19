import { useLayoutEffect, useRef } from 'react';

/** Only overflow moves. A second copy scrolls into the same starting position. */
export default function ScrollingText({ text, className = '' }: { text: string; className?: string }) {
  const box = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const viewport = box.current!;
    const line = viewport.firstElementChild as HTMLElement;
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    let animation: Animation | undefined;
    const measure = () => {
      animation?.cancel();
      delete line.dataset.scrolling;
      const width = line.offsetWidth;
      if (width <= viewport.clientWidth + 1 || reduced?.matches || !line.animate || viewport.clientWidth === 0) return;
      line.dataset.scrolling = '';
      const distance = width + 40;
      const duration = distance / 0.036 + 2000;
      animation = line.animate([
        { transform: 'translateX(0)', offset: 0 },
        { transform: 'translateX(0)', offset: 2000 / duration },
        { transform: `translateX(-${distance}px)`, offset: 1 },
      ], { duration, iterations: Infinity });
    };
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null;
    observer?.observe(viewport);
    observer?.observe(line);
    reduced?.addEventListener?.('change', measure);
    measure();
    return () => {
      animation?.cancel();
      observer?.disconnect();
      reduced?.removeEventListener?.('change', measure);
    };
  }, [text]);
  return <span ref={box} title={text} className={`block overflow-hidden whitespace-nowrap ${className}`}>
    <span className="group block w-max relative motion-reduce:w-full motion-reduce:truncate">{text}
      <span aria-hidden className="absolute left-[calc(100%+40px)] top-0 hidden group-data-[scrolling]:block">{text}</span>
    </span>
  </span>;
}
