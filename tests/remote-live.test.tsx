import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import RemoteLiveSection from '../src/remote/RemoteLive';
import { api } from '../src/remote/api';

vi.mock('../src/remote/api', async importOriginal => ({
  ...await importOriginal<typeof import('../src/remote/api')>(), api: vi.fn(),
}));
vi.mock('../src/remote/backStack', () => ({ useBackToClose: vi.fn() }));
vi.mock('../src/music/player', () => ({ setVideoOwnsMediaSession: vi.fn() }));

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.clearAllMocks(); });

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
  fireEvent.click(await screen.findByRole('button', { name: 'Play ABC' }));
  await waitFor(() => expect(play).toHaveBeenCalledOnce());
  expect(screen.getByRole('dialog').querySelector('video')?.getAttribute('src')).toBe('/stream/stream/index.m3u8');
  expect(pc).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Stop Live TV' }));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(api).toHaveBeenCalledWith('/live/progress', expect.objectContaining({ body: expect.objectContaining({ stop: true, token: 'stream' }) }));
  fireEvent.click(screen.getByText('On PC'));
  fireEvent.click(screen.getByRole('button', { name: 'Play ABC' }));
  await waitFor(() => expect(pc).toHaveBeenCalledOnce());
  expect(play).toHaveBeenCalledOnce();
  expect(auth).not.toHaveBeenCalled();
});

it('opens games as one TV target with feed choices and a shared team favorite', async () => {
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
  const game = { id: 'g', name: 'Bears at Lions', league: 'football/nfl', leagueLabel: 'NFL', status: 'live',
    date: new Date().toISOString(), detail: 'Halftime', broadcasts: ['ABC'],
    teams: [{ name: 'Bears', abbreviation: 'CHI', score: '0' }, { name: 'Lions', abbreviation: 'DET', score: '7' }],
    channels: [{ name: 'ABC', playlistId: 'playlist', id: 'station' }] };
  vi.mocked(api).mockImplementation(async path => path.startsWith('/live?')
    ? { channels: [], events: [game], leagues: [] } : { ok: true });
  render(<RemoteLiveSection who={{ id: 1, profile: { id: 1, name: 'A', color: '', maturity: 'all', locked: false } }}
    onPlayedOnPc={vi.fn()} onAuthError={vi.fn()} />);
  const card = await screen.findByRole('button', { name: /Bears at Lions/ });
  expect(card.closest('article')!.querySelectorAll('button')).toHaveLength(1);
  fireEvent.click(card);
  const details = within(screen.getByRole('dialog', { name: game.name }));
  expect(details.getByRole('button', { name: /Watch channel/ })).toBe(document.activeElement);
  fireEvent.click(details.getByRole('button', { name: 'Favorite teams' }));
  expect(await details.findByRole('button', { name: 'Favorite teams', pressed: true })).toBeTruthy();
  expect(api).toHaveBeenCalledWith('/live/favorite', { body: expect.objectContaining({ profile: 1, eventId: game.id, value: true }) });
  fireEvent.click(details.getByRole('button', { name: 'Close' }));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(document.documentElement.classList.contains('nf-scroll-locked')).toBe(false);
});

it('moves focus to the first channel on a new page and shows its position across the playlist', async () => {
  vi.mocked(api).mockImplementation(async path => {
    const second = path.includes('offset=100');
    const channel = { playlistId: 'p', id: 'abc', name: second ? 'ABC' : 'ESPN', source: 'Home', group: 'Sports' };
    return { channels: [channel], events: [], leagues: [], moreChannels: !second, channelCount: 119 };
  });
  render(<RemoteLiveSection who={{ id: 1, profile: { id: 1, name: 'A', color: '', maturity: 'all', locked: false } }}
    onPlayedOnPc={vi.fn()} onAuthError={vi.fn()} />);
  fireEvent.click(screen.getByText('Channels'));
  const more = await screen.findByRole('button', { name: 'More channels' });
  more.focus();
  fireEvent.click(more);
  const first = await screen.findByRole('button', { name: 'Play ABC' });
  expect(document.activeElement).toBe(first);
  const grid = first.closest<HTMLElement>('[data-nav-grid]')!;
  expect(grid.style.counterReset).toBe('live-item 100');
  expect(grid.style.getPropertyValue('--live-count')).toBe('"/ 119"');
  fireEvent.click(screen.getByRole('button', { name: 'Previous channels' }));
  expect(await screen.findByRole('button', { name: 'Play ESPN' })).toBe(document.activeElement);
});
