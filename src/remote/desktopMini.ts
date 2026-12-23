import type { SleepTimer } from '../types/media';
import { subtitleAppearance } from '../lib/subtitleAppearance';
import type { RemotePlayable, RemoteStream } from './types';

export type MiniPosition = {
  paused: boolean;
  speed?: number;
  subDelay?: number;
  sleep?: SleepTimer | null;
};

type Choice = Pick<RemoteStream, 'aid' | 'sid' | 'quality' | 'subStyle'>;
type Resume = MiniPosition & Partial<Choice> & { subtitleId?: number };

// The native player and the isolated viewer do not share a DOM. Carry choices
// only for the exact title object being handed off, never in history or a URL.
const pending = new WeakMap<RemotePlayable, Resume>();

export function miniOptions(target: RemotePlayable) {
  return pending.get(target);
}

export function miniTarget(target: RemotePlayable, position: MiniPosition, source?: Partial<Choice> | null, subtitleId?: number) {
  const next = { ...target };
  const { paused, speed, subDelay, sleep } = position;
  const resume: Resume = { paused, speed, subDelay, sleep };
  if (source) {
    const { aid, sid, quality, subStyle } = source;
    resume.aid = aid;
    resume.sid = sid;
    if (sid) resume.subtitleId = subtitleId;
    if (quality) resume.quality = { res: quality.res, level: quality.level };
    resume.subStyle = subtitleAppearance(subStyle);
  }
  pending.set(next, resume);
  return next;
}
