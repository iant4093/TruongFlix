import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';

// The initial window must cover every item mounted before virtualization.
// Otherwise crossing the threshold briefly shrinks the page and clamps scrollY.
const WINDOW_LIMIT = 100;

// Keep the full scroll height but mount only the viewport and nearby rows.
// Measure real tracks to account for zoom, breakpoints and caption heights.
export default function PosterGrid<T>({ items, itemKey, renderItem, landscape = false, completeRows = false, density, list }: {
  density?: string; list?: boolean; items: T[]; itemKey: (item: T) => string; renderItem: (item: T) => ReactNode; landscape?: boolean; completeRows?: boolean;
}) {
  const root = useRef<HTMLDivElement>(null);
  const [range, setRange] = useState({ start: 0, end: WINDOW_LIMIT, top: 0, bottom: 0 });
  // Keep the last few items buffered until the next page fills their row.
  // Measure the actual CSS grid so breakpoints and zoom stay in sync.
  const [columns, setColumns] = useState(1);
  useLayoutEffect(() => {
    const grid = root.current;
    if (!grid || !completeRows) return;
    const update = () => setColumns(getComputedStyle(grid).gridTemplateColumns.split(' ').length);
    update();
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, [completeRows, landscape]);
  const length = completeRows ? items.length - items.length % columns : items.length;
  const large = length > WINDOW_LIMIT;
  useLayoutEffect(() => {
    const grid = root.current;
    if (!grid || !large) return;
    let frame = 0;
    let columns = 0, height = 0;
    let from = -1, to = -1;
    const measure = () => {
      frame = 0;
      // Reading resolved grid tracks and card dimensions on every scroll
      // forces layout. Only refresh them when the geometry changes.
      if (!height) {
        columns = getComputedStyle(grid).gridTemplateColumns.split(' ').length;
        const first = grid.children[0], second = grid.children[columns];
        if (!first || !second) {
          setRange(prev => prev.start ? { start: 0, end: WINDOW_LIMIT, top: 0, bottom: 0 } : prev);
          return;
        }
        height = second.getBoundingClientRect().top - first.getBoundingClientRect().top;
        if (height <= 0) { height = 0; return; }
      }
      const y = -grid.getBoundingClientRect().top;
      const count = Math.ceil(length / columns);
      const startRow = Math.min(count - 2, Math.max(0, Math.floor(y / height) - 3));
      const endRow = Math.min(count, Math.max(startRow + 2, Math.ceil((y + window.innerHeight) / height) + 3));
      if (from === startRow && to === endRow) return;
      from = startRow;
      to = endRow;
      const start = startRow * columns, end = endRow * columns;
      const top = height * startRow, bottom = height * (count - endRow);
      setRange(prev => prev.start === start && prev.end === end && prev.top === top && prev.bottom === bottom
        ? prev : { start, end, top, bottom });
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(measure); };
    const resize = () => {
      height = 0;
      from = -1;
      schedule();
    };
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(resize);
    observer?.observe(grid);
    window.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', resize);
    return () => {
      cancelAnimationFrame(frame);
      observer?.disconnect();
      window.removeEventListener('scroll', schedule);
      window.removeEventListener('resize', resize);
    };
  }, [large, length, landscape, density, list]);
  const { start, end, top, bottom } = large && range.start < length ? range : { start: 0, end: large ? WINDOW_LIMIT : length, top: 0, bottom: 0 };
  return <div ref={root} className={list ? 'grid grid-cols-1 gap-2' : `grid gap-x-4 gap-y-7 ${density==='Large'
    ? landscape?'grid-cols-2 md:grid-cols-3 xl:grid-cols-4':'grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5'
    : density==='Small' ? landscape?'grid-cols-2 sm:grid-cols-4 lg:grid-cols-6 xl:grid-cols-7':'grid-cols-4 md:grid-cols-6 lg:grid-cols-8 xl:grid-cols-9'
    : landscape
    ? 'grid-cols-2 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 2xl:grid-cols-6'
    : 'grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 2xl:grid-cols-7'}`}
    style={{ paddingTop: top, paddingBottom: bottom, overflowAnchor: 'none' }}>
    {items.slice(start, Math.min(end, length)).map(item => <div key={itemKey(item)} className="min-w-0">{renderItem(item)}</div>)}
  </div>;
}
