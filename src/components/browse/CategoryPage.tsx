import { useRatingPages } from '../../hooks/useRatingPages';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject, type ReactNode } from 'react';
import { ArrowLeft, RefreshCw } from 'lucide-react';
import type { DiscoveryShelf } from '../../hooks/useDiscovery';
import type { SearchResult } from '../../services/tmdb';
import { useSectionState } from '../../lib/sectionMemory';
import { errorMessage } from '../../lib/errors';
import Dropdown from '../common/Dropdown';
import PosterGrid from '../common/PosterGrid';
import { LoadingState } from '../common/States';
import { BrowseSearch } from './BrowseNav';

type Page = { items: SearchResult[]; pages: number };
// The initial request is shared between the end of the carousel and See all.
// A new recommendation snapshot gets its own results, including new exclusions.
const firstPages = new WeakMap<DiscoveryShelf, Promise<Page>>();
export function prefetchShelf(row: DiscoveryShelf) {
  if (!row.loadPage || firstPages.has(row)) return;
  const pending = row.loadPage(1);
  firstPages.set(row, pending);
  void pending.catch(() => firstPages.delete(row));
}

interface Results extends Page { page: number; more: boolean }
const cache = new WeakMap<DiscoveryShelf, Results>();

export default function CategoryPage({ shelf, back, onBack, renderItem, blocked }: {
  shelf: DiscoveryShelf; back: RefObject<HTMLButtonElement>; onBack: () => void; renderItem: (item: SearchResult) => ReactNode; blocked: boolean;
}) {
  const [genre, setGenre] = useSectionState('category:' + shelf.key + ':genre', '');
  const [year, setYear] = useSectionState('category:' + shelf.key + ':year', 0);
  const [rating, setRating] = useSectionState('category:' + shelf.key + ':rating', 0);
  const [sort, setSort] = useSectionState('category:' + shelf.key + ':sort', 'recommended');
  const [query, setQuery] = useSectionState('category:' + shelf.key + ':categoryQuery', '');
  const [result, setResult] = useState(() => cache.get(shelf) ?? { items: shelf.items, pages: 1, page: 0, more: !!shelf.loadPage });
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [emptyPages, setEmptyPages] = useState(0);
  const sentinel = useRef<HTMLDivElement>(null);
  const current = useRef<DiscoveryShelf>();
  const pending = useRef<Promise<Page>>();
  const filtered = !!(query.trim() || genre || year || rating);
  const items = useMemo(() => {
    const term = query.trim().toLocaleLowerCase();
    const list = result.items.filter(i => (!genre || i.genres?.includes(genre)) && (!year || i.year === year)
      && (!rating || i.voteAverage >= rating) && (!term || i.title.toLocaleLowerCase().includes(term)));
    if (sort === 'rating') list.sort((a, b) => b.voteAverage - a.voteAverage);
    if (sort === 'year') list.sort((a, b) => (b.year ?? 0) - (a.year ?? 0));
    if (sort === 'name') list.sort((a, b) => a.title.localeCompare(b.title));
    return list;
  }, [result, genre, year, rating, sort, query]);
  const genres = useMemo(() => [...new Set(result.items.flatMap(i => i.genres ?? []))].sort(), [result]);
  const years = useMemo(() => [...new Set(result.items.flatMap(i => i.year ? [i.year] : []))].sort((a,b) => b - a), [result]);
  const change = <T,>(set: (value: T) => void) => (value: T) => {
    set(value);
    window.scrollTo({ top: 0, behavior: 'instant' });
  };
  useLayoutEffect(() => {
    current.current = shelf;
    setResult(cache.get(shelf) ?? { items: shelf.items, pages: 1, page: 0, more: !!shelf.loadPage });
    setError(''); setEmptyPages(0); setLoading(false);
    return () => { current.current = undefined; pending.current = undefined; };
  }, [shelf]);

  const load = async () => {
    if (!shelf.loadPage || !result.more || pending.current || current.current !== shelf || blocked) return;
    setLoading(true); setError('');
    const page = result.page + 1;
    if (page === 1) prefetchShelf(shelf);
    const job = page === 1 ? firstPages.get(shelf)! : shelf.loadPage(page);
    pending.current = job;
    try {
      const data = await job;
      if (pending.current !== job || current.current !== shelf) return;
      const seen = new Set(result.items.map(i => i.id));
      const additions = data.items.filter(i => !seen.has(i.id) && seen.add(i.id));
      const next = { items: [...result.items, ...additions], pages: data.pages, page, more: page < data.pages };
      cache.set(shelf, next);
      setResult(next);
      setEmptyPages(n => additions.length ? 0 : n + 1);
    } catch (e) {
      if (pending.current === job) setError(errorMessage(e));
    } finally {
      if (pending.current === job) { pending.current = undefined; setLoading(false); }
    }
  };
  const moreRatings = useRatingPages(rating ? JSON.stringify([shelf.key, query, genre, year, rating]) : '',
    result.page, items.length, !loading && !error && !blocked && result.more && result.page > 0, load);
  const auto = !filtered && sort === 'recommended' && emptyPages < 3 && typeof IntersectionObserver !== 'undefined';
  useEffect(() => {
    if (loading || error || blocked || !result.more) return;
    if (result.page === 0) { void load(); return; }
    const node = sentinel.current;
    if (!node || !auto) return;
    const observer = new IntersectionObserver(entries => {
      if (entries.some(e => e.isIntersecting)) void load();
    }, { rootMargin: '0px 0px 1250px 0px' });
    observer.observe(node);
    return () => observer.disconnect();
  }, [shelf, result, auto, loading, blocked, error]);

  // Keep the browser from following the loading indicator as each batch lands.
  return <section className="px-[4%] pt-7 [overflow-anchor:none]">
    <button type="button" ref={back} onClick={onBack} className="mb-5 flex items-center gap-2 text-sm text-nf-secondary hover:text-white">
      <ArrowLeft className="h-4 w-4" />Back to Discover
    </button>
    <div className="mb-6 flex flex-wrap items-center justify-between gap-4">
      <h1 className="text-3xl font-bold">{shelf.title}</h1>
      <BrowseSearch value={query} onChange={setQuery} ariaLabel="Search this category" placeholder="Search this category" />
    </div>
    <div className="mb-6 flex flex-wrap items-center gap-3">
      <Dropdown ariaLabel="Genre" value={genre} onChange={change(setGenre)} options={[{ value: '', label: 'All genres' }, ...genres.map(value => ({ value, label: value }))]} />
      <Dropdown ariaLabel="Release year" value={year} onChange={change(setYear)} options={[{ value: 0, label: 'Any year' }, ...years.map(value => ({ value, label: String(value) }))]} />
      <Dropdown ariaLabel="Minimum rating" value={rating} onChange={change(setRating)} options={[0,6,7,8,9].map(value => ({ value, label: value ? value + '+ on TMDB' : 'Any rating' }))} />
      {filtered && <button className="text-sm text-nf-secondary hover:text-white" onClick={() => { setGenre(''); setRating(0); setYear(0); setQuery(''); }}>Clear filters</button>}
      <Dropdown className="ml-auto" ariaLabel="Sort by" value={sort} onChange={change(setSort)} options={[
        { value: 'recommended', label: 'Recommended' }, { value: 'rating', label: 'Highest rated' },
        { value: 'year', label: 'Newest first' }, { value: 'name', label: 'Title A–Z' },
      ]} />
    </div>
    {(filtered || sort !== 'recommended') && <p className="mb-4 text-sm text-nf-secondary">{items.length} of {result.items.length} loaded titles</p>}
    <PosterGrid landscape completeRows={result.more && auto && !error} items={items} itemKey={i => String(i.id)} renderItem={renderItem} />
    {!items.length && !loading && <p className="py-10 text-center text-nf-secondary">No matching titles on these pages.</p>}
    {result.more && <div ref={sentinel} className="flex min-h-24 items-center justify-center gap-3">
      {loading ? <LoadingState inline label="Loading titles…" /> : <>
        {error && <p role="alert" className="text-sm text-nf-secondary">{error}</p>}
        {(!auto || error) && <button className="nf-btn-ghost" onClick={rating && !error ? moreRatings : load}>
          {error ? <><RefreshCw className="h-4 w-4" />Retry</> : 'Load more titles'}
        </button>}
      </>}
    </div>}
  </section>;
}
