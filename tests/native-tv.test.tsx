import { useState } from 'react';
import Navigation from '../src/components/layout/Navigation';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import TvDigits from '../src/remote/TvDigits';
import { prepareTvWindow, useTvHomeBack } from '../src/remote/nativeTv';
import { installArrowNavigation } from '../src/remote/arrowNavigation';

vi.hoisted(() => {
  Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'Android TV TruongFlixTV/1' });
});
let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  dispose = undefined;
  cleanup();
  vi.restoreAllMocks();
});

it('keeps numeric shortcuts and Backspace in the keypad and restores focus after a failed PIN', () => {
  dispose = installArrowNavigation();
  function Digits({busy}: {busy: boolean}) {
    const [value, change] = useState('');
    return <TvDigits length={4} disabled={busy} label="PIN" value={value} onChange={change} />;
  }
  const {rerender} = render(<Digits busy={false} />);
  const first = screen.getByRole('button', {name:'1'});
  expect(document.activeElement).toBe(first);
  for (const key of ['2','5','8','Backspace']) fireEvent.keyDown(window, {key});
  expect(screen.getByLabelText('2 of 4 digits')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', {name:'Clear'}));
  expect(screen.getByLabelText('0 of 4 digits')).toBeTruthy();
  rerender(<Digits busy />);
  first.blur();
  rerender(<Digits busy={false} />);
  expect(document.activeElement).toBe(first);
});

it.each([false, true])('closes search from a result without leaving the profile (controller=%s)', controller => {
  const leave = vi.fn();
  function Home() {
    const [query, setQuery] = useState('arr');
    useTvHomeBack(true, leave);
    return <>
      <Navigation view="home" kind="movie" setView={vi.fn()} setKind={vi.fn()} unrestricted
        returnHome={vi.fn()} search={query} setSearch={setQuery}>{null}</Navigation>
      {query && <button data-nav-tile="">Arrival</button>}
    </>;
  }
  dispose = installArrowNavigation();
  render(<Home />);
  screen.getByText('Arrival').focus();
  fireEvent(window, new CustomEvent('tf-tv-input', { cancelable: true, detail: { action: 'back', controller } }));
  expect(leave).not.toHaveBeenCalled();
  expect(screen.queryByText('Arrival')).toBeNull();
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Search' }));
});

it('routes X to the focused secondary action inside a dialog, even when the action is busy', () => {
  const main = vi.fn(), related = vi.fn();
  dispose = installArrowNavigation();
  render(<div role="dialog">
    <button data-tv-secondary="" onClick={main}>Main</button>
    <div data-nav-tile=""><button>Open</button><button data-tv-secondary="" onClick={related}>Save</button></div>
  </div>);
  const send = () => fireEvent(window, new CustomEvent('tf-tv-input', { cancelable: true, detail: { action: 'secondary', controller: true } }));
  const save = screen.getByText('Save');
  save.focus();
  send();
  expect(related).toHaveBeenCalledOnce();
  save.setAttribute('aria-disabled', 'true');
  send();
  expect(related).toHaveBeenCalledOnce();
  expect(main).not.toHaveBeenCalled();
});

it('passes a controller click once, pops one screen, and hands Back to the native host at sign-in', () => {
  const pressed = vi.fn(), leave = vi.fn();
  function Home() {
    useTvHomeBack(true, leave);
    return <><button onClick={pressed}>Watch</button><div hidden role="menu" /></>;
  }
  const send = (action: string, release = false) => window.dispatchEvent(new CustomEvent('tf-tv-input',
    {cancelable:true, detail: { action, release, controller:true }}));
  dispose = installArrowNavigation();
  const {unmount}=render(<Home />);
  expect(document.documentElement.dataset.tvReady).toBe('true');
  const button = screen.getByText('Watch');
  button.focus();
  expect(send('accept')).toBe(false);
  send('accept', true);
  expect(pressed).toHaveBeenCalledOnce();
  send('back');
  expect(leave).toHaveBeenCalledOnce();
  unmount();
  render(<div data-tv-entry="login" />);
  expect(send('back')).toBe(true);
});

it('pauses video and music together when a TV app leaves the foreground', () => {
  prepareTvWindow();
  expect(document.documentElement.classList.contains('tf-vega-tv')).toBe(false);
  const pause=vi.spyOn(HTMLMediaElement.prototype,'pause').mockImplementation(()=>{});
  render(<><video /><audio /></>);
  window.dispatchEvent(new Event('tf-tv-background'));
  expect(pause).toHaveBeenCalledTimes(2);
});

it('marks the Vega WebView before rendering the catalog', async () => {
  const android = navigator.userAgent;
  Object.defineProperty(navigator, 'userAgent', { value: 'Mozilla/5.0 (VegaTV/2; Fire TV) TruongFlixTV/1' });
  try {
    vi.resetModules();
    const vega = await import('../src/remote/nativeTv');
    vega.prepareTvWindow();
    expect(document.documentElement.matches('.tf-native-tv.tf-vega-tv')).toBe(true);
  } finally {
    Object.defineProperty(navigator, 'userAgent', { value: android });
    document.documentElement.classList.remove('tf-vega-tv');
  }
});
