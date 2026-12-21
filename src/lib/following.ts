import type { CatalogDetail, CatalogSeason } from '../types/browse';

export type Quality = 'Auto' | '1080p' | '4K';
export type Title = { kind: 'movie' | 'tv'; id: number; title: string; year: number | null; poster: string | null };
export type Slot = { season: number; episode: number; date: string; at: number; name: string };
export type Rule = Title & {
  homeRelease?: string | null;
  ended?: boolean;
  approved?: boolean;
  owner: number;
  since: string;
  season: number;
  future: boolean;
  backfill: boolean;
  quality: Quality;
  mode: 'notify' | 'download' | 'request';
  web: boolean;
  pin: boolean;
  status: string;
  check: number;
  upcoming: Slot[];
  revision: string;
};
export type History = {
  state: 'waiting' | 'fetching' | 'ready' | 'skipped' | 'notified';
  retry: number;
  verification?: { origin: string; imdbId: string };
  hash?: string;
  quality?: Quality;
  previous?: string;
  readyAt?: number;
  attempts?: number;
  since?: number;
  bytes?: number;
};
export const defaults = {
  library: false,
  prepare: true,
  paused: false,
  upgrades: false,
  approvals: false,
  retention: 0,
  reserve: 10,
  limit: 2,
  delay: 15,
  maxSize: 0,
  buffer: 30,
  battery: false,
  metered: false,
  start: 0,
  end: 0,
};
export type Preferences = typeof defaults;
export interface Automation {
  prefs: Preferences;
  rules: Rule[];
  history: Record<string, History>;
}
export function readAutomation(raw?: string): Automation {
  try {
    const data = JSON.parse(raw || '{}');
    if (Array.isArray(data.rules) && data.history && typeof data.history === 'object') {
      const prefs = { ...defaults };
      for (const key of Object.keys(defaults) as (keyof Preferences)[]) {
        const value = data.prefs?.[key];
        if (typeof value === typeof defaults[key] && (typeof value === 'boolean' || (Number.isFinite(value) && value >= 0)))
          Object.assign(prefs, { [key]: value });
      }
      const rules = data.rules.filter(
        (r: Rule) =>
          r &&
          Number.isSafeInteger(r.id) &&
          Number.isSafeInteger(r.owner) &&
          (r.kind === 'tv' || r.kind === 'movie') &&
          ['notify', 'download', 'request'].includes(r.mode) &&
          typeof r.revision === 'string' &&
          Array.isArray(r.upcoming)
      );
      return { prefs, rules, history: data.history };
    }
  } catch {
    /* Missing or invalid settings must not start a job. */
  }
  return { prefs: { ...defaults }, rules: [], history: {} };
}
export type Action = {
  action: 'follow' | 'unfollow' | 'approve' | 'deny' | 'refresh' | 'retry' | 'pin';
  id: number;
  kind: Title['kind'];
  owner?: number;
  revision?: string;
  download?: boolean;
  quality?: Quality;
  future?: boolean;
  backfill?: boolean;
};
// Presentation data is computed from current transfers and is never persisted as a rule.
export type FollowedTitle = Rule & {
  skipped?: number;
  transfers?: { name: string; percent: number; state: 'Downloading' | 'Paused' | 'Needs attention' | 'Verifying' }[];
};
export type Following = {
  rules: FollowedTitle[];
  requests: (Rule & { requester?: string })[];
  can: Title['kind'][];
  approvals: boolean;
  paused: boolean;
};
export type CheckAction = 'status' | 'start' | 'cancel';
export type CheckStatus = {
  count: number;
  busy?: boolean;
  running?: boolean;
  verified?: boolean;
  token?: string;
  // Native pane identifiers are only returned to the desktop client.
  native?: string;
  phoneOrigin?: string;
};
export type CheckClient = (action: CheckAction, request?: string) => Promise<CheckStatus>;
export type FollowClient = (action?: Action) => Promise<Following>;
export const titleKey = (t: Pick<Title, 'kind' | 'id'>) => t.kind + ':' + t.id;
export const slotKey = (s: Pick<Slot, 'season' | 'episode'>) => s.season + ':' + s.episode;
export const label = (s: Pick<Slot, 'season' | 'episode'>) => (s.season ? 'S' + s.season + ' E' + s.episode : 'Movie');
export const hour = 3600000;

export function retryAt(at: number, now: number) {
  const age = (now - at) / hour;
  for (const hours of [0.25, 0.5, 1, 2, 3, 4, 5, 6, 9, 12, 15, 18, 21, 24]) {
    if (hours > age) return at + hours * hour;
  }
  return now + (age < 72 ? 6 : age < 336 ? 24 : 168) * hour;
}

export function withinHours({ start, end }: Preferences, h: number) {
  return start === end || (start < end ? h >= start && h < end : h >= start || h < end);
}
export function schedule(
  detail: CatalogDetail,
  seasons: CatalogSeason[],
  rule: Pick<Rule, 'since' | 'season' | 'backfill' | 'future'>
): Slot[] {
  if (detail.kind === 'movie') {
    const date = detail.homeRelease;
    return date ? [{ date, at: Date.parse(date + 'T00:00:00'), season: 0, episode: 0, name: detail.title }] : [];
  }
  const unique = new Map(seasons.flatMap((s) => s.episodes).map((e) => [e.season_number + ':' + e.episode_number, e]));
  return Array.from(unique.values())
    .filter(
      (e) =>
        e.season_number > 0 &&
        e.episode_number > 0 &&
        e.air_date &&
        (e.season_number === rule.season || (rule.future && e.season_number > rule.season)) &&
        (rule.backfill || e.air_date >= rule.since)
    )
    .map((e) => ({
      season: e.season_number,
      episode: e.episode_number,
      date: e.air_date!,
      at: e.airTime ?? Date.parse(e.air_date + 'T00:00:00'),
      name: e.title,
    }))
    .filter((s) => Number.isFinite(s.at))
    .sort((a, b) => a.season - b.season || a.episode - b.episode);
}

export function successor(detail: CatalogDetail, season: number, episode: number) {
  const count = detail.seasons.find((s) => s.number === season)?.count;
  if (season < 1 || episode < 1) return null;
  if (!count || episode < count) return { season, episode: episode + 1 };
  if (count === episode && detail.seasons.some((s) => s.number === season + 1)) return { season: season + 1, episode: 1 };
  return null;
}
export function prepareAt(duration: number) {
  return Math.max(duration * 0.5, Math.min(duration * 0.7, duration - 300));
}
export type NextInfo = {
  message?: string;
  ready?: { id: number; label: string };
  retry?: boolean;
  alternative?: Quality;
  upcoming?: boolean;
};
