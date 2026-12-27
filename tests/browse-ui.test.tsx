import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';
import Discover from '../src/components/browse/Discover';
import TitleSearch from '../src/components/browse/TitleSearch';
import { attachTrailerMedia } from '../src/services/trailerMedia';
import ActorModal from '../src/components/modals/ActorModal';
import CatalogTitle from '../src/components/browse/CatalogTitle';
import Navbar from '../src/components/layout/Navbar';
import TvNavigation, { sendKey } from '../src/components/common/TvNavigation';
import * as gamepad from '../src/lib/gamepad';
import DetailModal from '../src/components/modals/DetailModal';
import { useLibraryStore } from '../src/store/useLibraryStore';
import * as tmdb from '../src/services/tmdb';
import { getSeasonCache, listSavedBrowseTitles, setSavedBrowseTitle } from '../src/services/db';
import { browseSource, quickTorrent, searchTorrentReleases } from '../src/services/browse';
import SourceBrowser from '../src/components/browse/SourceBrowser';
import type { CatalogDetail, SavedBrowseTitle } from '../src/types/browse';
import type { EpisodeRow, MediaItem, PlayerSession, Profile } from '../src/types/media';
import { cachedCriticScores } from '../src/services/omdb';
vi.mock('../src/services/omdb', () => ({ cachedCriticScores: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('../src/services/db');
vi.mock('../src/services/trailerMedia', () => ({ attachTrailerMedia: vi.fn() }));
vi.mock('../src/services/tmdb', () => ({ searchPeople: vi.fn(), getPerson: vi.fn(), getPersonTitles: vi.fn(), getTrailerCandidates: vi.fn(), setApiKey: vi.fn(), catalogGenres: () => [], getCatalog: vi.fn(), getCatalogDetail: vi.fn(), getCatalogSeason: vi.fn(), getSeasonEpisodes: vi.fn(async () => new Map()), resize: (src: string | null) => src }));
vi.mock('../src/services/browse', () => ({ quickTorrent: vi.fn(), searchTorrentReleases: vi.fn(), browseSource: vi.fn(), cancelSourceBrowser: vi.fn(), validateSourceUrl: (s: string) => new URL(s).origin }));
const item = { id: 1, kind: 'tv' as const, title: 'Example', year: 2024, overview: 'A series.', poster: '/test-poster.jpg', backdrop: null, voteAverage: 8 };
const detail: CatalogDetail = { ...item, imdbId: 'tt1234567', certification: 'TV-14', genres: [], runtime: null,
  status: 'Ended', seasons: [{ number: 1, name: 'Season 1', count: 2, airDate: '2024-01-01' }], nextSeason: null, lastSeason: 1, lastEpisode: 2 };
beforeEach(() => {
  localStorage.removeItem('browse-quality:1');
  vi.resetAllMocks();
  vi.mocked(listSavedBrowseTitles).mockResolvedValue([]);
  vi.mocked(invoke).mockResolvedValue(undefined);
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  useLibraryStore.setState(useLibraryStore.getInitialState(), true);
  useLibraryStore.setState((s) => ({ activeProfile: { id: 1, name: 'Adult', role: 'admin', maturity: 'all' } as Profile,
    settings: { ...s.settings, tmdb_api_key: 'test', imdb_enabled: false, browse_source_url: 'https://source.example' } }));
  vi.mocked(tmdb.getCatalog).mockResolvedValue({ pages: 1, items: [item] });
  vi.mocked(tmdb.getCatalogDetail).mockResolvedValue(detail);
  vi.mocked(tmdb.getCatalogSeason).mockResolvedValue({ complete: true, episodes: [1, 2].map((episode_number) => ({
    tmdb_episode_id: episode_number, season_number: 1, episode_number, title: `Episode ${episode_number}`, overview: '', air_date: '2024-01-01', runtime: 40, still_path: null,
  })) });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const librarySeries = { ...item, id: 40, tmdbId: item.id, key: 'tv-40', cast: [], genres: [], versions: [],
  imdbSeasons: {}, matched: true, tmdbSeasons: 2, tech: {} } as unknown as MediaItem;

it.each([false, true])('uses one Back press to dismiss the desktop profile menu without leaving My List (TV focus %s)', async tv => {
  useLibraryStore.setState({ view: 'mylist' });
  render(<><Navbar /><TvNavigation /></>);
  const trigger = screen.getByRole('button', { name: 'Adult' });
  document.documentElement.classList.toggle('tv-focus', tv);
  try {
    fireEvent.click(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    await act(async () => {
      expect(sendKey('Escape')).toBe(true);
      await new Promise(resolve => setTimeout(resolve, 15));
    });
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(trigger);
    expect(useLibraryStore.getState().view).toBe('mylist');
  } finally {
    document.documentElement.classList.remove('tv-focus');
  }
});

it('filters saved episodes by the current title and the exact available episode, including joined files', async () => {
  const show = { ...librarySeries, title: 'Renamed Show', myList: true };
  const pilot = { id: 9, series_id: show.id, season_number: 1, episode_number: 1, file_path: '/Show.S01E01.mp4' } as EpisodeRow;
  vi.mocked(listSavedBrowseTitles).mockResolvedValue([{ ...item, selection: { season: 1, episode: 2 } }]);
  useLibraryStore.setState({ view: 'mylist', items: [show], episodesBySeries: new Map([[show.id, [pilot]]]) });
  render(<Discover />);
  await screen.findByLabelText('View Renamed Show');
  fireEvent.click(screen.getByLabelText('Search titles to browse'));
  const search = screen.getByPlaceholderText('Search My List');
  fireEvent.change(search, { target: { value: 'example' } });
  await screen.findByText('No titles found.');
  fireEvent.change(search, { target: { value: 'renamed' } });
  await screen.findByLabelText('View Renamed Show');
  fireEvent.click(screen.getByLabelText('Filter My List'));
  fireEvent.click(screen.getByRole('option', { name: 'In Library' }));
  await screen.findByText('No titles found.');
  const pair = { ...pilot, file_path: '/Show.S01E01E02.mp4' };
  act(() => useLibraryStore.setState({ episodesBySeries: new Map([[show.id, [pair]]]) }));
  await screen.findByLabelText('View Renamed Show');
  act(() => useLibraryStore.setState({ blockedDownloads: new Set([pair.file_path]) }));
  await screen.findByText('No titles found.');
});

it('controller X acts on a related title and never toggles the open movie instead', async () => {
  const current = { ...librarySeries, genres: ['Drama'], myList: true };
  const related = { ...current, id: 41, key: 'movie-41', kind: 'movie' as const, title: 'Related', myList: false };
  const toggleMyList = vi.fn();
  useLibraryStore.setState({ items: [current, related], detailKey: current.key, toggleMyList });
  const loop = vi.spyOn(gamepad, 'startGamepadLoop').mockReturnValue(() => {});
  try {
    await act(async () => { render(<><TvNavigation /><DetailModal /></>); });
    const pad = loop.mock.calls.at(-1)![0];
    for (const name of ['Save Related to My List', 'View Related']) {
      screen.getByRole('button', { name }).focus();
      act(() => pad.onAction('secondary'));
      expect(toggleMyList).toHaveBeenCalledExactlyOnceWith(related);
      toggleMyList.mockClear();
    }
  } finally {
    loop.mockRestore();
  }
});

it('changes Continue Watching when switching Home from Movies to TV with mixed progress', async () => {
  const stamp = '2026-01-01T00:00:00Z';
  const series = { ...librarySeries, title: 'Series in progress', lastWatchedAt: stamp };
  const film = { ...series, key: 'movie-40', kind: 'movie' as const, title: 'Film in progress',
    filePath: '/film.mkv', progressSeconds: 80, durationSeconds: 600 };
  const pilot = { id: 42, series_id: series.id, title: 'Pilot', file_path: '/pilot.mkv', season_number: 1,
    episode_number: 1, progress_seconds: 40, duration_seconds: 900, last_watched_at: stamp, watched: 0 } as EpisodeRow;
  useLibraryStore.setState({ view: 'browse', browseKind: 'movie', items: [series, film],
    episodes: [pilot], episodesBySeries: new Map([[series.id, [pilot]]]) });
  render(<Discover />);
  await screen.findByLabelText('View Film in progress');
  expect(screen.queryByLabelText('View Series in progress')).toBeNull();
  act(() => useLibraryStore.setState({ browseKind: 'tv' }));
  await screen.findByLabelText('View Series in progress');
  expect(screen.queryByLabelText('View Film in progress')).toBeNull();
  act(() => useLibraryStore.setState({ items: [film] }));
  await waitFor(() => expect(screen.queryByText('Continue Watching')).toBeNull());
});

function LibraryGapFlow() {
  const view = useLibraryStore((state) => state.view);
  return view === 'browse' || view === 'mylist' ? <Discover /> : <DetailModal />;
}

it('restores the season list scroll position after navigating an episode', async () => {
  vi.mocked(getSeasonCache).mockResolvedValue([]);
  const episode = { id: 42, series_id: librarySeries.id, title: 'Pilot', file_path: '/pilot.mkv', season_number: 1, episode_number: 1 } as EpisodeRow;
  useLibraryStore.setState({
    items: [librarySeries], detailKey: librarySeries.key,
    episodes: [episode], episodesBySeries: new Map([[librarySeries.id, [episode]]]),
  });
  await act(async () => { render(<DetailModal />); });
  const backdrop = screen.getByRole('dialog').parentElement!;
  fireEvent.scroll(backdrop, { target: { scrollTop: 948 } });
  fireEvent.click(screen.getByRole('button', { name: 'Episode details for Pilot' }));
  expect(backdrop.scrollTop).toBe(0);
  fireEvent.scroll(backdrop, { target: { scrollTop: 312 } });
  fireEvent.keyDown(backdrop, { key: 'Escape' });
  expect(backdrop.scrollTop).toBe(948);
  act(() => useLibraryStore.setState({ playerSession: { loadId: 'pilot' } as PlayerSession }));
  fireEvent.scroll(backdrop, { target: { scrollTop: 0 } });
  act(() => useLibraryStore.setState({ playerSession: null }));
  expect(backdrop.scrollTop).toBe(948);
});

it('shows one row per episode and switches files without losing the next episode', async () => {
  vi.mocked(getSeasonCache).mockResolvedValue([]);
  const first = { id: 42, series_id: librarySeries.id, title: 'Pilot', file_path: '/pilot.mkv', season_number: 1,
    episode_number: 1, resolution: '4K', watched: 1, last_watched_at: '2026-01-01' } as EpisodeRow;
  const second = { ...first, id: 43, file_path: '/other.mkv', watched: 0, progress_seconds: 60, last_watched_at: '2026-01-02' };
  const next = { ...first, id: 44, episode_number: 2, title: 'Second', file_path: '/second.mkv' };
  const episodes = [first, second, next];
  useLibraryStore.setState({
    items: [librarySeries], detailKey: librarySeries.key,
    episodes, episodesBySeries: new Map([[librarySeries.id, episodes]]),
  });
  await act(async () => { render(<DetailModal />); });
  expect(screen.getByText('2 versions')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Episode details for Pilot' }));
  expect(screen.getByText('File: /other.mkv')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Episode version' }));
  fireEvent.click(screen.getByRole('option', { name: /Watched/ }));
  expect(screen.getByText('File: /pilot.mkv')).toBeTruthy();
  fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
  fireEvent.click(screen.getByRole('button', { name: 'Episode details for Pilot' }));
  expect(screen.getByText('File: /pilot.mkv')).toBeTruthy();
  expect(screen.queryByText(/Previous/)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /Next.*S1:E2/ }));
  expect(screen.getByText('File: /second.mkv')).toBeTruthy();
});

it('opens a missing episode, compares that exact release scope and reopens the saved selection', async () => {
  vi.stubGlobal('scrollTo', vi.fn());
  let persisted: SavedBrowseTitle[] = [];
  vi.mocked(listSavedBrowseTitles).mockImplementation(async () => persisted);
  vi.mocked(setSavedBrowseTitle).mockImplementation(async (_, title) => { persisted = [title]; });
  vi.mocked(searchTorrentReleases).mockResolvedValue([]);
  vi.mocked(getSeasonCache).mockResolvedValue([{ season_number: 2, fetched_at: '2024-01-01',
    episodes: JSON.stringify([{ episode_number: 5, name: 'Missing episode', overview: '', air_date: '2024-01-01' }]) }]);
  vi.mocked(tmdb.getCatalogDetail).mockResolvedValue({ ...detail, seasons: [
    ...detail.seasons, { number: 2, name: 'Season 2', count: 5, airDate: '2024-01-01' },
  ] });
  vi.mocked(tmdb.getCatalogSeason).mockResolvedValue({ complete: true, episodes: [1, 5].map((episode_number) => ({
    tmdb_episode_id: episode_number, season_number: 2, episode_number, title: `Episode ${episode_number}`,
    overview: '', air_date: '2024-01-01', runtime: 40, still_path: null,
  })) });
  useLibraryStore.setState({ items: [librarySeries], detailKey: librarySeries.key });
  useLibraryStore.setState({ view: 'home' });
  render(<LibraryGapFlow />);
  fireEvent.click(screen.getByRole('button', { name: 'Season' }));
  fireEvent.click(screen.getByRole('option', { name: /Season 2/ }));
  fireEvent.click(await screen.findByRole('button', { name: /Find Season 2, Episode 5, Missing episode/ }));
  await screen.findByRole('button', { name: 'Select episode 5' });
  expect(screen.getByRole('button', { name: 'Choose season' }).textContent).toContain('Season 2');
  expect(screen.getByRole('button', { name: 'Select episode 5' }).getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(screen.getByRole('button', { name: 'Options' }));
  fireEvent.click(screen.getByRole('button', { name: '4K' }));
  await waitFor(() => expect(searchTorrentReleases).toHaveBeenCalled());
  expect(searchTorrentReleases).toHaveBeenCalledWith(expect.objectContaining({
    target: expect.objectContaining({ kind: 'episode', season: 2, episode: 5, quality: '4K' }),
  }));
  const saveButton = screen.getByRole('button', { name: 'Save S02 · E05 to My List' });
  fireEvent.click(saveButton);
  await waitFor(() => expect(saveButton.getAttribute('aria-pressed')).toBe('true'));
  expect(persisted[0]?.selection).toEqual({ season: 2, episode: 5 });
  fireEvent.click(screen.getByRole('button', { name: 'Close', exact: true }));
  act(() => useLibraryStore.getState().setView('mylist'));
  fireEvent.click(await screen.findByRole('button', { name: 'View Example' }));
  expect((await screen.findByRole('button', { name: 'Select episode 5' })).getAttribute('aria-pressed')).toBe('true');
});

it('uses the missing franchise movie’s TMDB ID rather than the open Library movie’s ID', async () => {
  vi.stubGlobal('scrollTo', vi.fn());
  const owned = { ...librarySeries, kind: 'movie', tmdbId: 10, title: 'First Film', collectionId: 12 };
  const missing = { id: 11, kind: 'movie' as const, title: 'Second Film', year: 2024, releaseDate: '2024-01-01',
    overview: '', poster: null, backdrop: null, voteAverage: 0 };
  vi.mocked(tmdb.getCatalogDetail).mockResolvedValue({ ...detail, ...missing, seasons: [] });
  useLibraryStore.setState({
    detailKey: owned.key, items: [owned],
    collections: [{ id: 12, name: 'Films', overview: null, poster_path: null, backdrop_path: null, fetched_at: null,
      parts: JSON.stringify([{ tmdb_id: 10, title: owned.title }, { ...missing, tmdb_id: missing.id, release_date: missing.releaseDate }]) }],
  });
  useLibraryStore.setState({ view: 'home' });
  render(<LibraryGapFlow />);
  fireEvent.click(screen.getByRole('button', { name: 'Find Second Film on Home' }));
  await screen.findByRole('dialog', { name: 'Second Film' });
  expect(tmdb.getCatalogDetail).toHaveBeenCalledWith(missing);
});

it('keeps settings and custom magnets out of family and child profiles', () => {
  const admin = { id: 1, role: 'admin', maturity: 'all', pin: '1234' } as Profile;
  for (const maturity of ['kids', 'all'] as const) {
    const member = { id: 2, role: 'user', maturity } as Profile;
    useLibraryStore.setState({ profiles: [admin, member], activeProfile: member });
    useLibraryStore.getState().setSettingsOpen(true, 'library');
    useLibraryStore.getState().openAddTorrent('magnet:?xt=urn:btih:test');
    expect(useLibraryStore.getState().settingsOpen).toBe(false);
    expect(useLibraryStore.getState().addTorrentModal).toBeNull();
    expect(useLibraryStore.getState().pinRequest).toBeNull();
  }
  useLibraryStore.setState({ activeProfile: admin });
  useLibraryStore.getState().setSettingsOpen(true, 'library');
  expect(useLibraryStore.getState().settingsOpen).toBe(true);
});

it('requires an unrestricted profile before fetching discovery', () => {
  useLibraryStore.setState({ activeProfile: { id: 2, name: 'Child', maturity: 'kids' } as Profile });
  render(<Discover />);
  expect(screen.getByText(/Switch to an unrestricted profile/)).toBeTruthy();
  expect(tmdb.getCatalog).not.toHaveBeenCalled();
});
it('requires TMDB setup without requesting the catalog', () => {
  useLibraryStore.setState((s) => ({ settings: { ...s.settings, tmdb_api_key: '' } }));
  render(<Discover />);
  expect(screen.getByRole('button', { name: 'Connect TMDB' })).toBeTruthy();
  expect(tmdb.getCatalog).not.toHaveBeenCalled();
});
it('uses the explicit selected episode and quality for a quick action', async () => {
  render(<CatalogTitle item={item} onClose={vi.fn()} onSource={vi.fn()} />);
  await screen.findByRole('button', { name: 'Select episode 1' });
  fireEvent.click(await screen.findByRole('button', { name: 'Select episode 2' }));
  fireEvent.click(screen.getByRole('button', { name: 'Options' }));
  fireEvent.click(screen.getByRole('button', { name: '4K' }));
  fireEvent.click(screen.getByRole('button', { name: /Play E2/ }));
  await waitFor(() => expect(quickTorrent).toHaveBeenCalledWith(expect.objectContaining({ mode: 'stream', target: expect.objectContaining({ kind: 'episode', season: 1, episode: 2, quality: '4K' }) })));
});

it('compares the selected quality and keeps the chosen release tied to its exact episode', async () => {
  const release = { id: '17', imdbId: detail.imdbId, title: 'Example.S01E02.2160p.WEB', seeders: 320, size: '3 GB' };
  vi.mocked(searchTorrentReleases).mockResolvedValue([release]);
  render(<CatalogTitle item={item} onClose={vi.fn()} onSource={vi.fn()} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Select episode 2' }));
  fireEvent.click(screen.getByRole('button', { name: 'Options' }));
  fireEvent.click(screen.getByRole('button', { name: '4K' }));
  const pick = await screen.findByRole('button', { name: `Download ${release.title}` });
  expect(searchTorrentReleases).toHaveBeenCalledWith(expect.objectContaining({
    target: expect.objectContaining({ kind: 'episode', season: 1, episode: 2, quality: '4K' }),
  }));
  expect(quickTorrent).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Technical details' }));
  expect(screen.getByText(/320 reported seeds · 3 GB/)).toBeTruthy();
  fireEvent.click(pick);
  await waitFor(() => expect(quickTorrent).toHaveBeenCalledWith(expect.objectContaining({
    release, mode: 'download', target: expect.objectContaining({ kind: 'episode', episode: 2, quality: '4K' }),
  })));
  await waitFor(() => expect((screen.getByRole('button', { name: 'Select episode 1' }) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(screen.getByRole('button', { name: 'Select episode 1' }));
  expect(screen.queryByRole('button', { name: `Download ${release.title}` })).toBeNull();
});

it('moves focus into the picker and restores it after canceling and closing', async () => {
  vi.mocked(searchTorrentReleases).mockImplementation(({ signal }) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(new DOMException('Canceled', 'AbortError')), { once: true });
  }));
  render(<CatalogTitle item={item} onClose={vi.fn()} onSource={vi.fn()} />);
  await screen.findByRole('button', { name: 'Select episode 1' });
  const trigger = screen.getByRole('button', { name: 'Options' });
  trigger.focus();
  fireEvent.click(trigger);
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Auto' })));
  const quality = screen.getByRole('button', { name: '4K' });
  fireEvent.click(quality);
  const cancel = screen.getByRole('button', { name: 'Cancel search' });
  await waitFor(() => expect(searchTorrentReleases).toHaveBeenCalled());
  fireEvent.click(cancel);
  await waitFor(() => expect(document.activeElement).toBe(quality));
  fireEvent.click(screen.getByRole('button', { name: 'Close options' }));
  expect(document.activeElement).toBe(trigger);
});

it('keeps the quality controls in view as comparison results arrive', async () => {
  const release = { id: '18', imdbId: detail.imdbId, title: 'Example.S01E01.1080p.WEB', seeders: 42, size: '2 GB' };
  const descriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView');
  const scroll = vi.fn(function (this: HTMLElement, options: ScrollIntoViewOptions) {
    return { target: this, options };
  });
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: scroll });
  try {
    vi.mocked(searchTorrentReleases).mockResolvedValue([release]);
    render(<CatalogTitle item={item} onClose={vi.fn()} onSource={vi.fn()} />);
    await screen.findByRole('button', { name: 'Select episode 1' });
    fireEvent.click(screen.getByRole('button', { name: 'Options' }));
    fireEvent.click(screen.getByRole('button', { name: '1080p' }));
    const download = await screen.findByRole('button', { name: `Download ${release.title}` });
    const revealed = scroll.mock.results.at(-1)?.value;
    expect(revealed?.target.contains(download)).toBe(true);
    expect(revealed?.options).toMatchObject({ behavior: 'smooth', block: 'nearest' });
  } finally {
    if (descriptor) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', descriptor);
    else Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
  }
});

it('lists every episode for Entire season while keeping the quick action scoped to the pack', async () => {
  render(<CatalogTitle item={item} onClose={vi.fn()} onSource={vi.fn()} />);
  await screen.findByRole('button', { name: 'Select episode 1' });
  const episodes = within(screen.getByRole('list', { name: 'Season 1 episodes' }));
  expect(episodes.getAllByRole('listitem')).toHaveLength(2);
  fireEvent.click(screen.getByRole('button', { name: 'Download season' }));
  expect(quickTorrent).toHaveBeenCalledWith(expect.objectContaining({
    mode: 'download',
    target: expect.objectContaining({ kind: 'season', season: 1, expected: [1, 2], complete: true, quality: '1080p' }),
  }));
});
it('disables automatic season actions when completeness is uncertain', async () => {
  vi.mocked(tmdb.getCatalogSeason).mockResolvedValue({ complete: false, episodes: [] });
  render(<CatalogTitle item={item} onClose={vi.fn()} onSource={vi.fn()} />);
  expect((await screen.findByRole('button', { name: 'Download season' }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Options' }));
  expect((screen.getByRole('button', { name: 'Browse torrents manually' }) as HTMLButtonElement).disabled).toBe(false);
});
it('cancels a quick search when the title closes', async () => {
  let signal: AbortSignal | undefined;
  vi.mocked(quickTorrent).mockImplementation((opts) => { signal = opts.signal; return new Promise(() => {}); });
  const view = render(<CatalogTitle item={item} onClose={vi.fn()} onSource={vi.fn()} />);
  await screen.findByRole('button', { name: 'Select episode 1' });
  fireEvent.click(screen.getByRole('button', { name: /Play E1/ }));
  await waitFor(() => expect(signal).toBeTruthy());
  act(() => view.unmount());
  expect(signal!.aborted).toBe(true);
});

it('downloads the chosen row directly without changing to the first episode', async () => {
  render(<CatalogTitle item={item} onClose={vi.fn()} onSource={vi.fn()} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Download episode 2' }));
  expect(quickTorrent).toHaveBeenCalledWith(expect.objectContaining({ autoQuality: true, mode: 'download', target: expect.objectContaining({ episode: 2 }) }));
});

it('retains the episode selection while its dialog is suspended for source settings', async () => {
  const close = vi.fn();
  const view = render(<CatalogTitle item={item} onClose={close} onSource={vi.fn()} />);
  await screen.findByRole('button', { name: 'Select episode 1' });
  fireEvent.click(await screen.findByRole('button', { name: 'Select episode 2' }));
  view.rerender(<CatalogTitle item={item} onClose={close} onSource={vi.fn()} suspended />);
  expect(screen.queryByRole('dialog')).toBeNull();
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(close).not.toHaveBeenCalled();
  view.rerender(<CatalogTitle item={item} onClose={close} onSource={vi.fn()} />);
  expect(screen.getByRole('button', { name: 'Select episode 2' }).getAttribute('aria-pressed')).toBe('true');
});

it('suspends Browse when the profile selector is open', () => {
  useLibraryStore.setState({ profileGate: 'select' });
  render(<Discover />);
  expect(screen.queryByRole('button', { name: 'Add torrent source' })).toBeNull();
  expect(tmdb.getCatalog).not.toHaveBeenCalled();
});

it('shows fuller title information in a wide library-style dialog', async () => {
  vi.mocked(tmdb.getCatalogDetail).mockResolvedValue({ ...detail, tagline: 'A larger story.', language: 'en', releaseDate: '2024-01-01',
    totalEpisodes: 2, networks: ['A Network'], cast: [{ id: 5, name: 'An Actor', character: 'Lead' }, { id: 6, name: 'A Creator', job: 'Creator' }] });
  render(<CatalogTitle item={item} onClose={vi.fn()} onSource={vi.fn()} />);
  await screen.findByText('A larger story.');
  expect(screen.queryByText(/^(Read more|Show less|More details)$/)).toBeNull();
  expect(screen.getByText('Creator', { selector: 'dt' })).toBeTruthy();
  expect(within(screen.getByRole('region', { name: 'Cast' })).getByText('An Actor')).toBeTruthy();
  expect(screen.getByText('Lead')).toBeTruthy();
  expect(screen.getByText('A Creator')).toBeTruthy();
  expect(screen.getByText('A Network')).toBeTruthy();
  expect(screen.getByText('English')).toBeTruthy();
  expect(screen.getByRole('dialog').className).toContain('max-w-4xl');
});

it('uses the library IMDb badge with votes and falls back to TMDB when IMDb is disabled', async () => {
  useLibraryStore.setState((s) => ({ settings: { ...s.settings, imdb_enabled: true } }));
  vi.mocked(invoke).mockResolvedValue({ ratings: { [detail.imdbId]: { rating: 9.1, votes: 162_000 } } });
  render(<CatalogTitle item={item} onClose={vi.fn()} onSource={vi.fn()} />);
  const badge = await screen.findByRole('button', { name: /IMDb.*9\.1.*162K/ });
  expect(badge.textContent).toBe('IMDb9.1(162K)');
  expect(screen.queryByText('TMDB')).toBeNull();
  act(() => useLibraryStore.setState((s) => ({ settings: { ...s.settings, imdb_enabled: false } })));
  expect(screen.queryByRole('button', { name: /IMDb/ })).toBeNull();
  expect(screen.getByText('TMDB')).toBeTruthy();
});

it('shows Rotten Tomatoes and Metacritic using the configured OMDb key', async () => {
  useLibraryStore.setState((state) => ({ settings: { ...state.settings, omdb_api_key: 'critic-fixture' } }));
  vi.mocked(cachedCriticScores).mockResolvedValue({ rt: 98, metacritic: 82 });
  render(<CatalogTitle item={item} onClose={vi.fn()} onSource={vi.fn()} />);
  await screen.findByTitle('Rotten Tomatoes: 98% of critics');
  expect(screen.getByTitle('Metacritic: 82/100')).toBeTruthy();
  expect(cachedCriticScores).toHaveBeenCalledWith('critic-fixture', detail.imdbId);
});

it('reuses critic scores already in the library without another request', async () => {
  useLibraryStore.setState({ items: [{ ...item, tmdbId: item.id, rtScore: 0, metacritic: 45 }] as never });
  render(<CatalogTitle item={item} onClose={vi.fn()} onSource={vi.fn()} />);
  await screen.findByTitle('Rotten Tomatoes: 0% of critics');
  expect(screen.getByTitle('Metacritic: 45/100')).toBeTruthy();
  expect(cachedCriticScores).not.toHaveBeenCalled();
});

it('ignores critic results from the old key after the configuration changes', async () => {
  let finish!: (value: { rt: number; metacritic: number }) => void;
  useLibraryStore.setState((state) => ({ settings: { ...state.settings, omdb_api_key: 'old-fixture' } }));
  vi.mocked(cachedCriticScores).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }))
    .mockResolvedValueOnce({ rt: 80, metacritic: 60 });
  render(<CatalogTitle item={item} onClose={vi.fn()} onSource={vi.fn()} />);
  await waitFor(() => expect(cachedCriticScores).toHaveBeenCalledOnce());
  act(() => useLibraryStore.setState((state) => ({ settings: { ...state.settings, omdb_api_key: 'new-fixture' } })));
  await screen.findByTitle('Rotten Tomatoes: 80% of critics');
  await act(async () => finish({ rt: 98, metacritic: 82 }));
  expect(screen.queryByTitle('Rotten Tomatoes: 98% of critics')).toBeNull();
  expect(screen.getByTitle('Metacritic: 60/100')).toBeTruthy();
});

it('browses torrents inside the app and restores the selected episode and scroll position on return', async () => {
  const control = vi.fn().mockResolvedValue(undefined);
  vi.mocked(browseSource).mockResolvedValue({ requestId: 'manual-fixture', control, close: vi.fn() });
  render(<CatalogTitle item={item} onClose={vi.fn()} onSource={vi.fn()} />);
  await screen.findByRole('button', { name: 'Select episode 1' });
  fireEvent.click(await screen.findByRole('button', { name: 'Select episode 2' }));
  const backdrop = screen.getByRole('dialog', { name: 'Example' }).closest<HTMLElement>('[data-catalog-scroll]')!;
  backdrop.scrollTop = 260;
  fireEvent.scroll(backdrop);
  fireEvent.click(screen.getByRole('button', { name: 'Options' }));
  fireEvent.click(screen.getByRole('button', { name: 'Browse torrents manually' }));
  await screen.findByRole('region', { name: 'Browse torrents for Example' });
  await waitFor(() => expect((screen.getByRole('button', { name: 'Reload source' }) as HTMLButtonElement).disabled).toBe(false));
  for (const name of ['Back one page', 'Forward one page', 'Reload source']) fireEvent.click(screen.getByRole('button', { name }));
  expect(control.mock.calls.map(([action]) => action)).toEqual(['back', 'forward', 'reload']);
  const signal = vi.mocked(browseSource).mock.calls[0][3]!.signal!;
  fireEvent.click(screen.getByRole('button', { name: 'Close torrent browser' }));
  expect(signal.aborted).toBe(true);
  expect(screen.getByRole('button', { name: 'Select episode 2' }).getAttribute('aria-pressed')).toBe('true');
  expect(screen.getByRole('dialog', { name: 'Example' }).closest<HTMLElement>('[data-catalog-scroll]')?.scrollTop).toBe(260);
  expect(screen.queryByRole('region', { name: 'Browse torrents for Example' })).toBeNull();
});

it('closes a late source session after the embedded browser was already dismissed', async () => {
  let finish!: (session: Awaited<ReturnType<typeof browseSource>>) => void;
  vi.mocked(browseSource).mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
  const view = render(<SourceBrowser item={detail} sourceUrl="https://source.example" onBack={vi.fn()} onSelected={vi.fn()} />);
  const signal = vi.mocked(browseSource).mock.calls[0][3]!.signal!;
  expect(screen.getByRole('status').textContent).toContain('Opening your source');
  view.unmount(); expect(signal.aborted).toBe(true);
  const close = vi.fn();
  await act(async () => finish({ requestId: 'late-fixture', control: vi.fn(), close }));
  expect(close).toHaveBeenCalledOnce();
});

it('offers a retry and accessible exit when the embedded source fails to open', async () => {
  vi.mocked(browseSource).mockRejectedValueOnce(new Error('Source unavailable'))
    .mockResolvedValueOnce({ requestId: 'retry-fixture', control: vi.fn(), close: vi.fn() });
  const back = vi.fn();
  render(<SourceBrowser item={detail} sourceUrl="https://source.example" onBack={back} onSelected={vi.fn()} />);
  await screen.findByText('Source unavailable');
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  expect(browseSource).toHaveBeenCalledTimes(2);
  fireEvent.click(screen.getByRole('button', { name: 'Close torrent browser' }));
  expect(back).toHaveBeenCalledOnce();
});

it('keeps saved Browse titles across visits and profiles without changing unrelated library saves', async () => {
  const persisted = new Map<number, tmdb.SearchResult[]>();
  vi.mocked(listSavedBrowseTitles).mockImplementation(async (profile) => persisted.get(profile) ?? []);
  vi.mocked(setSavedBrowseTitle).mockImplementation(async (profile, title, save) => {
    persisted.set(profile, save ? [title] : []);
  });
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
  const libraryItem = { ...item, id: 40, title: 'Another show', tmdbId: 98765, key: 'tv-40', myList: true } as MediaItem;
  useLibraryStore.setState({ items: [] });

  const first = render(<Discover />);
  act(() => useLibraryStore.getState().setView('mylist'));
  await screen.findByText('Save a title from Home or Library to find it here.');
  expect(screen.queryByRole('button', { name: 'View Example' })).toBeNull();
  act(() => useLibraryStore.setState({ view: 'browse', items: [libraryItem] }));
  act(() => useLibraryStore.getState().setBrowseKind('tv'));
  fireEvent.click(screen.getByRole('button', { name: 'Explore' }));
  fireEvent.click(await screen.findByRole('button', { name: 'View Example' }));
  const saveButton = screen.getByRole('button', { name: 'Save to My List' });
  fireEvent.click(saveButton);
  await waitFor(() => expect(saveButton.getAttribute('aria-pressed')).toBe('true'));
  expect(setSavedBrowseTitle).toHaveBeenCalledWith(1, expect.objectContaining({ id: item.id, kind: 'tv' }), true);
  first.unmount();

  useLibraryStore.setState((state) => ({ settings: { ...state.settings, tmdb_api_key: '' } }));
  render(<Discover />);
  act(() => useLibraryStore.getState().setView('mylist'));
  await screen.findByRole('button', { name: 'View Example' });

  const originalProfile = useLibraryStore.getState().activeProfile!;
  act(() => useLibraryStore.setState({ activeProfile: { ...originalProfile, id: 2 }, items: [] }));
  act(() => useLibraryStore.getState().setView('mylist'));
  await screen.findByText('Save a title from Home or Library to find it here.');
  expect(screen.queryByRole('button', { name: 'View Example' })).toBeNull();

  act(() => useLibraryStore.setState({ activeProfile: originalProfile, items: [libraryItem] }));
  act(() => useLibraryStore.getState().setView('mylist'));
  fireEvent.click(await screen.findByRole('button', { name: 'View Example' }));
  const removeButton = screen.getByRole('button', { name: 'Save to My List' });
  expect(removeButton.getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(removeButton);
  await waitFor(() => expect(removeButton.getAttribute('aria-pressed')).toBe('false'));
  expect(setSavedBrowseTitle).toHaveBeenLastCalledWith(1, expect.objectContaining({ id: item.id, kind: 'tv' }), false);
  expect(useLibraryStore.getState().items[0].myList).toBe(true);
  vi.mocked(window.scrollTo).mockRestore();
});

it('loads the saved list after a save that was pending when Browse closed', async () => {
  let persisted: tmdb.SearchResult[] = [];
  let completeSave!: () => void;
  vi.mocked(listSavedBrowseTitles).mockImplementation(async () => persisted);
  vi.mocked(setSavedBrowseTitle).mockImplementation((_profile, title) => new Promise((resolve) => {
    completeSave = () => { persisted = [title]; resolve(); };
  }));
  const scrollTo = vi.spyOn(window, 'scrollTo').mockImplementation(() => {});

  try {
    const first = render(<Discover />);
    act(() => useLibraryStore.getState().setBrowseKind('tv'));
    fireEvent.click(await screen.findByRole('button', { name: 'View Example' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save to My List' }));
    expect(setSavedBrowseTitle).toHaveBeenCalledOnce();
    first.unmount();

    render(<Discover />);
    act(() => useLibraryStore.getState().setView('mylist'));
    await act(async () => {});
    await act(async () => completeSave());
    expect(await screen.findByRole('button', { name: 'View Example' })).toBeTruthy();
  } finally {
    scrollTo.mockRestore();
  }
});

it('lets a profile undo a hidden recommendation from Your ratings', async () => {
  const db = await import('../src/services/db');
  vi.mocked(db.recommendationFeedback).mockResolvedValueOnce([{ item, value: 'hide' }]).mockResolvedValue([]);
  vi.mocked(db.titleFeedback).mockResolvedValue('hide');
  vi.mocked(db.setRecommendationFeedback).mockResolvedValue(undefined);
  render(<Discover />);
  fireEvent.click(screen.getByRole('button', { name: 'Ratings' }));
  fireEvent.click(await screen.findByRole('button', { name: 'View Example' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Change rating (Not interested)' }));
  const undo = screen.getByRole('menuitemcheckbox', { name: 'Not interested', checked: true });
  fireEvent.click(undo);
  await waitFor(() => expect(db.setRecommendationFeedback).toHaveBeenCalledWith(1, expect.objectContaining({ id: item.id }), null));
  await screen.findByText('Discover learns from what you watch. Any ratings you add will appear here.');
});

it('keeps title ratings and library tools compact and returns focus to the trigger', async () => {
  const db = await import('../src/services/db');
  vi.mocked(db.titleFeedback).mockResolvedValue(null);
  vi.mocked(db.setRecommendationFeedback).mockResolvedValue(undefined);
  vi.mocked(getSeasonCache).mockResolvedValue([]);
  useLibraryStore.setState({ items: [librarySeries], detailKey: librarySeries.key });
  await act(async () => { render(<DetailModal />); });
  expect(screen.queryByRole('menu')).toBeNull();
  const more = screen.getByRole('button', { name: 'More actions' });
  fireEvent.click(more);
  expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Fix match' }));
  fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
  expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Delete show' }));
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  expect(document.activeElement).toBe(more);
  expect(screen.queryByRole('menu')).toBeNull();

  const rate = screen.getByRole('button', { name: 'Rate this title' });
  fireEvent.click(rate);
  expect(document.activeElement).toBe(screen.getByRole('menuitemcheckbox', { name: 'Love' }));
  fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Like' }));
  const rated = await screen.findByRole('button', { name: 'Change rating (Liked)' });
  expect(document.activeElement).toBe(rated);
  expect(db.setRecommendationFeedback).toHaveBeenCalledWith(1, expect.objectContaining({ id: item.id }), 'like');
  fireEvent.click(rated);
  fireEvent.click(screen.getByRole('menuitem', { name: 'Remove rating' }));
  await screen.findByRole('button', { name: 'Rate this title' });
  expect(db.setRecommendationFeedback).toHaveBeenLastCalledWith(1, expect.objectContaining({ id: item.id }), null);

  act(() => useLibraryStore.setState({ activeProfile: { id: 2, name: 'Child', maturity: 'kids' } as Profile }));
  expect(screen.queryByRole('button', { name: /More actions|Rate this title/ })).toBeNull();
});

it('keeps the version selector open after the title actions menu closes', async () => {
  const movie = { ...librarySeries, kind: 'movie', key: 'movie-40', filePath: '/one.mkv', versions: [
    { id: 40, label: 'HD', filePath: '/one.mkv' }, { id: 41, label: '4K', filePath: '/two.mkv' },
  ] } as MediaItem;
  useLibraryStore.setState({ items: [movie], detailKey: movie.key });
  await act(async () => { render(<DetailModal />); });
  const more = screen.getByRole('button', { name: 'More actions' });
  fireEvent.click(more);
  fireEvent.click(screen.getByRole('menuitem', { name: 'Delete movie' }));
  expect(screen.queryByRole('menu')).toBeNull();
  expect(screen.getByRole('dialog', { name: 'Choose versions to delete' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(document.activeElement).toBe(more);
});

it('resumes an accessible episode without a source and offers downloading for a gap in the same show', async () => {
  const player = await import('../src/services/player');
  const play = vi.spyOn(player, 'play').mockResolvedValue(undefined);
  const watched = { id: 72, series_id: 40, season_number: 1, episode_number: 2, progress_seconds: 120, duration_seconds: 300,
    last_watched_at: '2025-04-03', file_path: '/shows/example.mkv', title: 'Episode 2' } as EpisodeRow;
  useLibraryStore.setState(s => ({ items: [librarySeries], episodesBySeries: new Map([[40, [watched]]]),
    settings: { ...s.settings, browse_source_url: '' } }));
  vi.mocked(invoke).mockResolvedValue([true]);
  const setup = vi.fn();
  try {
    render(<CatalogTitle item={item} onClose={vi.fn()} onSource={setup} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Resume E2' }));
    expect(play).toHaveBeenCalledWith(expect.objectContaining({ id: 72, startTime: 120 }), expect.any(Function));
    expect(setup).not.toHaveBeenCalled();
    await waitFor(() => expect((screen.getByRole('button', { name: 'Select episode 1' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Select episode 1' }));
    fireEvent.click(screen.getByRole('button', { name: 'Download' }));
    expect(setup).toHaveBeenCalledOnce();
    expect(quickTorrent).not.toHaveBeenCalled();
  } finally { play.mockRestore(); }
});

it('ignores late comparison results after switching episodes', async () => {
  let finish!: (rows: Awaited<ReturnType<typeof searchTorrentReleases>>) => void;
  vi.mocked(searchTorrentReleases).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; })).mockResolvedValue([]);
  render(<CatalogTitle item={item} onClose={vi.fn()} onSource={vi.fn()} />);
  await screen.findByRole('button', { name: 'Select episode 1' });
  fireEvent.click(screen.getByRole('button', { name: 'Options' }));
  await waitFor(() => expect(searchTorrentReleases).toHaveBeenCalledOnce());
  fireEvent.click(screen.getByRole('button', { name: 'Select episode 2' }));
  expect(vi.mocked(searchTorrentReleases).mock.calls[0][0].signal.aborted).toBe(true);
  await act(async () => finish([{ title: 'Late.E01.1080p', id: '1', imdbId: detail.imdbId, seeders: 12, size: '1 GB' }]));
  expect(screen.queryByRole('button', { name: 'Download Late.E01.1080p' })).toBeNull();
  await waitFor(() => expect(searchTorrentReleases).toHaveBeenLastCalledWith(expect.objectContaining({ target: expect.objectContaining({ episode: 2 }) })));
});

it('defaults to the missing episode after a watched one and does not play an unrelated local file', async () => {
  const episodes = [1, 3].map(n => ({ id: n, series_id: 40, season_number: 1, episode_number: n,
    watched: n === 1 ? 1 : 0, file_path: '/shows/e' + n, last_watched_at: n === 1 ? '2025-04-03' : null } as EpisodeRow));
  useLibraryStore.setState({ items: [librarySeries], episodesBySeries: new Map([[40, episodes]]) });
  vi.mocked(invoke).mockResolvedValue([true, true]);
  render(<CatalogTitle item={item} onClose={vi.fn()} onSource={vi.fn()} />);
  await waitFor(() => expect((screen.getByRole('button', { name: 'Play E2' }) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(screen.getByRole('button', { name: 'Play E2' }));
  expect(quickTorrent).toHaveBeenCalledWith(expect.objectContaining({ mode: 'stream', autoQuality: true,
    target: expect.objectContaining({ episode: 2, season: 1 }) }));
});

it.each(['2099-12-01', null])('lets the viewer browse, play and download an episode with date %s', async air_date => {
  vi.mocked(tmdb.getCatalogSeason).mockResolvedValue({ complete: false, episodes: [{
    tmdb_episode_id: 407, season_number: 1, episode_number: 7, title: 'Early access',
    overview: '', air_date, runtime: 40, still_path: null,
  }] });
  render(<CatalogTitle item={item} onClose={vi.fn()} onSource={vi.fn()} />);
  const download = await screen.findByRole('button', { name: 'Download episode 7' });
  if (air_date) expect(screen.getByText(/Scheduled .*2099/)).toBeTruthy();
  expect((screen.getByRole('button', { name: 'Download season' }) as HTMLButtonElement).disabled).toBe(true);
  expect(quickTorrent).not.toHaveBeenCalled();
  fireEvent.click(download);
  await waitFor(() => expect(quickTorrent).toHaveBeenCalledWith(expect.objectContaining({
    mode: 'download', target: expect.objectContaining({ kind: 'episode', season: 1, episode: 7 }),
  })));
  fireEvent.click(screen.getByRole('button', { name: 'Select episode 7' }));
  fireEvent.click(screen.getByRole('button', { name: 'Play E7' }));
  await waitFor(() => expect(quickTorrent).toHaveBeenLastCalledWith(expect.objectContaining({
    mode: 'stream', target: expect.objectContaining({ kind: 'episode', season: 1, episode: 7 }),
  })));
  fireEvent.click(screen.getByRole('button', { name: 'Options' }));
  expect((await screen.findByRole('button', { name: 'Browse torrents manually' }) as HTMLButtonElement).disabled).toBe(false);
});

it('keeps upcoming movies on the My List without starting a source lookup', async () => {
  const upcoming = { ...detail, kind: 'movie' as const, seasons: [], releaseDate: '2099-12-01' };
  vi.mocked(tmdb.getCatalogDetail).mockResolvedValue(upcoming);
  const onToggle = vi.fn();
  render(<CatalogTitle item={upcoming} save={{ pending: false, isSaved: () => false, onToggle }} onClose={vi.fn()} onSource={vi.fn()} />);
  await screen.findByText(/Coming .*2099/);
  expect(screen.queryByRole('button', { name: 'Play' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Download' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Save to My List' }));
  expect(onToggle).toHaveBeenCalledOnce();
  expect(searchTorrentReleases).not.toHaveBeenCalled();
});

it('continues the requested episode download after connecting a source', async () => {
  useLibraryStore.setState(s => ({ settings: { ...s.settings, browse_source_url: '' } }));
  const setup = vi.fn();
  const title = (suspended: boolean) => <CatalogTitle item={item} onClose={vi.fn()} onSource={setup} suspended={suspended} />;
  const view = render(title(false));
  fireEvent.click(await screen.findByRole('button', { name: 'Download episode 2' }));
  expect(setup).toHaveBeenCalledOnce();
  view.rerender(title(true));
  act(() => useLibraryStore.setState(s => ({ settings: { ...s.settings, browse_source_url: 'https://source.example' } })));
  expect(quickTorrent).not.toHaveBeenCalled();
  view.rerender(title(false));
  await waitFor(() => expect(quickTorrent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    mode: 'download', target: expect.objectContaining({ episode: 2 }), sourceUrl: 'https://source.example',
  })));
});

it.each(['stream', 'download'] as const)('runs a hover %s once after resolving the first episode', async mode => {
  render(<CatalogTitle initialAction={mode} item={item} onClose={vi.fn()} onSource={vi.fn()} />);
  await waitFor(() => expect(quickTorrent).toHaveBeenCalledWith(expect.objectContaining({
    mode, autoQuality: true, target: expect.objectContaining({ kind: 'episode', season: 1, episode: 1 }),
  })));
  expect(quickTorrent).toHaveBeenCalledTimes(1);
});

it('remembers explicit quick quality for this profile and starts the correct episode from its row', async () => {
  const first = render(<CatalogTitle item={item} onClose={vi.fn()} onSource={vi.fn()} />);
  fireEvent.click(await screen.findByRole('button', { name: '4K' }));
  first.unmount();
  const second = render(<CatalogTitle item={item} onClose={vi.fn()} onSource={vi.fn()} />);
  expect(screen.getByRole('button', { name: '4K' }).getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(await screen.findByRole('button', { name: 'Play episode 2' }));
  await waitFor(() => expect(quickTorrent).toHaveBeenCalledWith(expect.objectContaining({
    mode: 'stream', autoQuality: false, target: expect.objectContaining({ episode: 2, quality: '4K' }),
  })));
  second.unmount();
  useLibraryStore.setState(s => ({ activeProfile: { ...s.activeProfile!, id: 2 } }));
  render(<CatalogTitle item={item} onClose={vi.fn()} onSource={vi.fn()} />);
  expect(screen.getByRole('button', { name: 'Auto' }).getAttribute('aria-pressed')).toBe('true');
});

it('opens episode details and returns to the same scroll position', async () => {
  render(<CatalogTitle item={item} onClose={vi.fn()} onSource={vi.fn()} />);
  const episode = await screen.findByRole('button', { name: 'Select episode 2' });
  const scroller = episode.closest<HTMLElement>('[data-catalog-scroll]')!;
  scroller.scrollTop = 638;
  fireEvent.click(episode);
  expect(screen.getByRole('heading', { name: 'Episode 2' })).toBeTruthy();
  scroller.scrollTop = 0;
  fireEvent.click(screen.getByRole('button', { name: 'All episodes' }));
  await waitFor(() => expect(scroller.scrollTop).toBe(638));
  expect(document.activeElement).toBe(episode);
});

it('opens cast credits and replaces the originating dialog when choosing another title', async () => {
  vi.stubGlobal('scrollTo', vi.fn());
  vi.mocked(tmdb.getCatalogDetail).mockResolvedValue({ ...detail, cast: [{ name: 'A Lead', id: 99 }] });
  vi.mocked(tmdb.getPerson).mockResolvedValue(null);
  vi.mocked(tmdb.getPersonTitles).mockImplementation(async kind => kind === 'movie' ? [{ ...item, kind, id: 9, title: 'Other film' }] : []);
  const close = vi.fn();
  render(<><CatalogTitle item={item} onClose={close} onSource={vi.fn()} /><ActorModal /></>);
  fireEvent.click(within(await screen.findByRole('region', { name: 'Cast' })).getByRole('button'));
  expect(await screen.findByRole('dialog', { name: 'A Lead' })).toBeTruthy();
  fireEvent.click(await screen.findByText('Other film'));
  expect(close).toHaveBeenCalledOnce();
  expect(useLibraryStore.getState().actor).toBeNull();
  expect(useLibraryStore.getState().browseEntry?.item.id).toBe(9);
});

it('plays a trailer independently of library playback and closes it on end', async () => {
  const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
  const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  const load = vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  try {
    vi.mocked(tmdb.getTrailerCandidates).mockResolvedValue(['12345678901']);
    vi.mocked(invoke).mockResolvedValue({ videoUrl: 'http://localhost/test.mp4' });
    render(<CatalogTitle item={item} onClose={vi.fn()} onSource={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Watch trailer' }));
    await waitFor(() => expect(play).toHaveBeenCalled());
    const dialog = screen.getByRole('dialog', { name: 'Example trailer' });
    const video = dialog.querySelector('video')!;
    expect(video.src).toBe('http://localhost/test.mp4');
    expect(video.controls).toBe(false);
    Object.defineProperty(video, 'duration', { value: 90, configurable: true });
    fireEvent.durationChange(video);
    fireEvent.loadedData(video);
    fireEvent.playing(video);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Forward 10 seconds' }));
    expect(video.currentTime).toBe(10);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Mute trailer' }));
    expect(video.muted).toBe(true);
    expect(useLibraryStore.getState().playerSession).toBeNull();
    fireEvent.ended(video);
    expect(screen.queryByRole('dialog', { name: 'Example trailer' })).toBeNull();
    expect(screen.getByRole('dialog', { name: 'Example' })).toBeTruthy();
  } finally {
    play.mockRestore();
    pause.mockRestore();
    load.mockRestore();
  }
});

it('plays the split trailer used for autoplay and disposes it before a combined fallback', async () => {
  const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
  const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  const load = vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  try {
    vi.mocked(tmdb.getTrailerCandidates).mockResolvedValue(['12345678901']);
    const tracks = { videoUrl: 'http://localhost/video', audioUrl: 'http://localhost/audio', videoCodec: 'avc1.640028', audioCodec: 'mp4a.40.2' };
    vi.mocked(invoke).mockImplementation(async (cmd, args) =>
      cmd !== 'trailer_resolve' ? undefined : (args as { progressive: boolean }).progressive ? { videoUrl: 'http://localhost/combined' } : tracks);
    const dispose = vi.fn();
    vi.mocked(attachTrailerMedia).mockReturnValue({ url: 'blob:source', dispose });
    render(<CatalogTitle item={item} onClose={vi.fn()} onSource={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Watch trailer' }));
    const dialog = screen.getByRole('dialog', { name: 'Example trailer' });
    expect(within(dialog).getByRole('status', { name: 'Loading trailer' })).toBeTruthy();
    const video = dialog.querySelector('video')!;
    await waitFor(() => expect(video.src).toBe('blob:source'));
    expect(attachTrailerMedia).toHaveBeenCalledWith(video, tracks, expect.any(Function), 'player');
    fireEvent.loadedData(video);
    expect(within(dialog).queryByRole('status')).toBeNull();
    expect(vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === 'trailer_resolve')).toHaveLength(1);
    fireEvent.error(video);
    await waitFor(() => expect(dialog.querySelector('video')!.src).toBe('http://localhost/combined'));
    expect(dispose).toHaveBeenCalledOnce();
    expect(video.hasAttribute('src')).toBe(false);
    fireEvent.ended(dialog.querySelector('video')!);
    expect(dispose).toHaveBeenCalledOnce();
  } finally {
    play.mockRestore();
    pause.mockRestore();
    load.mockRestore();
  }
});

it('can retry or cancel a stalled verification without changing episode, quality or release', async () => {
  const release = { id: '17', imdbId: detail.imdbId, title: 'Example.S01E02.2160p.WEB', seeders: 320, size: '3 GB' };
  vi.mocked(searchTorrentReleases).mockResolvedValue([release]);
  vi.mocked(quickTorrent).mockImplementation(({ signal, verification }) => new Promise((_, reject) => {
    verification?.(crypto.randomUUID());
    signal.addEventListener('abort', () => reject(new DOMException('Canceled', 'AbortError')), { once: true });
  }));
  render(<CatalogTitle item={item} onClose={vi.fn()} onSource={vi.fn()} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Select episode 2' }));
  fireEvent.click(screen.getByRole('button', { name: 'Options' }));
  fireEvent.click(screen.getByRole('button', { name: '4K' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Download ' + release.title }));
  const retry = await screen.findByRole('button', { name: 'Retry verification' });
  const first = vi.mocked(quickTorrent).mock.calls[0][0];
  fireEvent.click(retry);
  await waitFor(() => expect(quickTorrent).toHaveBeenCalledTimes(2));
  const second = vi.mocked(quickTorrent).mock.calls[1][0];
  expect(first.signal.aborted).toBe(true);
  expect(second.signal.aborted).toBe(false);
  expect(second).toMatchObject({ mode: 'download', release, target: { episode: 2, season: 1, quality: '4K' } });
  fireEvent.click(screen.getByRole('button', { name: 'Cancel search' }));
  await waitFor(() => expect(screen.queryByText('Verify to continue')).toBeNull());
  expect(second.signal.aborted).toBe(true);
  expect(quickTorrent).toHaveBeenCalledTimes(2);
});

it('restarts a comparison after a failed check and ignores stale results from the first request', async () => {
  let finish!: (rows: never[]) => void;
  vi.mocked(searchTorrentReleases).mockImplementationOnce(({ verification }) => new Promise(resolve => {
    finish = resolve;
    verification?.('first');
  })).mockRejectedValueOnce(new Error('Verification expired.')).mockResolvedValue([]);
  render(<CatalogTitle item={item} onClose={vi.fn()} onSource={vi.fn()} />);
  await screen.findByRole('button', { name: 'Select episode 1' });
  fireEvent.click(screen.getByRole('button', { name: 'Options' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Retry verification' }));
  expect(vi.mocked(searchTorrentReleases).mock.calls[0][0].signal.aborted).toBe(true);
  await screen.findByText('Verification expired.');
  await act(async () => finish([]));
  fireEvent.click(screen.getByRole('button', { name: 'Retry search' }));
  await screen.findByText(/No matching copies found/);
  expect(searchTorrentReleases).toHaveBeenCalledTimes(3);
  expect(quickTorrent).not.toHaveBeenCalled();
});

it('offers the same Play action after verification expires', async () => {
  vi.mocked(quickTorrent).mockRejectedValueOnce(Object.assign(new Error('Verification expired.'), { name: 'SourceSearchError' }))
    .mockResolvedValueOnce(undefined);
  render(<CatalogTitle item={item} onClose={vi.fn()} onSource={vi.fn()} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Select episode 2' }));
  fireEvent.click(screen.getByRole('button', { name: /Play E2/ }));
  fireEvent.click(await screen.findByRole('button', { name: 'Retry search' }));
  await waitFor(() => expect(screen.queryByText('Verification expired.')).toBeNull());
  expect(quickTorrent).toHaveBeenCalledTimes(2);
  expect(vi.mocked(quickTorrent).mock.calls[1][0]).toMatchObject({ mode: 'stream', target: { episode: 2 } });
});

it('combines local cast matches and both catalog kinds without mixing equal movie and TV ids or late people results', async () => {
  vi.useFakeTimers();
  try {
    const series = { ...librarySeries, title: 'Local series' };
    const actorMatch = { ...librarySeries, id: 51, key: 'tv-51', tmdbId: 51, title: 'Other series', cast: [{ name: 'Aurora Harper' }] };
    useLibraryStore.setState({ items: [series, actorMatch] });
    let release!: () => void;
    vi.mocked(tmdb.searchPeople).mockImplementationOnce(() => new Promise(resolve => {
      release = () => resolve([{ id: 5, name: 'Earlier actor', profile: null, department: 'Acting' }]);
    })).mockResolvedValue([{ id: 6, name: 'Aurora Harper', profile: null, department: 'Acting' }]);
    vi.mocked(tmdb.getCatalog).mockImplementation(async (kind, _list, _page, q) => ({
      items: [{ ...item, kind, title: q + ' ' + kind }], pages: 1,
    }));
    const view = render(<TitleSearch query="Earlier" profileId={1} />);
    await act(async () => vi.advanceTimersByTimeAsync(420));
    view.rerender(<TitleSearch query="Aurora" profileId={1} />);
    await act(async () => vi.advanceTimersByTimeAsync(420));
    await act(async () => release());
    expect(screen.getByRole('button', { name: 'View Local series' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'View Other series' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'View Aurora movie' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'View Aurora tv' })).toBeNull();
    expect(screen.getByRole('button', { name: /Aurora Harper/ })).toBeTruthy();
    expect(screen.queryByText(/Earlier/)).toBeNull();
  } finally { vi.useRealTimers(); }
});
