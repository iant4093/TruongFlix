import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { movie } from './fixtures';
import { desktopHost, type TestDesktop } from './desktopHost';
import { videoPlan, type StreamChoice } from '../src/services/streaming';
import { BITRATES, estimateBytes, isQualityLevel, isQualityRes, qualityLabel } from '../src/lib/quality';
import type { MovieRow } from '../src/types/media';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
let desktop: TestDesktop;
beforeAll(async () => {
  desktop = await desktopHost();
  vi.mocked(invoke).mockImplementation(desktop.invoke as never);
});
afterAll(async () => {
  await desktop?.close();
});

const browser = (row: MovieRow, choice?: StreamChoice) => videoPlan(row, 'browser', choice);
const options = async (row: MovieRow, choice?: StreamChoice) => (await browser(row, choice)).options;
const download = (row: MovieRow, quality?: StreamChoice['quality']) => videoPlan(row, 'download', { quality });

function file(path: string, width: number, height: number, patch: Record<string, unknown> = {}): MovieRow {
  const info = {
    duration: 6000,
    width,
    height,
    video_codec: 'h264',
    video_profile: null,
    gamma: null,
    primaries: null,
    dv_profile: null,
    audio: [{ lang: 'eng', title: null, codec: 'aac', profile: null, channels: 2, default: true }],
    subs: [],
    chapters: [],
    ...patch,
  };
  return { ...movie, file_path: path, media_info: JSON.stringify(info) } as MovieRow;
}

const hdr4k = file('/Movies/Big.mkv', 3840, 2160, { video_codec: 'hevc', gamma: 'pq' });
const web1080 = file('/Movies/Web.mp4', 1920, 1080);
const scope4k = file('/Movies/Scope.mkv', 3840, 1600, { video_codec: 'hevc' });
const tiny = file('/Movies/Old.avi', 640, 360, { video_codec: 'mpeg4' });
const unknown = { ...movie, file_path: '/Movies/Mystery.mkv', media_info: null } as MovieRow;

describe('copying compatible video', () => {
  it('preserves stereo AAC, converts alternate surround audio, and prefers direct play', async () => {
    const formats = ['mp4:h264:aac'];
    const mkv = file('/video.mkv', 1920, 1080);
    expect(await options(mkv, { formats })).toMatchObject({ format: 'hls', remux: 'copy' });
    expect(await options(web1080, { formats })).toMatchObject({ format: 'direct' });
    expect(await options(mkv, { formats: [...formats, 'mkv:h264:aac'] })).toMatchObject({ format: 'direct' });
    const multi = file('/video.mp4', 1920, 1080, {
      audio: [
        { codec: 'aac', channels: 2, default: true },
        { codec: 'dts', channels: 6 },
      ],
    });
    expect(await options(multi, { formats, aid: 2 })).toMatchObject({ format: 'hls', remux: 'audio', aid: 2 });
    await expect(options(multi, { formats, aid: 3 })).rejects.toMatchObject({ status: 404 });
  });

  it('keeps HDR, 10-bit and incomplete files on the compatibility path', async () => {
    for (const patch of [{ gamma: 'pq' }, { video_profile: 'High 10' }, { dv_profile: 5 }, { tail_ok: false }]) {
      const plan = await options(file('/test.mkv', 1920, 1080, patch), { formats: ['mp4:h264:aac'] });
      expect(plan.remux).toBeUndefined();
      expect(plan.format).toBe('hls');
    }
    expect((await options(file('/test.mkv', 1280, 720), { formats: [] })).remux).toBeUndefined();
    expect((await options(unknown, { formats: ['mp4:h264:aac'] })).remux).toBeUndefined();
  });
});

describe('quality choices', () => {
  it('offers only resolutions at or below the source', async () => {
    const steps = async (row: MovieRow) => (await browser(row)).choices.slice(1).map((q) => q.res);
    expect(await steps(hdr4k)).toEqual(['2160', '1080', '720', '480']);
    expect(await steps(web1080)).toEqual(['1080', '720', '480']);
    expect(await steps(scope4k)).toEqual(['2160', '1080', '720', '480']);
    expect(await steps(file('/scope.mp4', 1920, 800))).toEqual(['1080', '720', '480']);
    expect(await steps(tiny)).toEqual([]);
    expect(await steps(unknown)).toEqual(['1080', '720', '480']);
  });

  it('defaults to Original when the browser plays the file, otherwise 1080p High or below', async () => {
    const choices = async (row: MovieRow, choice?: StreamChoice) => {
      const { choices, default: quality } = await browser(row, choice);
      return { asIs: choices[0].asIs, default: quality };
    };
    expect(await choices(web1080)).toMatchObject({ asIs: true, default: { res: 'original' } });
    expect(await choices(hdr4k)).toMatchObject({ asIs: false, default: { res: '1080', level: 'high' } });
    expect(await choices(tiny)).toMatchObject({ asIs: false, default: { res: 'original' } });
    expect(await choices(web1080, { forceConversion: true })).toMatchObject({ asIs: false });
  });

  it('steps a remembered quality down to what the source has', async () => {
    const pick = async (quality?: StreamChoice['quality'], row = web1080) => (await browser(row, { quality })).quality;
    expect(await pick({ res: '2160', level: 'low' })).toEqual({ res: '1080', level: 'low' });
    expect(await pick({ res: '720', level: 'medium' })).toEqual({ res: '720', level: 'medium' });
    expect(await pick({ res: '720' })).toEqual({ res: '720', level: 'high' });
    expect(await pick({ res: '480', level: 'low' }, tiny)).toEqual({ res: 'original', level: 'high' });
    const fallback = (await browser(web1080)).default;
    expect(await pick()).toEqual(fallback);
    expect(await pick({ res: '8k' as never })).toEqual(fallback);
    expect(await pick({ res: '1080', level: 'ultra' as never })).toEqual({ res: '1080', level: 'high' });
  });
});

describe('video delivery to browsers', () => {
  it('never converts above the source', async () => {
    const plan = await options(web1080, { quality: { res: '2160', level: 'high' } });
    expect(plan).toMatchObject({ format: 'hls', width: 1920, height: 1080, bitrate: BITRATES['1080'].high });
    const wide = await options(scope4k, { quality: { res: '720', level: 'high' } });
    expect(wide).toMatchObject({ width: 1280, height: 534 });
  });

  it('sends Original as it is only when the browser can play it', async () => {
    const quality = { res: 'original' } as const;
    expect((await options(web1080, { quality })).format).toBe('direct');
    expect(await options(hdr4k, { quality })).toMatchObject({
      format: 'hls',
      width: 3840,
      height: 2160,
      tone_map: true,
      bitrate: 35000,
      maxrate: 52500,
    });
    const subs = file('/film.mp4', 1920, 1080, { subs: [{}, {}, { lang: 'eng' }] });
    expect(await options(subs, { quality, sid: 3 })).toMatchObject({
      format: 'hls',
      width: 1920,
      height: 1080,
      sid: 3,
    });
    expect(await options(unknown, { quality })).toMatchObject({ format: 'hls', width: 0, height: 0 });
  });

  it('uses each bitrate level', async () => {
    for (const level of ['low', 'medium', 'high'] as const) {
      const plan = await options(hdr4k, { quality: { res: '1080', level } });
      expect(plan.bitrate).toBe(BITRATES['1080'][level]);
      expect(plan.maxrate).toBe(Math.round(BITRATES['1080'][level] * 1.5));
    }
    expect(BITRATES['2160']).toEqual({ low: 12000, medium: 20000, high: 35000 });
    expect(BITRATES['480']).toEqual({ low: 800, medium: 1200, high: 2000 });
    expect(await options(hdr4k, { quality: { res: '2160', level: 'medium' } })).toMatchObject({
      width: 3840,
      height: 2160,
      bitrate: 20000,
    });
  });

  it('keeps cast targets at their original transport and encoder defaults', async () => {
    const plan = { format: 'hls', width: 1920, height: 1080, tone_map: true, aid: null, sid: null, sub_style: [] };
    expect((await videoPlan(hdr4k, 'chromecast')).options).toEqual(plan);
    expect((await videoPlan(hdr4k, 'dlna')).options.format).toBe('direct');
    expect((await videoPlan(hdr4k, 'dlna-compat')).options).toEqual({ ...plan, format: 'ts' });
    expect((await options(web1080)).format).toBe('direct');
    expect((await options(hdr4k)).bitrate).toBe(BITRATES['1080'].high);
  });
});

it('downloads the file itself when possible, otherwise one MP4', async () => {
  expect(await download(web1080)).toMatchObject({ options: { format: 'direct' }, quality: { res: 'original' } });
  expect(await download(web1080, { res: '720', level: 'medium' })).toMatchObject({
    options: { format: 'mp4', width: 1280, height: 720, bitrate: 3000 },
  });
  expect(await download(hdr4k)).toMatchObject({
    options: { format: 'mp4', width: 1920, height: 1080, tone_map: true, aid: null, sid: null },
    quality: { res: '1080', level: 'high' },
  });
  expect(await download(hdr4k, { res: 'original' })).toMatchObject({
    options: { format: 'mp4', width: 3840, height: 2160, bitrate: 35000 },
  });
});

it('forces a compatible HLS rendition after the browser rejects direct playback', async () => {
  expect(await options(web1080, { forceConversion: true, quality: { res: 'original' } })).toMatchObject({
    format: 'hls',
    width: 1920,
    height: 1080,
  });
});

it('handles Dolby Vision profiles and transfer names even without a PQ tag', async () => {
  const dv = file('/Movies/DV.mp4', 3840, 2160, { dv_profile: 5 });
  expect((await browser(dv)).choices[0].asIs).toBe(false);
  expect(await options(dv)).toMatchObject({ format: 'hls', tone_map: true, reshape_dv: true });
  expect((await download(dv)).options).toMatchObject({ format: 'mp4', tone_map: true, reshape_dv: true });
  for (const patch of [{ dv_profile: 8 }, { gamma: 'smpte2084' }, { gamma: 'arib-std-b67' }]) {
    expect((await options(file('/hdr.mp4', 1920, 1080, patch))).tone_map).toBe(true);
  }
  expect((await download({ ...unknown, hdr_format: 'HDR10+' })).options.tone_map).toBe(true);
});

describe('quality labels and checks', () => {
  it('names qualities without numbers and only accepts known values', () => {
    expect(qualityLabel({ res: '2160', level: 'low' })).toBe('4K · Low');
    expect(qualityLabel({ res: 'original', level: 'high' })).toBe('Original');
    expect(['original', '2160', '1080', '720', '480'].every(isQualityRes)).toBe(true);
    expect([1080, '1440', 'toString', '', null].some(isQualityRes)).toBe(false);
    expect(isQualityLevel('medium') && !isQualityLevel('max') && !isQualityLevel('constructor')).toBe(true);
    // 2 h at 6 Mbit/s video + 192 kbit/s audio.
    expect(estimateBytes(6000, 7200)).toBe(5_572_800_000);
  });
});

it('checks an exact device format before direct playback of HEVC, Matroska or surround audio', async () => {
  const { parseFormats } = await import('../src/lib/clientVideo');
  const track = file('/Movies/movie.mkv', 1920, 1080, {
    video_codec: 'hevc',
    audio: [{ codec: 'eac3' }],
    subs: [{}, {}],
  });
  const formats = parseFormats('mp4:h264:aac,mkv:hevc:eac3,foo:hevc:aac,mkv:hevc:eac3');
  expect(formats).toEqual(['mp4:h264:aac', 'mkv:hevc:eac3']);
  expect((await browser(track, { formats })).choices[0].asIs).toBe(true);
  expect((await browser(track, { formats: ['mkv:hevc:aac'] })).choices[0].asIs).toBe(false);
  expect((await browser(track)).choices[0].asIs).toBe(false);
  expect((await options(track, { formats })).format).toBe('direct');
  expect((await options(track, { formats, forceConversion: true })).format).toBe('hls');
  expect((await options(track, { formats, sid: 2 })).format).toBe('hls');
  expect((await options(hdr4k, { formats: ['mkv:hevc:aac'] })).format).toBe('hls');
});
