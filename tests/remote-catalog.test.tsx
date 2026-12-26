import { homeScope, rememberShown } from '../src/services/discovery/rotation';
import Navigation from '../src/components/layout/Navigation';
import Library from '../src/remote/RemoteLibrary';
import { MyListButton } from '../src/remote/RemoteBits';
import { useSaved } from '../src/remote/RemoteSaved';
import { Ratings, useRatings } from '../src/remote/RemoteRatings';
import type { RemoteItem } from '../src/remote/types';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import RemoteCatalog from '../src/remote/RemoteCatalog';
import RemoteFeatured from '../src/remote/RemoteFeatured';
import { api } from '../src/remote/api';
import { useBackToClose } from '../src/remote/backStack';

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
  vi.useRealTimers();
});

it.each([false, true])('closes the episode dialog before pushing playback history (saved title=%s)', async initial => {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
  const stack = await vi.importActual<typeof import('../src/remote/backStack')>('../src/remote/backStack');
  vi.mocked(useBackToClose).mockImplementation(stack.useBackToClose);
  const pop = () => stack.consumeBack();
  window.addEventListener('popstate', pop);
  history.replaceState({ library: true }, '');
  const item = { id: 9, kind: 'tv' as const, title: 'Harbor', year: 2024, overview: '', poster: '/art.jpg', backdrop: null, voteAverage: 7 };
  vi.mocked(api).mockImplementation(async path => {
    switch (path.split('?')[0]) {
      case '/catalog': return { items: [item], pages: 1 };
      case '/catalog/title': return { detail: { ...item, seasons: [{ number: 2 }] }, allowed: true, enabled: true, configured: true,
        season: 2, episodes: [{ episode_number: 9, title: 'Dusk', air_date: '2099-12-27' }] };
      case '/catalog/stream': return { type: 'episode', id: 99, label: 'Dusk', resume: 0 };
      case '/catalog/status': return { job: null, transfers: [] };
    }
  });
  const play = vi.fn(() => {
    const previous = history.state;
    history.pushState({ tf: true }, '');
    return previous;
  });
  try {
    render(<RemoteCatalog media="tv" initial={initial ? item : undefined} who={{ id: 1 }} library={[]}
      open={vi.fn()} play={vi.fn()} startStream={play} onAuthError={vi.fn()} />);
    if (!initial) fireEvent.click(await screen.findByRole('button', { name: item.title }));
    const stream = await screen.findByRole('button', { name: 'Stream episode 9' });
    expect(history.state?.tf).toBe('overlay');
    fireEvent.click(stream);
    await waitFor(() => expect(play).toHaveBeenCalledOnce());
    expect(play).toHaveReturnedWith({ library: true });
    expect(history.state).toEqual({ tf: true });
    history.back();
    await waitFor(() => expect(history.state).toEqual({ library: true }));
  } finally {
    window.removeEventListener('popstate', pop);
    vi.mocked(useBackToClose).mockReset();
  }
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

it.each([true, false])('shows a future episode and respects server download access (allowed=%s)', async allowed => {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
  const item = { id: 9, kind: 'tv' as const, title: 'Harbor', year: 2024, overview: '', poster: null, backdrop: null, voteAverage: 7 };
  const requests: unknown[] = [];
  vi.mocked(api).mockImplementation(async (path, opts) => {
    switch (path.split('?')[0]) {
      case '/catalog/title': return { detail: { ...item, seasons: [{ number: 2 }] }, allowed, enabled: true, configured: true,
        season: 2, complete: false, episodes: [{ episode_number: 9, title: 'Dusk', air_date: '2099-12-27' }] };
      case '/catalog/request': requests.push(opts?.body); return { job: { id: 'pending' } };
      case '/catalog/status': return { job: null, transfers: [] };
    }
  });
  render(<RemoteCatalog initial={item} who={{ id: 1 }} library={[]} open={vi.fn()} play={vi.fn()} onAuthError={vi.fn()} />);
  await screen.findByText('9. Dusk');
  expect(screen.getByText(/2099/)).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Download season 2' })).toBeNull();
  const download = screen.queryByRole('button', { name: 'Download episode 9: Dusk' });
  expect(requests).toHaveLength(0);
  if (allowed) {
    download!.focus();
    expect(document.activeElement).toBe(download);
    fireEvent.click(download!);
    expect(requests).toMatchObject([{ fullSeason: false, season: 2, episode: 9 }]);
  } else {
    expect(download).toBeNull();
  }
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
    resume={{ title: 'Continue Watching', items: [
      { key: 'movie-4', kind: 'movie', title: 'Resume me' } as never,
      { key: 'tv-4', kind: 'tv', title: 'Resume series' } as never,
    ] }} />);
  const hero = await screen.findByRole('region', { name: 'Featured titles' });
  expect(within(hero).getByRole('heading').textContent).toBe('Blue');
  fireEvent.click(within(hero).getByLabelText('Next featured title'));
  expect(within(hero).getByRole('heading').textContent).toBe('Green');
  const card = screen.getByRole('button', { name: 'Resume me' });
  expect(screen.queryByRole('button', { name: 'Resume series' })).toBeNull();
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

it('aborts superseded title and people searches and ignores both late responses', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  const old: { signal: AbortSignal; finish: () => void }[] = [];
  const props = { who: { id: 4 }, library: [], open: vi.fn(), play: vi.fn(), onAuthError: vi.fn() };
  vi.mocked(api).mockImplementation(async (path, options) => {
    if (path.startsWith('/catalog/status')) return { job: null, transfers: [] };
    const query = new URLSearchParams(path.split('?')[1]).get('q');
    const response = path.startsWith('/catalog/people?') ? [{ id: 2, name: query + ' actor' }] :
      { items: [{ id: 1, kind: 'movie', title: query + ' movie', voteAverage: 8 }], pages: 1 };
    if (query === 'Old') return new Promise(resolve => old.push({ signal: options!.signal!, finish: () => resolve(response) }));
    return response;
  });
  const view = render(<RemoteCatalog {...props} search="Old" />);
  await act(async () => vi.advanceTimersByTimeAsync(500));
  expect(old).toHaveLength(2);
  view.rerender(<RemoteCatalog {...props} search="Now" />);
  expect(old.every(request => request.signal.aborted)).toBe(true);
  await act(async () => vi.advanceTimersByTimeAsync(500));
  await act(async () => old.forEach(request => request.finish()));
  expect(screen.getByRole('button', { name: 'Now movie' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Now actor' })).toBeTruthy();
  expect(screen.queryByText(/Old (movie|actor)/)).toBeNull();
  expect(props.onAuthError).not.toHaveBeenCalled();
});

it('keeps card focus through poster fallback and retries only the failed page', async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
  const first = { id: 3, kind: 'movie', title: 'Harbor', backdrop: '/w1280/still.jpg', poster: '/poster.jpg', voteAverage: 8 };
  const pages: number[] = [];
  vi.mocked(api).mockImplementation(async path => {
    if (!path.startsWith('/catalog?')) return { job: null, transfers: [] };
    const query = new URLSearchParams(path.split('?')[1]);
    const page = Number(query.get('page'));
    pages.push(page);
    if (pages.length === 2) throw new Error('Offline');
    return { items: page === 1 ? [first] : [first, { ...first, id: 5, title: 'Dawn' }], pages: 2 };
  });
  render(<RemoteCatalog who={{ id: 1 }} library={[]} open={vi.fn()} play={vi.fn()} onAuthError={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: 'Explore' }));
  const card = await screen.findByRole('button', { name: 'Harbor' });
  card.focus();
  expect(card.querySelector('[data-tv-card] img')?.getAttribute('src')).toBe('/w780/still.jpg');
  fireEvent.error(card.querySelector('img')!);
  expect(card.querySelector('img')?.getAttribute('src')).toBe('/poster.jpg');
  fireEvent.error(card.querySelector('img')!);
  expect(card.querySelector('img')).toBeNull();
  expect(document.activeElement).toBe(card);
  fireEvent.click(screen.getByRole('button', { name: 'Show more' }));
  fireEvent.click(await screen.findByRole('button', { name: /Offline.*Retry/ }));
  await screen.findByRole('button', { name: 'Dawn' });
  expect(screen.getByRole('button', { name: 'Harbor' })).toBe(card);
  expect(pages).toEqual([1, 2, 2]);
});

it('keeps the chosen season and its actions when a skipped season responds late', async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
  const item = { id: 9, kind: 'tv' as const, title: 'Harbor', year: 2024, overview: '', poster: null, backdrop: null, voteAverage: 7 };
  const seasons = [1, 2, 3].map(number => ({ number, name: 'Season ' + number }));
  let finish!: () => void;
  let skipped!: AbortSignal;
  vi.mocked(api).mockImplementation(async (path, opts) => {
    if (path.startsWith('/catalog/following?')) return { rules: [], requests: [], can: [] };
    if (!path.startsWith('/catalog/title?')) return { job: null, transfers: [] };
    const season = Number(new URLSearchParams(path.split('?')[1]).get('season')) || 1;
    const info = { detail: { ...item, seasons }, season, allowed: true, enabled: true, configured: true,
      complete: true, episodes: [{ episode_number: 1, title: 'Pilot ' + season, overview: 'Season ' + season + ' preview' }] };
    if (season !== 2) return info;
    skipped = opts!.signal!;
    return new Promise(resolve => { finish = () => resolve(info); });
  });
  render(<RemoteCatalog initial={item} who={{ id: 1 }} library={[]} open={vi.fn()} play={vi.fn()} onAuthError={vi.fn()} />);
  await screen.findByText('1. Pilot 1');
  const choose = async (n: number) => {
    fireEvent.click(screen.getByRole('button', { name: 'Season' }));
    fireEvent.click(await screen.findByRole('option', { name: 'Season ' + n }));
  };
  await choose(2);
  expect(screen.queryByRole('button', { name: 'Download season 1' })).toBeNull();
  await choose(3);
  expect(skipped.aborted).toBe(true);
  await screen.findByText('1. Pilot 3');
  await act(async () => finish());
  expect(screen.getByRole('button', { name: 'Download season 3' })).toBeTruthy();
  expect(screen.getByText('Season 3 preview')).toBeTruthy();
  expect(screen.queryByText('1. Pilot 2')).toBeNull();
});

it('keeps the featured title stable under remote focus, then resumes rotation and honors a manual pause', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  const slides = ['Harbor', 'River'].map((title, id) => ({
    title: { id: id + 1, title, kind: 'movie' as const, year: 2025, voteAverage: 8, backdrop: null, poster: null, logo: '/logo', overview: '' },
    reason: 'Picks',
  }));
  render(<RemoteFeatured slides={slides} who={{ id: 1 }} play={vi.fn()} open={vi.fn()} />);
  const hero = screen.getByRole('region', { name: 'Featured titles' });
  vi.spyOn(hero, 'getBoundingClientRect').mockReturnValue({ bottom: 480 } as DOMRect);
  const next = screen.getByRole('button', { name: 'Next featured title' });
  next.focus();
  await act(async () => vi.advanceTimersByTimeAsync(12_000));
  expect(screen.getByRole('heading', { name: 'Harbor' })).toBeTruthy();
  next.blur();
  await act(async () => vi.advanceTimersByTimeAsync(12_000));
  expect(screen.getByRole('heading', { name: 'River' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Pause title rotation' }));
  fireEvent.click(next);
  await act(async () => vi.advanceTimersByTimeAsync(12_000));
  expect(screen.getByRole('heading', { name: 'Harbor' })).toBeTruthy();
});
