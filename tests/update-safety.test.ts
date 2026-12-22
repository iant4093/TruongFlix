import { beforeEach, describe, expect, it } from 'vitest';
import { useLibraryStore } from '../src/store/useLibraryStore';
import { useMusicPlayer } from '../src/music/player';
import { useGamesStore } from '../src/games/jobs';
import { updateBlocker } from '../src/services/updateBlocker';
import '../src/blockPrint';

beforeEach(() => {
  useLibraryStore.setState({ ...useLibraryStore.getInitialState(), ready: true, onboardingOpen: false }, true);
  useMusicPlayer.setState({ playing: false, loading: false });
  useGamesStore.setState({ jobs: {}, running: {} });
});

describe('desktop update safety', () => {
  it('checks the current library state again just before installation', async () => {
    expect(await updateBlocker(true)).toBe('');
    useLibraryStore.setState({ savingStreams: new Set(['clip']) });
    expect(await updateBlocker(true)).toMatch(/download/i);
    expect(await updateBlocker(false)).toMatch(/download/i);
    useLibraryStore.setState({ savingStreams: new Set(), ready: false });
    expect(await updateBlocker(true)).toMatch(/waiting/i);
  });
  it('protects scanning, music, games and open settings', async () => {
    useLibraryStore.setState({ scan: { ...useLibraryStore.getState().scan, running: true } });
    expect(await updateBlocker(true)).toMatch(/library task/i);
    useLibraryStore.setState({ scan: useLibraryStore.getInitialState().scan });
    useMusicPlayer.setState({ playing: true });
    expect(await updateBlocker(true)).toMatch(/playback/i);
    useMusicPlayer.setState({ playing: false });
    useGamesStore.setState({ running: { 1: true } });
    expect(await updateBlocker(true)).toMatch(/game/i);
    useGamesStore.setState({ running: {} });
    useLibraryStore.setState({ settingsOpen: true });
    expect(await updateBlocker(true)).toMatch(/dialog/i);
    expect(await updateBlocker(false)).toBe('');
  });
  it('leaves ordinary P keystrokes alone but stops the browser print command', () => {
    const send = (ctrlKey: boolean, metaKey: boolean) => window.dispatchEvent(new KeyboardEvent('keydown',
      { key: 'p', code: 'KeyP', ctrlKey, metaKey, cancelable: true }));
    expect(send(false, false)).toBe(true);
    expect(send(true, false)).toBe(false);
    expect(send(false, true)).toBe(false);
  });
});
