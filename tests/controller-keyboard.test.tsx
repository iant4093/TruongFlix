import { useState } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import ControllerKeyboard from '../src/components/common/ControllerKeyboard';
import Dialog from '../src/components/common/Dialog';
import * as gamepad from '../src/lib/gamepad';
import TvNavigation, { sendKey } from '../src/components/common/TvNavigation';
import Field from '../src/components/library/Field';
import ProfileForm from '../src/components/profiles/ProfileForm';
import { useTvMode } from '../src/lib/tvMode';
import { consumeBack } from '../src/remote/backStack';
import { runTvAction } from '../src/remote/tvActions';

beforeEach(() => {
  useTvMode.setState({ keyboard: true, controller: true });
});

afterEach(() => {
  cleanup();
  useTvMode.setState(useTvMode.getInitialState());
});

function accept(control: HTMLElement) {
  control.focus();
  act(() => runTvAction('accept'));
}

function press(...names: string[]) {
  for (const name of names) accept(screen.getByRole('button', { name }));
}

it.each(['desktop', 'web'])('wraps category shoulders past Settings search on %s', async platform => {
  const loop = vi.spyOn(gamepad, 'startGamepadLoop').mockReturnValue(() => {});
  const box = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(16, 40, 80, 30));
  function Categories() {
    const [current, set] = useState('Movies');
    return <Dialog title="Settings" onClose={vi.fn()}>
      <nav data-nav-tabs="">
        <input type="search" aria-label="Search settings" />
        {['Movies', 'Music', 'About'].map(label =>
          <button key={label} aria-current={label === current ? 'page' : undefined} onClick={() => set(label)}>{label}</button>)}
      </nav>
    </Dialog>;
  }
  try {
    await act(async () => { render(<><TvNavigation /><Categories /></>); });
    const pad = loop.mock.calls.at(-1)![0];
    screen.getByLabelText('Search settings').focus();
    for (const [action, label] of [['prevTab', 'About'], ['nextTab', 'Movies'], ['nextTab', 'Music']] as const) {
      act(() => { if (platform === 'desktop') pad.onAction(action); else runTvAction(action); });
      const button = screen.getByRole('button', {name: label});
      expect(document.activeElement).toBe(button);
      expect(button.getAttribute('aria-current')).toBe('page');
    }
  } finally {
    loop.mockRestore();
    box.mockRestore();
  }
});

function Search() {
  const [query, setQuery] = useState('Ca');
  return (
    <>
      <input
        type="search"
        aria-label="Search movies"
        value={query}
        maxLength={3}
        onChange={(event) => setQuery(event.target.value)}
      />
      <p>Results for {query}</p>
    </>
  );
}

it('edits a populated search with controller OK, applies the field limit and commits only on Done', () => {
  render(
    <>
      <ControllerKeyboard />
      <Search />
    </>
  );
  const search = screen.getByRole<HTMLInputElement>('searchbox');
  accept(search);
  expect(screen.getByRole('dialog', { name: 'Search movies' }).contains(document.activeElement)).toBe(true);
  press('r', 'Backspace', 't', 's');
  expect(search.value).toBe('Ca');
  expect(screen.getByRole('status').textContent).toBe('Cat');
  press('Done');
  expect(search.value).toBe('Cat');
  expect(screen.getByText('Results for Cat')).toBeTruthy();
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(document.activeElement).toBe(search);
});

it.each(['desktop', 'web'])('moves the caret with controller arrows on %s and respects handled keys', (platform) => {
  render(<Search />);
  const search = screen.getByRole<HTMLInputElement>('searchbox');
  search.focus();
  search.setSelectionRange(1, 1);
  const move = (direction: 'left' | 'right') => {
    if (platform === 'desktop') sendKey(direction === 'left' ? 'ArrowLeft' : 'ArrowRight');
    else runTvAction(direction);
  };
  move('left');
  expect([search.selectionStart, search.selectionEnd]).toEqual([0, 0]);
  move('right');
  expect([search.selectionStart, search.selectionEnd]).toEqual([1, 1]);
  search.addEventListener('keydown', (event) => event.preventDefault(), { once: true });
  move('right');
  expect([search.selectionStart, search.selectionEnd]).toEqual([1, 1]);
});

it('discards the draft on Back and restores focus inside the underlying dialog', () => {
  const close = vi.fn();
  render(
    <>
      <ControllerKeyboard />
      <Dialog title="Settings" priority={100} onClose={close}>
        <Search />
      </Dialog>
    </>
  );
  const search = screen.getByRole<HTMLInputElement>('searchbox');
  accept(search);
  press('Clear', 'b');
  act(() => runTvAction('back'));
  expect(screen.getByRole('dialog', { name: 'Settings' })).toBeTruthy();
  expect(screen.queryByRole('dialog', { name: 'Search movies' })).toBeNull();
  expect(close).not.toHaveBeenCalled();
  expect(search.value).toBe('Ca');
  expect(document.activeElement).toBe(search);
});

it('consumes browser Back on web without navigating away from the search', async () => {
  const pop = vi.fn(() => consumeBack());
  window.addEventListener('popstate', pop);
  try {
    render(
      <>
        <ControllerKeyboard web />
        <Search />
      </>
    );
    const search = screen.getByRole<HTMLInputElement>('searchbox');
    accept(search);
    press('t');
    await waitFor(() => expect(history.state?.tf).toBe('overlay'));
    history.back();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(pop).toHaveReturnedWith(true);
    expect(document.activeElement).toBe(search);
    expect(search.value).toBe('Ca');
  } finally {
    window.removeEventListener('popstate', pop);
  }
});

it('offers only uppercase letters and digits up to the party code length', () => {
  render(
    <>
      <ControllerKeyboard />
      <input data-tv-code="6" aria-label="Party code" />
    </>
  );
  const code = screen.getByLabelText<HTMLInputElement>('Party code');
  accept(code);
  expect(screen.queryByRole('button', { name: 'Space' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Shift' })).toBeNull();
  press('R', '4', '2', 'D', 'A', '0', 'Q', 'Done');
  expect(code.value).toBe('R42DA0');
  expect(document.activeElement).toBe(code);
});

it('masks both the existing password and edits in the live preview', () => {
  render(
    <>
      <ControllerKeyboard />
      <input type="password" aria-label="Password" defaultValue="secret" />
    </>
  );
  const password = screen.getByLabelText<HTMLInputElement>('Password');
  accept(password);
  expect(screen.getByRole('status').textContent).toBe('••••••');
  press('3');
  expect(screen.getByRole('status').textContent).toBe('•••••••');
  expect(screen.getByRole('dialog').textContent).not.toContain('secret');
  press('Done');
  expect(password.value).toBe('secret3');
});

it('only offers digits for a profile PIN and previews exactly the four digits that will be saved', async () => {
  const submit = vi.fn(async () => {});
  render(
    <>
      <ControllerKeyboard />
      <ProfileForm profiles={[]} profile={null} onDone={vi.fn()} submit={submit} />
    </>
  );
  fireEvent.change(screen.getByLabelText('Profile name'), { target: { value: 'Sam' } });
  accept(screen.getByLabelText('Profile PIN'));
  expect(screen.queryByRole('button', { name: 'q' })).toBeNull();
  expect(screen.queryByRole('button', { name: '#+=' })).toBeNull();
  press('0', '2', '3', '4', '5');
  expect(screen.getByRole('status').textContent).toBe('••••');
  press('Done', 'Create profile');
  await waitFor(() => expect(submit).toHaveBeenCalledWith(expect.objectContaining({ pin: '0234' })));
});

it('drops the draft when signing out removes its field but leaves the keyboard host mounted', async () => {
  const { rerender } = render(
    <>
      <ControllerKeyboard />
      <Search />
    </>
  );
  accept(screen.getByRole('searchbox'));
  press('t');
  expect(screen.getByRole('status').textContent).toBe('Cat');
  rerender(
    <>
      <ControllerKeyboard />
      <button>Sign in</button>
    </>
  );
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(screen.queryByText('Cat')).toBeNull();
});

it('keeps the Library decimal keypad and its one-decimal-point validation', () => {
  const change = vi.fn();
  render(
    <>
      <ControllerKeyboard />
      <Field aria-label="Minimum rating" inputMode="decimal" value="" change={change} />
    </>
  );
  const rating = screen.getByLabelText('Minimum rating');
  accept(rating);
  expect(screen.queryByRole('button', { name: 'q' })).toBeNull();
  press('8', '.', '.', '5', 'Done');
  expect(change).toHaveBeenCalledExactlyOnceWith('8.5');
  expect(document.activeElement).toBe(rating);
});

it('lets OK confirm typed text, then offers the keyboard again on the next visit', () => {
  const submit = vi.fn();
  render(
    <>
      <ControllerKeyboard />
      <input type="search" onKeyDown={submit} />
    </>
  );
  const field = screen.getByRole('searchbox');
  field.focus();
  fireEvent.input(field, { target: { value: 'settings' } });
  accept(field);
  expect(submit).toHaveBeenCalledOnce();
  expect(screen.queryByRole('dialog')).toBeNull();
  field.blur();
  accept(field);
  press('Done');
  accept(field);
  expect(screen.getByRole('dialog')).toBeTruthy();
});

it('leaves Enter with the field when controller navigation is inactive', () => {
  useTvMode.setState({ keyboard: false, controller: false });
  const submit = vi.fn();
  render(
    <>
      <ControllerKeyboard />
      <input type="search" onKeyDown={submit} />
    </>
  );
  fireEvent.keyDown(screen.getByRole('searchbox'), { key: 'Enter' });
  expect(submit).toHaveBeenCalledOnce();
  expect(screen.queryByRole('dialog')).toBeNull();
});
