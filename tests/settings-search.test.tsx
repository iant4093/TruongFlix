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
