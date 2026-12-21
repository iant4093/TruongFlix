import CategoryPage from '../src/components/browse/CategoryPage';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import Discover from '../src/components/browse/Discover';
import { getCatalog } from '../src/services/tmdb';
import { listSavedBrowseTitles } from '../src/services/db';
import { useLibraryStore } from '../src/store/useLibraryStore';
import type { Profile } from '../src/types/media';
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('../src/services/db');
vi.mock('../src/services/tmdb', () => ({ setApiKey: vi.fn(), resize: (value: string) => value, getCatalogLogo: vi.fn(), getWikidataId: vi.fn(), catalogGenres: () => [], getCatalog: vi.fn(), getCatalogDetail: vi.fn(), getCatalogSeason: vi.fn() }));
vi.mock('../src/services/browse', () => ({ cancelSourceBrowser: vi.fn(), validateSourceUrl: vi.fn(), quickTorrent: vi.fn(), browseSource: vi.fn() }));
let counter = 0;
class Observer {
  static all: Observer[] = [];
  connected = false;
  constructor(private callback: IntersectionObserverCallback) { Observer.all.push(this); }
  observe() { this.connected = true; }
  unobserve() {}
  disconnect() { this.connected = false; }
  enter() { this.callback([{ isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver); }
}
const title = (id: number, name = `Title ${id}`) => ({ id, title: name, kind: 'movie' as const, year: 2024, overview: '', poster: '/poster.jpg', backdrop: null, voteAverage: 0 });
beforeEach(() => {
  vi.resetAllMocks(); Observer.all = [];
  vi.mocked(listSavedBrowseTitles).mockResolvedValue([]);
  vi.stubGlobal('IntersectionObserver', Observer);
  useLibraryStore.setState(useLibraryStore.getInitialState(), true);
  useLibraryStore.setState((s) => ({ activeProfile: { id: 1, name: 'Adult', role: 'admin', maturity: 'all' } as Profile,
    settings: { ...s.settings, tmdb_api_key: `fixture-${++counter}` } }));
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
const sentinel = async () => { await waitFor(() => expect(Observer.all.some((o) => o.connected)).toBe(true)); return Observer.all.findLast((o) => o.connected)!; };

it('loads the next page once at the bottom and stops at the last page', async () => {
  let finish!: (result: Awaited<ReturnType<typeof getCatalog>>) => void;
  vi.mocked(getCatalog).mockResolvedValueOnce({ items: [title(1)], pages: 2 })
    .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  render(<Discover />);
  fireEvent.click(screen.getByRole('button', { name: 'Explore' }));
  await screen.findByRole('button', { name: 'View Title 1' });
  const bottom = await sentinel();
  act(() => { bottom.enter(); bottom.enter(); bottom.enter(); });
  expect(getCatalog).toHaveBeenCalledTimes(2);
  expect(getCatalog).toHaveBeenLastCalledWith('movie', 'trending', 2, '');
  await act(async () => finish({ items: [title(1), title(2)], pages: 2 }));
  expect(screen.getAllByRole('button', { name: 'View Title 1' })).toHaveLength(1);
  expect(screen.getByRole('button', { name: 'View Title 2' })).toBeTruthy();
  act(() => bottom.enter());
  expect(getCatalog).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole('button', { name: 'Show more' })).toBeNull();
});

it('keeps loaded cards after an error and retries the failed page without skipping it', async () => {
  vi.mocked(getCatalog).mockResolvedValueOnce({ items: [title(1)], pages: 3 })
    .mockRejectedValueOnce(new Error('Offline')).mockResolvedValueOnce({ items: [title(2)], pages: 3 });
  render(<Discover />);
  fireEvent.click(screen.getByRole('button', { name: 'Explore' }));
  await screen.findByRole('button', { name: 'View Title 1' });
  const bottom = await sentinel(); act(() => bottom.enter());
  await screen.findByRole('alert');
  expect(screen.getByRole('button', { name: 'View Title 1' })).toBeTruthy();
  act(() => bottom.enter()); expect(getCatalog).toHaveBeenCalledTimes(2);
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  await screen.findByRole('button', { name: 'View Title 2' });
  expect(vi.mocked(getCatalog).mock.calls.map((args) => args[2])).toEqual([1, 2, 2]);
});

it('ignores an old page response after the search changes', async () => {
  let finish!: (result: Awaited<ReturnType<typeof getCatalog>>) => void;
  vi.mocked(getCatalog).mockResolvedValueOnce({ items: [title(1)], pages: 3 })
    .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }))
    .mockResolvedValueOnce({ items: [title(4, 'New search')], pages: 1 });
  render(<Discover />);
  fireEvent.click(screen.getByRole('button', { name: 'Explore' }));
  await screen.findByRole('button', { name: 'View Title 1' });
  const bottom = await sentinel(); act(() => bottom.enter());
  fireEvent.click(screen.getByRole('button', { name: 'Search titles to browse' }));
  fireEvent.change(screen.getByRole('textbox', { name: 'Search titles to browse' }), { target: { value: 'new query' } });
  await screen.findByRole('button', { name: 'View New search' });
  await act(async () => finish({ items: [title(3, 'Late old page')], pages: 3 }));
  expect(screen.queryByRole('button', { name: 'View Late old page' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'View Title 1' })).toBeNull();
});

it('stops automatic requests when the API returns an empty page', async () => {
  vi.mocked(getCatalog).mockResolvedValueOnce({ items: [title(1)], pages: 20 }).mockResolvedValueOnce({ items: [], pages: 20 });
  render(<Discover />);
  fireEvent.click(screen.getByRole('button', { name: 'Explore' }));
  await screen.findByRole('button', { name: 'View Title 1' });
  const bottom = await sentinel(); act(() => bottom.enter());
  await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
  act(() => bottom.enter()); expect(getCatalog).toHaveBeenCalledTimes(2);
});

it('keeps the last cached first page visible if refreshing it fails', async () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000);
  vi.mocked(getCatalog).mockResolvedValueOnce({ items: [title(1)], pages: 1 }).mockRejectedValueOnce(new Error('Offline'));
  const first = render(<Discover />);
  fireEvent.click(screen.getByRole('button', { name: 'Explore' }));
  await screen.findByRole('button', { name: 'View Title 1' });
  first.unmount();
  clock.mockReturnValue(1_000 + 16 * 60_000);
  render(<Discover />);
  fireEvent.click(screen.getByRole('button', { name: 'Explore' }));
  await screen.findByRole('alert');
  expect(screen.getByRole('button', { name: 'View Title 1' })).toBeTruthy();
  expect(screen.getByText(/Showing cached titles/)).toBeTruthy();
  expect(getCatalog).toHaveBeenCalledTimes(2);
});

it('keeps Explore filters during search and allows paging past a filtered-out page', async () => {
  vi.mocked(getCatalog).mockImplementation(async (_kind, _list, page, query) =>
    ({ items: query && page === 1 ? [] : [title(page ?? 1)], pages: 2 }));
  render(<Discover />);
  fireEvent.click(screen.getByRole('button', { name: 'Explore' }));
  fireEvent.click(screen.getByRole('button', { name: 'Filters' }));
  fireEvent.click(screen.getByRole('button', { name: 'Original language' }));
  fireEvent.click(await screen.findByRole('option', { name: 'French' }));
  fireEvent.click(screen.getByRole('button', { name: 'Apply filters' }));
  fireEvent.click(screen.getByRole('button', { name: 'Search titles to browse' }));
  fireEvent.change(screen.getByRole('textbox', { name: 'Search titles to browse' }), { target: { value: 'Paris' } });
  fireEvent.click(await screen.findByRole('button', { name: 'Search more titles' }));
  await screen.findByRole('button', { name: 'View Title 2' });
  expect(getCatalog).toHaveBeenLastCalledWith('movie', expect.any(String), 2, 'Paris', { language: 'fr' });
  expect(screen.queryByRole('button', { name: 'Search more titles' })).toBeNull();
});

it('continues past sparse Explore pages and falls back to backdrop art without losing search results', async () => {
  vi.stubGlobal('IntersectionObserver', undefined);
  const sparse = { ...title(2), poster: null, year: null };
  vi.mocked(getCatalog).mockImplementation(async (_kind, _list, page, query) => {
    if (query) return { pages: 1, items: [sparse] };
    if (page === 2) return { pages: 3, items: [sparse] };
    return { pages: 3, items: [{ ...title(page ?? 1), backdrop: '/still.jpg' }] };
  });
  render(<Discover />);
  fireEvent.click(screen.getByRole('button', { name: 'Explore' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Show more' }));
  const card = await screen.findByRole('button', { name: 'View Title 3' });
  expect(getCatalog).toHaveBeenCalledTimes(3);
  expect(screen.queryByRole('button', { name: 'View Title 2' })).toBeNull();
  expect(card.querySelector('img')?.getAttribute('src')).toBe('/still.jpg');
  fireEvent.error(card.querySelector('img')!);
  expect(card.querySelector('img')?.getAttribute('src')).toBe('/poster.jpg');
  fireEvent.error(card.querySelector('img')!);
  expect(card.querySelector('img')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Show more' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Search titles to browse' }));
  fireEvent.change(screen.getByRole('textbox', { name: 'Search titles to browse' }), { target: { value: 'Title 2' } });
  await screen.findByRole('button', { name: 'View Title 2' });
  expect(screen.queryByText(/Coming soon/)).toBeNull();
});

it('fills category rows across pages, skips a duplicate page and releases the final partial row', async () => {
  const loadPage = vi.fn(async (page: number) => ({
    items: page === 1 ? [title(4)] : page === 2 ? [title(4)] : [title(5), title(6), title(7)], pages: 3,
  }));
  const shelf = { key: 'gems', title: 'Hidden Gems', items: [title(1), title(2), title(3)], loadPage };
  render(<>
    <style>{'.grid { grid-template-columns: 100px 100px 100px; }'}</style>
    <CategoryPage shelf={shelf} onBack={vi.fn()} back={{ current: null }} blocked={false}
      renderItem={item => <span>{item.title}</span>} />
  </>);
  const bottom = await sentinel();
  expect(screen.getByText('Title 3')).toBeTruthy();
  expect(screen.queryByText('Title 4')).toBeNull();
  await act(async () => { bottom.enter(); bottom.enter(); });
  expect(loadPage).toHaveBeenCalledTimes(2);
  const next = await sentinel();
  await act(async () => next.enter());
  expect(loadPage).toHaveBeenCalledTimes(3);
  expect(screen.getAllByText(/^Title /).map(el => el.textContent)).toEqual(
    Array.from({ length: 7 }, (_, i) => 'Title ' + (i + 1)));
  expect(Observer.all.some(o => o.connected)).toBe(false);
});

it('keeps scrolling TMDB matches and makes Show more look beyond empty and duplicate pages', async () => {
  const pages: number[] = [];
  vi.mocked(getCatalog).mockImplementation(async (_kind, _list, page = 1, _q, filters) => {
    if (!filters?.rating) return { items: [title(1)], pages: 1 };
    pages.push(page);
    const ids = page === 1 ? Array.from({ length: 12 }, (_, i) => i + 1) :
      page === 2 || page === 5 ? [] : page === 3 ? [12] : [page + 10];
    return { items: ids.map(id => ({ ...title(id), voteAverage: 9 })), pages: 6 };
  });
  render(<Discover />);
  fireEvent.click(screen.getByRole('button', { name: 'Explore' }));
  fireEvent.click(screen.getByRole('button', { name: 'Filters' }));
  fireEvent.click(screen.getByRole('button', { name: '8+' }));
  fireEvent.click(screen.getByRole('button', { name: 'Apply filters' }));
  await screen.findByRole('button', { name: 'View Title 12' });
  expect(pages).toEqual([1]);
  const bottom = await sentinel();
  act(() => { bottom.enter(); bottom.enter(); });
  await screen.findByRole('button', { name: 'View Title 14' });
  expect(pages).toEqual([1, 2, 3, 4]);
  act(() => bottom.enter());
  fireEvent.click(screen.getByRole('button', { name: 'Show more' }));
  await screen.findByRole('button', { name: 'View Title 16' });
  expect(pages).toEqual([1, 2, 3, 4, 5, 6]);
  expect(screen.queryByRole('button', { name: 'Show more' })).toBeNull();
});

it('continues filtered categories across low ratings and retries the same page on a failure', async () => {
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
  let fail = true;
  const loadPage = vi.fn(async (page: number) => {
    if (page === 4 && fail) { fail = false; throw new Error('Offline'); }
    return { items: [{ ...title(100 + page), voteAverage: page === 5 ? 9 : 6 }], pages: 5 };
  });
  const shelf = { key: 'top', title: 'Top Rated', items: Array.from({ length: 12 }, (_, i) =>
    ({ ...title(i + 1), voteAverage: 9 })), loadPage };
  render(<CategoryPage shelf={shelf} onBack={vi.fn()} back={{ current: null }} blocked={false}
    renderItem={item => <span>{item.title}</span>} />);
  await screen.findByText('Title 101');
  fireEvent.click(screen.getByRole('button', { name: 'Minimum rating' }));
  fireEvent.click(await screen.findByRole('option', { name: '8+ on TMDB' }));
  const bottom = await sentinel();
  act(() => bottom.enter());
  await screen.findByRole('alert');
  expect(screen.queryByText('Title 101')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  await screen.findByText('Title 105');
  expect(loadPage.mock.calls.flat()).toEqual([1, 2, 3, 4, 4, 5]);
});

it('bounds fruitless scans, resumes at the next page and reuses missing scores', async () => {
  const { invoke } = await import('@tauri-apps/api/core');
  const { getWikidataId } = await import('../src/services/tmdb');
  vi.mocked(getWikidataId).mockImplementation(async (_, id) => 'Q' + id);
  vi.mocked(invoke).mockImplementation(async (command, args) => command === 'public_scores' ?
    { rt: 88, letterboxd: (args as { tmdb: number }).tmdb !== 754 ? 4.1 : null } : null);
  vi.mocked(getCatalog).mockImplementation(async (_kind, _list, page = 1) =>
    ({ items: page === 12 ? [title(755)] : [title(753), title(754)], pages: 12 }));
  render(<Discover />);
  fireEvent.click(screen.getByRole('button', { name: 'Explore' }));
  await screen.findByRole('button', { name: 'View Title 754' });
  fireEvent.click(screen.getByRole('button', { name: 'Filters' }));
  fireEvent.click(screen.getByRole('button', { name: 'Letterboxd ≥ 4 ★' }));
  fireEvent.click(screen.getByRole('button', { name: 'Rotten Tomatoes ≥ 75%' }));
  fireEvent.click(screen.getByRole('button', { name: 'Apply filters' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Keep searching' }));
  await screen.findByRole('button', { name: 'View Title 755' });
  expect(vi.mocked(getCatalog).mock.calls.map(args => args[2])).toEqual(Array.from({ length: 12 }, (_, i) => i + 1));
  await screen.findByText('1 with no available score');
  expect(getWikidataId).toHaveBeenCalledTimes(3);
  fireEvent.click(screen.getByRole('button', { name: 'Remove Rotten Tomatoes ≥ 75%' }));
  expect(screen.queryByRole('button', { name: 'View Title 754' })).toBeNull();
  expect(screen.getByRole('button', { name: 'View Title 753' })).toBeTruthy();
  expect(getCatalog).toHaveBeenCalledTimes(12);
  fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
  expect(screen.getByRole('button', { name: 'View Title 754' })).toBeTruthy();
});

it('shares hover and detail requests and keeps good ratings through a failed refresh', async () => {
  const { invoke } = await import('@tauri-apps/api/core');
  const { getWikidataId } = await import('../src/services/tmdb');
  const { warmScores, usePublicScores } = await import('../src/hooks/usePublicScores');
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  vi.mocked(getWikidataId).mockResolvedValue('Q123');
  vi.mocked(invoke).mockResolvedValueOnce({ rt: 90, metacritic: 78, letterboxd: 4.1 }).mockRejectedValueOnce(new Error('offline'));
  function Badge() {
    return <span>{usePublicScores('movie', 8198)?.letterboxd}</span>;
  }
  warmScores('movie', 8198);
  const first = render(<Badge />);
  await screen.findByText('4.1');
  first.unmount();
  expect(invoke).toHaveBeenCalledTimes(1);
  clock.mockReturnValue(now + 13 * 3600_000);
  await act(async () => { render(<Badge />); });
  expect(invoke).toHaveBeenCalledTimes(2);
  expect(screen.getByText('4.1')).toBeTruthy();
});

it('shows library scores immediately, searches beyond weak pages and only fetches the missing source', async () => {
  const { invoke } = await import('@tauri-apps/api/core');
  const { getWikidataId } = await import('../src/services/tmdb');
  vi.mocked(getCatalog).mockImplementation(async (_kind, _list, page = 1) =>
    ({ items: page === 1 ? [title(8010), title(8011), title(8012)] : [title(8011 + page)], pages: 3 }));
  useLibraryStore.setState({ items: [{ ...title(8010), tmdbId: 8010, rtScore: 94 },
    { ...title(8011), tmdbId: 8011, rtScore: 0 }] as never });
  vi.mocked(getWikidataId).mockImplementation(async (_, id) => 'Q' + id);
  let finish!: (value: { rt: number }) => void;
  vi.mocked(invoke).mockImplementation(async (cmd, args) => {
    if (cmd !== 'public_scores') return;
    const id = (args as { tmdb: number }).tmdb;
    if (id === 8012) return new Promise(resolve => { finish = resolve; });
    return { rt: id === 8013 ? 93 : 46 };
  });
  render(<Discover />);
  fireEvent.click(screen.getByRole('button', { name: 'Explore' }));
  await screen.findByRole('button', { name: 'View Title 8012' });
  fireEvent.click(screen.getByRole('button', { name: 'Filters' }));
  fireEvent.click(screen.getByRole('button', { name: 'Rotten Tomatoes ≥ 90%' }));
  fireEvent.click(screen.getByRole('button', { name: 'Apply filters' }));
  expect(screen.getByRole('button', { name: 'View Title 8010' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'View Title 8011' })).toBeNull();
  await screen.findByText(/2 of 3 checked/);
  await act(async () => finish({ rt: 60 }));
  await screen.findByRole('button', { name: 'View Title 8013' });
  await waitFor(() => expect(getCatalog).toHaveBeenCalledTimes(3));
  await waitFor(() => expect(screen.queryByText(/Checking ratings/)).toBeNull());
  expect(vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === 'public_scores').map(([, args]) => args)).toEqual(
    [8012, 8013, 8014].map(tmdb => ({ movie: true, tmdb, entity: 'Q' + tmdb, only: ['rt'] })));
});

it('does not let a partial filter lookup suppress other scores when opening a title', async () => {
  const { lookupPublicScores } = await import('../src/hooks/usePublicScores');
  const { getWikidataId } = await import('../src/services/tmdb');
  const { invoke } = await import('@tauri-apps/api/core');
  vi.mocked(getWikidataId).mockResolvedValue('Q4200');
  vi.mocked(invoke).mockResolvedValueOnce({ rt: 90, rtSlug: 'my_movie' })
    .mockResolvedValueOnce({ metacritic: 73, letterboxd: 3.8, rtSlug: 'https://other.test/', metacriticSlug: 'my-movie' });
  const first = lookupPublicScores('movie', 4200, ['rt']);
  const all = lookupPublicScores('movie', 4200);
  expect(await first).toMatchObject({ rt: 90 });
  expect(await all).toMatchObject({ rt: 90, rtSlug: 'my_movie', metacritic: 73, metacriticSlug: 'my-movie', letterboxd: 3.8 });
  expect(invoke).toHaveBeenCalledTimes(2);
  expect(invoke).toHaveBeenLastCalledWith('public_scores', expect.objectContaining({ only: ['metacritic', 'letterboxd'] }));
});
