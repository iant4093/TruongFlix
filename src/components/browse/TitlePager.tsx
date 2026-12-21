import { useEffect, useRef, useState } from 'react';

// A narrow filter can return hundreds of empty pages. Only pause after a
// sustained run without a new match. Successful pages have no batch limit.
const DRY_PAGES = 8;

export default function TitlePager({ page, count, ready, load, mode, label = 'Show more', more }: {
  page: number; count: number; ready: boolean; more: boolean; load: () => void;
  mode: 'ratings' | 'auto' | 'manual'; label?: string;
}) {
  const button = useRef<HTMLButtonElement>(null);
  const [progress, setProgress] = useState({ page: count ? page : page - 1, count });
  const [target, setTarget] = useState(mode === 'ratings' ? 12 : 0);
  if (progress.count !== count) setProgress({ page, count });
  const paused = page - progress.page >= DRY_PAGES;
  const next = useRef(load);
  next.current = load;

  // Recheck distance after new matches move the button. If a page adds
  // nothing, keep the same target so a click or scroll actually yields a card.
  useEffect(() => {
    if (!more || !ready || paused) return;
    if (count < target) { next.current(); return; }
    if (mode === 'manual' || !button.current || typeof IntersectionObserver === 'undefined') return;
    let active = true;
    const observer = new IntersectionObserver(entries => {
      if (active && entries.some(e => e.isIntersecting)) {
        active = false;
        setTarget(count + 1);
      }
    }, { rootMargin: mode === 'ratings' ? '0px 0px 900px 0px' : '0px 0px 320px 0px' });
    observer.observe(button.current);
    return () => { active = false; observer.disconnect(); };
  }, [page, count, target, paused, ready, mode, more]);

  if (!ready) return null;
  if (!more) return page > 1 && count > 0 && mode !== 'auto' ?
    <p className="py-6 text-center text-sm text-nf-secondary" role="status">End of results · {count} {count === 1 ? 'title' : 'titles'}</p> : null;
  return <div className="my-6 flex flex-wrap items-center justify-center gap-3">
    {paused && <span role="status" className="text-sm text-nf-secondary">No new matches in the last {DRY_PAGES} pages.</span>}
    <button ref={button} type="button" className="nf-btn-ghost" onClick={() => {
      setProgress({ page, count });
      setTarget(Math.max(count + 1, target));
    }}>{paused ? 'Keep searching' : label}</button>
  </div>;
}
