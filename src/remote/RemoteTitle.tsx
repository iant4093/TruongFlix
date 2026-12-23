import { PlayOn } from './PlayerPicker';
import {requestQueue} from '../lib/videoQueue';
import {ListEnd,ListStart} from 'lucide-react';
import {TitleActions} from '../components/library/Actions';
import RemoteTrailer from './RemoteTrailer';
import { useRemoteFollowing } from './following';
import { FollowButton } from '../components/common/Following';
import { useCardMenu, useWatchAction } from './RemoteMenus';
import { contextActions, copyText } from '../lib/contextActions';
import { RemoteRating } from './RemoteRatings';
import { asTitle } from './RemoteFeatured';
import { TitleFacts } from '../components/common/TitleSummary';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { CheckCircle2, Monitor, Play, RotateCcw } from 'lucide-react';
import RemoteCast from './RemoteCast';
import Dialog from '../components/common/Dialog';
import Dropdown from '../components/common/Dropdown';
import ProgressBar from '../components/common/ProgressBar';
import { backdropSrcSet } from '../lib/images';
import { errorMessage } from '../lib/errors';
import { api, qs } from './api';
import type { NowPlaying } from './RemoteControl';
import { DownloadButton } from './RemoteDownloads';
import { Img, MetaLine, MyListButton, Poster, StingerNote, type RemoteWho } from './RemoteBits';
import type { RemoteEpisode, RemoteItem, RemotePlayable, RemoteProfile, RemoteTitle } from './types';

type Who = RemoteWho & { profile: RemoteProfile };

/**
 * A title in the browser app, with what the desktop's detail window shows: the artwork, scores
 * and picture/sound badges, Play / Resume / Play on PC / My List / Download, tagline and story,
 * the cast with photos, seasons with their IMDb ratings, episodes, the collection and More Like This.
 */
export default function TitlePage({
  revision = 0,
  who,
  itemKey,
  position,
  back,
  open,
  play: startPlayback,
  now,
  active,
  openRemote,
  openDownloads,
  onListChange,
  searchPerson,
}: {
  revision?: number;
  who: Who;
  itemKey: string;
  position?: { season: number | null; scrollTop: number };
  back: () => void;
  open: (key: string) => void;
  play: (t: RemotePlayable, season: number | null, scrollTop: number) => void;
  now: NowPlaying;
  active: boolean;
  openRemote: () => void;
  openDownloads: () => void;
  searchPerson?: (item: import('../services/tmdb').SearchResult) => void;
  onListChange: (item: RemoteItem, added: boolean) => void;
}) {
  const follow = useRemoteFollowing(who);
  const [data, setData] = useState<RemoteTitle | null>(null);
  const [error, setError] = useState('');
  const [season, setSeason] = useState<number | null>(null);
  const backdrop = useRef<HTMLDivElement>(null);
  const playButton = useRef<HTMLButtonElement>(null);
  const play = (target: RemotePlayable) => startPlayback(target, season, backdrop.current?.scrollTop ?? 0);
  const [pcBusy, setPcBusy] = useState(false);
  const [pcError, setPcError] = useState('');
  const playOnPc = async (t: RemotePlayable) => {
    setPcBusy(true);
    setPcError('');
    try {
      await api('/remote/play', { timeout: 190_000, body: { profile: who.id, key: who.key, type: t.type, id: t.id } });
      now.refresh();
      openRemote();
    } catch (e) {
      setPcError(errorMessage(e));
    } finally {
      setPcBusy(false);
    }
  };
  useEffect(() => {
    const controller = new AbortController();
    // Watch toggles refresh the same card without discarding its scroll position.
    setData(previous => previous?.item.key === itemKey ? previous : null);
    setError('');
    api<RemoteTitle>(`/title${qs({ profile: who.id, key: who.key, item: itemKey })}`, { signal: controller.signal })
      .then((d) => {
        if (controller.signal.aborted) return;
        setData(d);
        const current = d.episodes.find((e) => e.id === d.play?.id);
        const savedSeason = d.episodes.find((episode) => episode.season === position?.season)?.season;
        setSeason(previous => previous != null && d.episodes.some(e => e.season === previous)
          ? previous : savedSeason ?? current?.season ?? d.episodes[0]?.season ?? null);
      })
      .catch((e) => { if (!controller.signal.aborted) setError(errorMessage(e)); });
    return () => controller.abort();
  }, [who.id, who.key, itemKey, position, revision]);

  useLayoutEffect(() => {
    if (backdrop.current) backdrop.current.scrollTop = data ? position?.scrollTop ?? 0 : 0;
  }, [itemKey, !!data, position]);

  const seasons = useMemo(() => [...new Set((data?.episodes ?? []).map((e) => e.season))], [data]);

  const menu = useCardMenu();
  const frame = (content: React.ReactNode) => (
    <Dialog onClose={back} priority={50} size="xl" align="top" chrome="floating" active={active}
      label={data?.item.title ?? 'Title details'} className="overflow-hidden" backdropRef={backdrop}
      focusKey={data?.item.key} initialFocus={playButton}>
      {content}
    </Dialog>
  );
  if (!data) return frame(
    <div role="status" className="grid aspect-video place-items-center text-nf-secondary">
      {error ? <p className="p-6 text-nf-red">{error}</p> : <span className="size-8 animate-spin rounded-full border-2 border-white/20 border-t-white" aria-label="Loading" />}
    </div>
  );

  const { item } = data;
  const list = data.episodes.filter((e) => e.season === season);
  const resume = data.play && data.play.resume > 0;
  const current = data.episodes.find((e) => e.id === data.play?.id);
  const people: import('./types').RemotePerson[] = data.people ?? data.cast.map((name) => ({ name, role: null, photo: null }));
  const crew = data.crew ?? [];
  return frame(
    <article className="pb-8">
      <div data-context-card="" onContextMenu={e => menu(e, item, undefined, [
        !who.profile.standalone && !!data.play && { label: 'Play on ' + (now.pc ?? 'PC'), icon: Monitor, disabled: pcBusy, onSelect: () => playOnPc(data.play!) },
      ])} className="relative aspect-video max-h-[62vh] w-full overflow-hidden md:max-h-[56vh]">
        {(item.backdrop || item.poster) && <img src={item.backdrop || item.poster!} srcSet={backdropSrcSet(item.backdrop)} sizes="100vw" alt="" className="nf-zoom-in h-full w-full object-cover object-top" />}
        <div className="absolute inset-0 bg-gradient-to-t from-[#191919] via-[#191919]/20 to-black/30" />
      </div>

      <div className="relative mx-auto -mt-20 space-y-5 px-5 md:-mt-44 md:px-12">
        <div>
          {item.logo ? <img src={item.logo} alt={item.title} className="max-h-16 max-w-[75%] object-contain object-left drop-shadow-[0_2px_10px_rgba(0,0,0,0.7)] md:max-h-24" /> : <h1 className="text-4xl font-black">{item.title}</h1>}
        </div>

        {data.play && (
          <div className="space-y-2">
            <div className="tf-title-actions flex flex-wrap items-center gap-2">
              <button ref={playButton} data-nav-autofocus="" onClick={() => play(data.play!)} className="nf-press nf-btn-play w-full justify-center py-3 text-lg sm:w-auto sm:px-10">
                <Play className="h-6 w-6 fill-black" strokeWidth={0} />
                {resume ? 'Resume' : 'Play'}
                {item.kind === 'tv' && <span className="text-base font-medium text-black/60">{data.play.label.match(/S\d+:E\d+/)?.[0]}</span>}
              </button>
              {who.profile.players && <PlayOn auth={{profile:who.id,key:who.key}} target={data.play} prominent />}
              {!who.profile.players && !who.profile.standalone && <button onClick={() => void playOnPc(data.play!)} disabled={pcBusy} className="nf-press nf-btn-info min-h-12 min-w-0 flex-1 justify-center px-3 py-3 disabled:opacity-60 sm:flex-none sm:px-6">
                <Monitor className="h-5 w-5 shrink-0" />
                <span className="hidden truncate sm:block">{pcBusy ? 'Starting…' : `Play on ${now.pc ?? 'PC'}`}</span>
                <span className="sm:hidden" title={now.pc ?? undefined}>{pcBusy ? 'Starting…' : 'Play on PC'}</span>
              </button>}
              <div className="tf-title-tools flex flex-wrap items-center gap-2">
                {who.profile.maturity === 'all' && !!item.tmdbId && <FollowButton owned client={follow} item={{...item,id:item.tmdbId}} />}
                <RemoteRating item={asTitle(item)} />
                {who.profile.maturity === 'all' && !!item.tmdbId && <RemoteTrailer who={who} item={asTitle(item)} />}
                <TitleActions item={item} season={season}/>
                <MyListButton who={who} item={item} onChange={(added) => onListChange(item, added)} />
                {item.kind === 'movie' && data.play.type === 'movie' && (
                  <DownloadButton compact who={who} target={{ type: 'movie', id: data.play.id, title: item.title, subtitle: null, artwork: item.backdrop ?? item.poster, itemKey: item.key }} onOpenDownloads={openDownloads} />
                )}
              </div>
            </div>
            {resume && item.progress != null && (
              <div className="flex items-center gap-3 text-xs text-nf-secondary">
                <ProgressBar value={item.progress} height={3} label="Watch progress" className="flex-1 rounded-sm sm:max-w-[220px]" />
                {current ? `S${current.season}:E${current.episode}` : null}
              </div>
            )}
          </div>
        )}
        {pcError && <p className="text-sm text-nf-red">{pcError}</p>}

        <div className="space-y-1.5">
          <MetaLine who={who} item={item} />
          {item.kind === 'tv' && (item.status || item.nextAir) && (
            <p className="text-sm text-white/65">
              {item.status}
              {item.status && item.nextAir ? ' · ' : ''}
              {item.nextAir && <span className="text-white/85">Next episode {item.nextAir}</span>}
            </p>
          )}
          <StingerNote item={item} />
        </div>

        <div className="grid gap-4 pt-2 md:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)] md:gap-8">
          <div className="space-y-2">
            {(item.metadata?.edition||!!item.metadata?.tags?.length)&&<p className="text-sm text-white/70">{[item.metadata?.edition,...(item.metadata?.tags??[])].filter(Boolean).join(' · ')}</p>}
            {item.tagline && <p className="text-sm italic text-white/65">{item.tagline}</p>}
            <p className="text-[15px] leading-relaxed text-white/90">{item.overview}</p>
          </div>
          <TitleFacts rows={[
            ['Genres', item.genres.join(', ')],
            ['Cast', people.slice(0, 3).map(p => p.name).join(', ')],
            [crew[0]?.role === 'Creator' ? 'Creator' : 'Director', !!crew.length && <RemoteCast inline
              people={crew.map(p => ({ id:p.id, name:p.name, job:p.role??undefined, profile_path:p.photo }))}
              who={who} open={open} select={searchPerson}/>],
          ]} />
        </div>

        <RemoteCast people={people.map(p => ({ id: p.id, name: p.name, profile_path: p.photo, character: p.role ?? undefined }))}
          who={who} open={open} select={searchPerson} />

        {seasons.length > 0 && (
          <section className="pt-2">
            <div className="mb-3 flex items-center justify-between gap-2">
              <h2 className="text-xl font-bold">Episodes</h2>
              {seasons.length > 1 && season != null && <Dropdown<number> ariaLabel="Season" align="right" value={season} onChange={setSeason}
                options={seasons.map(n => ({ value: n, label: n === 0 ? 'Specials' : 'Season ' + n,
                  hint: data.seasonRatings?.[n] != null ? '★ ' + data.seasonRatings[n].toFixed(1) : undefined }))} />}
            </div>
            <div key={season} className="nf-fade divide-y divide-white/10">
              {list.map((e) => (
                <EpisodeRow key={e.id} e={e} itemTitle={item.title} itemKey={item.key} who={who} pc={now.pc ?? 'PC'} busy={pcBusy} play={play} playOnPc={playOnPc} openDownloads={openDownloads} />
              ))}
            </div>
          </section>
        )}

        {data.collection && (
          <section className="nf-rise pt-4">
            <h2 className="mb-3 text-xl font-bold">{data.collection.name}</h2>
            <div className="-mx-4 flex gap-2.5 overflow-x-auto px-4 pb-1 [scrollbar-width:none]">
              {data.collection.items.map((i) => (
                <Poster key={i.key} item={i} onClick={() => i.key !== item.key && open(i.key)} className={`w-28 sm:w-32 ${i.key === item.key ? 'opacity-50' : ''}`} />
              ))}
            </div>
          </section>
        )}

        {data.similar && data.similar.length > 0 && (
          <section className="nf-rise pb-4 pt-4">
            <h2 className="mb-3 text-xl font-bold">More Like This</h2>
            <div className="grid grid-cols-3 gap-2.5 sm:grid-cols-4 md:grid-cols-3">
              {data.similar.map((i) => (
                <Poster key={i.key} item={i} onClick={() => open(i.key)} className="w-full" />
              ))}
            </div>
          </section>
        )}
      </div>
    </article>
  );
}

function EpisodeRow({
  e: episode,
  itemTitle,
  itemKey,
  who,
  pc,
  busy,
  play,
  playOnPc,
  openDownloads,
}: {
  e: RemoteEpisode;
  itemTitle: string;
  itemKey: string;
  who: Who;
  pc: string;
  busy: boolean;
  play: (t: RemotePlayable) => void;
  playOnPc: (t: RemotePlayable) => Promise<void>;
  openDownloads: () => void;
}) {
  const watchAction = useWatchAction();
  const [versionId, setVersionId] = useState(episode.id);
  const selected = episode.versions?.find((copy) => copy.id === versionId);
  const e = selected ? { ...episode, ...selected } : episode;
  const target: RemotePlayable = { type: 'episode', id: e.id, label: `S${e.season}:E${e.episode} · ${e.title}`, resume: -1 };
  return (
    <div data-context-card="" onContextMenu={event => contextActions(event, target.label, [
      { label: e.progress && !e.watched ? 'Resume episode' : 'Play episode', icon: Play, onSelect: () => play(target) },
      !!e.progress && !e.watched && { label: 'Play from beginning', icon: RotateCcw, onSelect: () => play({ ...target, resume: 0 }) },
      { label:'Play next',icon:ListStart,onSelect:()=>requestQueue('episode-'+e.id,true) },
      { label:'Add to queue',icon:ListEnd,onSelect:()=>requestQueue('episode-'+e.id,false) },
      watchAction('episode', e.id, e.watched),
      !who.profile.standalone && { label: 'Play on ' + pc, icon: Monitor, disabled: busy, onSelect: () => playOnPc(target) },
      'divider', copyText(target.label),
    ])} className="flex flex-wrap items-center">
      <button onClick={() => play(target)} className="nf-press flex min-w-0 flex-1 gap-3 py-3 text-left">
        <div className="relative aspect-video w-32 shrink-0 overflow-hidden rounded-md bg-white/10 sm:w-40">
          {e.still && <Img src={e.still} alt="" className="h-full w-full object-cover" />}
          <span className="absolute inset-0 flex items-center justify-center">
            <span className="flex h-8 w-8 items-center justify-center rounded-full border border-white/70 bg-black/45">
              <Play className="ml-0.5 h-4 w-4 fill-white" strokeWidth={0} />
            </span>
          </span>
          {e.progress > 0 && <ProgressBar value={e.progress} height={3} className="absolute inset-x-0 bottom-0" />}
        </div>
        <div className="min-w-0 py-0.5">
          <div className="flex items-center gap-1.5 font-semibold">
            <span className="truncate">
              {e.episode}. {e.title}
            </span>
            {e.watched && <CheckCircle2 className="h-4 w-4 shrink-0 text-white/50" aria-label="Watched" />}
          </div>
          <div className="text-xs text-nf-muted">{e.runtime ? `${e.runtime}m` : ''}</div>
          {e.overview && <p className="mt-1 line-clamp-2 text-sm text-nf-secondary">{e.overview}</p>}
        </div>
      </button>
      <DownloadButton key={e.id} compact who={who} target={{ type: 'episode', id: e.id, title: itemTitle, subtitle: target.label, artwork: e.still, itemKey }} onOpenDownloads={openDownloads} />
      {who.profile.players && <PlayOn auth={{profile:who.id,key:who.key}} target={target}/>}
      {!who.profile.players && !who.profile.standalone && <button
        onClick={() => void playOnPc(target)}
        disabled={busy}
        aria-label={`Play episode ${e.episode} on ${pc}`}
        title={`Play on ${pc}`}
        className="nf-press ml-1 flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-nf-secondary active:bg-white/10 disabled:opacity-40"
      >
        <Monitor className="h-5 w-5" />
      </button>}
      {episode.versions && (
        <label className="mb-3 flex w-full items-center gap-2 text-sm text-nf-secondary">
          Version
          <select
            value={e.id}
            onChange={(event) => setVersionId(Number(event.target.value))}
            aria-label={`Episode ${e.episode} version`}
            className="min-w-0 rounded bg-nf-raised px-2 py-2 text-white"
          >
            {episode.versions.map((copy, index) => (
              <option key={copy.id} value={copy.id}>
                {index + 1} · {copy.label}{copy.watched ? ' · Watched' : copy.progress > 0 ? ` · ${Math.round(copy.progress * 100)}%` : ''}
              </option>
            ))}
          </select>
        </label>
      )}
    </div>
  );
}
