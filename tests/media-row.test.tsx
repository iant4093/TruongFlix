import { afterEach, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Slider } from '../src/components/home/MediaRow';
import { EDGE_EVENT } from '../src/lib/spatialNav';

afterEach(cleanup);

const row = (count: number) => (
  <Slider title="Movies" count={count} perPage={6} itemKey={String} renderItem={(i) => <button>Movie {i}</button>} />
);

it('keeps carousel slots and page markers bounded for large libraries', () => {
  const { container } = render(row(10_000));
  expect(container.querySelectorAll('*').length).toBeLessThan(100);
  expect(screen.getByText('1 / 1667')).toBeTruthy();
  for (let page = 1; page <= 4; page++) {
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(document.activeElement?.textContent).toBe(`Movie ${page * 6}`);
    expect(container.querySelectorAll('*').length).toBeLessThan(100);
  }
  expect(screen.queryByText('Movie 0')).toBeNull();
  expect(screen.getByText('5 / 1667')).toBeTruthy();
});

it('keeps remote focus at an uneven end and clamps the visible page when the library shrinks', () => {
  const { container, rerender } = render(row(20));
  const edge = (direction: 'left' | 'right') =>
    fireEvent(container.querySelector('section')!, new CustomEvent(EDGE_EVENT, { detail: { direction }, cancelable: true }));
  edge('right');
  edge('right');
  edge('right');
  expect(document.activeElement?.textContent).toBe('Movie 18');
  expect(document.activeElement?.closest('[inert]')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Next' })).toBeNull();
  edge('left');
  expect(document.activeElement?.textContent).toBe('Movie 13');
  expect(document.activeElement?.closest('[inert]')).toBeNull();
  rerender(row(3));
  expect(screen.getByText('Movie 0').closest('[inert]')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Previous' })).toBeNull();
});

it('pages once per horizontal gesture and leaves vertical scroll and pinch zoom alone', () => {
  const { container } = render(row(20));
  const section = container.querySelector('section')!;
  const wheel = (options: WheelEventInit) => fireEvent.wheel(section, { cancelable: true, ...options });
  const firstVisible = () => [...section.querySelectorAll('button')].find(b => !b.closest('[inert]'))?.textContent;
  expect(wheel({ deltaX: 45, deltaY: 100 })).toBe(true);
  expect(wheel({ deltaX: 110, ctrlKey: true })).toBe(true);
  expect(wheel({ deltaX: 15, deltaY: 2 })).toBe(false);
  expect(firstVisible()).toBe('Movie 0');
  expect(wheel({ deltaX: 32 })).toBe(false);
  wheel({ deltaX: 120 });
  wheel({ deltaX: 50 });
  expect(firstVisible()).toBe('Movie 6');
  expect(document.activeElement).toBe(document.body);
  expect(wheel({ shiftKey: true, deltaY: -3, deltaMode: 1 })).toBe(false);
  expect(firstVisible()).toBe('Movie 0');
});

it('returns to the same page after looking at an uneven final page', () => {
  render(row(20));
  for (let i = 0; i < 3; i++) fireEvent.click(screen.getByRole('button', { name: 'Next' }));
  fireEvent.click(screen.getByRole('button', { name: 'Previous' }));
  expect(document.activeElement?.textContent).toBe('Movie 12');
});

it('keeps the next item visible when new results arrive at an uneven end', () => {
  const { container, rerender } = render(row(8));
  fireEvent.click(screen.getByRole('button', { name: 'Next' }));
  rerender(row(30));
  fireEvent(container.querySelector('section')!, new CustomEvent(EDGE_EVENT, { detail: { direction: 'right' }, cancelable: true }));
  expect(document.activeElement?.textContent).toBe('Movie 8');
  expect(document.activeElement?.closest('[inert]')).toBeNull();
});

it('reveals only the nearby arrow and offers the full collection from the heading and last page', () => {
  let opened = 0;
  render(<Slider title="Drama" count={12} perPage={6} itemKey={String} renderItem={i => <button>Movie {i}</button>}
    onSeeAll={() => opened++} />);
  const next = screen.getByRole('button', { name: 'Next' });
  const area = next.parentElement!;
  area.getBoundingClientRect = () => new DOMRect(0, 0, 1000, 240);
  const move = (clientX: number) => fireEvent(area, new MouseEvent('pointermove', { bubbles: true, clientX }));
  move(500);
  expect(next.style.getPropertyValue('--proximity')).toBe('0');
  move(980);
  expect(next.style.getPropertyValue('--proximity')).toBe('1');
  fireEvent.click(next);
  move(20);
  expect(next.style.getPropertyValue('--proximity')).toBe('0');
  expect(screen.getByRole('button', { name: 'Previous' }).style.getPropertyValue('--proximity')).toBe('1');
  fireEvent.click(next);
  expect(screen.queryByRole('button', { name: 'Next' })).toBeNull();
  const more = screen.getByRole('button', { name: 'See more Drama' });
  expect(more.closest('[inert]')).toBeNull();
  fireEvent.click(more);
  fireEvent.click(screen.getByRole('button', { name: 'See all Drama' }));
  expect(opened).toBe(2);
});
