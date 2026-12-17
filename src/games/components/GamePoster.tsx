import type { ReactNode, RefObject } from 'react';
import PosterGrid from '../../components/common/PosterGrid';
import { AlertTriangle, ArrowLeft, Download, Loader2 } from 'lucide-react';
import { Slider, useItemsPerRow } from '../../components/home/MediaRow';
import ProgressBar from '../../components/common/ProgressBar';
import { RowSkeleton } from '../../components/common/Skeleton';
import type { GameCard } from '../types';
import { useOwnedGame } from './actions';
import type { GameOpeners } from './GameBrowse';
import GameCover from './GameCover';
import { gameProgress, gameStatusLabel, isInstalled } from './status';

export function GamePoster({ game, openers, caption = false }: { game: GameCard; openers: GameOpeners; caption?: boolean }) {
  const { owned, job, running, torrent } = useOwnedGame(game.slug);
  const installed = !!owned && isInstalled(owned) && !job;
  const progress = owned ? gameProgress(owned, job, torrent) : null;
  const downloading = owned?.status === 'downloading' && !job;
  const busy = !!job || downloading;
  const failed = !!owned && !job && (owned.status === 'install_failed' || owned.status === 'verify_failed');
  const status = owned ? (running ? 'Playing now' : gameStatusLabel(owned, job, torrent)) : null;

  return (
    <div className="min-w-0">
      <div
        data-tv-card=""
        className="nf-poster relative aspect-[2/3] w-full cursor-pointer overflow-hidden rounded-sm bg-[#232323]"
      >
        <button type="button" onClick={() => openers.onOpen(game)} aria-label={`View ${game.title}${status ? ` — ${status}` : ''}`}
          className="absolute inset-0 z-10 rounded-sm focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-white" />
        <GameCover url={game.cover} title={game.title} className={`h-full w-full transition-all duration-300 ${busy ? 'opacity-45 grayscale' : ''}`} />
        {busy && <div className="pointer-events-none absolute inset-0 bg-black/30" />}

        {busy && owned && (
          <span className={`pointer-events-none absolute left-1.5 top-1.5 z-20 inline-flex max-w-[calc(100%-12px)] items-center gap-1 rounded bg-black/80 px-1.5 py-0.5 text-[10px] font-semibold tabular-nums ring-1 ring-white/15 backdrop-blur-xs ${job ? 'text-white' : 'text-nf-download-text'}`}>
            {job ? <Loader2 className="h-2.5 w-2.5 shrink-0 animate-spin" /> : <Download className="h-2.5 w-2.5 shrink-0" />}
            <span className="truncate">{status}</span>
          </span>
        )}
        {running && <span className="pointer-events-none absolute left-1.5 top-1.5 z-20 rounded-sm bg-nf-green px-1.5 py-[1px] text-[9px] font-bold uppercase tracking-wide text-black">Playing</span>}
        {failed && (
          <span className="pointer-events-none absolute left-1.5 top-1.5 z-20 inline-flex items-center gap-1 rounded bg-black/80 px-1.5 py-0.5 text-[10px] font-semibold text-amber-300 ring-1 ring-amber-300/35">
            <AlertTriangle className="h-2.5 w-2.5" />{status}
          </span>
        )}
        {owned?.status === 'downloaded' && !job && (
          <span className="pointer-events-none absolute bottom-0 left-1/2 z-20 -translate-x-1/2 whitespace-nowrap rounded-t-sm bg-nf-red px-2 py-[2px] text-[10px] font-bold leading-tight text-white shadow">Ready to install</span>
        )}
        {caption && installed && !running && (
          <span className="pointer-events-none absolute bottom-2 left-2 z-20 rounded bg-black/85 px-2 py-1 text-[10px] font-semibold">In your library</span>
        )}

        {progress != null && (
          <ProgressBar value={progress / 100} min={0.03} size="regular" tone={job ? 'red' : 'download'} track="overlay" animated className="pointer-events-none absolute inset-x-0 bottom-0 z-20" />
        )}
      </div>
      {caption && (
        <>
          <h3 className="mt-3 truncate text-sm font-semibold">{game.title}</h3>
          <p className="mt-1 h-4 truncate text-xs text-white/60">{game.subtitle}</p>
        </>
      )}
    </div>
  );
}

const usePosterCount = () => {
  const n = useItemsPerRow();
  return n + (n >= 4 ? 2 : 1);
};

/** A Netflix row of portrait posters, using the app's paging slider. */
export function GameRow({ title, games, openers, onSeeAll, onNearEnd }: {
  title: string; games: GameCard[]; openers: GameOpeners; onSeeAll?: () => void; onNearEnd?: () => void;
}) {
  const perPage = usePosterCount();
  if (!games.length) return null;
  return (
    <Slider
      title={title}
      count={games.length}
      onSeeAll={games.length > perPage || onNearEnd ? onSeeAll : undefined}
      onNearEnd={onNearEnd}
      perPage={perPage}
      itemKey={(i) => games[i].slug}
      renderItem={(i) => <GamePoster game={games[i]} openers={openers} />}
    />
  );
}

export function GameCategory({ title, games, openers, back, goBack, children }: {
  title: string; games: GameCard[]; openers: GameOpeners; back: RefObject<HTMLButtonElement>; goBack: () => void; children?: ReactNode;
}) {
  return <section className="min-h-screen px-[4%] pb-16 pt-[148px]">
    <button ref={back} type="button" onClick={goBack} className="mb-4 inline-flex items-center gap-2 text-sm text-nf-secondary hover:text-white">
      <ArrowLeft className="h-4 w-4" />Back to games
    </button>
    <h2 className="mb-6 text-3xl font-bold">{title}</h2>
    <PosterGrid items={games} itemKey={game => game.slug} renderItem={game => <GamePoster game={game} openers={openers} caption />} />
    {children}
  </section>;
}

export const POSTER_GRID = 'grid grid-cols-3 gap-x-4 gap-y-7 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 2xl:grid-cols-7';

export function GameGrid({ games, openers }: { games: GameCard[]; openers: GameOpeners }) {
  return <div className={POSTER_GRID}>{games.map((g) => <GamePoster key={g.slug} game={g} openers={openers} caption />)}</div>;
}

export function GameRowSkeleton() {
  return <RowSkeleton perPage={usePosterCount()} shape="portrait" />;
}
