import { useState, type ReactNode } from 'react';
import {
  ArrowDown, ArrowUp, ChevronRight, Download, Film, Library, LockKeyhole, MonitorPlay, Music2,
  Pause, Play, Power, Radio, RotateCcw, RotateCw, Server, SkipBack, SkipForward, Tv,
} from 'lucide-react';
import { Wordmark } from '../components/layout/Wordmark';
import { formatClock, formatSpeed } from '../lib/format';
import type { TrayAction, TrayFeature, TrayState } from './types';

type Send = (action: TrayAction, key?: string) => void;

function Control({ label, onClick, children, disabled, primary }: {
  label: string; onClick: () => void; children: ReactNode; disabled?: boolean; primary?: boolean;
}) {
  return <button type="button" className={primary ? 'tray-control primary' : 'tray-control'} aria-label={label}
    title={label} onClick={onClick} disabled={disabled}>{children}</button>;
}

function Picture({ src, music }: { src: string | null; music?: boolean }) {
  const [failed, setFailed] = useState<string>();
  return <div className="tray-cover">
    {src && src !== failed ? <img src={src} alt="" onError={() => setFailed(src)} />
      : music ? <Music2 size={24} /> : <MonitorPlay size={24} />}
  </div>;
}

function Progress({ value }: { value: number }) {
  return <span className="tray-progress" aria-hidden><span style={{ width: Math.max(0, Math.min(100, value * 100)) + '%' }} /></span>;
}

function Feature({ feature, send }: { feature: TrayFeature; send: Send }) {
  if (feature.kind === 'library') {
    return <div className="tray-library">
      <p className="tray-label">Your library</p>
      <nav aria-label="Open library">
        <button onClick={() => send('movies')}><Film />Movies</button>
        <button onClick={() => send('tv')}><Tv />TV shows</button>
        <button onClick={() => send('music')}><Music2 />Music</button>
      </nav>
    </div>;
  }
  if (feature.kind === 'locked' || feature.kind === 'remote' || feature.kind === 'busy') {
    const [Icon, label] = feature.kind === 'locked' ? [LockKeyhole, 'Choose a profile in TruongFlix'] as const
      : feature.kind === 'remote' ? [Server, 'Connected to another server'] as const
      : [MonitorPlay, 'Continue in TruongFlix'] as const;
    return <div className="tray-center"><Icon />{label}</div>;
  }
  if (feature.kind === 'resume') {
    return <button type="button" className="tray-resume" onClick={() => send('continueWatching', feature.key)}
      title={feature.title} aria-label={'Continue watching ' + feature.title}>
      {feature.image && <img key={feature.image} src={feature.image} alt="" onError={e => { e.currentTarget.hidden = true; }} />}
      <span className="tray-label">Continue watching</span>
      <span className="tray-resume-row">
        <span className="tray-text"><strong>{feature.title}</strong><small>{feature.subtitle}</small></span>
        <span className="tray-control primary"><Play fill="currentColor" size={17} /></span>
      </span>
      <Progress value={feature.progress} />
    </button>;
  }
  const video = feature.kind === 'video';
  const live = feature.kind === 'live';
  const label = live ? 'channel' : 'track';
  return <div className="tray-playing">
    <div className="tray-track">
      <Picture src={feature.image} music={feature.kind === 'music'} />
      <div className="tray-text">
        <strong title={feature.title}>{feature.title}</strong>
        <small title={feature.subtitle}>{feature.subtitle}</small>
      </div>
      {live && <span className="tray-live">Live</span>}
    </div>
    {!live && feature.duration > 0 && <div className="tray-time">
      {formatClock(feature.position)}<Progress value={feature.position / feature.duration} />{formatClock(feature.duration)}
    </div>}
    <div className="tray-buttons">
      {video ? <Control label="Back 10 seconds" onClick={() => send('back')}><RotateCcw size={18} /></Control>
        : <Control label={'Previous ' + label} onClick={() => send('previous')}><SkipBack fill="currentColor" size={17} /></Control>}
      <Control primary label={feature.playing ? 'Pause' : 'Play'} onClick={() => send('toggle')}>
        {feature.playing ? <Pause fill="currentColor" size={16} /> : <Play fill="currentColor" size={16} />}
      </Control>
      {video ? <Control label="Forward 10 seconds" onClick={() => send('forward')}><RotateCw size={18} /></Control>
        : <Control label={'Next ' + label} onClick={() => send('next')} disabled={!feature.next}><SkipForward fill="currentColor" size={17} /></Control>}
    </div>
  </div>;
}

function Transfers({ state, send }: { state: TrayState; send: Send }) {
  const a = state.activity;
  if (!a) return state.canDownload ? <button className="tray-row" onClick={() => send('downloads')}><Download />Downloads<ChevronRight /></button> : null;
  const active = a.downloading + a.seeding > 0;
  const counts = [a.downloading && a.downloading + ' downloading', a.seeding && a.seeding + ' seeding', a.paused && a.paused + ' paused'].filter(Boolean).join(' · ');
  const label = (active ? 'Pause' : 'Resume') + ' all torrents';
  const connection = a.soulseek === 'online' ? 'Connected' : a.soulseek === 'connecting' ? 'Connecting' : 'Off';
  return <>
    <div className="tray-row">
      <button className="tray-link" onClick={() => send('downloads')} disabled={!state.canDownload} aria-label="Downloads">
        <Download /><span className="tray-text"><b>Downloads</b><small title={counts}>{counts || 'No active torrents'}</small></span>
      </button>
      {(active || a.paused > 0) && <Control label={label} onClick={() => send(active ? 'pauseTorrents' : 'resumeTorrents')}>
        {active ? <Pause fill="currentColor" size={15} /> : <Play fill="currentColor" size={15} />}
      </Control>}
    </div>
    <div className="tray-row">
      <Radio /><b>Soulseek</b>
      <small>{a.musicDownloads ? a.musicDownloads + ' music download' + (a.musicDownloads > 1 ? 's' : '') : connection}</small>
    </div>
    <div className="tray-rates">
      <span><ArrowDown />{formatSpeed(state.rates.down)}</span>
      <span><ArrowUp />{formatSpeed(state.rates.up)}</span>
    </div>
  </>;
}

export function TrayPanel({ state, onAction, failed = false }: { state?: TrayState; onAction: Send; failed?: boolean }) {
  const [confirm, setConfirm] = useState(false);
  const a = state?.activity;
  const busy = !a || a.mediaServer || a.downloading + a.seeding + a.musicDownloads > 0
    || state.feature.kind === 'busy' || ('playing' in state.feature && state.feature.playing);
  return <main className={a ? 'tray-panel' : 'tray-panel compact'}>
    <header>
      <Wordmark className="text-[1.48rem]" />
      {a && <button className="tray-server" disabled={!state.canNavigate} title="Media server settings"
        onClick={() => onAction('devices')}>
        <span className={a.mediaServer ? 'on' : ''} />Server {a.mediaServer ? 'on' : 'off'}
      </button>}
    </header>
    <section className="tray-feature">
      {state ? <Feature feature={state.feature} send={onAction} /> : <div className="tray-center"><Library />{failed ? 'Open TruongFlix to reconnect' : 'Connecting…'}</div>}
    </section>
    {(a || state?.canDownload) && <section className="tray-activity">
      <Transfers state={state} send={onAction} />
    </section>}
    {state?.error && <div className="tray-error" role="alert">{state.error}</div>}
    {confirm ? <footer>
      <button className="tray-open" autoFocus onClick={() => setConfirm(false)}>Keep running</button>
      <button className="tray-quit" onClick={() => onAction('quit')}>Quit anyway</button>
    </footer> : <footer>
      <button className="tray-open" onClick={() => onAction('open')}>Open TruongFlix</button>
      <button className="tray-quit" onClick={() => busy ? setConfirm(true) : onAction('quit')}><Power size={15} />Quit</button>
    </footer>}
  </main>;
}
