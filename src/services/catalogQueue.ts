import { invoke } from '@tauri-apps/api/core';
import { ApiError, rateLimit, type Caller } from './remotecontrol';
import type { Profile } from '../types/media';

export type RequestState = QueueJob & {
  selection: { kind: 'movie' | 'tv'; tmdbId: number; title: string; season: number; episode: number; quality: string };
  copy?: { resolution: string; bytes: number; episodes?: number; skipped?: number };
  started?: boolean;
};
export type QueueJob = {
  lastSeen: number;
  checkOnly?: boolean;
  allowPhone?: () => boolean;
  profile: number; session: string; id: string; abort: AbortController;
  message: string; done: boolean; confirm?: (accept: boolean) => void;
  authorize: () => number;
  challenge?: {
    source: string; token: string; expires: number;
    retry: () => void; busy: boolean; companion?: string;
  };
};

export const downloads = new Map<string, RequestState>();
const queued = new Set<QueueJob>();
let tail = Promise.resolve();

export function revokeQueued(filter: { session?: string; profile?: number }) {
  for (const job of new Set([...queued, ...downloads.values()])) {
    if (filter.session != null && job.session !== filter.session) {
      if (job.challenge?.companion === filter.session) job.challenge.companion = undefined;
      continue;
    }
    if (filter.profile != null && job.profile !== filter.profile) continue;
    job.abort.abort();
    job.challenge = undefined;
    if (downloads.get(job.session) === job) downloads.delete(job.session);
  }
}

// The browser is shared. Only one request can own it, including during a
// challenge. Revalidate after waiting and on every handoff, even for retries.
export async function runQueued<T>(job: QueueJob, run: (signal: AbortSignal, verification: (id: string | null) => void) => Promise<T>) {
  if (queued.size >= 8 || [...queued].some(other => other.session === job.session && !other.abort.signal.aborted))
    throw new ApiError(409, 'Finish the current search before starting another.');
  if (queued.size) job.message = 'Waiting for the previous search…';
  queued.add(job);
  const before = tail;
  let release!: () => void;
  const finished = new Promise<void>(resolve => { release = resolve; });
  tail = before.then(() => finished);
  // Allow brief disconnects, but don't let an abandoned prompt block everyone else.
  const deadline = Date.now() + 300_000;
  let waiting = true;
  const timer = setInterval(() => {
    const idle = Date.now() - job.lastSeen;
    if (Date.now() >= deadline || (idle > 45_000 && (waiting || job.challenge || job.confirm))) job.abort.abort();
  }, 5000);
  const cancelled = new Promise<void>(resolve => job.abort.signal.addEventListener('abort', () => resolve(), { once: true }));
  try {
    await Promise.race([before, cancelled]);
    waiting = false;
    for (;;) {
      job.authorize();
      if (job.abort.signal.aborted) throw new DOMException('Cancelled', 'AbortError');
      job.message = 'Finding a copy…';
      const attempt = new AbortController();
      let restart = false;
      const cancel = () => attempt.abort();
      job.abort.signal.addEventListener('abort', cancel, { once: true });
      try {
        return await run(attempt.signal, source => {
          if (!source || attempt.signal.aborted) {
            job.challenge = undefined;
            if (job.message === 'Waiting for verification…') job.message = 'Finding a copy…';
            return;
          }
          job.message = 'Waiting for verification…';
          job.challenge = {
            source, token: crypto.randomUUID(), expires: Date.now() + 86_000, busy: false,
            retry: () => { restart = true; cancel(); },
          };
        });
      } catch (e) {
        if (!restart || job.abort.signal.aborted) throw e;
      } finally {
        job.challenge = undefined;
        job.abort.signal.removeEventListener('abort', cancel);
      }
    }
  } finally {
    clearInterval(timer);
    queued.delete(job);
    release();
  }
}

export function streamStatus(session: string, profile: number, id: unknown) {
  const job = [...queued].find(j => !j.checkOnly && j.session === session && j.profile === profile && j.id === id && downloads.get(session) !== j);
  job?.authorize();
  if (job) job.lastSeen = Date.now();
  return { message: job?.message, verification: job?.challenge?.token };
}

export async function verificationAction(caller: Caller, profileFor: () => Profile, input: Record<string, unknown>) {
  rateLimit(caller, 'verification', 45, 10000);
  const job = [...queued].find(j => j.challenge && j.challenge.token === input.token);
  const check = job?.challenge;
  if (!job || !check || check.expires <= Date.now() || job.abort.signal.aborted)
    throw new ApiError(410, 'This check has ended. Return to the requesting device.');
  const validate = () => {
    if (job.challenge !== check || check.expires <= Date.now() || job.abort.signal.aborted)
      throw new ApiError(410, 'This check has ended.');
    if (job.allowPhone && !job.allowPhone()) throw new ApiError(403, 'Phone verification is unavailable.');
    if (profileFor().id !== job.profile || job.authorize() !== job.profile)
      throw new ApiError(403, 'Use the same profile as the requesting device.');
  };
  validate();
  job.lastSeen = Date.now();
  const owner = job.session === caller.session;
  if (input.action === 'retry' && owner) {
    job.challenge = undefined;
    check.retry();
    return { ok: true };
  }
  if (input.action !== 'frame' && input.action !== 'tap') throw new ApiError(400, 'Invalid action');
  if (!owner) {
    if (!check.companion && input.action === 'frame') check.companion = caller.session;
    if (check.companion !== caller.session) throw new ApiError(403, 'This check is open on another phone.');
  }
  let tap: [number, number] | null = null;
  if (input.action === 'tap') {
    rateLimit(caller, 'verification-tap', 8, 10000);
    const { x, y } = input;
    if (typeof x !== 'number' || typeof y !== 'number' || !(x >= 0 && x < 1 && y >= 0 && y < 1))
      throw new ApiError(400, 'Tap inside the verification panel.');
    tap = [x, y];
  }
  if (check.busy) return { busy: true };
  check.busy = true;
  try {
    const image = await invoke<string>('source_verification', { requestId: check.source, tap })
      .catch(() => { throw new ApiError(503, 'Waiting for the verification page…'); });
    validate();
    return { image, expiresIn: check.expires - Date.now() };
  } finally { check.busy = false; }
}
