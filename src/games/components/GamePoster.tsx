import { contextActions, copyText } from '../../lib/contextActions';
import { useLibraryStore } from '../../store/useLibraryStore';
import { isAdmin } from '../../services/profilelock';
import { launchGame } from '../jobs';
import type { ReactNode, RefObject } from 'react';
import PosterGrid from '../../components/common/PosterGrid';
import { AlertTriangle, ArrowLeft, Download, Info, Loader2, CheckCircle2, Play } from 'lucide-react';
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
  const status = owned ? (running ? 'Playing now' : gameStatusLabel(owned, job, torrent)) : null;
  const ready = !job && owned?.status === 'downloaded' && !!owned.installerDir;
  const failed = !job && !!owned && (['install_failed', 'verify_failed', 'download_removed', 'uninstall_cleanup'].includes(owned.status)
    || (downloading && !torrent) || (owned.status === 'downloaded' && !ready));
  const Badge = failed ? AlertTriangle : job ? Loader2 : downloading ? Download : running ? Play : CheckCircle2;
  const tone = failed ? 'text-amber-300' : downloading ? 'text-nf-download-text' : running || ready || installed ? 'text-nf-green' : 'text-white';
  return (
    <button type="button" data-tv-card-host="" onClick={() => openers.onOpen(game)}
      data-context-card="" onContextMenu={event => contextActions(event, game.title, [
        installed && owned.status !== 'uninstall_cleanup' && { label: running ? 'Playing' : 'Play', icon: Play,
          disabled: running || !owned.exePath, onSelect: () => launchGame(owned.id) },
        { label: 'Game details', icon: Info, onSelect: () => openers.onOpen(game) },
        ready && isAdmin(useLibraryStore.getState().activeProfile) && { label: 'Install', icon: Download, onSelect: () => openers.onInstall(owned) },
        copyText(game.title),
      ])} aria-label={`View ${game.title}${status ? ` — ${status}` : ''}`}
      className="block w-full min-w-0 rounded-lg text-left">
      <div data-tv-card="" className="nf-poster relative aspect-[2/3] w-full overflow-hidden rounded-lg bg-[#232323]">
        <GameCover url={game.cover} title={game.title} className={`h-full w-full transition-opacity duration-300 ${busy ? 'opacity-60' : ''}`} />
        {status && (caption || running || failed || ready || busy) && (
          <span className="absolute left-2 top-2 z-10 inline-flex max-w-[calc(100%-1rem)] items-center gap-1.5 rounded-full bg-black/80 px-2 py-1 text-xs font-semibold tabular-nums text-white">
            <Badge size={14} className={`shrink-0 ${tone} ${job ? 'animate-spin' : ''}`} />
            <span className="truncate">{status}</span>
          </span>
        )}
        {progress != null && (
          <ProgressBar value={progress / 100} min={0.03} size="regular" tone={job ? 'red' : 'download'} track="overlay" animated className="pointer-events-none absolute inset-x-0 bottom-0 z-20" />
        )}
      </div>
      {caption && (
        <>
          <span className="mt-2 block truncate text-sm font-semibold">{game.title}</span>
          <span className="mt-0.5 block h-4 truncate text-xs text-white/60">{game.subtitle}</span>
        </>
      )}
    </button>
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
    <button ref={back} type="button" onClick={goBack} className="nf-btn-ghost mb-4">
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
