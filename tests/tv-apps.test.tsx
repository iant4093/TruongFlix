import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { open } from '@tauri-apps/plugin-shell';
import TvApps from '../src/components/settings/TvApps';
import { searchSettings } from '../src/components/settings/settingsSearch';

vi.mock('@tauri-apps/plugin-shell', () => ({ open: vi.fn(async () => undefined) }));
vi.mock('../src/store/useLibraryStore', () => ({
  useLibraryStore: (select: (s: { toast: () => void }) => unknown) => select({ toast: vi.fn() }),
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('selects the right package with directional input and never shares a server URL or code', () => {
  const writeText = vi.fn(async () => undefined);
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  render(<TvApps />);
  const selector = screen.getByRole('button', { name: 'TV platform' });
  const qr = () => screen.queryByRole('img', { name: 'TV download QR code' });
  expect(qr()).toBeNull();
  const codes = new Map<string, string>();
  for (const [query, file, instruction, guide] of [
    ['android', 'TruongFlix-TV.apk', 'file manager', 'developer.android.com'],
    ['firestick', 'TruongFlix-TV.apk', 'adb install', 'developer.amazon.com/docs/fire-tv/'],
    ['vega', 'TruongFlix-Vega.vpkg', 'vega device', 'developer.amazon.com/docs/vega/'],
    ['roku', 'TruongFlix-Roku.zip', 'rokudev', 'developer.roku.com'],
  ]) {
    expect(searchSettings(query)[0]).toMatchObject({ tab: 'devices', label: 'Install TV apps' });
    fireEvent.click(selector);
    fireEvent.keyDown(window, { key: 'ArrowDown' });
    fireEvent.keyDown(window, { key: 'Enter' });
    expect(document.activeElement).toBe(selector);
    expect(document.body.textContent).toContain(instruction);
    const link = 'https://github.com/iant4093/TruongFlix/releases/latest/download/' + file;
    fireEvent.click(screen.getByRole('button', { name: /^Download / }));
    expect(open).toHaveBeenLastCalledWith(link);
    fireEvent.click(screen.getByText('Copy link'));
    expect(writeText).toHaveBeenLastCalledWith(link);
    fireEvent.click(screen.getByText('Setup guide'));
    expect(open).toHaveBeenLastCalledWith(expect.stringContaining('https://' + guide));
    const svg = qr()?.innerHTML ?? '';
    expect(svg).toContain('<svg');
    if (codes.has(file)) expect(svg).toBe(codes.get(file));
    codes.set(file, svg);
  }
  expect(new Set(codes.values()).size).toBe(3);
  fireEvent.click(selector);
  fireEvent.keyDown(window, { key: 'Home' });
  fireEvent.keyDown(window, { key: 'Enter' });
  expect(qr()).toBeNull();
});
