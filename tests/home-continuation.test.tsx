import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import MoreHomeRows, { HomeRow } from '../src/components/browse/MoreHomeRows';
import { homeContinuation } from '../src/services/discovery/continuation';
import { rank, rankCategory, type RankInput, type Shelf } from '../src/services/discovery/rank';
import { getCatalog, type SearchResult } from '../src/services/tmdb';

vi.mock('../src/services/tmdb', () => ({ getCatalog: vi.fn() }));
afterEach(() => { cleanup(); vi.resetAllMocks(); vi.unstubAllGlobals(); });

const title = (id: number, genre: string, kind: 'movie' | 'tv' = 'movie'): SearchResult => ({
  id, kind, title: 'Title ' + id, overview: '', poster: '/poster', backdrop: null, year: 2019, voteAverage: 7, genres: [genre],
});
const profile: RankInput = {
  kind: 'movie', name: 'Viewer', seeds: [], owned: [], pools: [], today: '2026-12-15',
};

it.each(['movie', 'tv'] as const)('continues %s Home beyond seven themes without replaying titles or reading history remotely', async kind => {
  const stories = ['a pop star', 'a heist', 'a detective', 'a missing child', 'a fugitive', 'a time loop', 'a ghost', 'a spy', 'a vampire'];
  const items = Array.from({ length: 180 }, (_, i) => ({
    ...title(i + 1, 'Drama', kind), overview: stories[Math.floor(i / 20)],
  }));
  const input: RankInput = { ...profile, kind, pools: [{ source: 'popular', title: 'Popular', items }],
    owned: [kind + ':1000'], suppressed: [1001], seeds: [{ item: { ...title(1002, 'Comedy', kind), title: 'Private' },
      weight: 1, reason: 'watched', watched: true }] };
  const rows = rank(input);
  const initial = structuredClone(rows);
  const next = homeContinuation(input, rows, () => true);
  expect(getCatalog).not.toHaveBeenCalled();
  let id = 1000;
  vi.mocked(getCatalog).mockImplementation(async (_, _list, _page, _query, filters) => {
    const genre = filters?.genre ?? 'Drama';
    return { pages: 5, items: [items[0], ...Array.from({ length: 19 }, () => title(id++, genre, kind))] };
  });
  for (let n = 0; n < 6; n++) {
    const calls = vi.mocked(getCatalog).mock.calls.length;
    const one = next();
    expect(next()).toBe(one);
    const batch = await one;
    expect(vi.mocked(getCatalog).mock.calls.length - calls).toBeLessThanOrEqual(2);
    expect(batch.rows.length).toBeLessThanOrEqual(3);
    expect(batch.more).toBe(true);
    for (const row of batch.rows) {
      expect(row.items.length).toBeGreaterThanOrEqual(5);
      expect(rankCategory({ ...input, pools: [{ source: 'popular', title: '', items: row.items }] }, row.key))
        .toEqual(expect.arrayContaining(row.items));
    }
    rows.push(...batch.rows);
  }
  expect(rows.slice(0, initial.length)).toEqual(initial);
  expect(rows.filter(r => r.key.startsWith('theme:')).length).toBeGreaterThan(10);
  expect(new Set(rows.map(r => r.title)).size).toBe(rows.length);
  expect(new Set(rows.map(r => r.key)).size).toBe(rows.length);
  const ids = rows.flatMap(r => r.items.map(i => i.id));
  expect(new Set(ids).size).toBe(ids.length);
  for (const id of [1000, 1001, 1002]) expect(ids).not.toContain(id);
  expect(JSON.stringify(vi.mocked(getCatalog).mock.calls)).not.toMatch(/Private|Viewer|watched|1002/);
});

it('uses unused preview matches before fetching and never reuses a theme heading', async () => {
  const items = Array.from({ length: 12 }, (_, i) => title(i + 1, 'Horror'));
  const rows: Shelf[] = [{ key: 'first', title: 'Horror from the 2010s', items: [] }];
  const next = homeContinuation({ ...profile, pools: [{ source: 'popular', title: 'Popular', items }] }, rows, () => true);
  const batch = await next();
  expect(batch.rows.length).toBe(1);
  expect(batch.rows[0].title).not.toBe(rows[0].title);
  expect(getCatalog).not.toHaveBeenCalled();
});

it('builds specific new stories across catalog pages only when five different descriptions or tags match', async () => {
  const clues = ['A road trip', 'A sleepy village', 'Emergency room', 'A royal palace', 'Two newlyweds',
    'Witchcraft', 'An alien invasion', 'Based on a true story', 'Adapted from a bestselling novel', 'Buried treasure'];
  let page = 0;
  vi.mocked(getCatalog).mockImplementation(async () => {
    const part = page++;
    return { pages: 1, items: clues.map((clue, i) => ({
      ...title(1 + part * 10 + i, 'Drama'), genres: [], year: 1960 + part * 10 + i, title: clues[(i + 1) % clues.length],
      overview: part < 3 ? clue : '', keywords: part === 3 || part === 4 ? [clue] : [],
    })) };
  });
  const next = homeContinuation(profile, [], () => true);
  expect((await next()).rows).toEqual([]);
  expect((await next()).rows).toEqual([]);
  const rows: Shelf[] = [];
  for (let i = 0; i < 4; i++) rows.push(...(await next()).rows);
  expect(rows).toHaveLength(clues.length);
  expect(rows.map(row => row.title)).toEqual(expect.arrayContaining(['Road Trips & Detours', 'Crowns & Kingdoms']));
  for (const row of rows) {
    expect(row.key).toMatch(/^theme:story:/);
    expect(row.items).toHaveLength(5);
    expect(new Set(row.items.map(item => item.id % 10)).size).toBe(1);
  }
  expect(getCatalog).toHaveBeenCalledTimes(6);
});

it('retries the failed pair, stops at exhaustion and discards a late page after a profile switch', async () => {
  let valid = true;
  vi.mocked(getCatalog).mockRejectedValueOnce(new Error('Offline')).mockResolvedValue({ items: [], pages: 1 });
  const next = homeContinuation(profile, [], () => valid);
  await expect(next()).rejects.toThrow('Offline');
  let batch = await next();
  const calls = vi.mocked(getCatalog).mock.calls;
  expect(calls.slice(0, 2)).toEqual(calls.slice(2, 4));
  for (let n = 0; n < 20 && batch.more; n++) batch = await next();
  expect(batch).toEqual({ rows: [], more: false });
  const last = calls.length;
  expect(await next()).toEqual(batch);
  expect(calls).toHaveLength(last);
  const late = homeContinuation(profile, [], () => valid)();
  valid = false;
  await expect(late).rejects.toMatchObject({ name: 'AbortError' });
});

it('observes only when active, coalesces repeated intersections and lets a failed scroll retry', async () => {
  let enter: (() => void) | undefined;
  const disconnect = vi.fn();
  vi.stubGlobal('IntersectionObserver', class {
    constructor(readonly notify: IntersectionObserverCallback) {}
    observe() { enter = () => this.notify([{ isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver); }
    disconnect = disconnect;
  });
  const load = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(true);
  const view = render(<MoreHomeRows load={load} blocked />);
  expect(enter).toBeUndefined();
  view.rerender(<MoreHomeRows load={load} blocked={false} />);
  expect(load).not.toHaveBeenCalled();
  const stale = enter!;
  await act(async () => { stale(); stale(); });
  expect(load).toHaveBeenCalledTimes(1);
  expect(screen.getByRole('alert')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  view.unmount();
  act(stale);
  expect(load).toHaveBeenCalledTimes(2);
});

it('bounds empty prefetches and resumes automatically when scrolling down to the footer', async () => {
  let enter!: () => void;
  vi.stubGlobal('IntersectionObserver', class {
    constructor(readonly notify: IntersectionObserverCallback) {}
    observe() { enter = () => this.notify([{ isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver); }
    disconnect() {}
  });
  let top = window.innerHeight + 500;
  const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, top, 100, 40));
  try {
    const load = vi.fn().mockResolvedValue(false);
    render(<MoreHomeRows load={load} blocked={false} />);
    for (let i = 0; i < 5; i++) await act(async () => enter());
    expect(load).toHaveBeenCalledTimes(3);
    expect(screen.getByRole('status').textContent).toMatch(/No new collections/);
    fireEvent.scroll(window);
    expect(load).toHaveBeenCalledTimes(3);
    top = window.innerHeight - 30;
    load.mockResolvedValue(true);
    await act(async () => { fireEvent.scroll(window); });
    expect(load).toHaveBeenCalledTimes(4);
    expect(screen.queryByRole('status')).toBeNull();
  } finally { rect.mockRestore(); }
});

it('releases distant cards and restores them near the viewport while preserving the row', () => {
  let move!: (near: boolean) => void;
  vi.stubGlobal('IntersectionObserver', class {
    constructor(readonly notify: IntersectionObserverCallback) {}
    observe() { move = isIntersecting => this.notify([{ isIntersecting } as IntersectionObserverEntry], this as unknown as IntersectionObserver); }
    disconnect() {}
  });
  render(<HomeRow>{near => <section><h2>Stories</h2>{near && <button>View title</button>}</section>}</HomeRow>);
  const heading = screen.getByText('Stories');
  act(() => move(false));
  expect(screen.queryByText('View title')).toBeNull();
  act(() => move(true));
  expect(screen.getByText('Stories')).toBe(heading);
  screen.getByRole('button').focus();
  act(() => move(false));
  expect(screen.getByRole('button')).toBe(document.activeElement);
});
