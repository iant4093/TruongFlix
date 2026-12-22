import { homeScope, rememberShown } from '../src/services/discovery/rotation';
import Navigation from '../src/components/layout/Navigation';
import Library from '../src/remote/RemoteLibrary';
import { MyListButton } from '../src/remote/RemoteBits';
import { useSaved } from '../src/remote/RemoteSaved';
import { Ratings, useRatings } from '../src/remote/RemoteRatings';
import type { RemoteItem } from '../src/remote/types';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import RemoteCatalog from '../src/remote/RemoteCatalog';
import { api } from '../src/remote/api';

vi.mock('../src/remote/api', async importOriginal => ({
  ...await importOriginal<typeof import('../src/remote/api')>(),
  api: vi.fn(),
}));
vi.mock('../src/remote/RemoteScores', () => ({ RemoteScores: () => null }));
vi.mock('../src/remote/backStack', () => ({ useBackToClose: vi.fn() }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('keeps a server download in the same title through quality selection, confirmation and transfer progress', async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
  const item = { id: 9, title: 'Hidden Seas', kind: 'movie', year: 2024, poster: '/poster.jpg', genres: [] };
  const job = { id: 'pending', selection: { ...item, tmdbId: item.id }, copy: { resolution: '4K', bytes: 1000 } };
  let stage = 'idle';
  vi.mocked(api).mockImplementation(async (path, opts) => {
    switch (path.split('?')[0]) {
      case '/catalog': return { items: [item], pages: 1 };
      case '/catalog/title': return { detail: item, allowed: true, enabled: true, configured: true };
      case '/catalog/request':
        expect(opts?.body).toMatchObject({ quality: '4K', id: 9 });
        stage = 'review';
        return { job: { ...job, confirm: true } };
      case '/catalog/decision':
        expect(opts?.body).toMatchObject({ request: job.id, accept: true });
        stage = 'started';
        return { ok: true };
      case '/catalog/status':
        return {
          job: stage === 'idle' ? null : { ...job, confirm: stage === 'review', done: stage === 'started', started: stage === 'started' },
          transfers: stage === 'started' ? [{ title: item.title, tmdbId: 9, kind: 'movie', percent: 25, status: 'Downloading' }] : [],
        };
    }
  });
  render(<RemoteCatalog who={{ id: 1 }} library={[]} open={vi.fn()} play={vi.fn()} onAuthError={vi.fn()} />);
  fireEvent.click(await screen.findByRole('button', { name: item.title }));
  const title = await screen.findByRole('dialog', { name: item.title });
  for (const name of ['4K', 'Download movie to Library', 'Download to Library']) {
    fireEvent.click(await within(title).findByRole('button', { name }));
  }
  expect(await within(title).findByText('25%')).toBeTruthy();
  expect(screen.getByRole('dialog', { name: item.title })).toBe(title);
  expect(stage).toBe('started');
});

it.each([true, false])('offers season review only for complete seasons and keeps episode downloads explicit (complete=%s)', async complete => {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
  const item = { id: 9, kind: 'tv' as const, title: 'Harbor', year: 2024, overview: '', poster: null, backdrop: null, voteAverage: 7 };
  const job = { id: 'pending', confirm: true, selection: { ...item, tmdbId: item.id, season: 2 },
    copy: { resolution: '1080p', bytes: 1000, episodes: 1, skipped: 1 } };
  const requests: unknown[] = [];
  vi.mocked(api).mockImplementation(async (path, opts) => {
    switch (path.split('?')[0]) {
      case '/catalog/title': return { detail: { ...item, seasons: [{ number: 2 }] }, allowed: true, enabled: true, configured: true,
        season: 2, complete, episodes: [{ episode_number: 1, title: 'Dawn' }, { episode_number: 2, title: 'Dusk' }] };
      case '/catalog/request': requests.push(opts?.body); return { job };
      case '/catalog/status': return { job: requests.length ? job : null, transfers: [] };
    }
  });
  render(<RemoteCatalog initial={item} who={{ id: 1 }} library={[]} open={vi.fn()} play={vi.fn()} onAuthError={vi.fn()} />);
  fireEvent.click(await screen.findByText('1. Dawn'));
  expect(requests).toHaveLength(0);
  const pack = screen.queryByRole('button', { name: 'Download season 2' });
  if (complete) {
    fireEvent.click(pack!);
    expect(await screen.findByText(/1 episode to download · Skipping 1 already in Library/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Download to Library' })).toBeTruthy();
    expect(requests).toMatchObject([{ fullSeason: true, season: 2 }]);
  } else {
    expect(pack).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Download episode 2: Dusk' }));
    expect(requests).toMatchObject([{ fullSeason: false, season: 2, episode: 2 }]);
  }
});

it('rotates featured artwork on Home and keeps Continue Watching and the catalog in separate shelves', async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  const first = { id: 1, title: 'Blue', kind: 'movie', backdrop: '/blue.jpg', genres: [] };
  const second = { ...first, id: 2, title: 'Green', backdrop: '/green.jpg' };
  vi.mocked(api).mockImplementation(async path => path.startsWith('/catalog?')
    ? { items: [first, second], pages: 1 } : { job: null, transfers: [] });
  render(<RemoteCatalog who={{ id: 1 }} library={[]} open={vi.fn()} play={vi.fn()} onAuthError={vi.fn()}
    resume={{ title: 'Continue Watching', items: [{ key: 'movie-4', kind: 'movie', title: 'Resume me' } as never] }} />);
  const hero = await screen.findByRole('region', { name: 'Featured titles' });
  expect(within(hero).getByRole('heading').textContent).toBe('Blue');
  fireEvent.click(within(hero).getByLabelText('Next featured title'));
  expect(within(hero).getByRole('heading').textContent).toBe('Green');
  const card = screen.getByRole('button', { name: 'Resume me' });
  expect(card.closest('[data-nav-row]')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Blue' }).closest('[data-nav-row]')).not.toBe(card.closest('[data-nav-row]'));
});

it('keeps remote focus and ignores repeat presses while a library title is being saved', async () => {
  const item = { key: 'movie-2', kind: 'movie', title: 'Harbor' } as RemoteItem;
  const changed = vi.fn();
  vi.mocked(api).mockClear().mockResolvedValue({});
  render(<MyListButton who={{ id: 1 }} item={item} onChange={changed} />);
  const save = screen.getByLabelText('Add to My List');
  save.focus();
  fireEvent.click(save);
  expect(save.hasAttribute('disabled')).toBe(false);
  expect(save.getAttribute('aria-disabled')).toBe('true');
  fireEvent.click(save);
  await vi.waitFor(() => expect(changed).toHaveBeenCalledWith(true));
  expect(api).toHaveBeenCalledOnce();
  expect(document.activeElement).toBe(save);
  expect(save.hasAttribute('aria-disabled')).toBe(false);
});

it('uses the desktop shelf reasons and lets a viewer save and rate a non-library title', async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
  const item = { id: 40, kind: 'movie', title: 'Harbor', backdrop: '/harbor.jpg', year: 2025, voteAverage: 7 };
  const writes: unknown[] = [];
  vi.mocked(api).mockImplementation(async (path, options) => {
    if (options?.body) writes.push(options.body);
    switch (path.split('?')[0]) {
      case '/catalog/discover': return [{ key: 'picks', title: 'Picks', reasons: { 40: 'Because you enjoy drama' }, items: [item] }];
      case '/catalog/title': return { detail: { ...item, genres: ['Drama'] }, allowed: false };
      case '/catalog/status': return { job: null, transfers: [] };
      case '/catalog/following': return { rules: [], requests: [], can: [] };
      case '/catalog/saved':
      case '/catalog/ratings': return [];
      default: return {};
    }
  });
  const who = { id: 1 };
  const auth = vi.fn();
  function Home() {
    const ratings = useRatings(who, true, auth);
    const saved = useSaved(who, true, false, auth);
    return <Ratings.Provider value={ratings}>
      <RemoteCatalog who={who} library={[]} saved={saved} open={vi.fn()} play={vi.fn()} onAuthError={auth} />
    </Ratings.Provider>;
  }
  render(<Home />);
  expect(await screen.findByText('Because you enjoy drama')).toBeTruthy();
  const save = screen.getByLabelText('Add to My List');
  save.focus();
  fireEvent.click(save);
  expect(save.hasAttribute('disabled')).toBe(false);
  expect(save.getAttribute('aria-disabled')).toBe('true');
  fireEvent.click(save);
  await screen.findByLabelText('Remove from My List');
  expect(document.activeElement).toBe(save);
  fireEvent.click(screen.getByRole('button', { name: 'Harbor' }));
  const dialog = await screen.findByRole('dialog');
  expect(within(dialog).getByLabelText('Remove from My List')).toBeTruthy();
  fireEvent.click(within(dialog).getByRole('button', { name: 'Rate this title' }));
  fireEvent.click(within(dialog).getByRole('menuitemcheckbox', { name: 'Love' }));
  await within(dialog).findByRole('button', { name: 'Change rating (Loved)' });
  fireEvent.click(within(dialog).getByLabelText('Close'));
  fireEvent.click(screen.getByRole('button', { name: 'Ratings' }));
  expect(screen.getByRole('button', { name: 'Harbor' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Change rating (Loved)' }));
  expect(screen.getByRole('menuitem', { name: 'Remove rating' })).toBeTruthy();
  expect(writes).toEqual([
    { kind: 'movie', id: 40, profile: 1, value: true },
    { kind: 'movie', id: 40, profile: 1, value: 'love' },
  ]);
});

it('keeps Library browsing within its media type and filters the full grid with a remote', async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
  const movie = { key: 'movie-1', title: 'Blue', kind: 'movie', genres: ['Drama'], backdrop: '/blue', watched: true } as RemoteItem;
  const show = { ...movie, key: 'tv-1', kind: 'tv', title: 'Green' } as RemoteItem;
  const all = [movie, show, { ...movie, title: 'Yellow', key: 'movie-2', watched: false }];
  const open = vi.fn();
  render(<Library lib={{ all, featured: show, rows: [{ title: 'Recently Added', items: all }] }} tab="movies"
    who={{ id: 1 }} open={open} play={vi.fn()} onListChange={vi.fn()} />);
  expect(screen.getByRole('heading', { name: 'Blue' })).toBeTruthy();
  expect(screen.queryByLabelText('Green')).toBeNull();
  fireEvent.click(screen.getByLabelText('All titles'));
  fireEvent.click(screen.getByLabelText('Show'));
  fireEvent.keyDown(window, { key: 'ArrowDown' });
  fireEvent.keyDown(window, { key: 'Enter' });
  expect(screen.queryByLabelText('Blue')).toBeNull();
  fireEvent.click(screen.getByLabelText('Yellow'));
  expect(open).toHaveBeenCalledWith('movie-2');
});

it('switches media scopes without carrying the old Movies highlight over to Library', () => {
  const props = { unrestricted: true, kind: 'movie' as const, setKind: vi.fn(), search: '', setSearch: vi.fn(),
    setView: vi.fn(), returnHome: vi.fn(), children: null };
  const { rerender } = render(<Navigation {...props} view="browse" />);
  const button = (name: string) => screen.getByRole('button', { name });
  const movies = button('Movies');
  expect(movies.getAttribute('aria-current')).toBe('page');
  fireEvent.click(button('Music'));
  expect(props.setKind).toHaveBeenCalledWith('music');
  expect(button('Live TV')).toBeTruthy();
  const library = button('Library');
  fireEvent.click(library);
  expect(props.setView).toHaveBeenCalledWith('home');
  rerender(<Navigation {...props} view="home" />);
  expect(button('Library')).toBe(library);
  expect(button('Overview').getAttribute('aria-current')).toBe('page');
  expect(button('Movies')).not.toBe(movies);
  expect(button('Movies').hasAttribute('aria-current')).toBe(false);
  expect(screen.queryByText('Live TV')).toBeNull();
  fireEvent.click(button('Music'));
  expect(props.setView).toHaveBeenCalledWith('music');
  rerender(<Navigation {...props} view="mylist" />);
  expect(screen.queryByText('Movies')).toBeNull();
});

it('rotates browser picks and their explanations locally without sending impression data to the server', async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  vi.useFakeTimers({ toFake: ['Date'] });
  const scope = homeScope(8, 'movie', 'generation-8');
  try {
    vi.setSystemTime(new Date(2026, 11, 10));
    rememberShown(scope, [30]);
    vi.setSystemTime(new Date(2026, 11, 11));
    const requests: string[] = [];
    vi.mocked(api).mockImplementation(async (path) => {
      requests.push(path);
      if (path.startsWith('/catalog/discover')) return [{ key: 'picks', title: 'Picks',
        reasons: { 30: 'Previous suggestion', 31: 'A fresh suggestion' },
        items: [30, 31].map(id => ({ id, title: 'Movie ' + id, kind: 'movie', backdrop: '/backdrop', logo: '/logo', year: 2025 })) }];
      return {};
    });
    const who = { id: 8, profile: { generation: 'generation-8' } };
    render(<RemoteCatalog who={who} library={[]} open={vi.fn()} play={vi.fn()} saved={{ items: [], toggle: vi.fn(), error: false, changed: vi.fn(), retry: vi.fn() }} onAuthError={vi.fn()} />);
    const hero = await screen.findByRole('region', { name: 'Featured titles' });
    expect(within(hero).getByText('A fresh suggestion')).toBeTruthy();
    expect(requests.filter(s => s.startsWith('/catalog/discover'))).toEqual(['/catalog/discover?profile=8&kind=movie']);
    expect(screen.getByRole('button', { name: 'Movie 30' })).toBeTruthy();
  } finally {
    localStorage.removeItem(scope);
    vi.useRealTimers();
  }
});

it('fills a remote rating search past three empty pages and keeps the active minimum', async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
  const pages: number[] = [];
  const hit = { id: 900, kind: 'movie', title: 'High Water', genres: [], year: 2026, voteAverage: 9 };
  vi.mocked(api).mockImplementation(async path => {
    if (!path.startsWith('/catalog?')) return { job: null, transfers: [] };
    const query = new URLSearchParams(path.split('?')[1]);
    if (query.get('rating') !== '9') return { items: [], pages: 1 };
    const page = Number(query.get('page'));
    pages.push(page);
    return { items: page === 4 ? [hit, hit] : [], pages: 4 };
  });
  render(<RemoteCatalog who={{ id: 1 }} library={[]} open={vi.fn()} play={vi.fn()} onAuthError={vi.fn()} />);
  for (const name of ['Explore', 'Filters', '9+', 'Apply filters']) {
    fireEvent.click(await screen.findByRole('button', { name }));
  }
  await screen.findByRole('button', { name: 'High Water' });
  expect(pages).toEqual([1, 2, 3, 4]);
  expect(screen.getByText('End of results · 1 title')).toBeTruthy();
});
