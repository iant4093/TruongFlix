import { useRef } from 'react';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SuggestionVisibility, useHomeObserver, useSuggestionVisibility } from '../src/hooks/useSuggestionVisibility';
import { clearHomeRotation, homeScope, rememberShown, rotateSuggestions } from '../src/services/discovery/rotation';
import type { Shelf } from '../src/services/discovery/rank';

const scope = homeScope(1, 'movie', 'original');
const setDay = (day: number) => vi.setSystemTime(new Date(2026, 11, day, 12));
const row: Shelf = { key: 'picks', title: 'Top Picks', reasons: { 1: 'Trending' },
  items: Array.from({ length: 16 }, (_, n) => ({
    id: n + 1, kind: 'movie', title: 'Film ' + n, year: 2010, overview: '', poster: '/p', backdrop: '/b', voteAverage: 8,
  })) };
const order = (key = scope) => rotateSuggestions(key, [row])[0].items.map(item => item.id);

beforeEach(() => {
  vi.useFakeTimers();
  setDay(1);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  clearHomeRotation(localStorage);
});

it('softly rotates only on later days, preserves reasons and charts, and forgets old exposures', () => {
  const original = order();
  rememberShown(scope, [1, 1, 2, 3, 4, 5]);
  rememberShown(scope, [1]);
  expect(order()).toEqual(original);
  setDay(2);
  const next = order();
  expect(next[0]).toBe(6);
  expect(new Set(next)).toEqual(new Set(original));
  expect(rotateSuggestions(scope, [row])[0].reasons).toEqual(row.reasons);
  for (const key of ['returning', 'top', 'popular', 'upcoming', 'new']) {
    const chart = { ...row, key };
    expect(rotateSuggestions(scope, [chart])[0]).toBe(chart);
  }
  expect(order(homeScope(2, 'movie', 'original'))).toEqual(original);
  expect(order(homeScope(1, 'tv', 'original'))).toEqual(original);
  expect(order(homeScope(1, 'movie', 'restored'))).toEqual(original);
  rememberShown(scope, [1]);
  expect(order()).toEqual(next);
  setDay(3);
  expect(order().indexOf(1)).toBeGreaterThan(next.indexOf(1));
  setDay(9);
  expect(order()).toEqual(original);
  expect(localStorage.getItem(scope)).toBeNull();
});

it('bounds daily IDs, cleans up just the deleted profile, and tolerates corrupted or unavailable storage', () => {
  const other = homeScope(10, 'movie', 'original');
  localStorage.setItem(scope, 'broken');
  expect(order()[0]).toBe(1);
  for (let day = 1; day <= 10; day++) {
    setDay(day);
    rememberShown(scope, Array.from({ length: 500 }, (_, i) => i + 1));
  }
  const history = JSON.parse(localStorage.getItem(scope)!);
  expect(history).toHaveLength(7);
  expect(history[0][1]).toHaveLength(96);
  rememberShown(other, [2]);
  clearHomeRotation(localStorage, 1);
  expect(localStorage.getItem(other)).toBeTruthy();
  expect(localStorage.getItem(scope)).toBeNull();
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('Quota exceeded'); });
  expect(() => rememberShown(scope, [2])).not.toThrow();
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('Disabled'); });
  expect(order()[0]).toBe(1);
});

function Tile({ id }: { id: number }) {
  const ref = useRef<HTMLDivElement>(null);
  useSuggestionVisibility(ref, id);
  return <div ref={ref}>{id}</div>;
}

function Home({ current }: { current: string | null }) {
  const observe = useHomeObserver(current);
  return <SuggestionVisibility.Provider value={observe}><Tile id={1} /><Tile id={2} /><Tile id={3} /></SuggestionVisibility.Provider>;
}

it('counts only sustained foreground views and cancels impressions on scroll, tab hide and profile switch', () => {
  const targets = new Set<Element>();
  let notify: (entries: Partial<IntersectionObserverEntry>[]) => void;
  vi.stubGlobal('IntersectionObserver', class {
    constructor(callback: typeof notify) { notify = callback; }
    observe(node: Element) { targets.add(node); }
    unobserve(node: Element) { targets.delete(node); }
    disconnect() { targets.clear(); }
  });
  const visible = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  const home = render(<Home current={scope} />);
  const show = (ratio: number[]) => notify([...targets].map((target, i) =>
    ({ target, isIntersecting: ratio[i] > 0, intersectionRatio: ratio[i] })));
  expect(targets.size).toBe(3);
  show([1, 0.59, 1]);
  act(() => vi.advanceTimersByTime(2000));
  show([1, 0.59, 0]);
  act(() => vi.advanceTimersByTime(500));
  expect(JSON.parse(localStorage.getItem(scope)!)[0][1]).toEqual([1]);
  show([0, 1, 1]);
  act(() => vi.advanceTimersByTime(2000));
  visible.mockReturnValue(true);
  document.dispatchEvent(new Event('visibilitychange'));
  act(() => vi.advanceTimersByTime(5000));
  visible.mockReturnValue(false);
  document.dispatchEvent(new Event('visibilitychange'));
  show([1, 1, 1]);
  const next = homeScope(2, 'movie');
  home.rerender(<Home current={next} />);
  show([1, 1, 1]);
  home.rerender(<Home current={null} />);
  act(() => vi.advanceTimersByTime(3000));
  expect(targets.size).toBe(0);
  expect(localStorage.getItem(next)).toBeNull();
  expect(JSON.parse(localStorage.getItem(scope)!)[0][1]).toEqual([1]);
});
