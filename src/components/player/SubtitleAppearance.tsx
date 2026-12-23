import type { RemoteSubStyle } from '../../lib/serverTypes';
import { subtitleSizes, subtitleWindows } from '../../lib/subtitleAppearance';

export default function SubtitleAppearance({ value, change, busy }: {
  value: RemoteSubStyle; change: (style: RemoteSubStyle) => void; busy?: boolean;
}) {
  const option = (label: string, name: string, selected: boolean, patch: Partial<RemoteSubStyle>) =>
    <button key={label} type="button" aria-label={name} aria-pressed={selected} aria-disabled={busy || undefined}
      onClick={() => { if (!busy && !selected) change({ ...value, ...patch }); }}
      className={`rounded px-2 py-1 font-medium ${selected ? 'bg-white text-black' : 'bg-white/10 text-nf-secondary hover:text-white'}`}>
      {label}
    </button>;
  return <div data-nav-row className="flex flex-wrap items-center justify-between gap-3 border-t border-white/10 pt-3 text-xs">
    <div role="group" aria-label="Subtitle size" className="flex flex-wrap items-center gap-1.5">
      <span className="text-nf-muted">Size</span>
      {subtitleSizes.map(s => option(s.label, s.name + ' subtitles', value.size === s.value, { size: s.value }))}
    </div>
    <div role="group" aria-label="Subtitle window" className="flex flex-wrap items-center gap-1.5">
      <span className="text-nf-muted">Window</span>
      {subtitleWindows.map(bg => option(bg.label, bg.label + ' subtitle window', value.background === bg.value, { background: bg.value }))}
    </div>
  </div>;
}
