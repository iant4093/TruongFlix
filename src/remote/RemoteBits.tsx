import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { Check, ChevronLeft, ChevronRight, Play, Plus } from 'lucide-react';
import { RemoteScores } from './RemoteScores';
import ProgressBar from '../components/common/ProgressBar';
import { backdropSrcSet } from '../lib/images';
import { useRowScroll } from './scrollMemory';
import { api } from './api';
import type { RemoteItem, RemoteRow } from './types';

/** The pieces the browser app's screens are built from: images, cards, rows, the billboard. */

export type RemoteWho = { id: number; key?: string };

/** An image that fades in once it has loaded (instead of drawing in line by line). */
export function Img({ src, srcSet, sizes, alt = '', className = '', eager = false, style }: { src: string; srcSet?: string; sizes?: string; alt?: string; className?: string; eager?: boolean; style?: CSSProperties }) {
  const ref = useRef<HTMLImageElement>(null);
  const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    setLoaded(!!ref.current?.complete && ref.current.naturalWidth > 0);
  }, [src]);
  return (
    <img
      ref={ref}
      src={src}
      srcSet={srcSet}
      sizes={srcSet ? sizes : undefined}
      alt={alt}
      loading={eager ? 'eager' : 'lazy'}
      decoding="async"
      draggable={false}
      onLoad={() => setLoaded(true)}
      style={style}
      className={`nf-img ${loaded ? 'nf-loaded' : ''} ${className}`}
    />
  );
}

const stinger = (s: RemoteItem['stinger']) => (s === 'during' ? 'Scene during the credits' : s === 'after' ? 'Scene after the credits' : s === 'both' ? 'Scenes during & after the credits' : null);

export function runtimeLabel(item: RemoteItem): string | null {
  if (item.kind === 'tv') return item.seasonCount ? `${item.seasonCount} Season${item.seasonCount === 1 ? '' : 's'}` : null;
  if (!item.runtime) return null;
  const h = Math.floor(item.runtime / 60);
  return h ? `${h}h ${item.runtime % 60}m` : `${item.runtime}m`;
}

/** Year · rating · length · scores · picture and sound badges, like the desktop's detail line. */
export function MetaLine({ who, item, className = '', badges = true }: { who: RemoteWho; item: RemoteItem; className?: string; badges?: boolean }) {
  return (
    <div className={`flex flex-wrap items-center gap-x-2.5 gap-y-1.5 text-sm text-white/75 ${className}`}>
      <RemoteScores who={who} kind={item.kind} id={item.tmdbId} item={item} />
      {item.year && <span>{item.year}</span>}
      {item.certification && <span className="rounded-[3px] border border-white/40 px-1 text-xs leading-4">{item.certification}</span>}
      {runtimeLabel(item) && <span>{runtimeLabel(item)}</span>}
      {badges &&
        item.badges?.slice(0, 4).map((b) => (
          <span key={b} className="whitespace-nowrap rounded-[3px] border border-white/40 px-[5px] text-[10px] font-medium uppercase leading-4 tracking-wide text-white/85">
            {b}
          </span>
        ))}
    </div>
  );
}

export function StingerNote({ item }: { item: RemoteItem }) {
  const text = stinger(item.stinger ?? null);
  return text ? <span className="text-xs text-[#ffd76a]">✦ {text}</span> : null;
}

/** Adds or removes a title from My List on the PC; the icon morphs between + and ✓. */
export function MyListButton({ who, item, round = false, labelled = false, onChange }: { who: RemoteWho; item: RemoteItem; round?: boolean; labelled?: boolean; onChange?: (on: boolean) => void }) {
  const [on, setOn] = useState(!!item.myList);
  const [busy, setBusy] = useState(false);
  useEffect(() => setOn(!!item.myList), [item.myList, item.key]);
  const toggle = async () => {
    if (busy) return;
    const next = !on;
    setBusy(true);
    setOn(next);
    try {
      await api('/mylist', { body: { profile: who.id, key: who.key, kind: item.kind, id: Number(item.key.split('-')[1]), value: next } });
      item.myList = next;
      onChange?.(next);
    } catch {
      setOn(!next);
    } finally {
      setBusy(false);
    }
  };
  const icon = (
    <span className="relative inline-block h-6 w-6">
      <Plus className={`absolute inset-0 h-6 w-6 transition-[opacity,transform] duration-200 ${on ? 'rotate-90 scale-50 opacity-0' : 'opacity-100'}`} />
      <Check className={`absolute inset-0 h-6 w-6 transition-[opacity,transform] duration-200 ${on ? 'opacity-100' : '-rotate-90 scale-50 opacity-0'}`} />
    </span>
  );
  if (round)
    return (
      <button type="button" disabled={busy} onClick={() => void toggle()} aria-pressed={on} className="nf-press flex flex-col items-center gap-1 text-xs text-white/85">
        {icon}
        My List
      </button>
    );
  return (
    <button type="button" disabled={busy} onClick={() => void toggle()} aria-pressed={on} aria-label={on ? 'Remove from My List' : 'Add to My List'} title={on ? 'Remove from My List' : 'Add to My List'} className={labelled ? 'nf-press nf-btn-info w-full justify-center py-3 text-lg sm:w-auto sm:px-6' : 'nf-press nf-circle-btn h-12 w-12 shrink-0'}>
      {icon}
      {labelled && 'My List'}
    </button>
  );
}

type Cover = Pick<RemoteItem, 'title' | 'backdrop' | 'poster' | 'progress' | 'hint' | 'year'>
  & Partial<Pick<RemoteItem, 'logo' | 'genres' | 'watched' | 'badges'>>;

export function CardInfo({ item }: { item: Cover }) {
  const detail = [item.year, item.genres?.[0], item.badges?.[0]].filter(Boolean).join(' · ');
  return detail ? <span aria-hidden className="pointer-events-none absolute inset-x-0 top-0 hidden truncate bg-gradient-to-b from-black/90 to-transparent px-3 pb-5 pt-2 pr-9 text-xs font-semibold text-white opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100 md:block">
    {detail}
  </span> : null;
}

/** Compact posters on phones, landscape title art on desktop. */
export function Poster({ item, onClick, className = 'w-28 sm:w-36 md:w-[calc(33.333%-5.34px)] lg:w-[calc(25%-6px)] 2xl:w-[calc(20%-6.4px)]' }: { item: Cover; onClick: () => void; className?: string }) {
  const art = item.poster ?? item.backdrop;
  return (
    <button onClick={onClick} className={`nf-press group min-w-0 shrink-0 rounded-md text-left focus-visible:outline-offset-2 ${className}`} aria-label={item.title}>
      <div data-tv-card="" className="relative aspect-[2/3] overflow-hidden rounded-md bg-white/[0.07] transition-shadow group-hover:ring-2 group-hover:ring-white/80 md:aspect-video">
        {art && <picture>
          {item.backdrop && <source media="(min-width: 768px)" sizes="(min-width: 1280px) 20vw, 33vw" srcSet={backdropSrcSet(item.backdrop) ?? item.backdrop} />}
          <img src={art} loading="lazy" decoding="async" alt="" className="h-full w-full object-cover transition-transform duration-300 motion-safe:group-hover:scale-105" />
        </picture>}
        <div className={`absolute inset-0 items-end bg-gradient-to-t from-black/80 via-transparent to-transparent p-3 ${item.poster ? 'hidden md:flex' : 'flex'}`}>
          {item.logo && art ? <Img src={item.logo} alt={item.title} className="max-h-[40%] max-w-[66%] object-contain object-left drop-shadow-lg" />
            : <span className="text-shadow line-clamp-2 text-sm font-bold">{item.title}</span>}
        </div>
        <CardInfo item={item} />
        {item.watched && <span title="Watched" className="absolute right-2 top-2 rounded-full bg-black/75 p-1"><Check size={14} /></span>}
        {item.progress != null && <ProgressBar value={item.progress} height={3} className="absolute inset-x-0 bottom-0" />}
      </div>
      {item.hint && <div className="mt-1 truncate text-xs text-nf-secondary">{item.hint}</div>}
    </button>
  );
}

/** A wide card (Continue Watching): the backdrop, the title's logo, progress and what's next. */
export function WideCard({ item, onClick }: { item: RemoteItem; onClick: () => void }) {
  const art = item.backdrop ?? item.poster;
  return (
    <button onClick={onClick} className="nf-press w-64 shrink-0 rounded-md text-left transition-shadow hover:ring-2 hover:ring-white/80 sm:w-72 md:w-[calc(33.333%-5.34px)] lg:w-[calc(25%-6px)] 2xl:w-[calc(20%-6.4px)]" aria-label={`${item.title}${item.hint ? `, ${item.hint}` : ''}`}>
      <div data-tv-card="" className="relative aspect-video overflow-hidden rounded-md bg-white/[0.07] shadow-lg">
        {art && <Img src={art} srcSet={backdropSrcSet(item.backdrop)} sizes="(max-width: 640px) 70vw, 300px" alt="" className="h-full w-full object-cover" />}
        <div className="absolute inset-0 bg-gradient-to-t from-black/75 via-transparent to-transparent" />
        {item.logo ? (
          <Img src={item.logo} alt="" className="absolute bottom-3 left-3 max-h-9 max-w-[55%] object-contain object-left drop-shadow-[0_2px_6px_rgba(0,0,0,0.8)]" />
        ) : (
          <span className="absolute bottom-3 left-3 max-w-[70%] truncate text-sm font-bold">{item.title}</span>
        )}
        <span className="absolute bottom-2.5 right-2.5 flex h-8 w-8 items-center justify-center rounded-full border border-white/70 bg-black/40">
          <Play className="ml-0.5 h-4 w-4 fill-white" strokeWidth={0} />
        </span>
        {item.progress != null && <ProgressBar value={item.progress} height={3} className="absolute inset-x-0 bottom-0" />}
      </div>
      {item.hint && <div className="mt-1.5 truncate text-xs text-nf-secondary">{item.hint}</div>}
    </button>
  );
}

/** A titled, sideways-scrolling row that rises in; Continue Watching uses wide cards. */
export function Row({ row, open, scope, index = 0 }: { row: RemoteRow; open: (key: string) => void; scope: string; index?: number }) {
  const wide = row.title === 'Continue Watching';
  return <Shelf title={row.title} scope={scope} index={index}>
    {row.items.map(i => wide ? <WideCard key={i.key} item={i} onClick={() => open(i.key)} /> : <Poster key={i.key} item={i} onClick={() => open(i.key)} />)}
  </Shelf>;
}

export function Shelf({ title, scope, index = 0, children }: {
  title: string; scope: string; index?: number; children: React.ReactNode;
}) {
  const memory = useRowScroll(`${scope}:${title}`);
  const [edges, setEdges] = useState({ left: false, right: false });
  const measure = () => {
    const el = memory.ref.current;
    if (!el) return;
    const left = el.scrollLeft > 1, right = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
    setEdges(prev => prev.left === left && prev.right === right ? prev : { left, right });
  };
  useEffect(() => {
    measure();
    if (!memory.ref.current || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(memory.ref.current);
    return () => observer.disconnect();
  }, [children]);
  const move = (direction: number) => {
    const el = memory.ref.current;
    if (el) el.scrollBy({ left: direction * el.clientWidth * .9,
      behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' });
  };
  return (
    <section className="nf-rise relative mb-6 md:mb-9" style={{ animationDelay: `${Math.min(index, 6) * 45}ms` }}>
      <h2 className="mb-2 px-4 text-lg font-bold md:px-[4%] md:text-xl 2xl:text-2xl">{title}</h2>
      <div className="group/shelf relative">
        <div ref={memory.ref} onScroll={() => { memory.onScroll(); measure(); }}
          data-nav-row="" className="flex gap-2 overflow-x-auto overflow-y-hidden scroll-px-4 px-4 py-1 [scrollbar-width:none] max-md:snap-x md:scroll-px-[4%] md:px-[4%] [&>*]:snap-start">
          {children}
        </div>
        {(['left', 'right'] as const).map(side => edges[side] && <button type="button" key={side} data-nav-skip=""
          aria-label={`${side === 'left' ? 'Previous' : 'Next'} titles in ${title}`}
          onClick={() => move(side === 'left' ? -1 : 1)}
          className={`absolute inset-y-1 hidden w-[4%] min-w-10 place-items-center bg-black/60 opacity-0 transition-opacity group-hover/shelf:opacity-100 focus-visible:opacity-100 md:grid ${side === 'left' ? 'left-0' : 'right-0'}`}>
          {side === 'left' ? <ChevronLeft /> : <ChevronRight />}
        </button>)}
      </div>
    </section>
  );
}
