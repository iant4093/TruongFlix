import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import RemotePlayer from '../src/remote/RemotePlayer';
import { api } from '../src/remote/api';

vi.mock('../src/remote/api', () => ({ api: vi.fn() }));
vi.mock('../src/remote/WatchTogether', () => ({ default: () => null }));
vi.mock('../src/remote/offline', () => ({}));
vi.mock('../src/music/player', () => ({ setVideoOwnsMediaSession: vi.fn() }));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it.each([[120, 120], [1030, 1200]])('reports Next at %i seconds without charging skipped credits as viewing time', async (position, saved) => {
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
  const next = { id: 2, type: 'episode', label: 'Episode two', resume: 0 };
  vi.mocked(api).mockImplementation(async (path) => path === '/play' ? {
    token: 'one', url: '/one.mp4', offset: 0, duration: 1200, title: 'Episode one', start: 0,
    next, chapters: [], audioTracks: [], subTracks: [], qualities: [], segments: [{ kind: 'credits', start: 1020, end: 1200 }],
  } : {});
  const onPlay = vi.fn();
  const { container } = render(<RemotePlayer
    who={{ id: 1, profile: { id: 1, name: 'Home', color: 'red', maturity: 'all', locked: false } }}
    target={{ type: 'episode', id: 1, label: 'Episode one', resume: 0 }}
    onExit={vi.fn()} onPlay={onPlay}
  />);
  const button = await screen.findByTitle('Next: Episode two');
  const video = container.querySelector('video')!;
  video.currentTime = position;
  fireEvent.timeUpdate(video);
  fireEvent.click(button);
  expect(onPlay).toHaveBeenCalledWith(next);
  expect(api).toHaveBeenCalledWith('/progress', expect.objectContaining({
    body: expect.objectContaining({ time: saved, totalWatched: 0, token: 'one' }),
  }));
});
