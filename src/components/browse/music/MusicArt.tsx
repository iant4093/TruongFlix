import { contextActions, copyText } from '../../../lib/contextActions';
import { Children, isValidElement, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { Check, Download, Music } from 'lucide-react';
import { MusicCatalogClient } from './CatalogClient';
import { sizedCover, type CatalogAlbum, type CatalogArtist } from '../../../services/musicCatalog';
import type { AlbumJob } from '../../../services/musicDownloads';
import { FadeImage } from '../../common/Artwork';
import { Slider, useItemsPerRow } from '../../common/Slider';
import { useSectionState } from '../../../lib/sectionMemory';
import { Bone } from '../../common/Skeleton';

const fromAppleCdn = (url: string) => /^https:\/\/[a-z0-9-]+\.mzstatic\.com\//.test(url);

/** Appears once near the screen, so long rows only load what you scroll to. */
function useNear<T extends HTMLElement>(eager: boolean) {
  const ref = useRef<T>(null);
  // Without IntersectionObserver (old web views, tests) everything loads at once.
  const [near, setNear] = useState(eager || typeof IntersectionObserver === 'undefined');
  useEffect(() => {
    if (near || !ref.current) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) {
        setNear(true);
        observer.disconnect();
      }
    }, { rootMargin: '300px' });
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, [near]);
  return [ref, near] as const;
}

/**
 * A square cover. Apple's artwork loads straight from its image CDN at the size shown (`px`);
 * anything else goes through the app's artwork cache.
 */
export function CoverArt({ url, alt = '', className = '', eager = false, rounded = 'rounded-md', px = 400 }: { url: string | null; alt?: string; className?: string; eager?: boolean; rounded?: string; px?: number }) {
  const [ref, near] = useNear<HTMLDivElement>(eager);
  const { cachedCover } = useContext(MusicCatalogClient);
  const [src, setSrc] = useState('');
  useEffect(() => {
    setSrc('');
    if (!url || !near) return;
    if (fromAppleCdn(url)) {
      setSrc(sizedCover(url, px) ?? '');
      return;
    }
    if (!cachedCover) return;
    let alive = true;
    void cachedCover(url)
      .then((path) => alive && setSrc(path))
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [url, near, px, cachedCover]);
  return (
    <div ref={ref} className={`relative aspect-square overflow-hidden bg-gradient-to-br from-[#3a3a3c] to-[#1c1c1e] ${rounded} ${className}`}>
      {src ? (
        <FadeImage src={src} alt={alt} eager={eager} className="absolute inset-0 h-full w-full" onError={() => setSrc('')} />
      ) : (
        <div className="absolute inset-0 flex items-center justify-center text-white/25">
          <Music className="h-1/3 w-1/3" strokeWidth={1.5} />
        </div>
      )}
    </div>
  );
}

/** A soft colour per name, behind an artist's initials while (or when no) photo shows. */
export function nameHue(name: string) {
  let h = 0;
  for (const c of name) h = (h * 31 + c.charCodeAt(0)) % 360;
  return h;
}

export const initials = (name: string) =>
  name
    .replace(/^the\s+/i, '')
    .split(/\s+/)
    .slice(0, 2)
    .map((w) => w[0]?.toUpperCase() ?? '')
    .join('');

/** An artist's photo in a circle, or their initials on a colour of their own. */
export function ArtistPortrait({ artist, className = '', px = 300, eager = false }: { artist: CatalogArtist; className?: string; px?: number; eager?: boolean }) {
  const [ref, near] = useNear<HTMLSpanElement>(eager);
  const { artistPhoto } = useContext(MusicCatalogClient);
  const [photo, setPhoto] = useState<string | null>(null);
  useEffect(() => {
    if (!near) return;
    let alive = true;
    void artistPhoto(artist.id).then((url) => alive && setPhoto(url ? sizedCover(url, px) : null)).catch(() => {});
    return () => {
      alive = false;
    };
  }, [artist.id, near, px]);
  const hue = nameHue(artist.name);
  return (
    <span
      ref={ref}
      className={`relative flex aspect-square items-center justify-center overflow-hidden rounded-full font-bold text-white/90 ${className}`}
      style={{ background: `radial-gradient(circle at 30% 25%, hsl(${hue} 55% 52%), hsl(${(hue + 40) % 360} 45% 22%))` }}
      aria-hidden
    >
      {initials(artist.name)}
      {photo && <FadeImage src={photo} alt="" className="absolute inset-0 h-full w-full" onError={() => setPhoto(null)} />}
    </span>
  );
}

export function ArtistBubble({ artist, onOpen }: { artist: CatalogArtist; onOpen: (artist: CatalogArtist) => void }) {
  return (
    <button type="button" onClick={() => onOpen(artist)} onContextMenu={event => contextActions(event, artist.name, [
      { label: 'View artist', icon: Music, onSelect: () => onOpen(artist) },
      copyText(artist.name, 'Copy artist name'),
    ])} className="group flex w-full min-w-0 flex-col items-center gap-3 text-center outline-none" title={artist.name}>
      <ArtistPortrait artist={artist} className="nf-poster w-full max-w-40 text-3xl shadow-lg motion-safe:transition-transform motion-safe:group-hover:scale-[1.025]" />
      <span className="line-clamp-2 text-sm font-semibold leading-tight">{artist.name}</span>
    </button>
  );
}

export interface TileState {
  owned: boolean;
  job?: Pick<AlbumJob, 'state' | 'total' | 'bytes'>;
}

/** An album: square cover, title and artist, with "in your library" and download progress. */
export function AlbumTile({ album, state, onOpen, rank, className = '' }: { album: CatalogAlbum; state?: TileState; onOpen: (album: CatalogAlbum) => void; rank?: number; className?: string }) {
  const job = state?.job;
  const busy = !!job && !['done', 'failed', 'cancelled'].includes(job.state);
  const progress = job && job.total > 0 ? Math.min(1, job.bytes / job.total) : 0;
  return (
    <button type="button" onClick={() => onOpen(album)} onContextMenu={event => contextActions(event, album.title, [
      { label: 'View album', icon: Music, onSelect: () => onOpen(album) },
      copyText(album.title, 'Copy album title'),
      copyText(album.artist, 'Copy artist name'),
    ])} className={`group block min-w-0 text-left outline-none ${className}`} title={`${album.title} · ${album.artist}`}>
      <div className="nf-poster relative rounded-md motion-safe:transition-transform motion-safe:duration-150 motion-safe:group-hover:-translate-y-0.5">
        <CoverArt url={album.cover} className="shadow-[0_8px_24px_rgba(0,0,0,0.45)] transition duration-150 group-hover:brightness-110" />
        {rank != null && <span className="absolute bottom-1.5 left-2 text-4xl font-black leading-none text-white drop-shadow-[0_2px_6px_rgba(0,0,0,0.85)]">{rank}</span>}
        {state?.owned ? (
          <span className="absolute right-1.5 top-1.5 flex h-6 w-6 items-center justify-center rounded-full bg-black/70 text-emerald-300" title="In your library">
            <Check className="h-3.5 w-3.5" strokeWidth={3} />
            <span className="sr-only">In your library</span>
          </span>
        ) : busy ? (
          <span className="absolute right-1.5 top-1.5 flex h-6 items-center gap-1 rounded-full bg-black/75 px-2 text-[11px] font-semibold" title="Downloading">
            <Download className="h-3 w-3" />
            {job.state === 'downloading' ? `${Math.round(progress * 100)}%` : '…'}
          </span>
        ) : null}
      </div>
      <p className="mt-2 truncate text-sm font-semibold">
        {album.explicit && <span className="mr-1.5 inline-flex h-4 w-4 translate-y-[-1px] items-center justify-center rounded-sm bg-white/25 align-middle text-[10px] font-bold" title="Explicit">E</span>}
        {album.title}
      </p>
      <p className="truncate text-xs text-white/55">
        {album.artist}
        {album.year ? ` · ${album.year}` : ''}
      </p>
    </button>
  );
}

/** The shared slider remembers horizontal position and handles trackpads and TV remotes. */
export function Shelf({ title, subtitle, children, loading, empty, round, songs, onSeeAll, memoryKey }: {
  title: string; subtitle?: string; children: ReactNode; loading?: boolean; empty?: string;
  round?: boolean; songs?: boolean; onSeeAll?: () => void; memoryKey?: string;
}) {
  const width = useItemsPerRow();
  const perPage = songs ? Math.max(1, width - 2) : width + 1;
  const cards = Children.toArray(children);
  if (!loading && !cards.length && !empty) return null;
  if (loading || !cards.length) return <section className="mb-8">
    <h2 className="nf-row-title mb-2">{title}</h2>
    {loading ? <div className="grid gap-4" style={{ gridTemplateColumns: 'repeat(' + perPage + ', minmax(0, 1fr))' }}>
      {Array.from({ length: perPage }, (_, i) => <div key={i}>
        <Bone className={songs ? 'h-48 rounded-lg' : 'aspect-square w-full ' + (round ? 'rounded-full' : 'rounded-md')} />
        {!songs && <Bone className="mt-3 h-4 w-3/4" />}
      </div>)}
    </div> : <p className="py-6 text-sm text-white/55">{empty}</p>}
  </section>;
  return <div className="-mx-[4.348%] mb-8">
    <Slider title={title} subtitle={subtitle} memoryKey={'music:' + (memoryKey ?? title)}
      perPage={perPage} count={cards.length} onSeeAll={onSeeAll}
      shape={round ? 'round' : songs ? 'song' : 'square'}
      itemKey={i => String(isValidElement(cards[i]) ? cards[i].key ?? i : i)}
      renderItem={i => <div className="px-1">{cards[i]}</div>} />
  </div>;
}

export const SHELF_TILE = 'w-full';
export const ALBUM_GRID = 'grid grid-cols-2 gap-x-5 gap-y-8 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 2xl:grid-cols-7';

export function GridSkeleton({ count = 14 }: { count?: number }) {
  return (
    <div className={ALBUM_GRID} aria-hidden>
      {Array.from({ length: count }, (_, i) => (
        <div key={i}>
          <Bone className="aspect-square w-full rounded-md" />
          <Bone className="mt-2 h-3 w-3/4" />
          <Bone className="mt-1.5 h-3 w-1/2" />
        </div>
      ))}
    </div>
  );
}


// Remount after each batch so a tall screen can keep filling. The button
// also works with a remote, keyboard or web view without IntersectionObserver.
export function AutoMore({ load, auto = true }: { load: () => void; auto?: boolean }) {
  const button = useRef<HTMLButtonElement>(null);
  const action = useRef(load);
  action.current = load;
  useEffect(() => {
    if (!auto || !button.current || typeof IntersectionObserver === 'undefined') return;
    let active = true;
    const observer = new IntersectionObserver(entries => {
      if (active && entries.some(e => e.isIntersecting)) {
        active = false;
        observer.disconnect();
        action.current();
      }
    }, { rootMargin: '0px 0px 900px 0px' });
    observer.observe(button.current);
    return () => { active = false; observer.disconnect(); };
  }, [auto]);
  return <button ref={button} type="button" className="nf-btn-ghost mx-auto my-6 flex" onClick={load}>Show more</button>;
}

/** Reveal cached tiles before requesting more. Only nearby tiles request images. */
export function MusicGrid({ name, items, artists = false, songs = false, footer }: {
  name: string; items: ReactNode[]; artists?: boolean; songs?: boolean; footer?: ReactNode;
}) {
  const [limit, setLimit] = useSectionState('music:grid:' + name, 56);
  return <>
    <div className={songs ? 'grid gap-x-10 md:grid-cols-2 xl:grid-cols-3' : artists ? 'grid grid-cols-3 gap-6 sm:grid-cols-4 lg:grid-cols-6 xl:grid-cols-7' : ALBUM_GRID}>
      {items.slice(0, limit)}
    </div>
    {items.length > limit ? <AutoMore key={limit} load={() => setLimit(limit + 56)} /> : footer}
  </>;
}
