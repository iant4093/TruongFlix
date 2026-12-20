import RankNumber from '../components/common/RankNumber';
import { BrowseTabs } from '../components/browse/BrowseNav';
import Dropdown from '../components/common/Dropdown';
import { useMemo } from 'react';
import { LayoutGrid, Rows3 } from 'lucide-react';
import { Poster, Row, Shelf, type RemoteWho } from './RemoteBits';
import RemoteFeatured, { asTitle } from './RemoteFeatured';
import type { RemoteItem, RemoteLibrary, RemoteRow } from './types';

export const defaultView = { grid: false, sort: 'Title', filter: 'All titles', genre: '', limit: 60 };
type View = typeof defaultView;
type Section = 'home' | 'movies' | 'tv';
const uhd = (i: RemoteItem) => i.badges?.some(b => /4K|HDR|Dolby Vision/i.test(b));
const score = (i: RemoteItem) => i.imdbRating ?? 0;

export function librarySection(lib: RemoteLibrary, tab: Section) {
  const kind = tab === 'home' ? null : tab === 'tv' ? 'tv' : 'movie';
  const all = kind ? lib.all.filter(i => i.kind === kind) : lib.all;
  const genres = new Map<string, RemoteItem[]>();
  for (const item of all) {
    for (const genre of item.genres) {
      const group = genres.get(genre);
      if (group) group.push(item);
      else genres.set(genre, [item]);
    }
  }
  const rows: RemoteRow[] = [];
  const seen = new Set<string>();
  const add = (title: string, items: RemoteItem[]) => {
    const key = items.map(i => i.key).sort().join(',');
    if (!items.length || seen.has(key)) return;
    seen.add(key);
    rows.push({ title, items: items.slice(0, 40) });
  };
  const from = (title: string) => lib.rows.find(r => r.title === title)?.items.filter(i => !kind || i.kind === kind) ?? [];
  const continuing = from('Continue Watching');
  if (continuing.length) rows.push({ title: 'Continue Watching', items: continuing });
  add('Recently Added', from('Recently Added'));
  add('My List', from('My List'));
  if (!kind) {
    add('Movies', from('Movies'));
    add('TV Shows', from('TV Shows'));
  }
  add('4K & HDR', all.filter(uhd));
  for (const [name, items] of [...genres].sort((a,b) => b[1].length - a[1].length).slice(0, 8)) {
    if (items.length > 2) add(name, items);
  }
  const top = all.filter(i => score(i) > 0).sort((a,b) => score(b) - score(a)).slice(0, 10);
  const art = all.filter(i => i.backdrop);
  const hero = lib.featured && (!kind || lib.featured.kind === kind) ? lib.featured : art[0] || all[0];
  const slides = hero ? [hero, ...art.filter(i => i.key !== hero.key).slice(0, 4)].map(local => ({
    title: asTitle(local), local, reason: local.genres.slice(0, 3).join(' · ') || 'In your library',
    resume: continuing.some(i => i.key === local.key && !!i.progress),
  })) : [];
  return { rows, all, top, slides, genres: [...genres.keys()].sort() };
}

export default function Library({ lib, tab, view, change, who, open, play, onListChange, switchTab }: {
  lib: RemoteLibrary; tab: Section; view: View; change: (next: View) => void; who: RemoteWho;
  open: (key: string) => void; play: (key: string) => void; onListChange: (item: RemoteItem, value: boolean) => void;
  switchTab: (tab: Section) => void;
}) {
  const { rows, all, top, slides, genres } = useMemo(() => librarySection(lib, tab), [lib, tab]);
  const { grid, sort, filter, genre, limit } = view;
  const patch = (updates: Partial<View>) => change({ ...view, limit: 60, ...updates });
  const results = useMemo(() => {
    if (!grid) return [];
    return all.filter(i => (!genre || i.genres.includes(genre)) && (
      filter === 'Unwatched' ? !i.watched : filter === 'Watched' ? i.watched :
        filter === '4K & HDR' ? uhd(i) : filter === 'My List' ? i.myList : true
    )).sort((a, b) => (sort === 'Highest rated' ? score(b) - score(a) :
      sort === 'Newest releases' ? (b.year ?? 0) - (a.year ?? 0) : 0) || a.title.localeCompare(b.title));
  }, [grid, all, genre, filter, sort]);
  const hero = !grid && !!slides.length;
  return <>
    {hero && <RemoteFeatured who={who} slides={slides} play={play} open={({ local }) => local && open(local.key)} onListChange={onListChange} />}
    <div className={'relative z-10 flex flex-wrap items-center justify-between gap-3 px-4 pb-5 pt-3 md:px-[4%] ' + (hero ? 'lg:-mt-24 lg:pt-0' : '')}>
      <div data-nav-row="">
        <BrowseTabs<Section> ariaLabel="Library section" value={tab} onChange={switchTab} options={[
          { value: 'home', label: 'All' }, { value: 'movies', label: 'Movies' }, { value: 'tv', label: 'TV Shows' },
        ]} />
      </div>
      <button aria-label={grid ? 'Shelves' : 'All titles'} className="nf-btn-ghost max-sm:size-10 max-sm:!p-0" onClick={() => { patch({ grid: !grid }); window.scrollTo({ top: 0, behavior: 'instant' }); }}>
        {grid ? <><Rows3 size={17} /><span className="max-sm:hidden">Shelves</span></> : <><LayoutGrid size={17} /><span className="max-sm:hidden">All titles</span></>}
      </button>
    </div>
    {grid ? <section className="space-y-4 px-4 md:px-[4%]">
      <div className="flex flex-wrap items-center gap-2">
        <Dropdown ariaLabel="Genre" value={genre} onChange={value => patch({ genre: value })}
          options={[{ value: '', label: 'All genres' }, ...genres.map(label => ({ value: label, label }))]} />
        <Dropdown ariaLabel="Show" value={filter} onChange={value => patch({ filter: value })}
          options={['All titles', 'Unwatched', 'Watched', 'My List', '4K & HDR'].map(label => ({ value: label, label }))} />
        <Dropdown ariaLabel="Sort by" value={sort} onChange={value => patch({ sort: value })}
          options={['Title', 'Highest rated', 'Newest releases'].map(label => ({ value: label, label }))} />
        <span role="status" className="ml-auto text-sm text-white/70">{results.length} {results.length === 1 ? 'title' : 'titles'}</span>
      </div>
      <div className="grid grid-cols-3 gap-3 sm:grid-cols-5 md:grid-cols-3 lg:grid-cols-4 2xl:grid-cols-5">
        {results.slice(0, limit).map(item => <Poster key={item.key} item={item} className="w-full" onClick={() => open(item.key)} />)}
      </div>
      {!results.length && <button className="nf-btn-info" onClick={() => change({ ...defaultView, grid: true })}>Reset filters</button>}
      {results.length > limit && <button className="nf-btn-info" onClick={() => patch({ limit: limit + 60 })}>Show more</button>}
    </section> : <>
      {!all.length && <p className="p-[4%] text-white/70">No titles in this section yet.</p>}
      {rows.slice(0,2).map(row => <Row key={row.title} row={row} open={open} scope={tab} />)}
      {top.length >= 5 && <Shelf title={'Top ' + top.length + ' in your library'} scope={tab}>
        {top.map((item, i) =>
          <button key={item.key} aria-label={item.title} onClick={() => open(item.key)}
            className="relative flex aspect-[1.42] w-[48%] shrink-0 items-stretch rounded-md sm:w-[31%] lg:w-[20%] 2xl:w-[16%]">
            <div className="relative w-1/2"><RankNumber rank={i + 1} /></div>
            <div data-tv-card="" className="relative -ml-[4%] w-1/2 overflow-hidden rounded-md bg-neutral-800">
              {item.poster || item.backdrop ? <img src={item.poster || item.backdrop!} loading="lazy" alt="" className="size-full object-cover" /> : item.title}
            </div>
          </button>)}
      </Shelf>}
      {rows.slice(2).map(row => <Row key={row.title} row={row} open={open} scope={tab} />)}
    </>}
  </>;
}
