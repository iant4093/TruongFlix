import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { ArrowDown, ArrowUp, GripVertical } from 'lucide-react';

/** Keep focus on a stable item when it moves. Only the grip captures touch, leaving the row scrollable. */
export default function Order({
  ids,
  change,
  render,
}: {
  ids: string[];
  change: (ids: string[]) => void;
  render: (id: string) => ReactNode;
}) {
  const root = useRef<HTMLDivElement>(null);
  const dragged = useRef<string>();
  const focus = useRef<HTMLElement>();
  useLayoutEffect(() => {
    if (focus.current?.isConnected) focus.current.focus({ preventScroll: true });
    focus.current = undefined;
  }, [ids]);
  const move = (key: string, by: number) => {
    const from = ids.indexOf(key),
      to = from + by;
    if (from < 0 || to < 0 || to >= ids.length) return;
    const next = ids.slice();
    next.splice(to, 0, ...next.splice(from, 1));
    if (document.activeElement instanceof HTMLElement && root.current?.contains(document.activeElement))
      focus.current = document.activeElement;
    change(next);
  };
  return (
    <div
      ref={root}
      className="divide-y divide-white/10"
      onLostPointerCapture={() => {
        dragged.current = undefined;
      }}
      onPointerMove={(e) => {
        const key = dragged.current;
        if (!key || !e.currentTarget.hasPointerCapture(e.pointerId)) return;
        const row = document.elementFromPoint(e.clientX, e.clientY)?.closest<HTMLElement>('[data-order]');
        if (row && root.current?.contains(row)) move(key, ids.indexOf(row.dataset.order!) - ids.indexOf(key));
      }}
    >
      {ids.map((id, index) => (
        <div data-order={id} key={id} className="flex min-h-12 items-center gap-1 py-1">
          <span
            aria-hidden
            className="touch-none cursor-grab rounded-lg py-3 text-white/50 active:bg-white/15"
            onPointerDown={(e) => {
              dragged.current = id;
              root.current?.setPointerCapture(e.pointerId);
            }}
          >
            <GripVertical size={16} />
          </span>
          <div className="min-w-0 flex-1">{render(id)}</div>
          {([-1, 1] as const).map((by) => (
            <button
              key={by}
              type="button"
              aria-label={by < 0 ? 'Move up' : 'Move down'}
              aria-disabled={index + by < 0 || index + by >= ids.length}
              onClick={() => move(id, by)}
              className="grid size-10 shrink-0 place-items-center rounded-full hover:bg-white/10 aria-disabled:opacity-20"
            >
              {by < 0 ? <ArrowUp size={17} /> : <ArrowDown size={17} />}
            </button>
          ))}
        </div>
      ))}
    </div>
  );
}
