import { describe, expect, it } from 'vitest';
import { MIN_THUMB, pageDirection, pageStep, pagedScrollTop, scrollRange, scrollTopForDrag, thumbFor } from '../src/lib/scrollbarMath';

const page = { viewport: 800, content: 3200, track: 792 };

describe('thumbFor', () => {
  it('is null when nothing scrolls', () => {
    expect(thumbFor({ viewport: 800, content: 800, scrollTop: 0, track: 792 })).toBeNull();
    expect(thumbFor({ viewport: 800, content: 800.5, scrollTop: 0, track: 792 })).toBeNull();
    expect(thumbFor({ viewport: 800, content: 3200, scrollTop: 0, track: 0 })).toBeNull();
  });

  it('sizes the thumb by the share of the content in view', () => {
    expect(thumbFor({ ...page, scrollTop: 0 })).toEqual({ size: 198, offset: 0 });
  });

  it('places the thumb along the track as the page scrolls', () => {
    const range = scrollRange(page); // 2400
    expect(thumbFor({ ...page, scrollTop: range })).toEqual({ size: 198, offset: 594 });
    expect(thumbFor({ ...page, scrollTop: range / 2 })!.offset).toBeCloseTo(297);
  });

  it('keeps the thumb inside the track when scrolled past the ends', () => {
    expect(thumbFor({ ...page, scrollTop: -50 })!.offset).toBe(0);
    expect(thumbFor({ ...page, scrollTop: 99999 })!.offset).toBe(594);
  });

  it('never makes the thumb shorter than the minimum on long pages', () => {
    const long = { viewport: 800, content: 400_000, track: 792 };
    expect(thumbFor({ ...long, scrollTop: 0 })!.size).toBe(MIN_THUMB);
    // The bottom of the page puts the thumb's end at the end of the track.
    const end = thumbFor({ ...long, scrollTop: scrollRange(long) })!;
    expect(end.offset + end.size).toBeCloseTo(792);
  });

  it('fits the thumb to tracks shorter than the minimum', () => {
    expect(thumbFor({ viewport: 30, content: 3000, scrollTop: 0, track: 24 })).toEqual({ size: 24, offset: 0 });
  });
});

describe('scrollTopForDrag', () => {
  it('moves the content by the thumb travel ratio', () => {
    // Travel 594 px of track covers 2400 px of scrolling.
    expect(scrollTopForDrag(0, 297, page)).toBeCloseTo(1200);
    expect(scrollTopForDrag(1200, -99, page)).toBeCloseTo(800);
  });

  it('stays inside the scroll range', () => {
    expect(scrollTopForDrag(100, -500, page)).toBe(0);
    expect(scrollTopForDrag(2000, 5000, page)).toBe(2400);
  });

  it('uses the minimum thumb length for the ratio', () => {
    const long = { viewport: 800, content: 400_000, track: 792 };
    expect(scrollTopForDrag(0, 792 - MIN_THUMB, long)).toBeCloseTo(scrollRange(long));
  });

  it('does nothing when the thumb fills the track', () => {
    const tiny = { viewport: 30, content: 3000, track: 24 };
    expect(scrollTopForDrag(500, 10, tiny)).toBe(500);
  });
});

describe('track paging', () => {
  it('pages most of a screen', () => {
    expect(pageStep(800)).toBe(720);
    expect(pageStep(200)).toBe(175);
  });

  it('pages toward the press and not when the press is on the thumb', () => {
    const thumb = { size: 100, offset: 200 };
    expect(pageDirection(50, thumb)).toBe(-1);
    expect(pageDirection(250, thumb)).toBe(0);
    expect(pageDirection(400, thumb)).toBe(1);
  });

  it('stops paging at the ends', () => {
    expect(pagedScrollTop(100, -1, page)).toBe(0);
    expect(pagedScrollTop(100, 1, page)).toBe(820);
    expect(pagedScrollTop(2300, 1, page)).toBe(2400);
  });
});
