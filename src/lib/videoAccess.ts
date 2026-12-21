import type { Profile } from '../types/media';

export function inside(file: string, root: string) {
  if (!root || !file || file.split(/[/\\]/).includes('..')) return false;
  const normalize = (s: string) => (s.includes('\\') ? s.replaceAll('\\', '/').toLowerCase() : s);
  return normalize(file).startsWith(normalize(root).replace(/\/+$/, '') + '/');
}
export function permitsVideo(viewer: Profile | undefined, file: string) {
  if (!viewer?.video_access || viewer.role === 'admin') return true;
  try {
    const roots: unknown = JSON.parse(viewer.video_access);
    return Array.isArray(roots) && roots.some((p) => typeof p === 'string' && inside(file, p));
  } catch {
    return false;
  }
}

export function filterVideoLibrary(
  data: Awaited<ReturnType<typeof import('../services/db').loadLibrary>>,
  profile?: Profile
) {
  if (!profile?.video_access || profile.role === 'admin') return data;
  const episodes = data.episodes.filter((e) => permitsVideo(profile, e.file_path));
  const allowed = new Set(episodes.map((e) => e.series_id));
  return {
    movies: data.movies.filter((m) => permitsVideo(profile, m.file_path)),
    series: data.series.filter((s) => allowed.has(s.id)),
    episodes,
  };
}
