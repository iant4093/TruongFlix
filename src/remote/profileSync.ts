import { useMemo } from 'react';
import { useProfileSync } from '../lib/profileStore';
import type { SyncClient } from '../lib/profileSync';
import { api, qs } from './api';

export function useRemoteSync(who?: { id: number; key?: string } | null) {
  const profile = who?.id,
    key = who?.key;
  const client = useMemo<SyncClient>(
    () =>
      ({ since, queueRevision, expectedQueueRevision, changes }) =>
        changes
          ? api('/sync', { body: { profile, key, queueRevision, expectedQueueRevision, changes }, timeout: 12000 })
          : api('/sync' + qs({ profile, key, since, queueRevision }), { timeout: 12000 }),
    [profile, key]
  );
  useProfileSync(profile, client);
}
