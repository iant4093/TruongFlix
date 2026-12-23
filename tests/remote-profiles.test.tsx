import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import Profiles from '../src/remote/Profiles';
import { api } from '../src/remote/api';
import { useTvMode } from '../src/lib/tvMode';

vi.mock('../src/remote/api', async original => ({
  ...await original<typeof import('../src/remote/api')>(), api: vi.fn(),
}));
vi.mock('../src/remote/backStack', () => ({ useBackToClose: vi.fn() }));

const admin = { id: 1, name: 'Owner', color: '#E50914', maturity: 'all', admin: true, locked: true };
const viewer = { ...admin, id: 2, name: 'Viewer', admin: false };
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  useTvMode.setState(useTvMode.getInitialState(), true);
});

it('keeps the current viewer selected and requires four masked digits for another locked profile', async () => {
  const close = vi.fn();
  const pick = vi.fn();
  vi.mocked(api).mockResolvedValueOnce([admin, viewer]).mockResolvedValueOnce({ key: 'viewer-access' });
  render(<Profiles current={1} close={close} onPick={pick} onAuthError={vi.fn()} />);
  const owner = await screen.findByRole('button', { name: /Owner/ });
  expect(owner.getAttribute('aria-current')).toBe('true');
  fireEvent.click(owner);
  expect(close).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole('button', { name: 'Viewer' }));
  const pin = screen.getByLabelText<HTMLInputElement>('Profile PIN');
  expect(document.activeElement).toBe(pin);
  expect([pin.type, pin.inputMode, pin.maxLength]).toEqual(['password', 'numeric', 4]);
  fireEvent.change(pin, { target: { value: 'a0z1' } });
  expect(pin.value).toBe('01');
  expect(api).toHaveBeenCalledOnce();
  await act(async () => { fireEvent.change(pin, { target: { value: '0123' } }); });
  expect(api).toHaveBeenLastCalledWith('/unlock', expect.objectContaining({ body: { profile: 2, pin: '0123', manage: false } }));
  expect(pick).toHaveBeenCalledWith({ id: 2, key: 'viewer-access', profile: viewer });
});

it('allows controller PIN retry and keeps the administrator and profile limit protected in remote editing', async () => {
  useTvMode.setState({ controller: true });
  const pick = vi.fn();
  const members = [admin, ...Array.from({ length: 5 }, (_, i) => ({ ...viewer, id: i + 2, name: 'Viewer ' + (i + 1) }))]
    .map(p => ({ ...p, role: p.admin ? 'admin' : 'user' }));
  vi.mocked(api).mockResolvedValueOnce([admin, viewer]).mockRejectedValueOnce(new Error('Wrong PIN'))
    .mockResolvedValueOnce({ key: 'manage-access' }).mockResolvedValueOnce(members);
  render(<Profiles onPick={pick} onAuthError={vi.fn()} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Manage Profiles' }));
  for (const key of '1234') fireEvent.keyDown(window, { key });
  await screen.findByRole('alert');
  expect(screen.getByLabelText('0 of 4 digits')).toBeTruthy();
  expect(document.activeElement).toBe(screen.getByRole('button', { name: '1' }));
  for (const key of '2345') fireEvent.click(screen.getByRole('button', { name: key }));
  await screen.findByRole('button', { name: 'Edit Viewer 1' });
  expect(screen.queryByRole('button', { name: 'Edit Owner' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Add Profile' })).toBeNull();
  expect(api).toHaveBeenCalledWith('/unlock', expect.objectContaining({ body: { profile: 1, pin: '2345', manage: true } }));
  expect(pick).not.toHaveBeenCalled();
});
