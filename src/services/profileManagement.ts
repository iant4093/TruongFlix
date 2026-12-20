import { PROFILE_COLORS } from '../lib/profileColors';
import { useLibraryStore } from '../store/useLibraryStore';
import type { Profile, ProfileInput } from '../types/media';
import { ApiError, rateLimit, type Caller } from './remotecontrol';
import * as db from './db';

let writing = false;

/** Only called after checking an admin's short-lived profile-management unlock. */
export async function manageProfiles(caller: Caller, method: string, path: string, body: Record<string, unknown>) {
  const store = useLibraryStore.getState();
  const profiles = store.profiles;
  if (method === 'GET' && path === '/profiles/manage')
    return profiles.map(({ id, role, name, color, maturity, created_at, daily_limit, bedtime, wake_time, download_mask, pin }) =>
      ({ id, role, name, color, maturity, created_at, daily_limit, bedtime, wake_time, download_mask, pin: pin ? 'keep' : '' }));
  if (method !== 'POST' || !['/profiles/create', '/profiles/update'].includes(path))
    throw new ApiError(405, 'Invalid profile action');
  rateLimit(caller, 'manage-profiles', 12, 60000);
  if (writing) throw new ApiError(409, 'Another profile is being saved.');
  const create = path === '/profiles/create';
  const existing = profiles.find(p => p.id === body.target);
  if (create && (body.target != null || profiles.length >= 6)) throw new ApiError(409, 'Cannot add another profile.');
  if (!create && (!existing || existing.role === 'admin')) throw new ApiError(403, 'Choose a viewer profile.');
  const input = body.input as Partial<Profile> | undefined;
  const invalid = new ApiError(400, 'Check the profile details.');
  if (!input || typeof input.name !== 'string' || !input.name.trim() || input.name.length > 24 ||
    input.role !== 'user' || typeof input.color !== 'string' || !PROFILE_COLORS.includes(input.color) ||
    (input.maturity !== 'all' && input.maturity !== 'kids' && input.maturity !== 'teen') ||
    typeof input.download_mask !== 'number' || !Number.isInteger(input.download_mask) || input.download_mask < 0 || input.download_mask > 7 ||
    typeof input.daily_limit !== 'number' || ![0,30,60,90,120,180].includes(input.daily_limit) ||
    typeof input.bedtime !== 'string' || (input.bedtime && !/^(1[89]|2[0-3]):(00|30)$/.test(input.bedtime)) ||
    typeof input.wake_time !== 'string' || !/^(0[5-9]:(00|30)|10:00)$/.test(input.wake_time) ||
    typeof input.pin !== 'string' || !(input.pin === '' || /^\d{4}$/.test(input.pin) || (existing?.pin && input.pin === 'keep')))
    throw invalid;
  const data: ProfileInput = { name: input.name.trim(), color: input.color, role: 'user', maturity: input.maturity,
    download_mask: input.download_mask, daily_limit: input.daily_limit, bedtime: input.bedtime, wake_time: input.wake_time,
    pin: input.pin === 'keep' ? existing!.pin : input.pin };
  writing = true;
  try {
    if (create) await db.createProfile(data);
    else await db.updateProfile(existing!.id, data);
    await store.loadProfiles();
    if (existing && existing.id === store.activeProfile?.id) await store.reload();
    return { ok: true };
  } finally { writing = false; }
}
