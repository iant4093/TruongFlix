import { afterEach, expect, it, vi } from 'vitest';
import type { MusicApi } from '../src/music/api';
import type { MusicStream, MusicTrack } from '../src/music/types';
import { initMusicPlayer, pause, playTracks, resume, seek, setMusicLibrary, stopMusic, useMusicPlayer } from '../src/music/player';

function setup(stream: MusicApi['stream']) {
  const played: HTMLMediaElement[] = [];
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(async function (this: HTMLMediaElement) {
    if (this.src.includes('song.mp3')) played.push(this);
  });
  initMusicPlayer({ stream } as MusicApi);
  setMusicLibrary({ albums: [], artists: [], playlists: [], tracks: [{ id: 1, duration: 60, plays: 0 } as MusicTrack] });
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

it('counts each replay of the final song and reports only the time in that play', async () => {
  const elements = setup(async () => song);
  const played = vi.fn(async () => {});
  const listened = vi.fn(async () => {});
  useMusicPlayer.setState(state => ({ api: { ...state.api!, played, listened } }));
  playTracks([1]);
  await vi.waitFor(() => expect(elements).toHaveLength(1));
  const audio = elements[0];
  const playThrough = (seconds: number) => {
    for (let t = 1; t <= seconds; t++) {
      audio.currentTime = t;
      audio.dispatchEvent(new Event('timeupdate'));
    }
    audio.dispatchEvent(new Event('ended'));
  };
  playThrough(60);
  expect(useMusicPlayer.getState()).toMatchObject({ time: 0, playing: false });
  resume();
  playThrough(60);
  resume();
  playThrough(3);
  stopMusic();
  expect(played.mock.calls).toEqual([[1], [1]]);
  expect(listened.mock.calls).toEqual([[1, 60], [1, 60]]);
});

it.each([false, true])('keeps the newest seek while awaiting a song URL (retry %s)', async retry => {
  let finish!: (value: MusicStream) => void;
  const pending = new Promise<MusicStream>(resolve => { finish = resolve; });
  const stream = vi.fn(() => pending);
  if (retry) stream.mockResolvedValueOnce(song);
  const elements = setup(stream);
  playTracks([1]);
  if (retry) {
    await vi.waitFor(() => expect(elements).toHaveLength(1));
    elements[0].currentTime = 8;
    elements[0].dispatchEvent(new Event('error'));
  }
  seek(30);
  seek(18);
  finish(song);
  await vi.waitFor(() => expect(elements).toHaveLength(retry ? 2 : 1));
  expect(elements[0].currentTime).toBe(18);
  expect(useMusicPlayer.getState().time).toBe(18);
});

it('drops pending seeks when another play wins the load race', async () => {
  let finish!: (value: MusicStream) => void;
  const pending = new Promise<MusicStream>(resolve => { finish = resolve; });
  const elements = setup(vi.fn(async () => song).mockReturnValueOnce(pending));
  playTracks([1]);
  seek(40);
  playTracks([1]);
  await vi.waitFor(() => expect(elements).toHaveLength(1));
  finish(song);
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(elements).toHaveLength(1);
  expect(elements[0].currentTime).toBe(0);
});

it('uses duration learned during preload as soon as that track becomes active', async () => {
  const elements = setup(async () => song);
  setMusicLibrary({ albums: [], artists: [], playlists: [], tracks: [
    { id: 1, duration: 60 }, { id: 2, duration: 0 },
  ] as MusicTrack[] });
  const preloaded: HTMLMediaElement[] = [];
  vi.mocked(HTMLMediaElement.prototype.load).mockImplementation(function(this: HTMLMediaElement) {
    if (this.src.includes('song.mp3')) preloaded.push(this);
  });
  playTracks([1, 2]);
  await vi.waitFor(() => expect(elements).toHaveLength(1));
  elements[0].currentTime = 45;
  elements[0].dispatchEvent(new Event('timeupdate'));
  await vi.waitFor(() => expect(preloaded).toHaveLength(1));
  const next = preloaded[0];
  Object.defineProperty(next, 'duration', { value: 85, configurable: true });
  try {
    next.dispatchEvent(new Event('durationchange'));
    expect(useMusicPlayer.getState().duration).toBe(60);
    elements[0].dispatchEvent(new Event('ended'));
    expect(elements[1]).toBe(next);
    expect(useMusicPlayer.getState()).toMatchObject({ track: { id: 2 }, duration: 85 });
    seek(40);
    expect(next.currentTime).toBe(40);
    seek(120);
    expect(next.currentTime).toBe(84.75);
  } finally {
    Reflect.deleteProperty(next, 'duration');
  }
});
