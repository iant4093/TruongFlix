import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { usePictureDoubleClick } from '../src/components/player/pictureDoubleClick';
import PlayerScreen from '../src/components/player/PlayerScreen';
import { toggleFullscreen } from '../src/services/player';
import { useLibraryStore } from '../src/store/useLibraryStore';
import type { BuiltinPlayerState, PlayerSession } from '../src/types/media';
import type { LivePlayerSession } from '../src/types/live';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => undefined), convertFileSrc: (s: string) => s }));
vi.mock('@tauri-apps/api/event', () => ({ listen: async () => () => {} }));
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => ({ isFullscreen: async () => false, setFullscreen: async () => {} }) }));
vi.mock('../src/services/player', async (load) => ({ ...(await load<object>()), toggleFullscreen: vi.fn(async () => false) }));

afterEach(cleanup);

/** A player: the picture, and a control that stops its clicks bubbling (like the real ones). */
function Player({ onDouble }: { onDouble: () => void }) {
  const handlers = usePictureDoubleClick(onDouble);
  return (
    <div data-testid="picture" {...handlers}>
      <button aria-label="Back 10 seconds" onClick={(e) => e.stopPropagation()} />
      <div data-controls data-testid="bar" onClick={(e) => e.stopPropagation()} />
    </div>
  );
}

/** Two clicks then the browser's double-click, as a real double-click arrives. */
function doubleClick(first: Element, second: Element = first) {
  fireEvent.click(first, { detail: 1 });
  fireEvent.click(second, { detail: 2 });
  fireEvent.doubleClick(second);
}

it('double-clicking the picture toggles full screen', () => {
  const onDouble = vi.fn();
  render(<Player onDouble={onDouble} />);
  doubleClick(screen.getByTestId('picture'));
  expect(onDouble).toHaveBeenCalledTimes(1);
});

it('clicking a control twice quickly doesn’t', () => {
  const onDouble = vi.fn();
  render(<Player onDouble={onDouble} />);
  doubleClick(screen.getByLabelText('Back 10 seconds'));
  doubleClick(screen.getByTestId('bar'));
  expect(onDouble).not.toHaveBeenCalled();
});

it('a control and then the picture doesn’t either', () => {
  const onDouble = vi.fn();
  render(<Player onDouble={onDouble} />);
  doubleClick(screen.getByLabelText('Back 10 seconds'), screen.getByTestId('picture'));
  expect(onDouble).not.toHaveBeenCalled();
});

describe('in the real players', () => {
  const base = { title: 'Sample', subtitle: null, itemKey: null, overview: null, logo: null, next: null, nextLabel: null };
  const movie: PlayerSession = { ...base, loadId: 'one', target: { type: 'movie', id: 1, filePath: '/sample.mp4', label: 'Sample', startTime: 0 } };
  const channel: LivePlayerSession = { ...base, loadId: 'live', target: { type: 'live', id: 'channel', playlistId: 'source', label: 'Live' } };

  beforeEach(() => {
    vi.mocked(toggleFullscreen).mockClear();
    useLibraryStore.setState(useLibraryStore.getInitialState(), true);
    useLibraryStore.setState({
      playerMini: false,
      playerState: { loaded: true, time: 30, duration: 600, volume: 100 } as BuiltinPlayerState,
    });
  });

  it('the movie player’s timeline and bars are controls, the picture isn’t', () => {
    useLibraryStore.setState({ playerSession: movie });
    render(<PlayerScreen />);
    const timeline = screen.getByRole('slider', { name: 'Seek' });
    expect(timeline.getAttribute('aria-valuenow')).toBe('30');
    expect(timeline.getAttribute('aria-valuemin')).toBe('0');
    expect(timeline.getAttribute('aria-valuemax')).toBe('600');
    doubleClick(timeline);
    const bottom = timeline.closest('[data-controls]')!;
    expect(bottom).not.toBeNull();
    doubleClick(bottom);
    const top = screen.getByLabelText('Back to browse (Esc)').closest('[data-controls]')!;
    expect(top).not.toBeNull();
    expect(top).not.toBe(bottom);
    doubleClick(top);
    expect(toggleFullscreen).not.toHaveBeenCalled();
    // The picture itself still does.
    doubleClick(bottom.closest('.fixed')!);
    expect(toggleFullscreen).toHaveBeenCalledTimes(1);
  });

  it('the live player’s bars are controls too', () => {
    useLibraryStore.setState({ playerSession: channel });
    render(<PlayerScreen />);
    const mini = screen.getByLabelText('Live mini-player');
    const top = screen.getByLabelText('Back to Live TV').closest('[data-controls]')!;
    expect(mini.closest('[data-controls]')).not.toBeNull();
    expect(top).not.toBeNull();
    // Between the buttons of the control row, and on the title bar.
    doubleClick(mini.parentElement!);
    doubleClick(top);
    expect(toggleFullscreen).not.toHaveBeenCalled();
    doubleClick(top.parentElement!);
    expect(toggleFullscreen).toHaveBeenCalledTimes(1);
  });
});
