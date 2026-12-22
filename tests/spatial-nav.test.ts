import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  EDGE_EVENT,
  arrowLeavesElement,
  configureSpatialNav,
  ensureVisible,
  isInDirection,
  moveFocus,
  noteFocus,
  pickNearest,
  resetSpatialNav,
  type Box,
} from '../src/lib/spatialNav';

const box = (left: number, top: number, w = 100, h = 60): Box => ({ left, top, right: left + w, bottom: top + h });

function place(el: HTMLElement, left: number, top: number, w = 100, h = 60) {
  el.getBoundingClientRect = () => ({ left, top, right: left + w, bottom: top + h, width: w, height: h, x: left, y: top, toJSON: () => ({}) }) as DOMRect;
  return el;
}

function button(parent: HTMLElement, label: string, left: number, top: number, w = 100, h = 60) {
  const b = document.createElement('button');
  b.textContent = label;
  parent.appendChild(b);
  return place(b, left, top, w, h);
}

/** Two rows of four cards plus a navbar link; rows are `data-nav-row`. */
function rows() {
  const nav = document.createElement('header');
  nav.setAttribute('data-nav-fixed', '');
  document.body.appendChild(nav);
  const home = button(nav, 'Home', 40, 20, 60, 30);
  const grid: HTMLButtonElement[][] = [];
  for (let r = 0; r < 2; r++) {
    const row = document.createElement('section');
    row.setAttribute('data-nav-row', '');
    document.body.appendChild(row);
    grid.push([0, 1, 2, 3].map((c) => button(row, `r${r}c${c}`, 40 + c * 110, 200 + r * 150) as HTMLButtonElement));
  }
  return { home, grid, rowEls: [...document.querySelectorAll<HTMLElement>('[data-nav-row]')] };
}

beforeEach(() => {
  document.body.innerHTML = '';
  resetSpatialNav();
  configureSpatialNav({ scope: () => null, closeHover: () => {} });
  window.scrollTo = vi.fn() as unknown as typeof window.scrollTo;
});
afterEach(() => {
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

describe('geometry', () => {
  it('only considers candidates past the origin in that direction', () => {
    const from = box(100, 100);
    expect(isInDirection(from, box(220, 100), 'right')).toBe(true);
    expect(isInDirection(from, box(0, 100), 'right')).toBe(false);
    expect(isInDirection(from, box(100, 200), 'down')).toBe(true);
    expect(isInDirection(from, box(100, 0), 'down')).toBe(false);
    expect(isInDirection(from, box(100, 0), 'up')).toBe(true);
  });

  it('prefers the aligned neighbour over a closer diagonal one', () => {
    const from = box(100, 100);
    const sameRow = { item: 'same', box: box(260, 100) };
    const diagonal = { item: 'diag', box: box(210, 180) };
    expect(pickNearest(from, [diagonal, sameRow], 'right')).toBe('same');
  });

  it('goes to the nearest row first, then the closest column', () => {
    const from = box(210, 100);
    const next = [0, 1, 2, 3].map((c) => ({ item: `n${c}`, box: box(c * 110, 250) }));
    const far = [{ item: 'far', box: box(210, 600) }];
    expect(pickNearest(from, [...far, ...next], 'down')).toBe('n2');
  });

  it('between rows, lands on the next row even when it is short', () => {
    const from = box(900, 100);
    const shortRow = [{ item: 'short', box: box(0, 250) }];
    const aligned = [{ item: 'aligned', box: box(900, 420) }];
    expect(pickNearest(from, [...shortRow, ...aligned], 'down', undefined, true)).toBe('short');
    // Outside rows (e.g. a settings page) the control in line wins over a nearer one far to the side.
    expect(pickNearest(from, [...shortRow, ...aligned], 'down')).toBe('aligned');
  });

  it('uses a remembered column instead of the origin position', () => {
    const from = box(0, 100, 600, 40); // a wide element (e.g. a billboard button bar)
    const next = [0, 1, 2, 3].map((c) => ({ item: `n${c}`, box: box(c * 110, 250) }));
    expect(pickNearest(from, next, 'down', 350)).toBe('n3');
  });
});

describe('DOM navigation', () => {
  it('keeps Up on a short content row even when a header button lines up better', () => {
    const { grid } = rows();
    grid[0].slice(0, 3).forEach(b => b.remove());
    grid[1][0].focus();
    moveFocus('up');
    expect(document.activeElement).toBe(grid[0][3]);
  });

  it('reaches the mini player from either end, and keeps its sliders separate from button navigation', () => {
    const { home, grid } = rows();
    const mini = document.createElement('div');
    mini.dataset.musicBar = '';
    document.body.append(mini);
    const seek = button(mini, 'Seek', 10, 610, 520, 12);
    seek.setAttribute('role', 'slider');
    const song = button(mini, 'Open player', 10, 560);
    song.dataset.musicOpen = '';
    const mute = button(mini, 'Mute', 340, 560);
    mute.dataset.miniMute = '';
    const volume = place(document.createElement('input'), 390, 570, 80, 6);
    volume.type = 'range';
    mini.append(volume);
    const queue = button(mini, 'Queue', 480, 560);
    home.focus();
    moveFocus('up');
    expect(document.activeElement).toBe(song);
    moveFocus('right');
    moveFocus('down');
    expect(document.activeElement).toBe(volume);
    moveFocus('up');
    expect(document.activeElement).toBe(mute);
    moveFocus('right');
    expect(document.activeElement).toBe(queue);
    moveFocus('down');
    expect(document.activeElement).toBe(seek);
    moveFocus('up');
    expect(document.activeElement).toBe(queue);
    moveFocus('up');
    expect(document.activeElement).toBe(home);
    grid[0][2].focus();
    moveFocus('down');
    expect(document.activeElement).toBe(grid[1][2]);
    moveFocus('down');
    expect(document.activeElement).toBe(song);
    moveFocus('up');
    expect(document.activeElement).toBe(grid[1][2]);
  });

  it('moves along a row and down to the card below', () => {
    const { grid } = rows();
    grid[0][1].focus();
    expect(moveFocus('right')).toMatchObject({ moved: true });
    expect(document.activeElement).toBe(grid[0][2]);
    moveFocus('down');
    expect(document.activeElement).toBe(grid[1][2]);
    moveFocus('up');
    expect(document.activeElement).toBe(grid[0][2]);
    moveFocus('up');
    expect(document.activeElement?.textContent).toBe('Home');
  });

  it('keeps the current column even on previously visited rows', () => {
    const { grid } = rows();
    grid[1][3].focus();
    noteFocus(grid[1][3]);
    grid[0][0].focus();
    noteFocus(grid[0][0]);
    moveFocus('down');
    expect(document.activeElement).toBe(grid[1][0]);
    moveFocus('right');
    moveFocus('up');
    expect(document.activeElement).toBe(grid[0][1]);
  });

  it('keeps horizontal moves inside a row and asks the row to page at its edge', () => {
    const { grid, rowEls } = rows();
    const onEdge = vi.fn((e: Event) => e.preventDefault());
    rowEls[0].addEventListener(EDGE_EVENT, onEdge);
    grid[0][3].focus();
    expect(moveFocus('right')).toEqual({ moved: false, paged: true });
    expect(onEdge).toHaveBeenCalledTimes(1);
    expect((onEdge.mock.calls[0][0] as CustomEvent).detail.direction).toBe('right');
    expect(document.activeElement).toBe(grid[0][3]);
  });

  it('skips inert, disabled and skipped elements', () => {
    const { grid } = rows();
    grid[0][2].setAttribute('inert', '');
    grid[0][3].disabled = true;
    grid[0][1].focus();
    expect(moveFocus('right')).toMatchObject({ moved: false });
  });

  it('confines navigation to the top dialog layer', () => {
    const { grid } = rows();
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    dialog.tabIndex = -1;
    document.body.appendChild(dialog);
    const a = button(dialog, 'Play', 300, 300);
    const b = button(dialog, 'My List', 420, 300);
    configureSpatialNav({ scope: () => dialog });
    dialog.focus();
    moveFocus('right');
    expect(document.activeElement).toBe(a);
    moveFocus('right');
    expect(document.activeElement).toBe(b);
    moveFocus('down');
    // Rows below the dialog are outside its layer.
    expect(document.activeElement).toBe(b);
    expect(grid[1].includes(document.activeElement as HTMLButtonElement)).toBe(false);
  });

  it.each([
    { reducedMotion: false, behavior: 'smooth' },
    { reducedMotion: true, behavior: 'instant' },
  ])('reveals a control in the inner dialog scroller with $behavior motion', ({ reducedMotion, behavior }) => {
    vi.stubGlobal('matchMedia', () => ({ matches: reducedMotion }));
    const dialog = place(document.createElement('div'), 100, 100, 500, 240);
    const body = place(document.createElement('div'), 100, 150, 500, 120);
    for (const [el, height] of [[dialog, 240], [body, 120]] as const) {
      el.style.overflowY = 'auto';
      Object.defineProperties(el, { clientHeight: { value: height }, scrollHeight: { value: height + 300 } });
      el.scrollTo = vi.fn();
    }
    document.body.appendChild(dialog);
    dialog.appendChild(body);
    const control = button(body, 'Control below the fold', 100, 275, 100, 40);
    configureSpatialNav({ scope: () => dialog });

    ensureVisible(control);

    expect(body.scrollTo).toHaveBeenCalledWith({ top: 65, behavior });
    expect(dialog.scrollTo).not.toHaveBeenCalled();
    expect(window.scrollTo).not.toHaveBeenCalled();
  });

  it('steps into an open hover card with Down and back with Up', () => {
    const { grid } = rows();
    const card = document.createElement('div');
    card.setAttribute('data-hover-card', '');
    document.body.appendChild(card);
    place(card, 150, 180, 140, 160);
    const play = button(card, 'Play', 160, 300, 36, 36);
    const more = button(card, 'More info', 240, 300, 36, 36);
    const closeHover = vi.fn();
    configureSpatialNav({ closeHover });
    grid[0][1].focus();
    moveFocus('down');
    expect(document.activeElement).toBe(play);
    moveFocus('right');
    expect(document.activeElement).toBe(more);
    moveFocus('up');
    expect(document.activeElement).toBe(grid[0][1]);
    moveFocus('right');
    expect(closeHover).toHaveBeenCalled();
  });

  it('lets text fields keep arrows until the caret reaches an edge', () => {
    const input = document.createElement('input');
    input.value = 'abc';
    document.body.appendChild(input);
    input.setSelectionRange(1, 1);
    expect(arrowLeavesElement(input, 'left')).toBe(false);
    expect(arrowLeavesElement(input, 'down')).toBe(true);
    input.setSelectionRange(3, 3);
    expect(arrowLeavesElement(input, 'right')).toBe(true);
    input.setSelectionRange(0, 0);
    expect(arrowLeavesElement(input, 'left')).toBe(true);
    const range = document.createElement('input');
    range.type = 'range';
    expect(arrowLeavesElement(range, 'left')).toBe(false);
  });

  it('enters a tab list on its current tab', () => {
    const { grid } = rows();
    const nav = document.createElement('nav');
    nav.setAttribute('data-nav-tabs', '');
    document.querySelector('header')!.appendChild(nav);
    button(nav, 'TV Shows', 270, 20, 60, 30);
    const movies = button(nav, 'Movies', 340, 20, 60, 30);
    movies.setAttribute('aria-current', 'page');
    grid[0][2].focus();
    moveFocus('up');
    expect(document.activeElement).toBe(movies);
  });

  it('focuses the preferred element when nothing is focused', () => {
    const { grid } = rows();
    grid[1][2].setAttribute('data-nav-autofocus', '');
    moveFocus('down', null);
    expect(document.activeElement).toBe(grid[1][2]);
  });
});

describe('arrow-only controls', () => {
  it('can leave native and custom sliders vertically, and selects horizontally', () => {
    const range = document.createElement('input');
    range.type = 'range';
    const slider = document.createElement('div');
    slider.setAttribute('role', 'slider');
    for (const control of [range, slider]) {
      expect(arrowLeavesElement(control, 'right')).toBe(false);
      expect(arrowLeavesElement(control, 'up')).toBe(true);
      expect(arrowLeavesElement(control, 'down')).toBe(true);
    }
    const select = document.createElement('select');
    expect(arrowLeavesElement(select, 'right')).toBe(true);
    expect(arrowLeavesElement(select, 'down')).toBe(false);
  });

  it('reveals the next card immediately during repeated arrow presses', () => {
    const { grid, rowEls } = rows();
    place(rowEls[1], 0, window.innerHeight + 150, 700, 120);
    place(grid[1][1], 150, window.innerHeight + 200);
    const html = document.documentElement;
    Object.defineProperty(html, 'scrollHeight', { configurable: true, value: window.innerHeight + 900 });
    html.classList.add('tv-focus');
    try {
      ensureVisible(grid[1][1]);
      expect(window.scrollTo).toHaveBeenCalledWith(expect.objectContaining({ behavior: 'instant' }));
    } finally {
      html.classList.remove('tv-focus');
      Reflect.deleteProperty(html, 'scrollHeight');
    }
  });

  it('keeps the preview action clear of a bottom player, then shows the top when leaving for the navbar', () => {
    const { home, grid, rowEls } = rows();
    rowEls[0].dataset.navHero = '';
    const info = grid[0][0];
    const bar = place(document.createElement('div'), 0, 520, 800, 60);
    bar.dataset.browserBar = '';
    document.body.append(bar);
    vi.stubGlobal('scrollY', 300);
    const html = document.documentElement;
    Object.defineProperty(html, 'scrollHeight', { value: 2000, configurable: true });
    html.classList.add('tv-focus');
    try {
      grid[1][0].focus();
      moveFocus('up');
      expect(document.activeElement).toBe(info);
      expect(window.scrollTo).toHaveBeenLastCalledWith({ top: 48, behavior: 'instant' });
      moveFocus('up');
      expect(document.activeElement).toBe(home);
      expect(window.scrollTo).toHaveBeenLastCalledWith({ top: 0, behavior: 'instant' });
    } finally {
      html.classList.remove('tv-focus');
      Reflect.deleteProperty(html, 'scrollHeight');
    }
  });

  it('visits each stacked browser navigation row and exits TV mode on pointer input', async () => {
    const { installArrowNavigation } = await import('../src/remote/arrowNavigation');
    const dispose = installArrowNavigation();
    try {
      const { home, grid } = rows();
      const header = document.querySelector('header')!;
      const main = place(document.createElement('nav'), 0, 55);
      main.dataset.navTabs = '';
      const media = place(document.createElement('nav'), 0, 110);
      media.dataset.navFixed = media.dataset.mediaTabs = '';
      header.append(main, media);
      const library = button(main, 'Library', 100, 55, 70, 35);
      const movies = button(media, 'Movies', 150, 110, 70, 35);
      grid[0][0].dataset.navAutofocus = '';
      home.focus();
      for (const target of [library, movies, grid[0][0]]) {
        document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
        expect(document.activeElement).toBe(target);
      }
      expect(document.documentElement.matches('.tv-mode.tv-focus')).toBe(true);
      const move = (screenX: number) => document.dispatchEvent(new MouseEvent('pointermove', { screenX }));
      move(100);
      move(100);
      expect(document.documentElement.matches('.tv-mode.tv-focus')).toBe(true);
      move(120);
      expect(document.documentElement.matches('.tv-mode:not(.tv-focus)')).toBe(true);
      document.dispatchEvent(new Event('pointerdown'));
      expect(document.documentElement.matches('.tv-mode, .tv-focus')).toBe(false);
    } finally { dispose(); }
  });

  it.each([false, true])('returns to the same shelf after playback unless the viewer moved (moved=%s)', async moved => {
    const { installArrowNavigation } = await import('../src/remote/arrowNavigation');
    const dispose = installArrowNavigation();
    const down = () => document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    const library = () => {
      const view = rows();
      view.rowEls.forEach((row, i) => {
        const title = document.createElement('h2');
        title.textContent = i ? 'Recently Added' : 'Continue Watching';
        row.prepend(title);
      });
      return view;
    };
    try {
      const before = library();
      before.grid[1][0].dataset.itemKey = 'movie-42';
      before.grid[0][0].focus();
      down();
      expect(document.activeElement).toBe(before.grid[1][0]);
      const modal = document.createElement('dialog');
      modal.open = true;
      document.body.append(modal);
      button(modal, 'Play', 80, 125).focus();
      const player = document.createElement('div');
      player.dataset.tvPlayer = '';
      document.body.replaceChildren(player);
      await Promise.resolve();
      document.body.replaceChildren();
      const profile = button(document.body, 'Profile', 100, 30);
      const next = button(document.body, 'Sign out', 100, 80);
      profile.focus();
      await Promise.resolve();
      if (moved) down();
      // The same title has moved within its shelf and now also appears first in Continue Watching.
      const after = library();
      after.grid[0][0].dataset.itemKey = after.grid[1][2].dataset.itemKey = 'movie-42';
      await Promise.resolve();
      expect(document.activeElement).toBe(moved ? next : after.grid[1][2]);
      const updated = after.grid[1][2].cloneNode(true) as HTMLElement;
      place(updated, 260, 350);
      after.grid[1][2].replaceWith(updated);
      await Promise.resolve();
      expect(document.activeElement).toBe(moved ? next : updated);
    } finally { dispose(); }
  });

  it('returns to the library action that opened a picker after playback', async () => {
    const { installArrowNavigation } = await import('../src/remote/arrowNavigation');
    const dispose = installArrowNavigation();
    try {
      const profile = button(document.body, 'Profile', 100, 30);
      const pick = button(document.body, 'Surprise me', 100, 80);
      pick.dataset.navReturn = 'surprise';
      profile.focus();
      profile.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
      expect(document.activeElement).toBe(pick);
      const modal = document.createElement('dialog');
      modal.open = true;
      document.body.append(modal);
      button(modal, 'Play', 80, 125).focus();
      const player = document.createElement('div');
      player.dataset.tvPlayer = '';
      document.body.replaceChildren(player);
      await Promise.resolve();
      document.body.replaceChildren();
      button(document.body, 'Profile', 100, 30).focus();
      const replacement = button(document.body, 'Surprise me', 100, 80);
      replacement.dataset.navReturn = 'surprise';
      await Promise.resolve();
      expect(document.activeElement).toBe(replacement);
    } finally { dispose(); }
  });

  it('keeps browser arrows in the active sheet, then resumes navigation on the page', async () => {
    const { installArrowNavigation } = await import('../src/remote/arrowNavigation');
    const dispose = installArrowNavigation();
    const arrow = (key: string) => document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
    try {
      const { grid } = rows();
      grid[0][1].focus();
      arrow('ArrowDown');
      expect(document.activeElement).toBe(grid[1][1]);
      const dialog = document.createElement('dialog');
      dialog.open = true;
      document.body.appendChild(dialog);
      const play = button(dialog, 'Play', 100, 150);
      const save = button(dialog, 'Save', 250, 150);
      arrow('ArrowRight');
      expect(document.activeElement).toBe(play);
      arrow('ArrowRight');
      arrow('ArrowDown');
      expect(document.activeElement).toBe(save);
      dialog.remove();
      grid[1][1].focus();
      arrow('ArrowUp');
      expect(document.activeElement).toBe(grid[0][1]);
    } finally { dispose(); }
  });
});
