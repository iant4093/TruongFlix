import type { Profile } from '../types/media';

export const downloadFlags = { movie: 1, tv: 2, music: 4 } as const;
export const allDownloads = 7;

export function canDownload(profile: Profile | null | undefined, kind: keyof typeof downloadFlags) {
  return profile?.maturity === 'all' && (profile.role === 'admin' ||
    ((profile.download_mask ?? allDownloads) & downloadFlags[kind]) !== 0);
}
