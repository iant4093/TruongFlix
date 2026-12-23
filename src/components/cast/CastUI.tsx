import { useEffect, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { Cast, Pause, Play, RefreshCw, RotateCcw, RotateCw, Tv, X } from 'lucide-react';
import type { PlayTarget } from '../../types/media';
import { useLibraryStore } from '../../store/useLibraryStore';
import { castControl, castSeek, castTo, discoverDevices, stopCasting, type CastDevice } from '../../services/cast';
import { PlayOn } from '../../remote/PlayerPicker';
import { localPlayers } from '../../services/screenPlayers';
import { closeBuiltin,playerSet } from '../../services/player';
import { useDesktopParty } from '../../services/watchpartyDesktop';
import { partyHandoffMessage } from '../../services/serverHandoff';
import { formatClock } from '../../lib/format';
import { IS_MAC } from '../../lib/platform';
import Dialog from '../common/Dialog';
import IconButton from '../common/IconButton';
import Spinner from '../common/Spinner';
import { LoadingState } from '../common/States';

/** "Cast to…" device picker. */
export function CastPicker() {
  const picker = useLibraryStore((s) => s.castPicker);
  // Passed as a snapshot so the closing animation still has it.
  return <AnimatePresence>{picker && <Picker key="picker" picker={picker} />}</AnimatePresence>;
}

function Picker({ picker }: { picker: { target: PlayTarget; start: number } }) {
  const setPicker = useLibraryStore((s) => s.setCastPicker);
  const sharing = useLibraryStore(s=>s.settings.remote_access);
  const inParty = useDesktopParty(s=>!!s.state);
  const playing = useLibraryStore(s=>s.playerSession?.target);
  const { target } = picker;
  const moving = playing?.id===target.id && playing.type===target.type;
  const blocked = !!target.serverVideo && inParty;
  const [devices, setDevices] = useState<CastDevice[] | null>(null);
  const search = () => {
    setDevices(null);
    void discoverDevices().then(setDevices).catch(() => setDevices([]));
  };
  useEffect(() => { if (!blocked) search(); }, [blocked]);

  return (
    <Dialog
      onClose={() => setPicker(null)}
      backdropProps={{ 'data-cast-dialog': 'picker' }}
      priority={230}
      size="sm"
      icon={<Cast className="h-5 w-5" />}
      title="Cast to a TV"
      description={picker.target.label}
    >
        {sharing && !inParty && !target.alternate && !target.extra && target.id>0 &&
          <div className="mb-4"><PlayOn prominent client={localPlayers} target={{type:target.type,id:target.id,resume:picker.start}}
            position={moving ? () => useLibraryStore.getState().playerState?.time ?? picker.start : undefined}
            moved={moving ? () => { setPicker(null); void closeBuiltin(); } : undefined}
            hold={()=>{
              if(useLibraryStore.getState().playerState?.paused)return;
              void playerSet('pause','yes');
              return ()=>{if(useLibraryStore.getState().playerSession?.target===playing)void playerSet('pause','no');};
            }}/></div>}
        {blocked ? <p role="status" className="text-sm text-nf-secondary">{partyHandoffMessage}</p> : devices == null ? (
          <LoadingState inline label="Looking for Chromecasts and TVs…" className="py-8" />
        ) : devices.length ? (
          <div className="divide-y divide-white/10 overflow-hidden rounded-lg border border-white/10">
            {devices.map((d) => (
              <button
                key={d.id}
                onClick={() => {
                  setPicker(null);
                  void castTo(d, picker.target, picker.start);
                }}
                className="flex w-full items-center gap-3 px-4 py-3 text-left hover:bg-white/5"
              >
                {d.kind === 'chromecast' ? <Cast className="h-5 w-5 text-nf-secondary" /> : <Tv className="h-5 w-5 text-nf-secondary" />}
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-semibold">{d.name}</span>
                  <span className="block truncate text-xs text-nf-muted">
                    {d.kind === 'chromecast' ? 'Chromecast' : 'Smart TV (DLNA)'}
                    {d.model ? ` · ${d.model}` : ''}
                  </span>
                </span>
              </button>
            ))}
          </div>
        ) : (
          <div className="space-y-2 rounded-lg border border-dashed border-white/15 p-4 text-sm text-nf-secondary">
            <p className="font-semibold text-white">No TVs found</p>
            <p>Make sure your Chromecast or smart TV is on and connected to the same network as this computer.</p>
            {IS_MAC && <p>If macOS asked, allow TruongFlix to find devices on your local network (System Settings › Privacy &amp; Security › Local Network).</p>}
          </div>
        )}
        {!blocked && <button onClick={search} disabled={devices == null} className="nf-btn-ghost mt-4 h-9 px-3 py-0 text-sm">
          <RefreshCw className="h-4 w-4" /> Search again
        </button>}
    </Dialog>
  );
}

const STATE_LABEL: Record<string, string> = {
  connecting: 'Connecting…',
  buffering: 'Loading…',
  playing: 'Playing',
  paused: 'Paused',
  idle: 'Stopped',
  ended: 'Finished',
  error: 'Couldn’t play',
};

/** Controls for what's playing on the TV, along the bottom of the app. */
export function CastBar() {
  const cast = useLibraryStore((s) => s.cast);
  const mini = useLibraryStore((s) => s.playerMini);
  const [scrub, setScrub] = useState<number | null>(null);
  if (!cast) return null;
  const absolute = cast.offset + cast.time;
  const shown = scrub ?? absolute;
  const busy = cast.state === 'connecting' || cast.state === 'buffering';

  return (
    <div className={`pointer-events-none fixed inset-x-0 bottom-[calc(1rem+var(--tf-music-bar,0px))] z-[115] flex justify-center ${mini ? 'hidden' : ''}`}>
    <motion.div
      initial={{ y: 80, opacity: 0 }}
      animate={{ y: 0, opacity: 1 }}
      className="pointer-events-auto w-[min(820px,94vw)] overflow-hidden rounded-xl bg-nf-hover/95 shadow-[0_12px_40px_rgba(0,0,0,0.7)] ring-1 ring-white/10 backdrop-blur"
    >
      <div className="flex items-center gap-4 p-3">
        <div className="relative h-14 w-24 shrink-0 overflow-hidden rounded bg-black">{cast.image && <img src={cast.image} alt="" className="h-full w-full object-cover" />}</div>
        <div className="min-w-0 flex-1">
          <div className="truncate font-semibold">{cast.title}</div>
          <div className="truncate text-xs text-nf-secondary">
            {cast.subtitle ? `${cast.subtitle} · ` : ''}
            <span className={cast.state === 'error' ? 'text-nf-red' : ''}>
              {cast.message ?? STATE_LABEL[cast.state]} on {cast.device.name}
            </span>
            {cast.converting && cast.state !== 'error' && <span className="text-nf-muted"> · converted for the TV</span>}
          </div>
        </div>
        <div className="flex items-center gap-1">
          <IconButton onClick={() => void castSeek(absolute - 10)} disabled={busy} aria-label="Back 10 seconds" variant="plain">
            <RotateCcw className="h-5 w-5" />
          </IconButton>
          <button
            onClick={() => castControl(cast.state === 'playing' ? 'pause' : 'play')}
            disabled={busy || cast.state === 'error'}
            title={cast.state === 'playing' ? 'Pause' : 'Play'}
            aria-label={cast.state === 'playing' ? 'Pause' : 'Play'}
            className="nf-circle-btn h-11 w-11 disabled:opacity-40"
          >
            {busy ? <Spinner className="h-5 w-5" tone="inherit" /> : cast.state === 'playing' ? <Pause className="h-5 w-5 fill-black" strokeWidth={0} /> : <Play className="ml-0.5 h-5 w-5 fill-black" strokeWidth={0} />}
          </button>
          <IconButton onClick={() => void castSeek(absolute + 10)} disabled={busy} aria-label="Forward 10 seconds" variant="plain">
            <RotateCw className="h-5 w-5" />
          </IconButton>
          <IconButton onClick={() => void stopCasting()} aria-label="Stop casting" className="ml-2">
            <X className="h-5 w-5" />
          </IconButton>
        </div>
      </div>
      <div className="flex items-center gap-3 px-4 pb-3">
        <span className="w-14 text-right text-xs tabular-nums text-nf-secondary">{formatClock(shown)}</span>
        <input
          type="range"
          min={0}
          max={Math.max(1, cast.duration)}
          value={Math.min(shown, cast.duration)}
          disabled={busy}
          onChange={(e) => setScrub(Number(e.target.value))}
          onPointerUp={() => {
            if (scrub != null) void castSeek(scrub);
            setScrub(null);
          }}
          onKeyUp={() => {
            if (scrub != null) void castSeek(scrub);
            setScrub(null);
          }}
          className="h-1 flex-1 accent-nf-red"
        />
        <span className="w-14 text-xs tabular-nums text-nf-secondary">{formatClock(cast.duration)}</span>
      </div>
    </motion.div>
    </div>
  );
}
