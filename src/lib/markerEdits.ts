import type { Segment } from '../types/media';

// Playback clocks and FFprobe may round the same boundary to different milliseconds.
const tolerance = 0.001;

export function validateMarkers(value: unknown, duration: number): Segment[] | null {
  if (!Number.isFinite(duration) || duration <= 0 || !Array.isArray(value) || value.length > 3) return null;
  const segments: Segment[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const { kind, start, end } = item as Partial<Segment>;
    if (
      (kind !== 'intro' && kind !== 'recap' && kind !== 'credits') ||
      segments.some((s) => s.kind === kind) ||
      typeof start !== 'number' ||
      typeof end !== 'number' ||
      !Number.isFinite(start) ||
      !Number.isFinite(end) ||
      start < -tolerance ||
      end > duration + tolerance
    )
      return null;
    segments.push({ kind, start: Math.max(0, start), end: Math.min(duration, end), source: 'manual' });
  }
  segments.sort((a, b) => a.start - b.start);
  let previous = 0;
  for (const segment of segments) {
    if (segment.start < previous - tolerance) return null;
    segment.start = Math.max(previous, segment.start);
    if (segment.start >= segment.end) return null;
    previous = segment.end;
  }
  return segments;
}
