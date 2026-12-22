import { useCardMenu } from './RemoteMenus';
import { useSuggestionVisibility } from '../hooks/useSuggestionVisibility';
import { useEffect, useRef, useState } from 'react';
import { Info, Play } from 'lucide-react';
import FeaturedControls from '../components/home/FeaturedControls';
import type { SearchResult } from '../services/tmdb';
import type { RemoteItem } from './types';
import { Img, MyListButton, runtimeLabel, type RemoteWho } from './RemoteBits';
import { SaveButton, type Saved } from './RemoteSaved';
import RemoteTrailer from './RemoteTrailer';
import { RemoteScores } from './RemoteScores';
import { api, qs } from './api';
import { backdropSrcSet } from '../lib/images';

export type Slide = {
  local?: RemoteItem;
  title: SearchResult & { logo?: string | null };
  reason: string;
  resume?: boolean;
};

export function asTitle(i: RemoteItem): Slide['title'] {
  return { id: i.tmdbId ?? 0, kind: i.kind, title: i.title, poster: i.poster, backdrop: i.backdrop,
    year: i.year, overview: i.overview, logo: i.logo, genres: i.genres, voteAverage: 0 };
}

function Headline({ slide, who }: { slide: Slide; who: RemoteWho }) {
  const { local, title } = slide;
  const art = title.logo || local?.logo;
  const [loaded, setLogo] = useState<string>();
  const [failed, fail] = useState(false);
  // Resolve just the hero, even on a server that never opened Discover locally.
  useEffect(() => {
    if (art || local || !title.id) return;
    const controller = new AbortController();
    api<{ logo?: string }>('/catalog/logo' + qs({ profile: who.id, key: who.key, kind: title.kind, id: title.id }),
      { signal: controller.signal }).then(r => { if (!controller.signal.aborted) setLogo(r?.logo); }).catch(() => {});
    return () => controller.abort();
  }, [art, local, title.kind, title.id, who]);
  const logo = art || loaded;
  return <h1 className="nf-billboard-title line-clamp-2 max-w-full break-words">{logo && !failed ?
    <img src={logo} alt={title.title} onError={() => fail(true)}
      className="max-h-[min(15vh,9rem)] max-w-full object-contain object-center drop-shadow-lg lg:object-left" />
    : title.title}</h1>;
}

export default function RemoteFeatured({ slides, who, play, open, blocked, onListChange, saved, trailers = false }: {
  slides: Slide[]; who: RemoteWho; play: (key: string) => void; open: (slide: Slide) => void;
  trailers?: boolean; blocked?: boolean; onListChange?: (item: RemoteItem, added: boolean) => void; saved?: Saved;
}) {
  const root = useRef<HTMLElement>(null);
  const [watching, watch] = useState(false);
  const [index, move] = useState(0);
  const [rotating, rotate] = useState(() => !matchMedia('(prefers-reduced-motion: reduce)').matches);
  const count = slides.length;
  useEffect(() => {
    if (watching || !rotating || blocked || count < 2) return;
    const timer = setInterval(() => {
      const node = root.current;
      if (!node || document.hidden || node.getBoundingClientRect().bottom < 200 || node.contains(document.activeElement)) return;
      move(i => (i + 1) % count);
    }, 12000);
    return () => clearInterval(timer);
  }, [watching, rotating, blocked, count]);
  useSuggestionVisibility(root, slides[index % count]?.title.id ?? 0);
  const menu = useCardMenu();
  if (!count) return null;
  const slide = slides[index % count];
  const { title, local } = slide;
  const key = local?.key ?? title.kind + ':' + title.id;
  return <section ref={root} data-context-card="" onContextMenu={e => menu(e, local ?? title, () => open(slide))} aria-label="Featured titles" data-nav-hero="" className="nf-billboard nf-video-hero browse-hero tf-remote-hero"
      data-no-art={slides.every(s => !s.title.backdrop && !s.title.poster) || undefined}>
    {(title.backdrop || title.poster) && <Img key={key} eager src={title.backdrop || title.poster!} srcSet={backdropSrcSet(title.backdrop)} sizes="100vw"
        className="absolute inset-0 h-full w-full object-cover object-[center_25%]" />}
    <div className="absolute inset-0 bg-gradient-to-r from-black/70 via-black/15 to-transparent max-lg:hidden" />
    <div className="absolute inset-x-0 bottom-0 h-[66%] bg-gradient-to-t from-nf-bg via-nf-bg/35 to-transparent max-lg:h-[86%] max-lg:via-black/60" />
    <div className="nf-billboard-copy w-full">
      <div key={key} className="nf-fade flex w-full flex-col gap-3 max-lg:items-center">
        <p className="text-shadow line-clamp-1 border-l-4 border-nf-red pl-2.5 text-sm font-semibold lg:text-base">{slide.reason}</p>
        <Headline slide={slide} who={who} />
        <div className="text-shadow flex min-h-6 flex-wrap items-center gap-x-3 gap-y-1 text-sm font-semibold">
          <RemoteScores who={who} title={title.title} kind={title.kind} id={title.id} item={local} />
          {title.year && <span>{title.year}</span>}
          {local && <span>{runtimeLabel(local)}</span>}
          {local?.badges?.slice(0, 2).map(b =>
            <span key={b} className="hidden rounded border border-white/50 px-1.5 text-xs uppercase lg:block">{b}</span>)}
          {local?.certification && <span className="rounded border border-white/60 px-1 lg:hidden">{local.certification}</span>}
        </div>
        {title.overview && <p className="nf-billboard-overview">{title.overview}</p>}
      </div>
      <div className="flex flex-wrap items-center gap-2 lg:gap-3">
        {local && <button data-nav-autofocus="" className="nf-btn-play" onClick={() => play(local.key)}><Play size={21} fill="currentColor" />{slide.resume ? 'Resume' : 'Play'}</button>}
        <button data-nav-autofocus={local ? undefined : ''} className="nf-btn-info whitespace-nowrap" onClick={() => open(slide)}><Info size={23} /><span className="max-sm:hidden">More Info</span><span className="sm:hidden">Info</span></button>
        {trailers && title.id > 0 && <RemoteTrailer item={title} who={who} onWatch={watch} />}
        {local ? <MyListButton key={key} who={who} item={local} onChange={on => onListChange?.(local, on)} /> :
          saved && <SaveButton key={key} saved={saved} item={title} />}
      </div>
    </div>
    <div className="relative flex h-12 items-center">
      {local?.certification && <span className="absolute bottom-full right-0 mb-2 hidden rounded border border-white/50 bg-black/30 px-2 py-1 text-sm font-semibold lg:block">{local.certification}</span>}
      <FeaturedControls item="title" position={index % count} count={count} rotating={rotating} onRotate={rotate}
        move={step => move(i => (i + count + step) % count)} />
    </div>
  </section>;
}
