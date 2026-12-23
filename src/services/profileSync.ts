import type { ProfileChoices, SyncClient } from '../lib/profileSync';
import type { Profile } from '../types/media';
import { localMedia } from './libraryHost';

const scope = (p: Profile) => JSON.stringify([p.id, p.maturity, p.video_access, p.role, p.pin]);

export async function playbackChoices(profile: Profile) {
  const { choices } = await localMedia(() => profile.id).get<{ choices: ProfileChoices }>('/sync', { playback: 1 });
  const { languages, subStyle, speed, playQuality, skipIntro } = choices;
  return { languages, subStyle, speed, playQuality, skipIntro };
}

export function profileSync(authorize: () => Profile): SyncClient {
  const host = localMedia(() => authorize().id);
  return async (request) => {
    const before = scope(authorize());
    const reply = await host.sync(request);
    // A profile may switch while a network drive is responding.
    if (scope(authorize()) !== before) throw Error('Profile changed');
    return reply;
  };
}
