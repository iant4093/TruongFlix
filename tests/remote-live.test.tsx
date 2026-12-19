import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import RemoteLiveSection from '../src/remote/RemoteLive';
import { api } from '../src/remote/api';

vi.mock('../src/remote/api', async importOriginal => ({
  ...await importOriginal<typeof import('../src/remote/api')>(), api: vi.fn(),
}));
vi.mock('../src/remote/backStack', () => ({ useBackToClose: vi.fn() }));
vi.mock('../src/music/player', () => ({ setVideoOwnsMediaSession: vi.fn() }));

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it('plays a channel on this device by default, stops it and keeps PC playback separate', async () => {
  const channel = { playlistId: 'p', id: 'ABC', name: 'ABC', source: 'Home', group: 'Sports' };
  const pc = vi.fn();
  const auth = vi.fn();
  const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
  vi.spyOn(HTMLMediaElement.prototype, 'canPlayType').mockReturnValue('probably');
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
  vi.mocked(api).mockImplementation(async path => {
    if (path.startsWith('/live?')) return { channels: [channel], events: [], leagues: [] };
    if (path === '/live/watch') return { token: 'stream', url: '/stream/stream/index.m3u8' };
    return { ok: true };
  });
  render(<RemoteLiveSection who={{ id: 1, profile: { id: 1, name: 'A', color: '', maturity: 'all', locked: false } }}
    onPlayedOnPc={pc} onAuthError={auth} />);
  fireEvent.click(screen.getByText('Channels'));
  fireEvent.click(await screen.findByText('ABC'));
  await waitFor(() => expect(play).toHaveBeenCalledOnce());
  expect(screen.getByRole('dialog').querySelector('video')?.getAttribute('src')).toBe('/stream/stream/index.m3u8');
  expect(pc).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Stop Live TV' }));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(api).toHaveBeenCalledWith('/live/progress', expect.objectContaining({ body: expect.objectContaining({ stop: true, token: 'stream' }) }));
  fireEvent.click(screen.getByText('On PC'));
  fireEvent.click(screen.getByText('ABC'));
  await waitFor(() => expect(pc).toHaveBeenCalledOnce());
  expect(play).toHaveBeenCalledOnce();
  expect(auth).not.toHaveBeenCalled();
});
