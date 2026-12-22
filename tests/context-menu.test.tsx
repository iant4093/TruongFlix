import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import ContextMenu, { initContextMenu } from '../src/components/common/ContextMenu';
import CastGrid from '../src/components/common/CastGrid';
import CatalogCard from '../src/components/browse/CatalogCard';
import { ChannelTile } from '../src/components/live/LiveCards';
import Downloads from '../src/components/layout/Downloads';
import { play } from '../src/services/player';
import { setWatched } from '../src/services/db';
import { useLibraryStore } from '../src/store/useLibraryStore';
import { buildMovieItem } from '../src/store/selectors';
import type { EpisodeRow, Profile } from '../src/types/media';
import { movie, torrentItem } from './fixtures';

vi.mock('../src/services/player', () => ({ play: vi.fn(), playItem: vi.fn() }));
vi.mock('../src/services/db');
vi.mock('../src/components/common/AutoChecks', () => ({ CheckNotice: () => null }));
vi.mock('../src/hooks/useCatalogLogo', () => ({ default: () => null }));
vi.mock('../src/hooks/useSuggestionVisibility', () => ({ useSuggestionVisibility: vi.fn() }));

const admin = { id: 1, role: 'admin', maturity: 'all' } as Profile;
const viewer = { id: 2, role: 'user', maturity: 'all', download_mask: 0 } as Profile;
const film = buildMovieItem([{ ...movie, tmdb_id: 42 }]);
let stop: () => void;
beforeEach(() => {
  useLibraryStore.setState(useLibraryStore.getInitialState(), true);
  useLibraryStore.setState({ activeProfile: admin, items: [film], reload: vi.fn() });
  stop = initContextMenu();
  render(<ContextMenu />);
});
afterEach(() => {
  cleanup();
  stop();
});

const option = (name: string | RegExp) => screen.getByRole('menuitem', { name });
const pick = async (name: string) =>
  act(async () => {
    fireEvent.click(option(name));
  });

it('offers resume and a separate restart, and invalidates open file actions on a profile change', async () => {
  render(<button data-item-key={film.key}>Film</button>);
  const button = screen.getByText('Film');
  fireEvent.contextMenu(button);
  expect(option('Resume')).toBeTruthy();
  expect(option(/Show in/)).toBeTruthy();
  await pick('Play from beginning');
  expect(play).toHaveBeenCalledWith(expect.objectContaining({ id: movie.id, startTime: 0 }));
  fireEvent.contextMenu(button);
  act(() => useLibraryStore.setState({ activeProfile: viewer }));
  expect(screen.queryByRole('menu')).toBeNull();
  fireEvent.contextMenu(button);
  expect(screen.queryByRole('menuitem', { name: /Show in|Fix match/ })).toBeNull();
  await pick('Mark as watched');
  expect(setWatched).toHaveBeenCalledWith('movie', movie.id, true);
  act(() => useLibraryStore.setState({ profileGate: 'select' }));
  fireEvent.contextMenu(button);
  expect(screen.queryByRole('menu')).toBeNull();
});

it('targets the episode under the pointer instead of the default episode for its show', async () => {
  const series = { ...film, key: 'tv:4', kind: 'tv' as const, id: 4 };
  const episode = {
    id: 9,
    title: 'Return',
    series_id: 4,
    season_number: 2,
    episode_number: 4,
    progress_seconds: 36,
    file_path: 'return.mkv',
  } as EpisodeRow;
  useLibraryStore.setState({
    items: [series],
    episodesBySeries: new Map([[series.id, [{ ...episode, id: 8, episode_number: 3 }, episode]]]),
  });
  render(
    <div data-context-title={series.key}>
      <button data-context-title={series.key} data-context-episode="9">
        Episode
      </button>
    </div>
  );
  const button = screen.getByText('Episode');
  fireEvent.contextMenu(button);
  await pick('Resume S2:E4');
  expect(play).toHaveBeenCalledWith(expect.objectContaining({ id: 9, type: 'episode', startTime: 36 }));
  fireEvent.contextMenu(button);
  await pick('Episode details');
  expect(useLibraryStore.getState()).toMatchObject({ detailKey: series.key, detailEpisodeId: 9 });
});

it('keeps native overrides, selected text and editing ahead of card actions', () => {
  render(
    <div data-item-key={film.key}>
      <input defaultValue="Hello" />
      <span>Read this</span>
    </div>
  );
  const field = screen.getByRole('textbox');
  expect(fireEvent.contextMenu(field, { shiftKey: true })).toBe(true);
  expect(screen.queryByRole('menu')).toBeNull();
  fireEvent.contextMenu(field);
  expect(option('Paste')).toBeTruthy();
  expect(screen.queryByText('Resume')).toBeNull();
  const text = screen.getByText('Read this');
  expect(fireEvent.contextMenu(text, { shiftKey: true })).toBe(false);
  window.getSelection()!.selectAllChildren(text);
  fireEvent.contextMenu(text);
  expect(screen.getAllByRole('menuitem').map((i) => i.textContent)).toEqual(['Copy']);
  window.getSelection()!.removeAllRanges();
});

it('opens from the keyboard, restores focus and activates once', async () => {
  const favorite = vi.fn();
  render(<ChannelTile name="Sports" subtitle="HD" favorite onFavorite={favorite} onPlay={vi.fn()} />);
  const button = screen.getByRole('button', { name: 'Play Sports' });
  button.focus();
  fireEvent.keyDown(button, { key: 'F10', shiftKey: true });
  expect(document.activeElement).toBe(screen.getByRole('menu'));
  fireEvent.keyDown(window, { key: 'Escape' });
  expect(document.activeElement).toBe(button);
  fireEvent.keyDown(button, { key: 'ContextMenu' });
  fireEvent.keyDown(window, { key: 'ArrowDown' });
  await act(async () => {
    fireEvent.keyDown(window, { key: 'Enter' });
  });
  expect(favorite).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole('menu')).toBeNull();
});

it('uses the cast member inside the title and closes on outside pointer events', async () => {
  const onOpen = vi.fn();
  const person = { id: 8, name: 'Avery', character: 'Sam', profile_path: null };
  render(
    <div data-context-title={film.key}>
      <CastGrid people={[person]} onOpen={onOpen} />
    </div>
  );
  fireEvent.contextMenu(screen.getByText('Sam'));
  expect(option('Copy character name')).toBeTruthy();
  expect(screen.queryByText('Resume')).toBeNull();
  fireEvent.pointerDown(document.body);
  expect(screen.queryByRole('menu')).toBeNull();
  fireEvent.contextMenu(screen.getByText('Avery'));
  await pick('View filmography');
  expect(onOpen).toHaveBeenCalledWith(person);
});

it('respects download permissions and release dates on discovery cards', async () => {
  const item = { ...film, id: 42, kind: 'movie' as const };
  const actions = { onOpen: vi.fn(), onQuick: vi.fn(), onSave: vi.fn() };
  const card = (releaseDate?: string) => (
    <CatalogCard item={{ ...item, releaseDate }} actions={actions} inLibrary={false} saved={false} meta="" />
  );
  const view = render(card());
  const open = () => fireEvent.contextMenu(screen.getByRole('button', { name: 'View Sintel' }));
  open();
  expect(option('Watch trailer')).toBeTruthy();
  await pick('Download');
  expect(actions.onQuick).toHaveBeenCalledWith(expect.objectContaining({ id: 42 }), 'download');
  act(() => useLibraryStore.setState({ activeProfile: viewer }));
  open();
  expect(screen.queryByText('Download')).toBeNull();
  expect(option('Play')).toBeTruthy();
  view.rerender(card('2999-01-01'));
  open();
  expect(screen.queryByText('Play')).toBeNull();
  await pick('Add to My List');
  expect(actions.onSave).toHaveBeenCalledOnce();
});

it('only exposes download management to the owner or admin and preserves cancel confirmation', async () => {
  const confirm = vi.fn(async () => false);
  useLibraryStore.setState({
    activeProfile: viewer,
    downloadsOpen: true,
    confirm,
    torrents: [torrentItem({ tmdbId: 42, requestedBy: 1 })],
  });
  render(<Downloads />);
  const open = () => fireEvent.contextMenu(screen.getByRole('button', { name: 'Open Sintel in Library' }));
  open();
  expect(screen.queryByText('Pause download')).toBeNull();
  expect(screen.queryByText('Cancel download')).toBeNull();
  act(() => useLibraryStore.setState({ activeProfile: admin }));
  open();
  expect(option('Pause download')).toBeTruthy();
  await pick('Cancel download');
  expect(confirm).toHaveBeenCalledOnce();
  open();
  await pick('Open in Library');
  expect(useLibraryStore.getState()).toMatchObject({ downloadsOpen: false, detailKey: film.key });
});

it('skips unavailable actions in multiview and leaves browser menus alone without the desktop listener', () => {
  render(<ChannelTile name="News" subtitle="HD" selected favorite={false} onFavorite={vi.fn()} onPlay={vi.fn()} />);
  const button = screen.getByRole('button', { name: 'Add News to multiview' });
  button.focus();
  fireEvent.keyDown(button, { key: 'ContextMenu' });
  expect((option('In multiview') as HTMLButtonElement).disabled).toBe(true);
  expect(screen.getByRole('menu').getAttribute('aria-activedescendant')).toBe(option('Add to favorites').id);
  act(() => stop());
  expect(fireEvent.contextMenu(button)).toBe(true);
  expect(screen.queryByRole('menu')).toBeNull();
});

it('does not offer playback for an unfinished file that cannot stream', () => {
  useLibraryStore.setState({ blockedDownloads: new Set([movie.file_path]) });
  render(<button data-item-key={film.key}>Movie</button>);
  fireEvent.contextMenu(screen.getByText('Movie'));
  expect(screen.queryByRole('menuitem', { name: /Resume|Play/ })).toBeNull();
  expect(option('More info')).toBeTruthy();
});
