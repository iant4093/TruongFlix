import { invoke } from '@tauri-apps/api/core';
import { useLibraryStore } from '../store/useLibraryStore';
import type { CheckClient, CheckStatus } from '../lib/following';
import type { Profile } from '../types/media';
import { pendingChecks, resumeVerified } from './automation';
import { checkSourceAccess } from './browse';
import { runQueued, type QueueJob } from './catalogQueue';
import { ApiError } from './remotecontrol';

const store = useLibraryStore.getState;
const desktop = 'local-following';
let verified: Pick<QueueJob, 'id' | 'session' | 'profile'> | undefined;
let active: (QueueJob & { phoneOrigin?: string }) | undefined;

export const localCheck: CheckClient = (action, request) =>
  autoCheck(
    () => {
      const { activeProfile, profileGate } = store();
      if (!activeProfile || profileGate) throw new Error('Choose a profile');
      return activeProfile;
    },
    action,
    request
  );

// The server has one source browser and cookie store. The initiating tab
// controls the check. Other devices can see only that someone is handling it.
export async function autoCheck(
  getProfile: () => Profile,
  action: unknown,
  request: unknown,
  session?: string
): Promise<CheckStatus> {
  const web = session !== undefined;
  const profile = getProfile();
  const pending = pendingChecks(profile, web);
  const count = pending.count;
  if (action !== 'start' && action !== 'cancel' && action !== 'status') throw new ApiError(400, 'Invalid action');
  if ((action !== 'status' || request != null) && (typeof request !== 'string' || !request || request.length > 80))
    throw new ApiError(400, 'Invalid request');

  if (
    action === 'status' &&
    verified &&
    verified.session === (session ?? desktop) &&
    verified.id === request &&
    verified.profile === profile.id
  )
    return { count, verified: true };

  if (active && !active.abort.signal.aborted) {
    const owner = active.session === (session ?? desktop) && active.profile === profile.id && active.id === request;
    if (!owner) return { count, busy: !!count };
    if (action === 'cancel' || !count) {
      active.abort.abort();
      return { count };
    }
    try {
      active.authorize();
    } catch {
      active.abort.abort();
      return { count };
    }
    active.lastSeen = Date.now();
    const token = active.challenge?.token;
    return web
      ? { count, running: true, token }
      : { count, running: true, native: active.challenge?.source, token, phoneOrigin: active.phoneOrigin };
  }
  if (action !== 'start' || !count || typeof request !== 'string') return { count };

  const abort = new AbortController();
  const authorize = () => {
    const user = getProfile();
    const live = pendingChecks(user, web);
    if (abort.signal.aborted || user.id !== profile.id || !live.count || live.sourceUrl !== pending.sourceUrl)
      throw new ApiError(403, 'This check is no longer needed.');
    return user.id;
  };
  const allowPhone = () => web || (store().settings.remote_access && store().settings.remote_downloads);
  const job: NonNullable<typeof active> = {
    id: request,
    profile: profile.id,
    session: session ?? desktop,
    authorize,
    abort,
    allowPhone,
    lastSeen: Date.now(),
    message: '',
    checkOnly: true,
    done: false,
  };
  verified = undefined;
  active = job;
  if (!web && allowPhone()) {
    void invoke<{ port: number; addresses: string[]; local_name?: string; web_enabled: boolean }>('server_info')
      .then((info) => {
        const host = info.addresses[0] || info.local_name;
        if (host && info.web_enabled) job.phoneOrigin = 'http://' + host + ':' + info.port;
      })
      .catch(() => {});
  }
  void runQueued(job, async (signal, verification) => {
    await checkSourceAccess(pending.sourceUrl, pending.imdbId, signal, authorize, verification);
    authorize();
    await resumeVerified(new URL(pending.sourceUrl).origin);
    verified = { id: job.id, session: job.session, profile: job.profile };
  })
    .catch(() => {
      // A failed check leaves the persisted queue intact. The requesting panel
      // offers a retry when the session ends with searches still blocked.
    })
    .finally(() => {
      if (active === job) active = undefined;
    });
  return { count, running: true };
}
