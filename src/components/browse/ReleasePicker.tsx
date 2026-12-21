import { Download, Play, RefreshCw, Search, X } from 'lucide-react';
import { useRef, useState } from 'react';
import type { BrowseTarget, SourceRelease } from '../../types/browse';
import type { TorrentMode } from '../../types/media';
import { advertisedQuality } from '../../services/browseSelection';
import Spinner from '../common/Spinner';

export type Quality = 'Auto' | BrowseTarget['quality'];

function description(title: string) {
  const name = title.replace(/[._-]/g, ' ');
  const source = /\bremux\b/i.test(name) ? 'Remux' : /\bblu ?ray\b/i.test(name) ? 'Blu-ray'
    : /\bweb ?dl\b/i.test(name) ? 'WEB-DL' : /\bweb ?rip\b/i.test(name) ? 'WEBRip' : '';
  const hdr = /\b(DV|DoVi|Dolby Vision)\b/i.test(name) ? 'Dolby Vision' : /\bHDR(10)?\b/i.test(name) ? 'HDR' : '';
  return [advertisedQuality(title), source, hdr].filter(Boolean).join(' · ');
}

function ReleaseRow({ release, busy, onSelect }: {
  release: SourceRelease; busy: boolean; onSelect: (mode: TorrentMode, release: SourceRelease) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const seeds = release.seeders ?? 0;
  const codecs = release.title.match(/\b(?:[hx][ .]?26[45]|HEVC|AVC|AV1|DTS(?:-HD)?|TRUEHD|Atmos|AAC|DDP?\d?\.\d|EAC3|AC3)\b/gi);
  return <li className="flex flex-wrap items-center gap-x-4 gap-y-2 py-3">
    <div className="min-w-0 flex-1 basis-48">
      <h3 className="text-sm font-semibold">{description(release.title)}</h3>
      <p className="mt-1 text-xs text-nf-secondary">{release.size || 'Size unknown'} · <span className={seeds >= 10 ? 'text-nf-green' : 'text-amber-300'}>
        {seeds >= 50 ? 'Excellent' : seeds >= 10 ? 'Good' : 'Limited'} availability</span></p>
    </div>
    <div className="flex flex-wrap items-center gap-2">
      <button type="button" className="mr-1 text-xs text-nf-secondary hover:text-white" aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}>{expanded ? 'Hide details' : 'Technical details'}</button>
      {(['stream', 'download'] as const).map(mode => {
        const Icon = mode === 'stream' ? Play : Download;
        const label = mode === 'stream' ? 'Play' : 'Download';
        return <button key={mode} type="button" className="nf-btn-ghost text-sm disabled:opacity-50" disabled={busy}
          aria-label={label + ' ' + release.title} onClick={() => onSelect(mode, release)}><Icon className="h-4 w-4" />{label}</button>;
      })}
    </div>
    {expanded && <div className="w-full break-words rounded bg-black/25 p-3 text-xs text-nf-secondary">
      <p className="font-mono">{release.title}</p>
      {codecs && <p className="mt-1">{codecs.join(' · ')}</p>}
      <p className="mt-1">{seeds.toLocaleString()} reported seeds · {release.size || 'Size unknown'}</p>
    </div>}
  </li>;
}

export function QualitySwitch({ quality, busy, onQuality, buttons }: {
  quality: Quality; busy: boolean; onQuality: (value: Quality) => void; buttons?: React.RefObject<HTMLDivElement>;
}) {
  return <div ref={buttons} className="flex gap-1 rounded-full border border-white/15 bg-black/40 p-1" aria-label="Preferred quality" role="group">
    {(['Auto', '1080p', '4K'] as const).map(value => <button key={value} type="button" aria-pressed={quality === value}
      disabled={busy} onClick={() => onQuality(value)}
      className={`rounded-full px-2.5 py-1.5 text-sm font-semibold transition-colors disabled:opacity-50 ${quality === value ? 'bg-white/25 text-white' : 'text-white/70 hover:bg-white/10'}`}>{value}</button>)}
  </div>;
}

export default function ReleasePicker({ id, selection, busy, quality, releases, searching, slow, error, message, always, whole, allowSeason,
  onClose, onQuality, onAlways, onWhole, onRefresh, onCancel, onManual, onConnect, onSelect }: {
  id: string; selection: string; busy: boolean; quality: Quality; releases?: SourceRelease[];
  searching: boolean; slow?: boolean; error?: string; message?: string; always: boolean; whole: boolean; allowSeason: boolean;
  onClose: () => void; onQuality: (q: Quality) => void; onAlways: (v: boolean) => void; onWhole: (v: boolean) => void;
  onRefresh: () => void; onCancel: () => void; onManual?: () => void; onConnect?: () => void;
  onSelect: (mode: TorrentMode, release: SourceRelease) => void;
}) {
  const buttons = useRef<HTMLDivElement>(null);
  return <section id={id} aria-label="Playback options" className="mb-5 rounded-xl border border-white/15 bg-white/5 px-4 py-4 md:px-5">
    <div className="flex flex-wrap items-center gap-3">
      <h2 className="mr-auto text-base font-semibold">Quality</h2>
      <QualitySwitch quality={quality} busy={busy} onQuality={onQuality} buttons={buttons} />
      <button type="button" aria-label="Close options" onClick={onClose} disabled={busy} className="rounded p-2 text-nf-secondary hover:bg-white/10"><X className="h-4 w-4" /></button>
    </div>
    <p className="mt-2 text-xs text-nf-secondary">{quality === 'Auto' ? 'Auto tries 1080p first, then 4K.' : 'Only look for ' + quality + ' copies.'} Play uses your library copy first.</p>
    <div className="mt-5 flex flex-wrap items-center justify-between gap-2 border-t border-white/10 pt-4">
      <h2 className="text-sm font-semibold">Available releases <span className="font-normal text-nf-secondary">· {selection}</span></h2>
      {allowSeason && <label className="flex items-center gap-2 text-sm"><input type="checkbox" className="accent-nf-red" disabled={busy} checked={whole} onChange={e => onWhole(e.target.checked)} />Compare season packs</label>}
    </div>
    {message ? <p className="my-3 text-sm text-nf-secondary">{message}</p> : searching ?
      <div className="my-4 flex flex-wrap items-center gap-2 text-sm"><Spinner className="h-4 w-4" tone="inherit" />
        <span role="status">{slow ? 'Still waiting for the source…' : 'Finding available copies…'}</span>
        {slow && <button type="button" className="nf-btn-info text-sm" onClick={onRefresh}>Retry search</button>}
        <button className="ml-auto nf-btn-ghost text-sm" onClick={() => { onCancel(); buttons.current?.querySelector<HTMLButtonElement>('[aria-pressed=true]')?.focus({ preventScroll: true }); }}>Cancel search</button>
      </div> : <>
      {error && <p role="alert" className="my-3 text-sm text-red-300">{error}</p>}
      {releases && (releases.length ? <>
        <p className="mt-2 text-xs text-nf-secondary">Availability is estimated from reported seeds. Files are checked before starting.</p>
        <ol className="mt-2 divide-y divide-white/10">{releases.map(r => <ReleaseRow key={r.id} release={r} busy={busy} onSelect={onSelect} />)}</ol>
      </> : <p className="my-3 text-sm text-nf-secondary">No matching copies found. Try another quality or browse manually.</p>)}
    </>}
    <div className="mt-3 flex flex-wrap items-center gap-4 border-t border-white/10 pt-4 text-xs text-nf-secondary">
      {onConnect && <button type="button" className="nf-btn-info px-3 text-sm" disabled={busy} onClick={onConnect}>Connect a source</button>}
      {onManual && <button type="button" className="flex items-center gap-2 text-sm text-white" disabled={busy} onClick={onManual}><Search className="h-4 w-4" />Browse torrents manually</button>}
      {!message && !searching && <button className="flex items-center gap-1.5 hover:text-white" disabled={busy} onClick={onRefresh}><RefreshCw className="h-3.5 w-3.5" />{error ? 'Retry search' : 'Refresh'}</button>}
      <label className="ml-auto flex items-center gap-2"><input className="accent-nf-red" type="checkbox" checked={always} onChange={e => onAlways(e.target.checked)} />Always show options</label>
    </div>
  </section>;
}
