import { useEffect, useRef, useState, type ComponentProps, type ReactNode } from 'react';
import type { Shelf } from '../../services/discovery/rank';
import { Slider, useItemsPerRow } from '../common/Slider';

// Recheck the distance after every batch, including on tall screens. A
// duplicate-only catalog must not start an unbounded background scan.
export default function MoreHomeRows({ load, blocked }: { load: () => Promise<boolean>; blocked: boolean }) {
  const button = useRef<HTMLButtonElement>(null);
  const pending = useRef(false);
  const [loading, setLoading] = useState(false);
  const [empty, setEmpty] = useState(0);
  const [failed, setFailed] = useState(false);
  const paused = empty >= 3;
  const start = async () => {
    if (pending.current || blocked) return;
    pending.current = true;
    setLoading(true);
    setFailed(false);
    try {
      const added = await load();
      setEmpty(n => added ? 0 : n >= 3 ? 1 : n + 1);
    } catch {
      setFailed(true);
    } finally {
      pending.current = false;
      setLoading(false);
    }
  };
  const action = useRef(start);
  action.current = start;
  // If a sparse stretch exhausts prefetching, scrolling all the way to the
  // footer earns another try. Staying still can never trigger a request loop.
  useEffect(() => {
    if (blocked || failed || loading || !paused || !button.current) return;
    const node = button.current;
    const startTop = node.getBoundingClientRect().top;
    const resume = () => {
      const top = node.getBoundingClientRect().top;
      if (top < startTop - 100 && top <= window.innerHeight) void action.current();
    };
    window.addEventListener('scroll', resume, { passive: true });
    return () => window.removeEventListener('scroll', resume);
  }, [blocked, failed, loading, paused]);
  useEffect(() => {
    if (blocked || failed || loading || paused || !button.current || typeof IntersectionObserver === 'undefined') return;
    let active = true;
    const observer = new IntersectionObserver(entries => {
      if (active && entries.some(e => e.isIntersecting)) {
        active = false;
        observer.disconnect();
        void action.current();
      }
    }, { rootMargin: '0px 0px 1000px 0px' });
    observer.observe(button.current);
    return () => { active = false; observer.disconnect(); };
  }, [blocked, failed, loading, paused, empty]);
  return <div className="flex min-h-20 items-center justify-center gap-3 text-sm text-nf-secondary [overflow-anchor:none]">
    {failed && <span role="alert">Couldn’t load more recommendations.</span>}
    {paused && !failed && !loading && <span role="status">No new collections in the last few pages.</span>}
    {loading ? <span role="status">Finding more recommendations…</span> :
      <button type="button" ref={button} className="nf-btn-ghost" disabled={blocked} onClick={start}>
        {failed ? 'Retry' : 'More recommendations'}
      </button>}
  </div>;
}

type RowOptions = Pick<ComponentProps<typeof Slider>, 'onMove' | 'onSeeAll' | 'onNearEnd' | 'savedPosition'>;

/** The same shelf structure keeps D-pad paging, deferred artwork and continuation
 * in sync. Clients supply their card, scroll storage and optional category actions. */
export function DiscoveryRows<T extends Shelf>({ rows, options, card, placeholder, load, cursor = '', blocked }: {
  rows: T[];
  options: (row: T, perPage: number) => RowOptions;
  card: (item: T['items'][number]) => ReactNode;
  placeholder: ReactNode;
  load?: () => Promise<boolean>;
  cursor?: string;
  blocked: boolean;
}) {
  const perPage = useItemsPerRow();
  return <>
    {rows.map((row, index) => <HomeRow key={row.key} defer={index >= 8}>{near =>
      <Slider memoryKey={row.key} shape="wide" title={row.title} count={row.items.length} perPage={perPage}
        {...options(row, perPage)}
        itemKey={i => row.items[i].kind + ':' + row.items[i].id}
        renderItem={i => near ? card(row.items[i]) : placeholder} />
    }</HomeRow>)}
    {load && <MoreHomeRows key={cursor + ':' + rows.length} load={load} blocked={blocked} />}
  </>;
}

// Leave the heading, keyboard controls, horizontal position and exact card
// geometry in place. Distant rows don't need images or per-title subscriptions.
export function HomeRow({ children, defer }: { defer?: boolean; children: (near: boolean) => ReactNode }) {
  const row = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(!defer || typeof IntersectionObserver === 'undefined');
  useEffect(() => {
    const node = row.current;
    if (!node || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(([entry]) => {
      setNear(entry.isIntersecting || node.contains(document.activeElement));
    }, { rootMargin: '1500px 0px' });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  return <div ref={row} className="flow-root" onFocusCapture={() => setNear(true)}>{children(near)}</div>;
}
