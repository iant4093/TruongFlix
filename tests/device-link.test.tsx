import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { LinkDevice, PairScreen, readPairCode } from '../src/remote/PairDevice';
import { api, setToken } from '../src/remote/api';

vi.mock('../src/remote/api', async (load) => ({ ...(await load<object>()), api: vi.fn(), setToken: vi.fn() }));
vi.mock('../src/remote/backStack', () => ({ useBackToClose: vi.fn() }));
vi.mock('../src/remote/ServerActions', () => ({ useNumberPad: () => false }));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.useRealTimers();
  history.replaceState(null, '', '/');
});

it('uses an exact QR fragment, previews a recognized device and requires a separate click to approve', async () => {
  history.replaceState(null, '', '/#pair=456789&token=bad');
  expect(readPairCode()).toBeUndefined();
  history.replaceState(null, '', '/#pair=456789');
  const confirm = vi.fn(async (_code: string, approve: boolean) =>
    approve ? { ok: true } : { device: 'Living room TV' },
  );
  render(<LinkDevice initial={readPairCode()} confirm={confirm} close={vi.fn()} />);
  expect(confirm).not.toHaveBeenCalled();
  await act(async () => fireEvent.click(screen.getByText('Check device')));
  expect(confirm).toHaveBeenCalledWith('456789', false);
  expect(screen.getByText('Living room TV')).toBeTruthy();
  await act(async () => fireEvent.click(screen.getByText('Approve')));
  expect(confirm).toHaveBeenLastCalledWith('456789', true);
  expect(screen.getByText(/Approved\./)).toBeTruthy();
});

it('redeems a separate secret once and never puts it on screen or in the QR address', async () => {
  vi.useFakeTimers();
  const done = vi.fn();
  const secret = 'a'.repeat(32);
  vi.mocked(api)
    .mockResolvedValueOnce({ code: '355351', secret, expiresIn: 120 })
    .mockResolvedValueOnce({ pending: true })
    .mockResolvedValueOnce({ token: 'session' });
  await act(async () => {
    render(<PairScreen done={done} close={vi.fn()} />);
  });
  expect(screen.getByText('355351')).toBeTruthy();
  expect(document.body.innerHTML).not.toContain(secret);
  await act(async () => vi.advanceTimersByTimeAsync(1850));
  expect(api).toHaveBeenLastCalledWith('/pair/status', expect.objectContaining({ body: { secret } }));
  expect(setToken).not.toHaveBeenCalled();
  await act(async () => vi.advanceTimersByTimeAsync(5000));
  expect(setToken).toHaveBeenCalledWith('session');
  expect(done).toHaveBeenCalledTimes(1);
  expect(api).toHaveBeenCalledTimes(3);
});

it('cancels the request and stops polling if the viewer leaves', async () => {
  vi.useFakeTimers();
  const secret = 'b'.repeat(32);
  vi.mocked(api).mockResolvedValueOnce({ code: '432123', secret, expiresIn: 120 }).mockResolvedValueOnce({ ok: true });
  await act(async () => {
    render(<PairScreen done={vi.fn()} close={vi.fn()} />);
  });
  cleanup();
  await act(async () => vi.advanceTimersByTimeAsync(15000));
  expect(api).toHaveBeenLastCalledWith('/pair/cancel', expect.objectContaining({ body: { secret } }));
  expect(api).toHaveBeenCalledTimes(2);
});
