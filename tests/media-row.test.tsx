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
