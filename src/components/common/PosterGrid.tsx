import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';

// Keep the full scroll height but mount only the viewport and nearby rows.
// Measure real tracks to account for zoom, breakpoints and caption heights.
export default function PosterGrid<T>({ items, itemKey, renderItem, landscape = false }: {
  items: T[]; itemKey: (item: T) => string; renderItem: (item: T) => ReactNode; landscape?: boolean;
}) {
  const root = useRef<HTMLDivElement>(null);
  const [range, setRange] = useState({ start: 0, end: 84, top: 0, bottom: 0 });
  const large = items.length > 100;
  useLayoutEffect(() => {
    const grid = root.current;
    if (!grid || !large) return;
    let frame = 0;
    const measure = () => {
      frame = 0;
      const styles = getComputedStyle(grid);
      const columns = styles.gridTemplateColumns.split(' ').length;
      const first = grid.children[0], second = grid.children[columns];
      if (!first || !second) {
        setRange(prev => prev.start ? { start: 0, end: 84, top: 0, bottom: 0 } : prev);
        return;
      }
      const height = second.getBoundingClientRect().top - first.getBoundingClientRect().top;
      if (height <= 0) return;
      const y = -grid.getBoundingClientRect().top;
      const count = Math.ceil(items.length / columns);
      const startRow = Math.min(count - 2, Math.max(0, Math.floor(y / height) - 3));
      const endRow = Math.min(count, Math.max(startRow + 2, Math.ceil((y + window.innerHeight) / height) + 3));
      const start = startRow * columns, end = endRow * columns;
      const top = height * startRow, bottom = height * (count - endRow);
      setRange(prev => prev.start === start && prev.end === end && prev.top === top && prev.bottom === bottom
        ? prev : { start, end, top, bottom });
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(measure); };
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(schedule);
    observer?.observe(grid);
    window.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', schedule);
    return () => {
      cancelAnimationFrame(frame);
      observer?.disconnect();
      window.removeEventListener('scroll', schedule);
      window.removeEventListener('resize', schedule);
    };
  }, [large, items.length, landscape]);
  const { start, end, top, bottom } = large && range.start < items.length ? range : { start: 0, end: large ? 84 : items.length, top: 0, bottom: 0 };
  return <div ref={root} className={`grid gap-x-4 gap-y-7 ${landscape
    ? 'grid-cols-2 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 2xl:grid-cols-6'
    : 'grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 2xl:grid-cols-7'}`}
    style={{ paddingTop: top, paddingBottom: bottom, overflowAnchor: 'none' }}>
    {items.slice(start, end).map(item => <div key={itemKey(item)} className="min-w-0">{renderItem(item)}</div>)}
  </div>;
}
