import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { api } from '../src/remote/api';
import { handoffSignal, useScreenPlayer, useScreenReceiver } from '../src/remote/playerControl';
import { PlayerPicker, type ControlClient } from '../src/remote/PlayerPicker';
import type { RemotePlayable } from '../src/remote/types';

vi.mock('../src/remote/api', async (original) => ({
  ...await original<typeof import('../src/remote/api')>(), api: vi.fn(),
}));
vi.mock('../src/remote/ServerActions', () => ({ desktopClient: () => false }));

const play = { id: 'first', action: 'play', mediaId: 1, type: 'movie', position: 120 };
const state = { time: 120, title: 'Movie', id: 1, type: 'movie', duration: 300, paused: false } as const;
const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  vi.mocked(api).mockReset();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it('cancels a delayed handoff even if polling stops and does not serialize the cancellation handle', async () => {
  const open = vi.fn<(target: RemotePlayable) => void>();
  vi.mocked(api).mockResolvedValueOnce({ command: play, remainingMs: 2000 })
    .mockImplementation(async () => new Promise(() => {}));
  renderHook(() => useScreenReceiver({ profile: 1 }, false, open));
  await advance(0);
  const target = open.mock.calls[0][0];
  expect(handoffSignal({ ...target })?.aborted).toBe(false);
  expect(handoffSignal(JSON.parse(JSON.stringify(target)))).toBeUndefined();
  await advance(1001);
  expect(handoffSignal(target)?.aborted).toBe(true);
  expect(open).toHaveBeenCalledTimes(1);
});

it('drops the response to a poll sent before the page went away', async () => {
  const open = vi.fn();
  vi.mocked(api).mockImplementation(async () => {
    await new Promise(resolve => setTimeout(resolve, 100));
    return { command: play, remainingMs: 15000 };
  });
  renderHook(() => useScreenReceiver({ profile: 1 }, false, open));
  await advance(0);
  window.dispatchEvent(new Event('pagehide'));
  await advance(200);
  expect(open).not.toHaveBeenCalled();
});

it.each([true, false])('honors the server decision when a ready acknowledgement returns late (%s)', async accepted => {
  let ready = false;
  let signal: AbortSignal | undefined;
  vi.mocked(api).mockImplementation(async (_, opts) => {
    if ((opts?.body as { ack?: string }).ack) {
      await new Promise(resolve => setTimeout(resolve, 1300));
      return { accepted };
    }
    return { command: play, remainingMs: 2000 };
  });
  renderHook(() => {
    useScreenPlayer({ state: () => ready ? state : undefined, control: vi.fn() });
    useScreenReceiver({ profile: 1 }, false, t => { signal = handoffSignal(t); ready = true; });
  });
  await advance(1800);
  expect(signal?.aborted).toBe(!accepted);
});

it('abandons an expired in-place handoff without pausing a different movie', async () => {
  const control = vi.fn();
  let playing: Omit<typeof state, 'id'> & { id: number } = state;
  vi.mocked(api).mockResolvedValue({ command: play, remainingMs: 2000 });
  renderHook(() => {
    useScreenPlayer({ state: () => playing, ready: () => false, control, replace: vi.fn() });
    useScreenReceiver({ profile: 1 }, false, vi.fn());
  });
  await advance(500);
  playing = { ...state, id: 2 };
  await advance(1000);
  expect(control).not.toHaveBeenCalled();
  expect(api).toHaveBeenCalledWith('/players/sync', expect.objectContaining({
    body: expect.objectContaining({ ack: play.id, failed: true }),
  }));
});

it.each([
  ['failed', undefined, true],
  ['expired', false, true],
  ['expired', true, false],
  ['expired', undefined, false],
  ['ok', undefined, false],
] as const)('handles %s delivery %s without playing on both screens', async (status, delivered, shouldResume) => {
  const resume = vi.fn(), moved = vi.fn(), hold = vi.fn(() => resume);
  const client = (async (path: string) => {
    if (path === '/players/list') return { players: [{ id: 'tv', name: 'TV' }] };
    if (path === '/players/send') return { command: 'first' };
    return { status, delivered };
  }) as ControlClient;
  render(<PlayerPicker close={vi.fn()} target={{ type: 'movie', id: 1, resume: 120 }}
    client={client} moved={moved} hold={hold} />);
  await advance(0);
  fireEvent.click(screen.getByText('Move here'));
  await advance(700);
  expect(hold).toHaveBeenCalledTimes(1);
  expect(resume).toHaveBeenCalledTimes(shouldResume ? 1 : 0);
  expect(moved).toHaveBeenCalledTimes(status === 'ok' ? 1 : 0);
});
