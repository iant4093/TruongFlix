import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { api } from '../src/remote/api';
import { desktopTools, nativePlan, nextPlaybackMode, rememberTrack, supportedStream } from '../src/remote/desktopPlayback';
import type { RemoteStream } from '../src/remote/types';
import { deviceQuality, savedQuality } from '../src/remote/qualityPref';
import { useProfileChoices } from '../src/lib/profileStore';

vi.mock('../src/remote/api', () => ({ api: vi.fn() }));
vi.mock('../src/remote/videoFormats', () => ({ browserVideoFormats: () => [] }));

const profile = { profile: 12, key: 'profile-secret' };
const movie = { type: 'movie', id: 107, label: 'A', resume: 25 } as const;
const original = '1'.repeat(40);
const token = '2'.repeat(40);
const quality = { res: '720', level: 'medium' } as const;
const release = vi.fn(async (_token: string) => {});
const replace = vi.fn();

function setup(initialSubtitleId?: number) {
  const stream = {
    token: original, mediaVersion: 'file1', native: true, offset: 0, mode: 'direct', duration: 3600,
    subTracks: [{id: 3, label: 'English', lang: 'en', url: '/stream/'+original+'/sub-3.srt'}],
    audioTracks: [], chapters: [], aid: 1, sid: 3, title: movie.label, subStyle: { size: 'large', background: 'shadow' },
    quality: { res: 'original', level: 'high' }, qualities: [{res: 'original', label: 'Original'}],
    trackScope: 'movies',
  } as RemoteStream;
  const next = { ...stream, token, mode: 'hls', native: undefined, url: '/stream/'+token+'/index.m3u8', quality } as RemoteStream;
  const commit = vi.fn(async (apply: () => void) => { apply(); });
  const controller = new AbortController();
  const tools = desktopTools(profile, movie, stream, controller.signal, () => 46, release, replace, commit,
    { allowed: true, queued: () => false, updateNext: vi.fn(), open: vi.fn() }, initialSubtitleId);
  return { ...tools, stream, next, commit };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api).mockReset().mockResolvedValue({});
  localStorage.clear();
});
afterEach(() => {
  useProfileChoices.setState({ owner: undefined, choices: {}, edit: undefined });
});

it('binds playback requests to the current media and releases the old grant only after confirmation', async () => {
  const { run, stream, next, commit } = setup();
  const result = await run('1', 'details', {});
  expect(JSON.stringify(result)).not.toContain('profile-secret');
  expect(JSON.stringify(result)).not.toContain(original);
  expect(result.result).toMatchObject({ subTracks: [{ id:3, label:'English' }] });
  vi.mocked(api).mockResolvedValueOnce(next);
  const response = await run('2', 'stream', { quality, id: 3, type: 'episode', token: 'bad', profile: 5, key: 'bad' });
  expect(api).toHaveBeenCalledWith('/play', expect.objectContaining({ body: expect.objectContaining({
    ...profile, pairedToken: original, type:'movie', id:107, start:46, native:false, desktopVod:true, quality,
    forceConversion:true, formats:['mp4:h264:aac'], sid:3, aid:1,
  }) }));
  expect(response.source).toEqual({ token, hls: true, sidecars: [] });
  expect(stream.token).toBe(original);
  expect(savedQuality()).toBeUndefined();
  await expect(run('3', 'commit', { id: 'unrelated' })).rejects.toThrow();
  expect(release).not.toHaveBeenCalled();
  await run('4', 'commit', { id: '2' });
  expect(commit).toHaveBeenCalledOnce();
  expect(release).toHaveBeenCalledWith(original);
  expect(stream.token).toBe(token);
  expect(savedQuality()).toEqual(quality);
});

it('keeps a failed switch from changing quality, active stream, or remembered settings', async () => {
  const { run, stream, next, commit } = setup();
  vi.mocked(api).mockResolvedValueOnce(next);
  await run('a', 'stream', { quality });
  await run('b', 'discard', { id: 'a' });
  expect(release).toHaveBeenCalledWith(token);
  expect(commit).not.toHaveBeenCalled();
  expect(stream.token).toBe(original);
  expect(savedQuality()).toBeUndefined();
  vi.mocked(api).mockResolvedValueOnce({...next, growing:true, token:'growing'});
  await expect(run('c', 'stream', { quality })).rejects.toThrow();
  expect(release).toHaveBeenCalledWith('growing');
});

it.each(['discard', 'close'])('does not commit a replacement after %s while progress is saving', async action => {
  const { run, stream, next, commit, close } = setup();
  let saved!: () => void;
  const writing = new Promise<void>(resolve => { saved = resolve; });
  commit.mockImplementationOnce(async apply => { await writing; apply(); });
  vi.mocked(api).mockResolvedValueOnce(next);
  await run('prepare', 'stream', { quality });
  const pending = run('use', 'commit', { id: 'prepare' });
  await expect(run('again', 'commit', { id: 'prepare' })).rejects.toThrow('in progress');
  await expect(run('other', 'stream', { quality })).rejects.toThrow('in progress');
  if (action === 'discard') await run('cancel', 'discard', { id: 'prepare' });
  else close();
  saved();
  await expect(pending).rejects.toThrow('Playback changed');
  expect(release.mock.calls).toEqual([[token]]);
  expect(stream.token).toBe(original);
  expect(savedQuality()).toBeUndefined();
});

it('keeps quality for just this device and remembers skip, track and subtitle choices for the connected profile', async () => {
  const { run, next } = setup();
  const edit = vi.fn();
  useProfileChoices.setState({ owner: profile.profile, choices: {}, edit });
  await run('a', 'device', {});
  vi.mocked(api).mockResolvedValueOnce(next);
  await run('b', 'stream', { quality, sid: 3 });
  await run('c', 'commit', { id: 'b' });
  await run('d', 'skip', { on: true });
  await expect(run('correction', 'speed', { speed: 1.035 })).rejects.toThrow(/playback speed/);
  expect(edit).not.toHaveBeenCalledWith({ speed: expect.anything() });
  await run('e', 'speed', { speed: 1.25 });
  expect(edit).toHaveBeenCalledWith({ speed: 1.25 });
  expect(deviceQuality(profile.profile)).toEqual(quality);
  expect(deviceQuality(5)).toBeUndefined();
  expect(edit).toHaveBeenCalledWith({ skipIntro: true });
  expect(edit).toHaveBeenCalledWith(expect.objectContaining({ languages: expect.any(Object) }));
  expect(savedQuality()).toBeUndefined();
});

it('searches and attaches downloaded subtitles only using the scoped server stream', async () => {
  const { run, next } = setup();
  vi.mocked(api).mockResolvedValueOnce({ results: [] }).mockResolvedValueOnce({ subtitleId: 72 })
    .mockResolvedValueOnce({...next, mode:'direct', native:true, sid:3});
  await run('a','subtitles',{ language:'en', profile: 456, token:'guest' });
  await run('b','subtitleSelect',{ language:'en', fileId:37 });
  const answer = await run('c','stream',{ subtitleId:72, language:'en' });
  expect(api).toHaveBeenNthCalledWith(1,'/play/subtitles',expect.objectContaining({
    body:expect.objectContaining({ ...profile, token:original, language:'en' }),
  }));
  expect(api).toHaveBeenNthCalledWith(2,'/play/subtitles/select',expect.objectContaining({
    body:expect.objectContaining({ ...profile, token:original, fileId:37 }),
  }));
  expect(api).toHaveBeenNthCalledWith(3,'/play',expect.objectContaining({
    body:expect.objectContaining({ ...profile, native:true, subtitleId:72, sid:undefined }),
  }));
  expect(answer.source?.sidecars).toEqual(['sub-3.srt']);
});

it('keeps a mini player subtitle by download ID unless another track was selected', async () => {
  const { run, next, subtitleId, stream } = setup(72);
  expect(subtitleId()).toBe(72);
  vi.mocked(api).mockResolvedValueOnce({ ...next, sid: 7 });
  await run('quality', 'stream', { quality });
  expect(api).toHaveBeenLastCalledWith('/play', expect.objectContaining({
    body: expect.objectContaining({ subtitleId: 72, sid: undefined }),
  }));
  await run('ok', 'commit', { id: 'quality' });
  expect(subtitleId()).toBe(72);
  rememberTrack(stream, 'sid', 0);
  expect(subtitleId()).toBeUndefined();
});

it('follows the selected download across a new probe, cast and discarded switch until another selection', async () => {
  const { run, next, stream } = setup();
  const direct = { ...stream, token: '3'.repeat(40) };
  vi.mocked(api).mockResolvedValueOnce(direct);
  await run('select', 'stream', { subtitleId: 72, language: 'en' });
  await run('ok', 'commit', { id: 'select' });
  vi.mocked(api).mockResolvedValueOnce({ ...next, sid: 4 });
  await run('quality', 'stream', { quality });
  expect(api).toHaveBeenLastCalledWith('/play', expect.objectContaining({
    body: expect.objectContaining({ subtitleId: 72, sid: undefined }),
  }));
  await run('ok', 'commit', { id: 'quality' });
  vi.mocked(api).mockResolvedValueOnce({ ...direct, sid: 5 });
  await run('other', 'stream', { subtitleId: 74 });
  await run('undo', 'discard', { id: 'other' });
  vi.mocked(api).mockResolvedValueOnce({ ...next, token: 'cast', url: '/stream/cast/index.m3u8' });
  await run('tv', 'cast', {});
  expect(api).toHaveBeenLastCalledWith('/play', expect.objectContaining({
    body: expect.objectContaining({ casting: true, subtitleId: 72, sid: undefined }),
  }));
  await run('end', 'castStop', {});
  vi.mocked(api).mockResolvedValueOnce(direct);
  await run('original', 'stream', { quality: direct.quality });
  await run('ok', 'commit', { id: 'original' });
  for (const sid of [0, 2]) {
    rememberTrack(stream, 'sid', sid);
    vi.mocked(api).mockResolvedValueOnce({ ...next, sid });
    await run('quality', 'stream', { quality });
    expect(api).toHaveBeenLastCalledWith('/play', expect.objectContaining({
      body: expect.objectContaining({ subtitleId: undefined, sid }),
    }));
    await run('undo', 'discard', { id: 'quality' });
  }
});

it('renders the chosen first audio track for a TV even when the file has another default', async () => {
  const { run, stream, next } = setup();
  stream.sid = 0;
  stream.audioTracks = [
    { id: 1, label: 'Spanish', detail: null, selected: true },
    { id: 2, label: 'English', detail: null, selected: false },
  ];
  vi.mocked(api).mockResolvedValueOnce({ ...next, sid: 0 });
  await run('tv', 'cast', {});
  expect(api).toHaveBeenCalledWith('/play', expect.objectContaining({
    body: expect.objectContaining({ aid: 1, sid: 0, native: false, forceConversion: true, desktopVod: true }),
  }));
});

it.each(['stream', 'cast'])('stops an in-flight %s request and releases a late reply', async operation => {
  const { run, stream, next } = setup();
  let resolve!: (s:RemoteStream) => void;
  vi.mocked(api).mockReturnValueOnce(new Promise<RemoteStream>(r => { resolve = r; }));
  const pending = run('a', operation, { quality });
  await run('b', operation === 'stream' ? 'discard' : 'castStop', { id: 'a' });
  expect(api).toHaveBeenLastCalledWith('/play/cancel', expect.objectContaining({
    body: { operation: expect.stringMatching(/^[a-f0-9]{32}$/) },
  }));
  resolve(next);
  await expect(pending).rejects.toThrow();
  expect(release).toHaveBeenCalledWith(token);
  expect(stream.token).toBe(original);
});

it('keeps cast grants distinct and stops a paused renderer when the viewer closes', async () => {
  const { run, close, next } = setup();
  vi.mocked(api).mockResolvedValueOnce(next);
  const response = await run('a', 'cast', { compatible:true });
  expect(response.source).toMatchObject({ token, hls:true, sidecars:[] });
  expect(JSON.stringify(response.result)).not.toContain(token);
  close();
  expect(release).toHaveBeenCalledExactlyOnceWith(token);
  await expect(run('b', 'details', {})).rejects.toThrow();
});

it('never treats a growing manifest, remux window, foreign URL or older shell as a seekable VOD grant', () => {
  const { next } = setup();
  expect(supportedStream(next, true)).toBe(true);
  expect(supportedStream(next, false)).toBeFalsy();
  for (const changed of [{ offset:50 },{ growing:true },{ remux:'copy' as const },{ url:'http://example.test/video' }]) {
    expect(supportedStream({...next, ...changed}, true)).toBeFalsy();
  }
  expect(nativePlan()).toMatchObject({ native:true });
});

it('retries native playback on another title after automatic fallback unless a room or an explicit web choice needs continuity', () => {
  const next = { ...movie, id: 108 };
  for (const reason of ['failed', 'fallback'] as const) {
    expect(nextPlaybackMode(reason, movie, next)).toBeUndefined();
    expect(nextPlaybackMode(reason, movie, movie)).toBe('fallback');
    expect(nextPlaybackMode(reason, movie, next, true)).toBe('fallback');
    expect(nextPlaybackMode(reason, movie, { ...movie, type: 'episode' })).toBeUndefined();
  }
  expect(nextPlaybackMode('web', movie, next)).toBe('web');
  expect(nextPlaybackMode('party', movie, next, true)).toBe('fallback');
});

it('persists just size and window for direct subtitles and validates changes before writing', async () => {
  const { run, stream } = setup();
  const edit = vi.fn();
  useProfileChoices.setState({ owner: profile.profile, choices: {}, edit });
  const subStyle = { size: 'small', background: 'solid' };
  await expect(run('bad', 'subStyle', { ...subStyle, size: 'invalid' })).rejects.toThrow();
  expect(edit).not.toHaveBeenCalled();
  expect(await run('save', 'subStyle', { ...subStyle, font: 'Private font', path: '/private' })).toEqual({ result: subStyle });
  expect(edit).toHaveBeenCalledExactlyOnceWith({ subStyle });
  expect(stream.subStyle).toEqual(subStyle);
  expect(api).not.toHaveBeenCalled();
});

it('only commits a converted subtitle appearance after confirmation and rejects an invalid replacement', async () => {
  const { run, stream, next } = setup(86);
  const edit = vi.fn();
  useProfileChoices.setState({ owner: profile.profile, choices: {}, edit });
  const original = stream.subStyle;
  const subStyle = { size: 'xlarge', background: 'translucent' };
  Object.assign(stream, { quality, mode: 'hls', native: false });
  await expect(run('direct', 'subStyle', subStyle)).rejects.toThrow();
  await expect(run('invalid', 'stream', { subStyle: { ...subStyle, background: 'wrong' } })).rejects.toThrow();
  expect(api).not.toHaveBeenCalled();
  vi.mocked(api).mockResolvedValueOnce({ ...next, subStyle: { size: 'bad' } });
  await expect(run('bad', 'stream', { subStyle })).rejects.toThrow(/subtitle/);
  expect(release).toHaveBeenCalledWith(next.token);
  expect(edit).not.toHaveBeenCalled();
  vi.mocked(api).mockResolvedValue({ ...next, subStyle });
  await run('try', 'stream', { subStyle });
  expect(api).toHaveBeenLastCalledWith('/play', expect.objectContaining({
    body: expect.objectContaining({ subStyle, subtitleId: 86, sid: undefined }),
  }));
  await run('cancel', 'discard', { id: 'try' });
  expect(stream.subStyle).toEqual(original);
  expect(edit).not.toHaveBeenCalled();
  await run('again', 'stream', { subStyle });
  expect(edit).not.toHaveBeenCalled();
  await run('accept', 'commit', { id: 'again' });
  expect(edit).toHaveBeenCalledExactlyOnceWith({ subStyle });
  expect(stream.subStyle).toEqual(subStyle);
});
