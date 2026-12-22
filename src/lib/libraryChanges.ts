import { checkRule } from './profileSync.ts';
import type { Art, Edits, List, ShelfSettings } from './library';

export const validImage = (s: unknown): s is string =>
  typeof s === 'string' && /^https:\/\/image\.tmdb\.org\/t\/p\/(?:w\d+|original)\/[\w.-]+\.(jpg|png|webp)$/i.test(s);
export const check = (ok: unknown) => {
  if (!ok) throw new Error('Invalid library selection');
};
export const strings = (v: unknown, n: number): v is string[] =>
  Array.isArray(v) && v.length <= n && v.every((x) => typeof x === 'string' && x.length <= 200);
export const positive = (v: number) => Number.isSafeInteger(v) && v > 0;

export function shelfSettings(s: ShelfSettings): ShelfSettings {
  check(
    strings(s.order, 300) &&
      strings(s.hidden, 300) &&
      Array.isArray(s.pins) &&
      s.pins.length <= 100 &&
      s.pins.every(positive)
  );
  const clean: ShelfSettings = {
    order: [...new Set(s.order)],
    hidden: [...new Set(s.hidden)],
    pins: [...new Set(s.pins)],
    hideWatched: !!s.hideWatched,
    noHero: !!s.noHero,
    portrait: !!s.portrait,
    resumeDays: [7, 14, 30, 60, 90, 180, 365].includes(s.resumeDays ?? 0) ? s.resumeDays : undefined,
    dismissed: strings(s.dismissed, 10000) ? s.dismissed : [],
  };
  return clean;
}

export function applyEdits(current: Edits, patch: Edits, appendTags?: boolean): Edits {
  const updated = { ...current };
  for (const [field, value] of Object.entries(patch)) {
    const many = ['tags', 'genres'].includes(field);
    check(many || ['title', 'sortTitle', 'overview', 'edition', 'year'].includes(field));
    if (value == null || value === '' || (many && Array.isArray(value) && !value.length)) {
      delete updated[field as keyof typeof updated];
      continue;
    }
    if (many) {
      check(strings(value, 100));
      if (field === 'tags' && appendTags) {
        updated.tags = [...new Set([...(updated.tags ?? []), ...(value as string[])])];
        continue;
      }
    } else if (field === 'year')
      check(typeof value === 'number' && Number.isInteger(value) && value >= 1800 && value < 3000);
    else check(typeof value === 'string' && value.length <= (field === 'overview' ? 12000 : 300));
    Object.assign(updated, { [field]: value });
  }
  return updated;
}

export function cleanArt(input: Art): Art {
  const art: Art = {};
  for (const field of ['poster', 'backdrop', 'logo'] as const) {
    const value = input[field];
    if (value) {
      check(validImage(value));
      art[field] = value;
    }
  }
  return art;
}

export function validateList(l: List, unrestricted: boolean, canEdit: boolean) {
  check(
    typeof l.name === 'string' &&
      l.name.trim() &&
      l.name.length <= 80 &&
      typeof l.description === 'string' &&
      l.description.length <= 600
  );
  check(strings(l.members, 3000) && (!l.shared || unrestricted));
  if (l.rule) checkRule(l.rule, canEdit && !l.shared);
}
