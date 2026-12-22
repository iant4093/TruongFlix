import { currentChoices, editChoices, useProfileChoices } from '../lib/profileStore';
import { isQualityLevel, isQualityRes, type Quality } from '../lib/quality';

const KEYS = { play: 'tf-remote-quality', download: 'tf-remote-download-quality' } as const;
type Use = keyof typeof KEYS;

export function savedQuality(use: Use = 'play'): Quality | undefined {
  const shared = currentChoices()[use === 'play' ? 'playQuality' : 'downloadQuality'];
  if (shared) return shared;
  try {
    const v = JSON.parse(localStorage.getItem(KEYS[use]) ?? 'null') as Record<string, unknown> | null;
    return v && isQualityRes(v.res) && isQualityLevel(v.level) ? { res: v.res, level: v.level } : undefined;
  } catch {
    return undefined;
  }
}

export function saveQuality(q: Quality, use: Use = 'play') {
  if (useProfileChoices.getState().owner != null) {
    editChoices(use === 'play' ? { playQuality: q } : { downloadQuality: q });
    return;
  }
  try {
    localStorage.setItem(KEYS[use], JSON.stringify({ res: q.res, level: q.level }));
  } catch {
    // Private browsing may refuse storage; the choice just isn't remembered.
  }
}
