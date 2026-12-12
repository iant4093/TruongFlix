import { afterEach, expect, it, vi } from 'vitest';
import type { MusicApi } from '../src/music/api';
import type { MusicStream, MusicTrack } from '../src/music/types';
import { initMusicPlayer, pause, playTracks, resume, setMusicLibrary, stopMusic, useMusicPlayer } from '../src/music/player';

function setup(stream: MusicApi['stream']) {
  const played: HTMLMediaElement[] = [];
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(async function (this: HTMLMediaElement) {
    if (this.src.includes('song.mp3')) played.push(this);
  });
  initMusicPlayer({ stream } as MusicApi);
  setMusicLibrary({ albums: [], artists: [], playlists: [], tracks: [{ id: 1, duration: 60 } as MusicTrack] });
  return played;
}

afterEach(() => {
  stopMusic();
  vi.restoreAllMocks();
});

const song = { url: '/song.mp3', transcoded: false };

it('respects Pause while waiting for a song URL and lets the next Play resume it', async () => {
  let resolve!: (song: MusicStream) => void;
  const pending = new Promise<MusicStream>((done) => { resolve = done; });
  const played = setup(() => pending);
  playTracks([1]);
  expect(useMusicPlayer.getState().loading).toBe(true);
  pause();
  resolve(song);
  await new Promise((done) => setTimeout(done, 0));
  expect(played).toHaveLength(0);
  expect(useMusicPlayer.getState()).toMatchObject({ playing: false, loading: false });
  resume();
  await vi.waitFor(() => expect(played).toHaveLength(1));
});

it('does not restart a song if its stream fails after switching to video', async () => {
  const stream = vi.fn(async () => song);
  const played = setup(stream);
  playTracks([1]);
  await vi.waitFor(() => expect(played).toHaveLength(1));
  pause();
  played[0].dispatchEvent(new Event('error'));
  expect(stream).toHaveBeenCalledTimes(1);
});
