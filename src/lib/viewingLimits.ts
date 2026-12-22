import type { Profile } from '../types/media';

const minutesOf = (hhmm: string) => {
  const [h, m] = hhmm.split(':').map(Number);
  return Number.isFinite(h) ? h * 60 + (m || 0) : null;
};

/** Inside the profile's bedtime window (which may run past midnight). */
export function inBedtime(profile: Pick<Profile, 'bedtime' | 'wake_time'>, now = new Date()): boolean {
  const start = profile.bedtime ? minutesOf(profile.bedtime) : null;
  const end = minutesOf(profile.wake_time || '07:00');
  if (start == null || end == null || start === end) return false;
  const t = now.getHours() * 60 + now.getMinutes();
  return start < end ? t >= start && t < end : t >= start || t < end;
}

export const blockedMessage = (profile: Profile, why: 'bedtime' | 'limit') =>
  why === 'bedtime'
    ? `It’s past bedtime for ${profile.name}. TruongFlix will be ready again at ${profile.wake_time || '07:00'}.`
    : `That’s all the TV for ${profile.name} today. See you tomorrow!`;
