import { Children, isValidElement, useEffect, useRef, useState, type CSSProperties } from 'react';
import { Check, Info, Play, Plus } from 'lucide-react';
import { RemoteScores } from './RemoteScores';
import ProgressBar from '../components/common/ProgressBar';
import { backdropSrcSet } from '../lib/images';
import { Slider, useItemsPerRow } from '../components/common/Slider';
import { rowPosition } from './scrollMemory';
import { saveLocalTitle, useCardMenu } from './RemoteMenus';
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
      await saveLocalTitle(who, item, next);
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
      <button data-tv-secondary="" type="button" aria-disabled={busy || undefined} onClick={() => void toggle()} aria-pressed={on} className="nf-press flex flex-col items-center gap-1 text-xs text-white/85">
        {icon}
        My List
      </button>
    );
  return (
    <button data-tv-secondary="" type="button" aria-disabled={busy || undefined} onClick={() => void toggle()} aria-pressed={on} aria-label={on ? 'Remove from My List' : 'Add to My List'} title={on ? 'Remove from My List' : 'Add to My List'} className={`nf-press aria-disabled:cursor-not-allowed aria-disabled:opacity-50 ${labelled ? 'nf-btn-info w-full justify-center py-3 text-lg sm:w-auto sm:px-6' : 'nf-circle-btn h-12 w-12 shrink-0'}`}>
      {icon}
      {labelled && 'My List'}
    </button>
  );
}

type Cover = Pick<RemoteItem, 'title' | 'backdrop' | 'poster' | 'progress' | 'hint' | 'year'>
  & Partial<Pick<RemoteItem, 'logo' | 'genres' | 'watched' | 'badges' | 'certification' | 'imdbRating' | 'seasonCount' | 'runtime'>>
  & { voteAverage?: number };

export function CardInfo({ item }: { item: Cover }) {
  const score = item.imdbRating || item.voteAverage;
  const duration = item.seasonCount ? item.seasonCount + (item.seasonCount === 1 ? ' season' : ' seasons')
    : item.runtime ? item.runtime + ' min' : '';
  const badge = item.certification || item.badges?.[0];
  return <span aria-hidden className="tf-card-preview">
    <span className="flex items-center justify-between gap-2">
      <span className="line-clamp-2 text-sm font-bold leading-tight">{item.title}</span>
      <Info size={19} className="shrink-0 text-white/85" />
    </span>
    <span className="mt-1 flex items-center gap-2 whitespace-nowrap text-xs text-white/90">
      {!!score && score > 0 && <span className="font-semibold"><span className="text-amber-300">★</span> {score.toFixed(1)}</span>}
      {item.year && <span>{item.year}</span>}
      {badge && <span className="rounded-sm border border-white/50 px-1 text-[10px]">{badge}</span>}
      <span className="truncate">{duration || item.genres?.[0]}</span>
    </span>
  </span>;
}

/** Compact posters on phones, landscape title art on desktop. */
export function Poster({ item, onClick, landscape, className = 'w-28 sm:w-36 md:w-[calc(33.333%-5.34px)] lg:w-[calc(25%-6px)] 2xl:w-[calc(20%-6.4px)]' }: { landscape?: boolean; item: Cover & (RemoteItem | import('../services/tmdb').SearchResult); onClick: () => void; className?: string }) {
  const menu = useCardMenu();
  const art = landscape ? item.backdrop ?? item.poster : item.poster ?? item.backdrop;
  return (
    <button data-item-key={'key' in item ? item.key : undefined} data-context-card="" onContextMenu={e => menu(e, item, onClick)} onClick={onClick} className={`nf-press group min-w-0 shrink-0 rounded-md text-left focus-visible:outline-offset-2 ${className}`} aria-label={item.title}>
      <div data-tv-card="" className={`relative overflow-hidden rounded-md bg-white/[0.07] transition-shadow group-hover:ring-2 group-hover:ring-white/80 ${landscape ? "aspect-video" : "aspect-[2/3] md:aspect-video"}`}>
        {art && <picture>
          {item.backdrop && <source media="(min-width: 768px)" sizes="(min-width: 1280px) 20vw, 33vw" srcSet={backdropSrcSet(item.backdrop) ?? item.backdrop} />}
          <img src={art} loading="lazy" decoding="async" alt="" className="h-full w-full object-cover transition-transform duration-300 motion-safe:group-hover:scale-105" />
        </picture>}
        <div className={`absolute inset-0 items-end bg-gradient-to-t from-black/80 via-transparent to-transparent p-3 ${item.poster && !landscape ? 'hidden md:flex' : 'flex'}`}>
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
  const menu = useCardMenu();
  const art = item.backdrop ?? item.poster;
  return (
    <button data-item-key={item.key} data-context-card="" onContextMenu={e => menu(e, item, onClick)} onClick={onClick} className="nf-press group w-full rounded-md text-left" aria-label={`${item.title}${item.hint ? `, ${item.hint}` : ''}`}>
      <div data-tv-card="" className="relative aspect-video overflow-hidden rounded-md bg-white/[0.07] shadow-lg">
        {art && <Img src={art} srcSet={backdropSrcSet(item.backdrop)} sizes="(max-width: 640px) 70vw, 300px" alt="" className="h-full w-full object-cover" />}
        <div className="absolute inset-0 bg-gradient-to-t from-black/75 via-transparent to-transparent" />
        {item.logo ? (
          <Img src={item.logo} alt="" className="absolute bottom-3 left-3 max-h-9 max-w-[55%] object-contain object-left drop-shadow-[0_2px_6px_rgba(0,0,0,0.8)]" />
        ) : (
          <span className="absolute bottom-3 left-3 max-w-[70%] truncate text-sm font-bold">{item.title}</span>
        )}
        <CardInfo item={item} />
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
    {row.items.map(i => wide ? <WideCard key={i.key} item={i} onClick={() => open(i.key)} /> : <Poster className="w-full" key={i.key} item={i} onClick={() => open(i.key)} />)}
  </Shelf>;
}

export function Shelf({ title, scope, children }: {
  title: string; scope: string; index?: number; children: React.ReactNode;
}) {
  const perPage = useItemsPerRow();
  const items = Children.toArray(children);
  const key = scope + ':' + title;
  return <Slider key={key} title={title} count={items.length} shape="wide" perPage={perPage}
    savedPosition={rowPosition(key)} itemKey={i => {
      const item = items[i];
      return String(isValidElement(item) ? item.key ?? i : i);
    }} renderItem={i => items[i]} />;
}
