import type { NextInfo, Quality } from '../lib/following';
import type { Suggestion } from '../components/player/UpNext';

export const fields = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

export const sourceQuality = (value: unknown): value is Quality =>
  value === 'Auto' || value === '4K' || value === '1080p';

export function episodeInfo(value: unknown): NextInfo {
  const invalid = () => Error('Could not prepare the next episode.');
  if (!fields(value) ||
    (value.message != null && typeof value.message !== 'string') ||
    (value.alternative != null && !sourceQuality(value.alternative)) ||
    (value.retry != null && typeof value.retry !== 'boolean') ||
    (value.upcoming != null && typeof value.upcoming !== 'boolean')) throw invalid();
  const info: NextInfo = {
    message: value.message?.slice(0, 400), alternative: value.alternative ?? undefined,
    retry: value.retry ?? undefined, upcoming: value.upcoming ?? undefined,
  };
  const ready = value.ready;
  if (ready != null) {
    if (!fields(ready) || typeof ready.id !== 'number' || !Number.isSafeInteger(ready.id) ||
      ready.id <= 0 || typeof ready.label !== 'string' || !ready.label.trim()) throw invalid();
    info.ready = { id: ready.id, label: ready.label.slice(0, 160) };
  }
  return info;
}

/** Only a small JPEG can be embedded by a connected native player. */
export function previewImage(value: unknown) {
  const data = fields(value) ? value.jpeg : null;
  return typeof data === 'string' && data.length < 96 * 1024 &&
    /^data:image\/jpeg;base64,\/9j\/[A-Za-z0-9+/]+=*$/.test(data) ? data : null;
}

export function picks(value: unknown): Suggestion[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 3).flatMap(item => {
    if (!fields(item) || typeof item.index !== 'string' || !/^[0-2]$/.test(item.index) || typeof item.title !== 'string') return [];
    const art = previewImage({ jpeg: item.art });
    return [{ key: item.index, title: item.title.slice(0, 160), art }];
  });
}
