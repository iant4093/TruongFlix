import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { FollowButton, ListSections } from '../src/components/common/Following';
import type { FollowedTitle, Following } from '../src/lib/following';

afterEach(cleanup);

const movie: FollowedTitle = {
  kind: 'movie',
  title: 'Example',
  id: 5,
  poster: null,
  year: 2020,
  owner: 3,
  since: '2020-01-01',
  season: 1,
  future: false,
  backfill: false,
  quality: 'Auto',
  mode: 'download',
  web: true,
  pin: false,
  status: 'Checking',
  check: 0,
  upcoming: [],
  revision: 'one',
  homeRelease: '2020-01-01',
};
const data: Following = { rules: [], requests: [], can: ['movie'], approvals: false, paused: false };

it('keeps the saved view mounted and shows progress and upcoming dates within Following', async () => {
  const open = vi.fn();
  const rule: FollowedTitle = {
    ...movie,
    kind: 'tv',
    upcoming: [{ at: Date.now() + 86400000, date: 'tomorrow', name: 'Next episode', season: 2, episode: 3 }],
    transfers: [{ name: 'S2 E2', percent: 17, state: 'Downloading' }],
  };
  const client = vi.fn(async () => ({ ...data, rules: [rule] }));
  render(
    <ListSections client={client} open={open} filter={<button>Filter</button>}>
      <input aria-label="Saved selection" />
    </ListSections>
  );
  const selection = screen.getByLabelText('Saved selection');
  fireEvent.click(screen.getByText('Following'));
  expect((await screen.findByRole('progressbar')).getAttribute('aria-valuenow')).toBe('17');
  expect(screen.queryByRole('button', { name: 'Upcoming' })).toBeNull();
  fireEvent.click(screen.getByText(/Next episode/));
  expect(open).toHaveBeenCalledWith(rule);
  fireEvent.click(screen.getByLabelText('Manage Example'));
  const dialog = await screen.findByRole('dialog');
  expect(within(dialog).queryByText(/Retry skipped/)).toBeNull();
  fireEvent.keyDown(dialog, { key: 'Escape' });
  fireEvent.click(screen.getByText('Saved'));
  expect(screen.getByLabelText('Saved selection')).toBe(selection);
});

it('offers a copy search for a released movie and waits for explicit confirmation', async () => {
  const client = vi.fn(async () => data);
  render(<FollowButton client={client} item={movie} />);
  fireEvent.click(screen.getByLabelText('Follow movie'));
  const dialog = await screen.findByRole('dialog');
  expect(within(dialog).queryByText('Notify me')).toBeNull();
  expect(client.mock.calls.every((call) => call.length === 0)).toBe(true);
  fireEvent.click(within(dialog).getByText('Find a copy'));
  expect(client).toHaveBeenCalledWith(expect.objectContaining({ action: 'follow', id: 5, download: true }));
  await vi.waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
});
