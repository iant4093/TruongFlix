import { expect, it, vi } from 'vitest';
import { loadMusicLibrary } from '../src/music/actions';
import { askName } from '../src/music/components/Overlays';
import { openRoute, useMusicNav } from '../src/music/nav';
import { setMusicLibrary, useMusicPlayer } from '../src/music/player';
import type { MusicLibrary } from '../src/music/types';
import { selectRemoteMusic } from '../src/remote/RemoteMusic';
import { api } from '../src/remote/api';

vi.mock('../src/remote/api', () => ({ api: vi.fn() }));

const library = (name: string): MusicLibrary => ({
  tracks: [],
  albums: [],
  artists: [],
  playlists: [{ id: 1, name, trackIds: [], updatedAt: 0 }],
});

it('loads Music for the selected browser profile even when the previous request finishes later', async () => {
  let completePrevious!: (value: MusicLibrary) => void;
  vi.mocked(api)
    .mockReturnValueOnce(new Promise<MusicLibrary>((resolve) => { completePrevious = resolve; }))
    .mockResolvedValueOnce(library('Next playlist'));
  try {
    selectRemoteMusic({ id: 1 });
    setMusicLibrary(library('First playlist'));
    openRoute({ page: 'playlist', id: 1 });
    useMusicNav.setState({ query: 'Private search', toast: { id: 1, text: 'Earlier playlist' } });
    useMusicPlayer.setState({ panel: 'queue', error: 'Earlier error' });
    const prompt = askName('Rename playlist', 'First playlist');
    const previous = loadMusicLibrary(true);
    selectRemoteMusic(null);
    await expect(prompt).resolves.toBeNull();
    expect(useMusicPlayer.getState()).toMatchObject({ library: null, track: null, api: null, panel: null, error: null });
    expect(useMusicNav.getState()).toMatchObject({ stack: [{ page: 'listen' }], query: '', toast: null });

    selectRemoteMusic({ id: 2 });
    await loadMusicLibrary();
    completePrevious(library('Earlier playlist'));
    await previous;
    expect(useMusicPlayer.getState().library).toEqual(library('Next playlist'));
    expect(vi.mocked(api).mock.calls.map(([path]) => path)).toEqual(['/music/library?profile=1', '/music/library?profile=2']);
  } finally {
    selectRemoteMusic(null);
  }
});
