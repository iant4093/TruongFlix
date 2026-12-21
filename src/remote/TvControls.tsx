import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Gamepad2, Radio, Tv } from 'lucide-react';
import Dialog from '../components/common/Dialog';
import { useTvMode } from '../lib/tvMode';
import { useBackToClose } from './backStack';
import { setTvPreference, TV_TEST_EVENT, useControllerStatus, type TestPress, type TvAction } from './tvInput';

const modes = [['auto', 'Auto'], ['on', 'Always on'], ['off', 'Standard size']] as const;
const labels: Record<TvAction, string> = {
  up: 'Up', down: 'Down', left: 'Left', right: 'Right', accept: 'Select', back: 'Back',
  start: 'Play / pause', play: 'Play', pause: 'Pause', stop: 'Stop', select: 'Back',
  search: 'Search', secondary: 'My List / Audio & Subtitles', prevTab: 'Previous tab', nextTab: 'Next tab',
  seekBack: 'Rewind', seekForward: 'Fast forward', next: 'Next', previous: 'Previous',
};

function ButtonTest({ done }: { done: () => void }) {
  const [presses, setPresses] = useState<TestPress[]>([]);
  useEffect(() => {
    const record = (event: Event) => {
      const press = (event as CustomEvent<TestPress>).detail;
      if (press.action === 'back' || press.action === 'select') done();
      else setPresses(prev => [press, ...prev].slice(0, 4));
    };
    window.addEventListener(TV_TEST_EVENT, record);
    // An unsupported remote may have no usable Back key.
    const timeout = setTimeout(done, 30000);
    return () => {
      clearTimeout(timeout);
      window.removeEventListener(TV_TEST_EVENT, record);
    };
  }, [done]);
  return <div data-tv-test="" className="flex flex-col items-center gap-4 text-center">
    <div className="w-full rounded-xl bg-black/30 p-5">
      <Radio className="mx-auto mb-3 text-nf-red" />
      <div role="status" className="text-2xl font-bold">{presses[0] ? (presses[0].action ? labels[presses[0].action] : 'Unmapped') : 'Press a button'}</div>
      <div className="mt-2 text-sm text-white/70">{presses[0] ? presses[0].source + ' · ' + presses[0].key : 'Waiting for input from this browser'}</div>
    </div>
    <div className="w-full space-y-1 text-left text-sm text-white/65">
      {presses.slice(1).map((p, i) => <div key={i} className="flex justify-between gap-2"><span>{p.source} · {p.key}</span><span>{p.action ? labels[p.action] : 'Unmapped'}</span></div>)}
    </div>
    <p className="text-sm text-white/70">Buttons are tested here without changing playback. Press Back to finish or wait 30 seconds.</p>
    <button className="nf-btn-info" onClick={done}>Finish test</button>
  </div>;
}

export default function TvControls({ compact = false }: { compact?: boolean }) {
  const [open, show] = useState(false);
  const [testing, test] = useState(false);
  const [saved, save] = useState(true);
  const setting = useTvMode(s => s.setting);
  const connected = useTvMode(s => s.controller);
  const unavailable = useControllerStatus(s => s.unavailable);
  const leave = () => testing ? test(false) : show(false);
  useBackToClose(open, leave);
  useBackToClose(testing, leave);
  return <>
    <button aria-label="TV controls" title="TV controls" className={compact ? 'hidden p-1.5 lg:block' : 'nf-btn-ghost mt-3'}
      onClick={() => show(true)}><Tv className="size-5" />{!compact && 'TV controls'}</button>
    {open && createPortal(<Dialog title={testing ? 'Button test' : 'TV controls'} priority={190} size="md"
      onClose={leave} focusKey={testing}>
      {testing ? <ButtonTest done={leave} /> : <div className="space-y-5">
        <div>
          <h3 className="mb-3 font-semibold">TV layout</h3>
          <div role="group" aria-label="TV layout" className="flex gap-1 rounded-full bg-black/30 p-1">
            {modes.map(([value, label]) => <button key={value} aria-pressed={setting === value}
              data-nav-autofocus={setting === value ? '' : undefined}
              onClick={() => save(setTvPreference(value))}
              className={`min-h-11 flex-1 rounded-full px-1 text-sm font-semibold ${setting === value ? 'bg-nf-red text-white' : 'text-white/75 hover:bg-white/10'}`}>{label}</button>)}
          </div>
          <p className="mt-2 text-sm text-white/70">{setting === 'auto' ? 'Larger text and cards on TVs or when using arrows or a controller.'
            : setting === 'on' ? 'Keep larger text and cards even when using a mouse.' : 'Keep regular text and cards with full remote navigation.'}</p>
          {!saved && <p role="alert" className="text-sm text-amber-200">This browser can only keep the setting for this session.</p>}
        </div>
        <div className="border-t border-white/10 pt-4">
          <h3 className="flex items-center gap-2 font-semibold"><Gamepad2 size={20} />{unavailable ? 'Controller access unavailable' : connected ? 'Controller connected' : 'No controller detected'}</h3>
          <p className="mt-2 text-sm text-white/70">{unavailable ? 'This browser hasn’t provided gamepad access. Remote and keyboard controls still work when their keys reach the page.'
            : connected ? 'A selects, B goes back and Y opens search. X toggles My List on a title or opens audio options during playback. Bumpers change tabs, Start plays or pauses and triggers seek.'
            : 'Pair a controller with this device, then press a button. Some TV browsers only pass through remote keys.'}</p>
        </div>
        <button className="nf-btn-info w-full" onClick={() => test(true)}><Radio size={18} />Test buttons</button>
      </div>}
    </Dialog>, document.body)}
  </>;
}
