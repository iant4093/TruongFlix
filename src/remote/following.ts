import { useMemo } from 'react';
import type { FollowClient, Following } from '../lib/following';
import { api, qs } from './api';
export function useRemoteFollowing({ id, key }: { id: number; key?: string }) {
  return useMemo<FollowClient>(
    () => (action) => {
      const access = { profile: id, key };
      return action
        ? api<Following>('/catalog/following', { body: { ...access, change: action } })
        : api<Following>('/catalog/following' + qs(access));
    },
    [id, key]
  );
}
