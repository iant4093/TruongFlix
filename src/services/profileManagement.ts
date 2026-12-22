import { profileInput } from '../lib/profileInput';
import { useLibraryStore } from '../store/useLibraryStore';
import { ApiError, rateLimit, type Caller } from './remotecontrol';
import * as db from './db';

let writing = false;

/** Only called after checking an admin's short-lived profile-management unlock. */
export async function manageProfiles(caller: Caller, method: string, path: string, body: Record<string, unknown>) {
  const store = useLibraryStore.getState();
  const profiles = store.profiles;
  if (method === 'GET' && path === '/profiles/devices') {
    const { remoteSessions } = await import('./tailscale');
    return (await remoteSessions()).map(({ id, device, lastSeenMs }) => ({
      id, device, lastSeenMs, current: id === caller.session,
    }));
  }
  if (method === 'POST' && path === '/profiles/revoke') {
    // Never pass null to signOutRemote. That command also supports signing out every browser.
    if (typeof body.device !== 'string' || !body.device || body.device === caller.session)
      throw new ApiError(400, 'Choose another signed-in device.');
    const { signOutRemote } = await import('./tailscale');
    await signOutRemote(body.device);
    return { ok: true };
  }
  if (method === 'GET' && path === '/profiles/manage')
    return profiles.map(({ id, role, name, color, maturity, created_at, daily_limit, bedtime, wake_time, download_mask, pin }) =>
      ({ id, role, name, color, maturity, created_at, daily_limit, bedtime, wake_time, download_mask, pin: pin ? 'keep' : '' }));
  if (method !== 'POST' || !['/profiles/create', '/profiles/update'].includes(path))
    throw new ApiError(405, 'Invalid profile action');
  rateLimit(caller, 'manage-profiles', 12, 60000);
  if (writing) throw new ApiError(409, 'Another profile is being saved.');
  const { data, create, existing } = profileInput(profiles, path, body);
  writing = true;
  try {
    if (create) await db.createProfile(data);
    else await db.updateProfile(existing!.id, data);
    await store.loadProfiles();
    if (existing && existing.id === store.activeProfile?.id) await store.reload();
    return { ok: true };
  } finally { writing = false; }
}
