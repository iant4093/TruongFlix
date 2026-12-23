import { useCallback, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Bookmark, ChevronLeft, ChevronRight, Gauge, ListVideo, MonitorPlay, Settings, Timer, X } from 'lucide-react';
import { useTvMode } from '../../lib/tvMode';
import { playbackSpeeds } from '../../lib/profileSync';
import { formatClock } from '../../lib/format';
import type { ContextAction } from '../../lib/contextActions';
import type { SleepTimer } from '../../types/media';
import { PlayerButton } from './PlayerButton';
import { SleepOptions } from './SleepOptions';
import { playerControlTitles } from './shortcuts';

const settings = {
  chapters: { label: 'Chapters', icon: Bookmark },
  speed: { label: 'Speed', icon: Gauge },
  sleep: { label: 'Sleep timer', icon: Timer },
  quality: { label: 'Quality', icon: MonitorPlay },
};
type Setting = keyof typeof settings;
type SettingsPanel = 'settings' | Setting;
export type PlayerPanel = SettingsPanel | 'queue' | 'party' | 'tracks' | null;
type Open = (panel: PlayerPanel) => void;
const queueLabel = 'Queue and playback info';

export function isSettingsPanel(panel: PlayerPanel): panel is SettingsPanel {
  return panel === 'settings' || (panel !== null && panel in settings);
}

/** Back from a submenu restores its row. A keyboard shortcut opens just that panel. */
export function usePlayerMenus(ready = true) {
  const [panel, setPanel] = useState<PlayerPanel>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const previous = useRef<PlayerPanel>(null);
  const nested = useRef(false);
  const back = useCallback(() => setPanel(nested.current ? 'settings' : null), []);

  useLayoutEffect(() => {
    const prior = previous.current;
    if (!panel) {
      if (opener.current?.isConnected) opener.current.focus({ preventScroll: true });
      opener.current = null;
      previous.current = null;
      nested.current = false;
      return;
    }
    if (!ready || !menuRef.current) return;
    const menu = menuRef.current;
    nested.current = prior === 'settings' && isSettingsPanel(panel) && panel !== 'settings';
    previous.current = panel;
    const active = document.activeElement;
    const keyboard = useTvMode.getState().keyboard || active?.matches('button:focus-visible');
    if (!keyboard && !opener.current) return;
    if (active instanceof HTMLElement && active.closest('[data-tv-player]') && !active.closest('[data-player-menu]'))
      opener.current = active;
    const returning = panel === 'settings' && prior && isSettingsPanel(prior)
      ? menu.querySelector<HTMLElement>(`[data-player-setting="${prior}"]`)
      : null;
    // Do not land on the Back/close buttons when the selected item is in a scrollable list.
    const selected = menu.querySelector<HTMLElement>('[data-nav-autofocus], [aria-current="true"], button[aria-pressed="true"]');
    const first = menu.querySelector<HTMLElement>('button:not(:disabled):not([data-menu-action])');
    (returning ?? selected ?? first ?? menu.querySelector('button'))?.focus();
  }, [panel, ready]);
  return { panel, setPanel, back, menuRef };
}

export function PlayerMenuButtons({ panel, open, queue = true, responsive, timer }: {
  panel: PlayerPanel;
  open: Open;
  queue?: boolean;
  responsive?: boolean;
  timer: boolean;
}) {
  const active = isSettingsPanel(panel);
  return <>
    {queue && <PlayerButton responsive={responsive} label={queueLabel} active={panel === 'queue'}
      onClick={() => open(panel === 'queue' ? null : 'queue')}>
      <ListVideo className={responsive ? 'size-5 lg:size-7' : 'size-6'} />
    </PlayerButton>}
    <PlayerButton responsive={responsive} label="Settings" active={active}
      onClick={() => open(active ? null : 'settings')}>
      <Settings className={responsive ? 'size-5 lg:size-7' : 'size-7'} />
      {timer && <span className="absolute right-1.5 top-1.5 size-2 rounded-full bg-nf-red" />}
    </PlayerButton>
  </>;
}

export function playerMenuActions(open: Open, queue = true): ContextAction[] {
  const items: ContextAction[] = [];
  if (queue) items.push({ label: queueLabel, icon: ListVideo, onSelect: () => open('queue') });
  items.push({ label: 'Settings', icon: Settings, onSelect: () => open('settings') });
  return items;
}

export function MenuHeading({ title, back, close }: { title: string; back?: () => void; close: () => void }) {
  return (
    <div className="mb-3 flex items-center gap-2 border-b border-white/10 pb-2">
      {back && <button type="button" data-menu-action="" aria-label="Back to settings" onClick={back}
        className="rounded-full p-1 text-white/80 hover:bg-white/10 hover:text-white">
        <ChevronLeft className="size-5" />
      </button>}
      <h3 className="flex-1 text-sm font-bold uppercase tracking-wider text-white/90">{title}</h3>
      <button type="button" data-menu-action="" aria-label="Close menu" onClick={close}
        className="rounded-full p-1 text-white/70 hover:bg-white/10 hover:text-white">
        <X className="size-4" />
      </button>
    </div>
  );
}

interface SettingsProps {
  panel: SettingsPanel;
  open: Open;
  speed: number;
  setSpeed: (value: number) => void;
  chapters?: ReactNode;
  chapter?: string;
  timer: SleepTimer | null;
  remaining: number;
  isEpisode: boolean;
  setTimer?: (choice: number | 'episode' | null) => void;
  quality?: ReactNode;
  resolution?: string;
  skipIntro?: boolean;
  toggleSkip?: () => void;
}

/** One menu for the native player, browsers, TV WebViews and connected desktops. */
export function PlayerSettings({
  panel, open, speed, setSpeed, chapters, chapter, timer, remaining, isEpisode, setTimer,
  quality, resolution, skipIntro, toggleSkip,
}: SettingsProps) {
  const valueId = useId();
  const values: Record<Setting, string | undefined> = {
    chapters: chapter,
    speed: `${speed}×`,
    sleep: timer?.mode === 'episode' ? (isEpisode ? 'End of episode' : 'End of movie')
      : timer ? formatClock(remaining) : 'Off',
    quality: resolution,
  };
  const close = () => open(null);
  const parent = () => open('settings');
  const rows = (Object.keys(settings) as Setting[]).filter(key =>
    key === 'chapters' ? !!chapters : key === 'sleep' ? !!setTimer : key === 'quality' ? !!quality : true,
  );
  return <>
    <MenuHeading title={panel === 'settings' ? 'Settings' : settings[panel].label}
      back={panel === 'settings' ? undefined : parent} close={close} />
    {panel === 'settings' && <>
      {rows.map((key, index) => {
        const { label, icon: Icon } = settings[key];
        return <button key={key} data-player-setting={key} data-nav-autofocus={index === 0 ? '' : undefined}
          type="button" aria-label={label} title={key === 'chapters' ? playerControlTitles.chapters : label}
          aria-describedby={values[key] ? `${valueId}-${key}` : undefined}
          onClick={() => open(key)}
          className="flex min-h-11 w-full items-center gap-3 rounded-md px-2.5 py-2 text-left text-sm hover:bg-white/10">
          <Icon className="size-5 shrink-0 text-white/80" />
          <span className="shrink-0 font-semibold">{label}</span>
          <span className="ml-auto truncate text-nf-secondary" id={`${valueId}-${key}`}>{values[key]}</span>
          <ChevronRight className="size-4 shrink-0 text-white/60" />
        </button>;
      })}
      {toggleSkip && <button type="button" role="switch" aria-checked={skipIntro} onClick={toggleSkip}
        className="mt-2 flex w-full items-center justify-between gap-3 border-t border-white/10 px-2.5 pb-1 pt-3 text-left text-sm">
        Skip intros automatically
        <span aria-hidden className={`flex h-5 w-9 shrink-0 items-center rounded-full px-0.5 ${skipIntro ? 'justify-end bg-nf-red' : 'bg-white/30'}`}>
          <span className="size-4 rounded-full bg-white" />
        </span>
      </button>}
    </>}
    {panel === 'chapters' && chapters}
    {panel === 'quality' && quality}
    {panel === 'sleep' && setTimer && <SleepOptions timer={timer} isEpisode={isEpisode} pick={choice => {
      setTimer(choice);
      close();
    }} />}
    {panel === 'speed' && <div className="grid grid-cols-4 gap-2 sm:grid-cols-7">
      {playbackSpeeds.map(rate => {
        const active = Math.abs(speed - rate) < 0.01;
        return <button key={rate} type="button" aria-pressed={active} data-nav-autofocus={active ? '' : undefined}
          onClick={() => { setSpeed(rate); close(); }}
          className={`rounded-md py-2 text-center text-sm font-semibold transition ${active
            ? 'bg-white text-black' : 'bg-white/10 text-nf-secondary hover:bg-white/20 hover:text-white'}`}>
          {rate}×
        </button>;
      })}
    </div>}
  </>;
}

export function chapterAt(chapters: { time: number }[], time: number) {
  return chapters.reduce((current, c, index) => c.time <= time + 0.5 ? index : current, 0);
}

export function ChapterList({ chapters, current, thumbnails, onPick }: {
  chapters: { time: number; title: string }[];
  current: number;
  thumbnails?: Record<number, string>;
  onPick: (time: number) => void;
}) {
  return <>
    {chapters.map((chapter, index) => (
      <button key={`${chapter.time}-${index}`} type="button"
        aria-current={index === current ? 'true' : undefined}
        onClick={() => onPick(chapter.time)}
        className={`flex w-full items-center gap-3 rounded text-left text-sm transition ${thumbnails ? 'p-1.5' : 'px-3 py-2'} ${index === current
          ? 'bg-white/15 font-semibold text-white' : 'text-nf-secondary hover:bg-white/5 hover:text-white'}`}>
        {thumbnails && <span className="relative aspect-video w-28 shrink-0 overflow-hidden rounded-sm bg-black">
          {thumbnails[index] && <img src={thumbnails[index]} alt="" className="h-full w-full object-cover" />}
        </span>}
        <span className={`min-w-0 flex-1 ${thumbnails ? '' : 'flex items-center justify-between gap-3'}`}>
          <span className="block truncate">{chapter.title || `Chapter ${index + 1}`}</span>
          <span className="shrink-0 text-xs font-normal tabular-nums text-nf-muted">{formatClock(chapter.time)}</span>
        </span>
      </button>
    ))}
  </>;
}
