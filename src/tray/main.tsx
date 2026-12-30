import '../blockPrint';
import { createRoot } from 'react-dom/client';
import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { startGamepadLoop } from '../lib/gamepad';
import { moveFocus, type Direction } from '../lib/spatialNav';
import { TrayPanel } from './TrayPanel';
import type { TrayAction, TrayState } from './types';
import '../index.css';
import './tray.css';

const send = (action: TrayAction, key?: string) => invoke('tray_command', { action, key });
const arrows: Record<string, Direction> = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' };

function TrayApp() {
  const [state, setState] = useState<TrayState>();
  const [visible, setVisible] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let live = true;
    let shown = false;
    const visibility = (value: boolean) => {
      if (!live) return;
      shown = value;
      setVisible(value);
      if (!value) { setState(undefined); setFailed(false); }
    };
    // The initial show may happen before this page is loaded. Subscribe first.
    const subscriptions = Promise.all([
      listen<TrayState>('tray-state', ({ payload }) => {
        if (live && shown) { setState(payload); setFailed(false); }
      }),
      listen<boolean>('tray-visible', ({ payload }) => visibility(payload)),
    ]);
    subscriptions.then(() => getCurrentWindow().isVisible()).then(visibility).catch(() => setFailed(true));
    return () => { live = false; void subscriptions.then(stops => stops.forEach(stop => stop())).catch(() => {}); };
  }, []);

  useEffect(() => {
    if (!visible || state) return;
    const timer = window.setTimeout(() => setFailed(true), 4500);
    return () => window.clearTimeout(timer);
  }, [visible, state]);

  useEffect(() => {
    if (!visible) return;
    const hide = () => void send('hide');
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape') hide();
      else if (arrows[event.key]) moveFocus(arrows[event.key]);
      else return;
      event.preventDefault();
    };
    const refresh = () => void send('refresh').catch(() => setFailed(true));
    refresh();
    const timer = window.setInterval(refresh, 1500);
    const stop = startGamepadLoop({ onAction: action => {
      if (!document.hasFocus()) return;
      if (action === 'back') hide();
      if (action === 'accept' && document.activeElement instanceof HTMLButtonElement) document.activeElement.click();
      if (action === 'up' || action === 'down' || action === 'left' || action === 'right') moveFocus(action);
    } });
    window.addEventListener('keydown', key);
    return () => { clearInterval(timer); stop(); window.removeEventListener('keydown', key); };
  }, [visible]);

  return <TrayPanel key={String(visible)} state={state} failed={failed} onAction={(action, key) => {
    void send(action, key).catch(() => setFailed(true));
  }} />;
}

window.addEventListener('contextmenu', event => event.preventDefault());
createRoot(document.getElementById('root')!).render(<TrayApp />);
