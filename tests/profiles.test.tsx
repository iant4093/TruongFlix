import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import ProfileGate from '../src/components/profiles/ProfileGate';
import PinPrompt from '../src/components/profiles/PinPrompt';
import * as db from '../src/services/db';
import { useLibraryStore } from '../src/store/useLibraryStore';
import type { Profile } from '../src/types/media';

vi.mock('../src/services/db');
afterEach(cleanup);

it('saves bedtime and wake time using the shared app dropdowns', async () => {
  const profile: Profile = { id: 1, name: 'Test profile', color: '#E50914', maturity: 'all', created_at: '2026-10-01', daily_limit: 0, bedtime: '', wake_time: '07:00', pin: '' };
  useLibraryStore.setState(useLibraryStore.getInitialState(), true);
  useLibraryStore.setState({ profiles: [profile], profileGate: 'manage' });
  vi.mocked(db.listProfiles).mockResolvedValue([profile]);
  render(<ProfileGate />);
  fireEvent.click(screen.getByRole('button', { name: 'Edit Test profile' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Viewing limits' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Bedtime' }));
  fireEvent.click(screen.getByRole('option', { name: '20:30' }));
  fireEvent.click(screen.getByRole('button', { name: 'Wake time' }));
  fireEvent.click(screen.getByRole('option', { name: '07:30' }));
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  await waitFor(() => expect(db.updateProfile).toHaveBeenCalledWith(1, expect.objectContaining({ bedtime: '20:30', wake_time: '07:30' })));
});

it('returns to guarded selection when the active profile is deleted', async () => {
  const active = { id: 1, name: 'Viewer', color: '#E50914', maturity: 'all', pin: '' } as Profile;
  const locked = { ...active, id: 2, name: 'Locked', pin: '1234' };
  useLibraryStore.setState(useLibraryStore.getInitialState(), true);
  useLibraryStore.setState({ profiles: [active, locked], activeProfile: active, profileGate: 'manage',
    confirm: async () => true, items: [{} as never] });
  vi.mocked(db.listProfiles).mockResolvedValue([locked]);
  render(<ProfileGate />);
  fireEvent.click(screen.getByRole('button', { name: 'Edit Viewer' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Delete Profile' }));
  await waitFor(() => expect(useLibraryStore.getState().profileGate).toBe('select'));
  expect(useLibraryStore.getState().activeProfile).toBeNull();
  expect(useLibraryStore.getState().items).toEqual([]);
  fireEvent.click(await screen.findByRole('button', { name: 'Watch as Locked' }));
  expect(useLibraryStore.getState().pinRequest?.title).toContain('Locked');
  expect(useLibraryStore.getState().activeProfile).toBeNull();
});

it('protects the admin first and continues to a blank create form without opening the admin editor', async () => {
  const owner: Profile = { id: 1, name: 'Owner', role: 'admin', color: '#E50914', maturity: 'all', created_at: '', daily_limit: 0, bedtime: '', wake_time: '07:00', pin: '' };
  vi.clearAllMocks();
  useLibraryStore.setState(useLibraryStore.getInitialState(), true);
  useLibraryStore.setState({ profiles: [owner], activeProfile: owner, profileGate: 'manage' });
  vi.mocked(db.listProfiles).mockResolvedValue([{ ...owner, pin: 'protected' }]);
  render(<ProfileGate />);
  fireEvent.click(screen.getByRole('button', { name: 'Add Profile' }));
  expect(screen.queryByLabelText('Profile name')).toBeNull();
  fireEvent.change(screen.getByLabelText('New PIN'), { target: { value: '1234' } });
  fireEvent.change(screen.getByLabelText('Confirm PIN'), { target: { value: '1234' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save PIN and continue' }));
  const field = await screen.findByLabelText('Profile name') as HTMLInputElement;
  expect(field.value).toBe('');
  expect(db.protectAdmin).toHaveBeenCalledWith(owner.id, '1234');
  fireEvent.change(field, { target: { value: 'Sam' } });
  fireEvent.click(screen.getByRole('button', { name: 'Create profile' }));
  await waitFor(() => expect(db.createProfile).toHaveBeenCalledWith(expect.objectContaining({ name: 'Sam', role: 'user', pin: '' })));
  expect(db.updateProfile).not.toHaveBeenCalled();
});

it('keeps a corrected PIN after Backspace during a failed check animation', async () => {
  vi.useFakeTimers();
  try {
    const check = vi.fn((pin: string) => pin === '1235');
    const access = vi.fn();
    useLibraryStore.setState(useLibraryStore.getInitialState(), true);
    useLibraryStore.setState({ pinRequest: { title: 'Locked', check, then: access } });
    render(<PinPrompt />);
    for (const key of '1234') fireEvent.keyDown(window, { key });
    await act(async () => {});
    expect(screen.getByText('Wrong PIN. Try again.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await act(async () => vi.advanceTimersByTimeAsync(400));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '5' })); });
    expect(check.mock.calls).toEqual([['1234'], ['1235']]);
    expect(access).toHaveBeenCalledOnce();
    expect(useLibraryStore.getState().pinRequest).toBeNull();
  } finally { vi.useRealTimers(); }
});
