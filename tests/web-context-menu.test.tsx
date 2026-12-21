import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { CardMenus, RemoteMenus } from '../src/remote/RemoteMenus';
import { Poster } from '../src/remote/RemoteBits';
import { ChannelTile } from '../src/components/live/LiveCards';
import { createSelectHold } from '../src/lib/cardPress';
import RemoteCatalog from '../src/remote/RemoteCatalog';
import { api } from '../src/remote/api';
import type { RemoteItem } from '../src/remote/types';

vi.mock('../src/remote/api', async original => ({
  ...await original<typeof import('../src/remote/api')>(), api: vi.fn(),
}));
vi.mock('../src/remote/RemoteScores', () => ({ RemoteScores: () => null }));
vi.mock('../src/remote/backStack', () => ({ useBackToClose: vi.fn() }));

const who = { id: 3, key: 'profile-key' };
const film = { key: 'movie-12', kind: 'movie', tmdbId: 42, title: 'Test film', progress: 0.4 } as RemoteItem;
const option = (name: string) => screen.getByRole('menuitem', { name });
const pick = (name: string) => act(async () => { fireEvent.click(option(name)); });

beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  render(<RemoteMenus />);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it('offers local playback and profile-specific list actions while preserving browser actions elsewhere', async () => {
  const play = vi.fn(), change = vi.fn(), open = vi.fn();
  render(<CardMenus who={who} play={play} onListChange={change}>
    <Poster item={{ ...film }} onClick={open} />
    <input />
  </CardMenus>);
  const card = screen.getByRole('button', { name: film.title });
  expect(fireEvent.contextMenu(card, { shiftKey: true })).toBe(true);
  expect(fireEvent.contextMenu(screen.getByRole('textbox'))).toBe(true);
  expect(fireEvent.contextMenu(card)).toBe(false);
  expect(option('Resume')).toBeTruthy();
  expect(screen.queryByText('Watch trailer')).toBeNull();
  await pick('Play from beginning');
  expect(play).toHaveBeenCalledWith(film.key, true);
  card.focus();
  fireEvent.keyDown(card, { key: 'F10', shiftKey: true });
  await pick('Add to My List');
  expect(api).toHaveBeenCalledWith('/mylist', { body: { profile: who.id, key: who.key, id: 12, kind: 'movie', value: true } });
  expect(change).toHaveBeenCalledWith(expect.objectContaining({ myList: true }), true);
  expect(open).not.toHaveBeenCalled();
});

function channel() {
  const play = vi.fn(), favorite = vi.fn();
  render(<ChannelTile name="News" subtitle="Live" onPlay={play} favorite={false} onFavorite={favorite} />);
  return { card: screen.getByRole('button', { name: 'Play News' }), play, favorite };
}

it('distinguishes a short Select from a held button and restores focus on dismissal', async () => {
  vi.useFakeTimers();
  const { card, play, favorite } = channel();
  const hold = createSelectHold();
  try {
    card.focus();
    expect(hold.begin('key', play)).toBe(true);
    hold.release('key');
    expect(play).toHaveBeenCalledTimes(1);
    hold.begin('pad', play);
    act(() => vi.advanceTimersByTime(600));
    hold.release('pad');
    expect(screen.getByRole('menu').dataset.contextMenu).toBe('tv');
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
    await act(async () => { fireEvent.keyDown(document.activeElement!, { key: 'Enter' }); });
    expect(favorite).toHaveBeenCalledOnce();
    expect(play).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(card);
    hold.begin('key', play);
    fireEvent.blur(window);
    act(() => vi.advanceTimersByTime(700));
    hold.release('key');
    expect(screen.queryByRole('menu')).toBeNull();
    expect(play).toHaveBeenCalledOnce();
  } finally { hold.dispose(); }
});

it('leaves taps and scrolling alone and consumes the release click after a touch hold', () => {
  vi.useFakeTimers();
  const { card, play } = channel();
  const finger = (type: string, x = 45) => fireEvent(card, Object.assign(new MouseEvent('pointer' + type,
    { bubbles: true, clientX: x, clientY: 50 }), { isPrimary: true, pointerId: 1, pointerType: 'touch' }));
  finger('down');
  finger('move', 80);
  act(() => vi.advanceTimersByTime(600));
  expect(screen.queryByRole('menu')).toBeNull();
  finger('up');
  finger('down');
  act(() => vi.advanceTimersByTime(600));
  expect(screen.getByRole('menu').dataset.contextMenu).toBe('touch');
  finger('up');
  fireEvent.click(card, { detail: 1 });
  expect(play).not.toHaveBeenCalled();
  fireEvent.keyDown(window, { key: 'Escape' });
  finger('down');
  finger('up');
  fireEvent.click(card, { detail: 1 });
  expect(play).toHaveBeenCalledOnce();
});

it('checks catalog access before offering a download and again when opening the title', async () => {
  const item = { id: 9, title: 'Hidden Seas', kind: 'movie', year: 2024, poster: '/poster.jpg', genres: [] };
  const saved = { items: [], toggle: vi.fn(), changed: vi.fn(), retry: vi.fn(), error: false };
  const request = vi.fn();
  let allowed = false;
  vi.mocked(api).mockImplementation(async path => {
    switch (path.split('?')[0]) {
      case '/catalog': return { items: [item], pages: 1 };
      case '/catalog/status': return { job: null, transfers: [] };
      case '/catalog/title': return { detail: item, allowed, enabled: true, configured: true };
      case '/catalog/request': request(); return { job: null };
    }
  });
  render(<CardMenus who={who} play={vi.fn()} saved={saved} onListChange={vi.fn()}>
    <RemoteCatalog who={who} library={[]} open={vi.fn()} play={vi.fn()} onAuthError={vi.fn()} />
  </CardMenus>);
  const card = await screen.findByRole('button', { name: item.title });
  await act(async () => { fireEvent.contextMenu(card); });
  expect(option('Watch trailer')).toBeTruthy();
  expect(screen.queryByText('Download to Library')).toBeNull();
  allowed = true;
  fireEvent.contextMenu(card);
  await screen.findByRole('menuitem', { name: 'Download to Library' });
  allowed = false;
  await pick('Download to Library');
  await screen.findByText('Server downloads are off for this profile.');
  expect(request).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  allowed = true;
  fireEvent.contextMenu(card);
  await screen.findByRole('menuitem', { name: 'Download to Library' });
  await pick('Download to Library');
  await waitFor(() => expect(request).toHaveBeenCalledOnce());
});
