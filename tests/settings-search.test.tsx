import { expect, it, vi } from 'vitest';
import { fireEvent, render } from '@testing-library/react';
import { NumberField } from '../src/components/settings/ui';
import { searchSettings } from '../src/components/settings/settingsSearch';

it('matches settings by synonyms, typos, and related tasks', () => {
  expect(searchSettings('bandwidth')[0].tab).toBe('torrents');
  expect(searchSettings('subtitels color')[0].tab).toBe('subtitles');
  expect(searchSettings('kids downloads')[0].tab).toBe('profiles');
  expect(searchSettings('tv remote')[0].tab).toBe('home');
  expect(searchSettings('phone downloads')[0].tab).toBe('devices');
});

it.each([
  ['X11; Linux aarch64', true],
  ['Macintosh; Intel Mac OS X', true],
  ['Windows NT 10.0; Win64', false],
  ['Linux; Android 12', false],
])('only offers the classic subtitle setting on supported desktops (%s)', async (userAgent, supported) => {
  vi.resetModules();
  vi.stubGlobal('navigator', { userAgent });
  try {
    const { searchSettings } = await import('../src/components/settings/settingsSearch');
    const result = searchSettings('classic overlay').find(item => item.tab === 'subtitles');
    expect(result?.label).toBe(supported ? 'Classic subtitle overlay' : undefined);
  } finally {
    vi.unstubAllGlobals();
    vi.resetModules();
  }
});

it('steps by the configured decimal amount, respects limits and keeps direct entry', () => {
  const save = vi.fn();
  const view = render(<NumberField label="Ratio" value={0.2} step={0.1} min={0} max={0.3} integer={false} onCommit={save} />);
  fireEvent.click(view.getByLabelText('Increase Ratio'));
  expect(save).toHaveBeenCalledWith(0.3);
  expect(view.getByLabelText('Increase Ratio').hasAttribute('disabled')).toBe(true);
  const input = view.getByLabelText('Ratio');
  fireEvent.change(input, { target: { value: '-2' } });
  fireEvent.blur(input);
  expect(save).toHaveBeenLastCalledWith(0);
  view.unmount();
});
