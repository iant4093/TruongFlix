import { useMemo } from 'react';
import { useProfileSync } from '../lib/profileStore';
import type { SyncClient } from '../lib/profileSync';
import { remoteMedia } from './libraryClient';

export function useRemoteSync(who?: { id: number; key?: string } | null) {
  const profile = who?.id, key = who?.key;
  const client = useMemo<SyncClient>(() => remoteMedia(() => {
    if (!profile) throw Error('Profile changed');
    return { profile, key };
  }).sync, [profile, key]);
  useProfileSync(profile, client);
}
