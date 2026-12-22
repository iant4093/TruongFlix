import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import LibraryBrowser from '../src/components/library/Browser';
import { LibraryProvider } from '../src/components/library/Provider';
import { QueueContents } from '../src/components/library/Queue';
import { replaceQueue, useVideoQueue } from '../src/lib/videoQueue';
import { shelfPlan } from '../src/components/library/Shelves';
import { groupsFor } from '../src/components/library/Collections';
import { consumeBack } from '../src/remote/backStack';
import { empty, identity, type LibraryClient, type Preferences } from '../src/lib/library';
import { buildMovieItem } from '../src/store/selectors';
import { movie } from './fixtures';

const a = buildMovieItem([{ ...movie, tmdb_id: 90, genres: '["Adventure"]' }]);
const b = buildMovieItem([{ ...movie, id: 2, title: 'Another', tmdb_id: 91, watched: 1, genres: '["Drama"]' }]);
const prefs = { ...empty, revision: 'one' };
afterEach(() => {
  cleanup();
  useVideoQueue.setState({ tracks: [] }, true);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  sessionStorage.clear();
});

it('announces queue conflicts and keeps focus on the move button when retrying', () => {
  const first = { id: 1, type: 'movie' as const, label: 'Moon', resume: 0 };
  const second = { ...first, type: 'episode' as const, label: 'Pilot' };
  replaceQueue(1, [first, second], { conflict: true });
  render(<QueueContents />);
  expect(screen.getByRole('status').textContent).toContain('another device');
  const move = screen.getAllByRole('button', { name: 'Move down' })[0];
  move.focus();
  fireEvent.click(move);
  expect(useVideoQueue.getState().tracks).toEqual([second, first]);
  expect(screen.queryByRole('status')).toBeNull();
  expect(document.activeElement).toBe(move);
});

it('uses viewer filters for pinned smart collections and retains a customized genre order', () => {
  const list = {
    id: 2,
    name: 'On deck',
    members: [],
    owner: 1,
    description: '',
    shared: false,
    version: 1,
    rule: { filter: { status: 'Unwatched' }, sort: 'Title', desc: false },
  } as const;
  const p: Preferences = {
    ...prefs,
    lists: [{ ...list, members: [] }],
    settings: { pins: [2], order: ['genre-Adventure', 'list-2'], hidden: ['recent'], hideWatched: true },
  };
  const groups = groupsFor([a, b], p.lists, []);
  const plan = shelfPlan('home', [a, b], [], groups, p, 20000);
  expect(plan.visible.slice(0, 2).map((r) => r.title)).toEqual(['Adventure', 'On deck']);
  expect(plan.visible.every((r) => r.id !== 'recent' && !r.items.includes(b))).toBe(true);
  expect(groups[0].items).toEqual([a]);
  expect(groupsFor([{ ...a, watched: true }, b], p.lists, [])[0].items).toEqual([]);
});

it('navigates from filters to a smart collection without popping the screen underneath', async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
  const save = vi.fn<LibraryClient['save']>(async (change) => {
    if (change.action !== 'save') throw Error('unexpected change');
    return { ...prefs, revision: 'two', lists: [{ ...change.list, id: 3, version: 1 }] };
  });
  const queue = vi.fn(async () => [{ id: 1, type: 'movie' as const, label: 'Sintel', resume: 0 }]);
  const client: LibraryClient = {
    read: async () => prefs,
    save,
    queue,
    artwork: vi.fn(),
    index: async () => ({ facts: {}, franchises: [] }),
  };
  const play = vi.fn();
  const pop = vi.fn(() => consumeBack());
  window.addEventListener('popstate', pop);
  try {
    render(
      <LibraryProvider web profile={1} unrestricted admin client={client} play={play}>
        <LibraryBrowser
          section="movies"
          items={[a, b]}
          continuing={[]}
          hero={null}
          wide={() => null}
          top={() => null}
          open={vi.fn()}
          person={vi.fn()}
        />
      </LibraryProvider>
    );
    const button = (name: string) => screen.getByRole('button', { name });
    await waitFor(() => expect(button('Surprise me').hasAttribute('disabled')).toBe(false));
    fireEvent.click(button('All titles'));
    fireEvent.click(button('Filters'));
    fireEvent.click(button('Unwatched'));
    await waitFor(() => expect(history.state?.tf).toBe('overlay'));
    fireEvent.click(button('Save as collection'));
    const editor = await screen.findByRole('dialog', { name: 'Save smart collection' });
    fireEvent.change(within(editor).getByLabelText('Collection name'), { target: { value: 'On deck' } });
    await waitFor(() => expect(history.state?.tf).toBe('overlay'));
    fireEvent.click(button('Save'));
    await screen.findByRole('button', { name: 'Play all' });
    expect(pop.mock.results.map((r) => r.value)).toEqual([true, true]);
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({
        list: expect.objectContaining({
          name: 'On deck',
          rule: expect.objectContaining({ filter: { kind: 'movie', status: 'Unwatched' } }),
        }),
      })
    );
    fireEvent.click(button('Play all'));
    await waitFor(() => expect(play).toHaveBeenCalledTimes(1));
    expect(queue).toHaveBeenCalledWith({ keys: [identity(a)] });
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(button('New collection')).toBeTruthy();
  } finally {
    window.removeEventListener('popstate', pop);
  }
});

it('previews a poster immediately, changes picks without autoplay and plays only on request', async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  const play = vi.fn();
  const picks: string[] = [];
  let ready!: () => void;
  const pending = new Promise<void>((resolve) => { ready = resolve; });
  const client: LibraryClient = {
    read: async () => prefs,
    save: vi.fn(),
    index: async () => ({ facts: {}, franchises: [] }),
    artwork: vi.fn(),
    queue: async ({ keys }) => {
      picks.push(keys[0]);
      if (picks.length === 2) await pending;
      return [{ key: keys[0], type: 'movie', id: picks.length, label: 'Pick', resume: 0 }];
    },
  };
  render(
    <LibraryProvider profile={1} unrestricted admin client={client} play={play}>
      <LibraryBrowser
        section="movies"
        items={[a, b]}
        continuing={[]}
        hero={null}
        wide={() => null}
        top={() => null}
        open={vi.fn()}
        person={vi.fn()}
      />
    </LibraryProvider>
  );
  const button = (name: string) => screen.getByRole('button', { name });
  await waitFor(() => expect(button('Surprise me').hasAttribute('disabled')).toBe(false));
  fireEvent.click(button('Surprise me'));
  const dialog = await screen.findByRole('dialog', { name: 'Surprise me' });
  await waitFor(() => expect(dialog.querySelector('[data-tv-card]')?.className).toContain('aspect-[2/3]'));
  const another = button('Pick another');
  another.focus();
  fireEvent.click(another);
  // A disabled button drops D-pad focus while the TV waits for its next poster.
  expect(another.hasAttribute('disabled')).toBe(false);
  expect(another.getAttribute('aria-disabled')).toBe('true');
  fireEvent.click(another);
  fireEvent.click(button('Play'));
  expect(picks).toHaveLength(2);
  expect(new Set(picks).size).toBe(2);
  ready();
  await waitFor(() => expect(another.hasAttribute('aria-disabled')).toBe(false));
  expect(document.activeElement).toBe(another);
  expect(play).not.toHaveBeenCalled();
  fireEvent.click(button('Play'));
  expect(play).toHaveBeenCalledWith([expect.objectContaining({ key: picks[1] })]);
});
