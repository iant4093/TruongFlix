import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import Profiles from '../src/remote/Profiles';
import ServerSettings from '../src/remote/ServerSettings';
import { api, ApiStatusError } from '../src/remote/api';
import { consumeBack } from '../src/remote/backStack';
import { runTvAction } from '../src/remote/tvActions';
import { useTvMode } from '../src/lib/tvMode';
import { configureSpatialNav, moveFocus, resetSpatialNav } from '../src/lib/spatialNav';
import type { ServerConfiguration } from '../src/lib/serverTypes';

vi.mock('../src/remote/api', async original => ({
  ...await original<typeof import('../src/remote/api')>(), api: vi.fn(),
}));

const owner = { id: 1, name: 'Owner', color: '#E50914', maturity: 'all', admin: true, locked: true, manageDevices: true };
const access = { profile: 1, key: 'manage-only' };
const settings = {
  name: 'Living room', discovery: true, autoScan: true, detectIntros: true, skipIntro: false,
  askAfter: 3, downloads: false, approvals: false, paused: true, prepareNext: false,
};
const config: ServerConfiguration = { settings, locked: [] };
const apiMock = vi.mocked(api);
const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name });
const accept = (control: HTMLElement) => {
  control.focus();
  act(() => runTvAction('accept'));
};
const ask = 'Ask “Are you still watching?”';
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  useTvMode.setState(useTvMode.getInitialState(), true);
});

it('uses the dedicated owner PIN and keeps remote Back in the dropdown or settings before returning to Manage Profiles', async () => {
  useTvMode.setState({ keyboard: true, controller: true });
  let load!: (value: ServerConfiguration) => void;
  apiMock.mockResolvedValueOnce([owner]).mockResolvedValueOnce({ key: access.key })
    .mockResolvedValueOnce([{ ...owner, role: 'admin' }]).mockReturnValueOnce(new Promise(r => { load = r; }));
  const close = vi.fn();
  render(<Profiles close={close} onPick={vi.fn()} onAuthError={vi.fn()} current={1} viewer={{ id: 1, key: 'playback', profile: owner }} />);
  accept(await screen.findByRole('button', { name: 'Manage Profiles' }));
  expect(screen.queryByRole('button', { name: 'Server settings' })).toBeNull();
  for (const key of '0123') fireEvent.keyDown(window, { key });
  const open = await screen.findByRole('button', { name: 'Server settings' });
  expect(apiMock).toHaveBeenCalledWith('/unlock', expect.objectContaining({ body: { profile: 1, pin: '0123', manage: true } }));
  expect(button('Signed-in devices')).toBeTruthy();
  accept(open);
  button('Back').focus();
  await act(async () => load(config));
  expect(document.activeElement).toBe(screen.getByRole('switch', { name: 'Show on nearby devices' }));
  expect(apiMock).toHaveBeenLastCalledWith('/admin/settings', expect.objectContaining({ body: access }));
  const discovery = screen.getByRole('switch', { name: 'Show on nearby devices' });
  accept(discovery);
  expect(discovery.getAttribute('aria-checked')).toBe('false');
  accept(button(ask));
  expect(screen.getByRole('listbox')).toBeTruthy();
  act(() => runTvAction('back'));
  expect(screen.queryByRole('listbox')).toBeNull();
  accept(button(ask));
  act(() => runTvAction('down'));
  act(() => runTvAction('accept'));
  expect(button(ask).textContent).toBe('After 4 episodes');
  const next = { ...settings, discovery: false, askAfter: 4 };
  let resolve!: (value: ServerConfiguration) => void;
  apiMock.mockReturnValueOnce(new Promise(r => { resolve = r; }));
  accept(button('Save changes'));
  expect(apiMock).toHaveBeenLastCalledWith('/admin/settings', expect.objectContaining({ body: { ...access, expected: settings, settings: next } }));
  act(() => { expect(consumeBack()).toBe(true); });
  act(() => runTvAction('back'));
  expect(button('Saving…').disabled).toBe(true);
  await act(async () => resolve({ settings: next, locked: [] }));
  expect(screen.getByRole('status').textContent).toBe('Server settings saved.');
  expect(button('Save changes').disabled).toBe(true);
  expect(document.activeElement).toBe(button('Back'));
  act(() => runTvAction('back'));
  expect(document.activeElement).toBe(open);
  expect(screen.queryByRole('dialog', { name: 'Server settings' })).toBeNull();
  expect(close).not.toHaveBeenCalled();
});

it('moves down through each setting even when the fixed footer is closer than the next switch', async () => {
  apiMock.mockResolvedValueOnce(config);
  render(<ServerSettings profile={1} adminKey={access.key} close={vi.fn()} />);
  const field = await screen.findByRole('textbox');
  const dialog = screen.getByRole('dialog', { name: 'Server settings' });
  const controls = [...dialog.querySelectorAll<HTMLElement>('[data-setting] button')];
  const box = (element: HTMLElement, left: number, top: number, width: number) => {
    element.getBoundingClientRect = () => new DOMRect(left, top, width, 30);
  };
  box(field, 290, 210, 660);
  box(button('Back'), 765, 620, 80);
  controls.forEach((element, i) => box(element, element === button(ask) ? 290 : 900, 300 + i * 90, 46));
  configureSpatialNav({ scope: () => dialog });
  try {
    field.focus();
    expect(controls).toHaveLength(9);
    for (const control of controls) {
      moveFocus('down');
      expect(document.activeElement).toBe(control);
    }
  } finally {
    configureSpatialNav({ scope: () => null });
    resetSpatialNav();
  }
});

it('respects host locks, trims the name, supports restoring the default, and writes only the public settings', async () => {
  const initial = { settings: { ...settings, secret: 'server-only' }, locked: ['downloads', 'autoScan', 'askAfter'] };
  const first = { ...settings, name: 'Den', paused: false };
  apiMock.mockResolvedValueOnce(initial).mockResolvedValueOnce({ settings: first, locked: ['name'] });
  render(<ServerSettings profile={1} adminKey={access.key} standalone close={vi.fn()} />);
  const name = await screen.findByRole<HTMLInputElement>('textbox', { name: 'Server name' });
  expect(name.maxLength).toBe(64);
  expect(screen.getByText('Locked settings are configured on the host.')).toBeTruthy();
  for (const title of ['Allow server downloads', 'Scan for changes automatically', ask]) {
    const row = within(screen.getByText(title).closest<HTMLElement>('[data-setting]')!);
    expect(row.getByLabelText('Configured on the host')).toBeTruthy();
    expect(row.queryByRole('switch') || row.queryByRole('button')).toBeNull();
  }
  fireEvent.change(name, { target: { value: '  Den  ' } });
  fireEvent.click(screen.getByRole('switch', { name: 'Pause new automatic downloads' }));
  fireEvent.click(button('Save changes'));
  await screen.findByText('Server settings saved.');
  expect(apiMock).toHaveBeenLastCalledWith('/admin/settings', expect.objectContaining({ body: { ...access, expected: settings, settings: first } }));
  expect(screen.queryByRole('textbox')).toBeNull();
  fireEvent.click(screen.getByRole('switch', { name: 'Allow download requests' }));
  apiMock.mockResolvedValueOnce(config);
  fireEvent.click(button('Save changes'));
  await screen.findByRole('textbox');
  expect(apiMock).toHaveBeenLastCalledWith('/admin/settings', expect.objectContaining({
    body: { ...access, expected: first, settings: { ...first, approvals: true } },
  }));
  fireEvent.change(screen.getByRole('textbox'), { target: { value: '   ' } });
  apiMock.mockResolvedValueOnce(config);
  fireEvent.click(button('Save changes'));
  await screen.findByText('Server settings saved.');
  expect(apiMock).toHaveBeenLastCalledWith('/admin/settings', expect.objectContaining({
    body: { ...access, expected: settings, settings: { ...settings, name: '' } },
  }));
});

it('preserves unsaved edits on a conflict until explicit reload, then uses the latest server values', async () => {
  const current = { ...settings, name: 'New name' };
  apiMock.mockResolvedValueOnce(config).mockRejectedValueOnce(new ApiStatusError(409, 'Conflict'))
    .mockResolvedValueOnce({ settings: current, locked: [] });
  render(<ServerSettings profile={1} adminKey={access.key} close={vi.fn()} />);
  const name = await screen.findByRole<HTMLInputElement>('textbox');
  expect(screen.getByRole('switch', { name: 'Watch folders for changes' })).toBeTruthy();
  fireEvent.change(name, { target: { value: 'My edit' } });
  fireEvent.click(button('Save changes'));
  expect((await screen.findByRole('alert')).textContent).toContain('Settings changed');
  expect(name.value).toBe('My edit');
  expect(screen.queryByRole('button', { name: 'Save changes' })).toBeNull();
  expect(document.activeElement).toBe(button('Reload settings'));
  fireEvent.click(button('Reload settings'));
  expect((await screen.findByRole<HTMLInputElement>('textbox')).value).toBe('New name');
  expect(apiMock).toHaveBeenLastCalledWith('/admin/settings', expect.objectContaining({ body: access }));
  expect(button('Save changes').disabled).toBe(true);
});

it('fails closed on malformed settings and explains unsupported older servers', async () => {
  apiMock.mockResolvedValueOnce({ settings, locked: null }).mockRejectedValueOnce(new ApiStatusError(404, 'Missing route'));
  const close = vi.fn();
  render(<ServerSettings profile={1} adminKey={access.key} close={close} />);
  expect((await screen.findByRole('alert')).textContent).toContain('invalid settings');
  expect(screen.queryByRole('textbox')).toBeNull();
  fireEvent.click(button('Try again'));
  expect((await screen.findByRole('alert')).textContent).toContain('Update the server');
  fireEvent.click(button('Back'));
  expect(close).toHaveBeenCalledOnce();
});

it.each([true, false])('explains how to set an owner PIN without exposing any controls (standalone %s)', async standalone => {
  apiMock.mockResolvedValueOnce([{ ...owner, standalone, locked: false }]);
  render(<Profiles onPick={vi.fn()} onAuthError={vi.fn()} />);
  await screen.findByText(standalone ? /TF_ADMIN_PIN/ : /admin PIN in Manage Profiles/);
  expect(screen.queryByRole('button', { name: 'Manage Profiles' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Server settings' })).toBeNull();
  expect(apiMock).toHaveBeenCalledOnce();
});
