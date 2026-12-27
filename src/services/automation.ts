import { coveredEpisodes, coversEpisode } from '../lib/episodeNumbers';
import { invoke } from '@tauri-apps/api/core';
import { useLibraryStore } from '../store/useLibraryStore';
import { canDownload } from '../lib/downloadAccess';
import {
  hour,
  label,
  readAutomation,
  retryAt,
  schedule,
  slotKey,
  titleKey,
  withinHours,
  type Action,
  type Automation,
  type Following,
  type FollowedTitle,
  type History,
  type Preferences,
  type Quality,
  type Rule,
  type Slot,
  type Title,
} from '../lib/following';
import { getCatalogDetail, getCatalogSeason, type SearchResult } from './tmdb';
import { localDateKey } from './airdates';
import { pickDestinationFolder, torrentForFile, keepStreamPermanently } from './torrents';
import { quickTorrent } from './browse';
import type { EpisodeRow, MovieRow, Profile, TorrentItem } from '../types/media';
import type { CatalogDetail } from '../types/browse';
import { probeStream } from './streaming';
import * as db from './db';

const store = useLibraryStore.getState;

async function runningOnBattery() {
  try {
    const native = await invoke<boolean>('is_on_battery');
    if (typeof native === 'boolean') return native;
  } catch {
    // Browser preview and older hosts can expose the Battery Status API.
  }
  const device = navigator as Navigator & { getBattery?: () => Promise<{ charging: boolean }> };
  return (await device.getBattery?.().catch(() => undefined))?.charging === false;
}
export const automation = () => readAutomation(store().settings.automation);
let writes = Promise.resolve();
// A remote settings save may change preferences while a background check
// is updating a rule. Both must start with the latest completed write.
export function serializeAutomation(edit: (a: Automation) => Promise<void>) {
  const next = writes.then(() => edit(automation()));
  writes = next.catch(() => {});
  return next;
}

function change(edit: (a: Automation) => void) {
  return serializeAutomation(async state => {
    edit(state);
    await store().updateSettings({ automation: JSON.stringify(state) });
  });
}

export function preferences(patch: Partial<Preferences>) {
  return change((a) => {
    Object.assign(a.prefs, patch);
    for (const rule of a.rules) rule.check = 0;
  }).then(wake);
}

export function lookup(t: Pick<Title, 'kind' | 'id'>) {
  return getCatalogDetail({
    id: t.id,
    kind: t.kind,
    title: '',
    year: null,
    poster: null,
    backdrop: null,
    overview: '',
    voteAverage: 0,
  });
}
export const asSearch = (t: Title): SearchResult => ({ ...t, overview: '', backdrop: null, voteAverage: 0 });
function matches(r: Rule, t: Pick<Title, 'kind' | 'id'>, owner: number) {
  return r.owner === owner && titleKey(r) === titleKey(t);
}

export async function following(getProfile: () => Profile, input?: Action, web = false): Promise<Following> {
  const p = getProfile();
  const allowed = () => {
    const user = getProfile();
    if (user.id !== p.id || user.maturity !== 'all') throw Error('Profile changed');
    return user;
  };
  allowed();
  if (input) {
    if (!['follow', 'unfollow', 'approve', 'deny', 'pin', 'retry', 'refresh'].includes(input.action))
      throw Error('Invalid request');
    if (!['movie', 'tv'].includes(input.kind) || !Number.isSafeInteger(input.id) || input.id <= 0) throw Error('Invalid title');
    const detail = input.action === 'follow' ? await lookup(input) : null;
    await change((a) => {
      const user = allowed();
      const admin = user.role === 'admin';
      const approval = input.action === 'approve' || input.action === 'deny';
      if (approval && (!admin || (input.action === 'approve' && !a.prefs.approvals))) throw Error('Owner approval required');
      const owner = approval ? input.owner! : user.id;
      const old = a.rules.find((r) => matches(r, input, owner));
      if (approval && (old?.mode !== 'request' || old.revision !== input.revision)) throw Error('Request expired');
      if (detail) {
        const download = !!input.download;
        const can = canDownload(user, input.kind) && (!web || store().settings.remote_downloads);
        if (download && !can && !a.prefs.approvals) throw Error('Downloads are disabled');
        if (!old && a.rules.filter((r) => r.owner === owner).length >= 500) throw Error('Following limit reached');
        const season = detail.lastSeason || detail.seasons[0]?.number || 1;
        const rule: Rule = {
          id: detail.id,
          kind: detail.kind,
          title: detail.title,
          year: detail.year,
          poster: detail.poster,
          homeRelease: detail.homeRelease,
          ended: ['Ended', 'Canceled'].includes(detail.status),
          owner,
          web,
          since: old && !(download && old.mode === 'notify') ? old.since : localDateKey(),
          season: old?.season ?? season,
          mode: !download ? 'notify' : can ? 'download' : 'request',
          quality: input.quality === '1080p' || input.quality === '4K' ? input.quality : 'Auto',
          future: input.future !== false,
          backfill: !!input.backfill,
          pin: old?.pin ?? false,
          status: download && !can ? 'Awaiting approval' : 'Checking release schedule…',
          upcoming: old?.upcoming ?? [],
          check: 0,
          revision: crypto.randomUUID(),
        };
        if (old) a.rules[a.rules.indexOf(old)] = rule;
        else a.rules.push(rule);
      } else if (old) {
        if (input.action === 'unfollow') {
          a.rules = a.rules.filter((r) => r !== old);
          for (const key of Object.keys(a.history)) {
            if (key.startsWith(owner + '/' + titleKey(old) + '/')) delete a.history[key];
          }
        } else if (input.action === 'pin') old.pin = !old.pin;
        else if (approval) {
          old.mode = input.action === 'deny' ? 'notify' : 'download';
          old.approved = old.mode === 'download';
          old.web = false;
          old.check = 0;
          old.status = old.approved ? 'Approved' : 'Notifications only';
        } else if (input.action === 'refresh' || input.action === 'retry') {
          old.check = 0;
          old.status = 'Checking…';
          for (const [key, h] of Object.entries(a.history)) {
            if (!key.startsWith(owner + '/' + titleKey(old) + '/')) continue;
            if (h.verification) h.retry = 0;
            else if (h.state === 'waiting' || (input.action === 'retry' && h.state === 'skipped')) delete a.history[key];
          }
        }
        old.revision = crypto.randomUUID();
      }
    });
    wake();
  }
  const a = automation();
  const user = allowed();
  return {
    rules: followedTitles(a, p.id),
    requests:
      user.role === 'admin'
        ? a.rules
            .filter((r) => r.mode === 'request')
            .map((r) => ({
              ...r,
              requester: store().profiles.find((p) => p.id === r.owner)?.name,
            }))
        : [],
    can: (['movie', 'tv'] as const).filter((k) => canDownload(user, k) && (!web || store().settings.remote_downloads)),
    approvals: a.prefs.approvals,
    paused: a.prefs.paused,
  };
}

// The scheduler can sleep for hours. Read progress from the transfer engine on
// each UI refresh, without waking the scheduler or exposing file paths and hashes.
function followedTitles(a: Automation, owner: number): FollowedTitle[] {
  type Snapshot = Rule & Required<Pick<FollowedTitle, 'skipped' | 'transfers'>>;
  const titles = new Map<string, Snapshot>();
  for (const rule of a.rules) {
    if (rule.owner === owner) titles.set(titleKey(rule), { ...rule, skipped: 0, transfers: [] });
  }
  const origin = configuredOrigin();
  const byHash = new Map(store().torrents.filter(t => t.mode === 'download' && t.requestedBy === owner && t.purpose !== 'game')
    .map(t => [t.infoHash, t]));
  const add = (r: Snapshot, t: TorrentItem, name: string) => {
    r.transfers.push({
      name,
      state: t.finished ? 'Verifying' : t.error ? 'Needs attention' : t.paused ? 'Paused' : 'Downloading',
      percent: t.finished ? 100 : Math.min(100, Math.max(0, Math.floor(t.progressPct || 0))),
    });
  };
  for (const [key, h] of Object.entries(a.history)) {
    const [profile, title, slot] = key.split('/');
    const r = titles.get(title);
    if (profile !== String(owner) || !r || r.mode !== 'download') continue;
    if (h.state === 'skipped') r.skipped++;
    if (origin && h.verification?.origin === origin) r.status = 'Verification needed';
    const t = h.state === 'fetching' && h.hash && byHash.get(h.hash);
    if (!t || !slot) continue;
    const [season, episode] = slot.split(':').map(Number);
    add(r, t, label({ season, episode }));
    byHash.delete(t.infoHash);
  }
  // Also cover a download started manually or before its history write lands.
  for (const t of byHash.values()) {
    if (t.finished || !t.tmdbId || !t.mediaKind) continue;
    const r = titles.get(t.mediaKind + ':' + t.tmdbId);
    if (r?.mode === 'download') add(r, t, r.kind === 'tv' ? 'Series' : 'Movie');
  }
  return [...titles.values()];
}

export function localFollowing(action?: Action) {
  return following(() => {
    const s = store();
    if (s.profileGate || !s.activeProfile) throw Error('Choose a profile');
    return s.activeProfile;
  }, action);
}

export function copies(t: Title, slot: Pick<Slot, 'season' | 'episode'>): (MovieRow | EpisodeRow)[] {
  const s = store();
  if (t.kind === 'movie') return s.movies.filter((m) => m.tmdb_id === t.id);
  const series = s.series.find((i) => i.tmdb_id === t.id);
  return series
    ? (s.episodesBySeries.get(series.id) ?? []).filter(
        (e) => coversEpisode(e, slot.season, slot.episode)
      )
    : [];
}
const giB = 1024 ** 3;
const busy = new Set<string>();
const pausedByDevice = (prefs: Preferences) => {
  const nav = navigator as Navigator & { connection?: { saveData?: boolean; type?: string } };
  return !navigator.onLine || (!prefs.metered && (nav.connection?.saveData || nav.connection?.type === 'cellular'));
};
export async function acquire(
  detail: CatalogDetail,
  slot: Pick<Slot, 'season' | 'episode'>,
  quality: Quality,
  prime: boolean,
  authorize: () => number,
  opts: { group?: string; signal?: AbortSignal; verification?: (id: string | null) => void } = {}
) {
  const key = titleKey(detail) + '/' + slotKey(slot);
  if (busy.has(key)) throw Error('Already preparing');
  if (!detail.imdbId || !store().settings.browse_source_url) throw Error('Set up a source');
  const { settings } = store();
  const dest = prime ? 'stream-cache' : pickDestinationFolder(detail.kind, settings);
  if (!dest) throw Error('Choose a download folder');
  if (busy.has(key)) throw Error('Already preparing');
  busy.add(key);
  const controller = new AbortController();
  let needsVerification = false;
  const timeout = setTimeout(() => controller.abort(), opts.verification ? 180000 : 90000);
  const cancel = () => controller.abort();
  opts.signal?.addEventListener('abort', cancel, { once: true });
  let added = '';
  const valid = () => {
    if (
      opts.signal?.aborted ||
      controller.signal.aborted ||
      store().settings.browse_source_url !== settings.browse_source_url ||
      (!prime && pickDestinationFolder(detail.kind) !== dest)
    )
      throw Error('Cancelled');
    return authorize();
  };
  try {
    await quickTorrent({
      item: detail,
      sourceUrl: settings.browse_source_url,
      signal: controller.signal,
      target: {
        title: detail.title,
        year: detail.year,
        imdbId: detail.imdbId,
        quality: quality === '4K' ? '4K' : '1080p',
        ...(detail.kind === 'movie' ? { kind: 'movie' } : { kind: 'episode', season: slot.season, episode: slot.episode }),
      },
      mode: prime ? 'stream' : 'download',
      autoQuality: quality === 'Auto',
      progress: () => {},
      verification: (challenge) => {
        if (opts.verification) opts.verification(challenge);
        else if (challenge) { needsVerification = true; cancel(); }
      },
      remote: {
        interactive: !!opts.verification,
        authorize: valid,
        confirm: async () => {
          valid();
          return true;
        },
      },
      background: {
        prime,
        preferredGroup: opts.group,
        added: (hash) => {
          added = hash;
        },
        check: async (bytes) => {
          valid();
          const { reserve, maxSize } = automation().prefs;
          if (maxSize > 0 && bytes > maxSize * giB) return false;
          const space = prime
            ? await invoke<number | null>('stream_free_bytes')
            : await invoke<number | null>('download_free_bytes', { path: dest });
          const committed = store()
            .torrents.filter((t) => !t.finished)
            .reduce((n, t) => n + Math.max(0, t.totalBytes - t.progressBytes), 0);
          if (space == null || space < bytes + committed + Math.max(1, reserve) * giB) throw Error('Waiting for free space');
          return true;
        },
      },
    });
    if (!added) throw Error('No playable copy');
    return added;
  } catch (e) {
    if (needsVerification) throw Error('Source needs verification');
    throw e;
  } finally {
    opts.signal?.removeEventListener('abort', cancel);
    clearTimeout(timeout);
    busy.delete(key);
  }
}

function configuredOrigin() {
  try { return new URL(store().settings.browse_source_url).origin; }
  catch { return ''; }
}

function blocked(a: Automation, origin: string) {
  const rules = new Map(a.rules.filter(r => r.mode === 'download').map(r => [r.owner + '/' + titleKey(r), r]));
  const result: { key: string; rule: Rule; imdbId: string }[] = [];
  for (const [key, h] of Object.entries(a.history)) {
    if (!origin || !['waiting', 'ready'].includes(h.state) || h.verification?.origin !== origin || !/^tt\d{5,12}$/.test(h.verification.imdbId)) continue;
    const rule = rules.get(key.slice(0, key.lastIndexOf('/')));
    if (rule) result.push({ key, rule, imdbId: h.verification.imdbId });
  }
  return result;
}

// A profile sees only its own pending searches. An admin can resolve a shared
// source check for the server without exposing other viewers' selections.
export function pendingChecks(user: Profile, web: boolean) {
  const sourceUrl = store().settings.browse_source_url;
  const empty = { sourceUrl, count: 0, imdbId: '' };
  if (user.maturity !== 'all' || (web && !store().settings.remote_downloads)) return empty;
  const a = automation();
  if (a.prefs.paused || !a.rules.length) return empty;
  const items = blocked(a, configuredOrigin()).filter(({ rule }) => {
    if (user.role !== 'admin' && (rule.owner !== user.id || !canDownload(user, rule.kind))) return false;
    const owner = store().profiles.find(p => p.id === rule.owner);
    return owner?.maturity === 'all' && (rule.approved || (canDownload(owner, rule.kind) && (!rule.web || store().settings.remote_downloads)));
  });
  return { sourceUrl, count: items.length, imdbId: items[0]?.imdbId ?? '' };
}

// Clear only challenge backoff. Missing releases, skipped episodes and all
// ordinary scheduling limits keep their original semantics.
const expedited = new Map<string, Set<string>>();
export async function resumeVerified(origin: string) {
  if (!origin || configuredOrigin() !== origin || !blocked(automation(), origin).length) return;
  const revisions = new Map<string, Set<string>>();
  await change(a => {
    if (configuredOrigin() !== origin) return;
    for (const { key, rule } of blocked(a, origin)) {
      delete a.history[key].verification;
      a.history[key].retry = 0;
      rule.check = 0;
      rule.status = 'Checking downloads…';
      const keys = revisions.get(rule.revision) ?? new Set<string>();
      keys.add(key);
      revisions.set(rule.revision, keys);
    }
  });
  for (const [revision, keys] of revisions) expedited.set(revision, keys);
  window.dispatchEvent(new Event('tf-following-change'));
  if (started && expedited.size) wake();
}

function permitted(rule: Rule) {
  const s = store();
  const live = automation();
  const p = s.profiles.find((profile) => profile.id === rule.owner);
  if (
    !s.activeProfile ||
    !p ||
    p.maturity !== 'all' ||
    live.prefs.paused ||
    !live.rules.some((r) => r.revision === rule.revision && r.mode === 'download') ||
    !(rule.approved || (canDownload(p, rule.kind) && (!rule.web || s.settings.remote_downloads)))
  )
    throw Error('Downloads paused');
  return p.id;
}

// A backup carries intent and history, never authority to remove files on a different machine.
const receipt = (hash: string) => 'tf-auto-copy:' + hash;
async function fingerprint(path: string) {
  const [stamp] = await invoke<({ size: number; fingerprint: string | null; mtime: number } | null)[]>('scan_file_identities', {
    paths: [path],
  });
  return stamp?.fingerprint ? JSON.stringify([path, stamp.size, stamp.mtime, stamp.fingerprint]) : null;
}
async function retire(rule: Rule, slot: Slot, hash: string, upgrading: boolean, replacement?: MovieRow | EpisodeRow) {
  const saved = localStorage.getItem(receipt(hash));
  const rows = copies(rule, slot);
  const row = rows.find((r) => saved && saved.startsWith('[' + JSON.stringify(r.file_path) + ','));
  if (!row || row === replacement || (upgrading && !replacement)) return false;
  // A per-episode retention or upgrade decision cannot retire a shared file.
  if ('episode_number' in row && coveredEpisodes(row).length > 1) return false;
  const path = row.file_path;
  const valid = () => {
    const a = automation();
    const watchers = a.rules.filter((r) => titleKey(r) === titleKey(rule));
    return (
      !a.prefs.paused &&
      watchers.length === 1 &&
      !watchers[0].pin &&
      watchers[0].revision === rule.revision &&
      watchers[0].mode === 'download' &&
      (upgrading ? a.prefs.upgrades : a.prefs.retention > 0) &&
      localStorage.getItem(receipt(hash)) === saved
    );
  };
  if (!valid() || (await fingerprint(path)) !== saved) return false;
  const item = store().allItems.find((i) => i.kind === rule.kind && i.tmdbId === rule.id);
  if (!item) return false;
  const type = 'series_id' in row ? 'episode' : 'movie';
  if (replacement) {
    const candidate = await probeStream(replacement.file_path).catch(() => null);
    if (
      !candidate ||
      (candidate.width ?? 0) < 3600 ||
      candidate.duration < Math.max(60, (row.duration_seconds || 0) * 0.9) ||
      !candidate.audio.length ||
      !(await fingerprint(replacement.file_path))
    )
      return false;
    await db.copyProfileState({ type, id: row.id }, { type, id: replacement.id });
  } else if (
    type !== 'episode' ||
    !(await db.allProfilesWatchedEpisode(row.id, new Date(Date.now() - automation().prefs.retention * 24 * hour).toISOString()))
  )
    return false;
  const { deleteMedia } = await import('./files');
  const ok = await deleteMedia(
    'series_id' in row ? { kind: 'episode', series: item, episode: row } : { kind: 'movie', item, versionId: row.id },
    { path, valid }
  );
  if (ok) localStorage.removeItem(receipt(hash));
  return ok;
}

function canRun(p: Preferences) {
  const s = store();
  return (
    !p.paused &&
    !pausedByDevice(p) &&
    withinHours(p, new Date().getHours()) &&
    !s.playerState?.buffering &&
    s.torrents.filter((t) => !t.finished && !t.paused && t.mode === 'download').length < p.limit
  );
}
const is4k = (r: MovieRow | EpisodeRow) => /2160p|\b4k\b|uhd/i.test(r.raw_filename + ' ' + r.resolution);
async function scanRule(rule: Rule, priority?: Set<string>) {
  const now = Date.now();
  const { history, prefs } = automation();
  const detail = await lookup(rule);
  const seasons = detail.seasons.filter((s) => s.number === rule.season || (rule.future && s.number > rule.season));
  const guide = [];
  for (const season of seasons) {
    const data = await getCatalogSeason(detail, season.number);
    if (season.count && !data.episodes.length) throw Error('Episode guide unavailable');
    guide.push(data);
  }
  const slots = schedule(detail, guide, rule);
  const upcoming = slots.filter((s) => s.at > now);
  const historyKey = (slot: Slot) => rule.owner + '/' + titleKey(rule) + '/' + slotKey(slot);
  if (priority) slots.sort((a, b) => Number(priority.has(historyKey(b))) - Number(priority.has(historyKey(a))));
  const changes: Record<string, History> = {};
  let status = upcoming.length
    ? label(upcoming[0]) + ' · ' + upcoming[0].date
    : detail.kind === 'movie'
      ? 'Waiting for digital release'
      : ['Ended', 'Canceled'].includes(detail.status)
        ? 'Series complete'
        : 'Waiting for the next air date';
  let next = now + (['Ended', 'Canceled'].includes(detail.status) ? 24 : 6) * hour;
  const remaining = new Set<string>();
  let actionTaken = false;
  let notify = '';
  const sooner = (n: number) => {
    if (n > now) next = Math.min(next, n);
  };
  for (const slot of slots) {
    if (!store().activeProfile) throw Error('Profile changed');
    const key = historyKey(slot);
    const h = history[key];
    if (h?.state === 'skipped') {
      status = label(slot) + ' skipped';
      continue;
    }
    const at = slot.at + (rule.mode === 'download' ? prefs.delay * 60000 : 0);
    if (at > now) {
      sooner(at);
      continue;
    }
    const name = label(slot);
    const rows = copies(rule, slot);
    const find = (hash?: string) => hash && store().torrents.find((t) => t.infoHash === hash);
    const transfer = find(h?.hash) || undefined;
    if (rule.mode === 'notify') {
      if (h?.state !== 'notified') {
        changes[key] = { state: 'notified', retry: 0 };
        notify = name + ' released';
      }
      status = name + ' released';
      continue;
    }
    const complete = rows.filter(
      (r) => !store().incompleteFiles.has(r.file_path) && torrentForFile(r.file_path, store().torrents)?.mode !== 'stream'
    );
    if (h?.state === 'fetching') {
      if (!transfer) {
        changes[key] = { state: complete.length ? 'ready' : 'skipped', retry: 0 };
        continue;
      }
      if (!transfer.finished) {
        const advanced = transfer.progressBytes > (h.bytes ?? 0);
        const stalled = now - (h.since ?? now) > hour && !advanced;
        if (advanced || transfer.paused) changes[key] = { ...h, bytes: transfer.progressBytes, since: now };
        if (
          stalled &&
          !transfer.paused &&
          !actionTaken &&
          transfer.mode === 'download' &&
          transfer.requestedBy === rule.owner &&
          (h.attempts ?? 0) < 2 &&
          localStorage.getItem(receipt(transfer.infoHash)) === 'pending' &&
          transfer.error &&
          !prefs.paused &&
          withinHours(prefs, new Date().getHours())
        ) {
          const { resumeTorrent } = await import('./torrents');
          permitted(rule);
          const latest = store().torrents.find((t) => t.infoHash === transfer.infoHash);
          if (latest?.error && !latest.paused && !latest.finished) {
            actionTaken = true;
            changes[key] = { ...h, attempts: (h.attempts ?? 0) + 1, since: now };
            await resumeTorrent(transfer.infoHash).catch(() => {});
          }
        }
        status = transfer.paused ? name + ' paused' :
          transfer.error || stalled ? name + ' needs attention' : 'Downloading ' + name;
        sooner(now + 60000);
        continue;
      }
      const row = complete.find((r) => transfer.filePaths.includes(r.file_path));
      if (!row) {
        status = 'Checking library…';
        sooner(now + 60000);
        continue;
      }
      const info = await probeStream(row.file_path).catch(() => null);
      if (
        !info ||
        !(info.duration > 60) ||
        !info.width ||
        !info.audio.length ||
        (h.quality === '4K' && info.width < 3600) ||
        (h.quality === '1080p' && (info.width < 1800 || info.width > 2100))
      ) {
        status = name + ' needs verification';
        sooner(now + hour);
        continue;
      }
      if (h.hash && localStorage.getItem(receipt(h.hash)) === 'pending' && transfer.filePaths.length === 1) {
        const fp = await fingerprint(row.file_path);
        if (fp) localStorage.setItem(receipt(h.hash), fp);
      }
      if (h.previous) {
        const type = rule.kind === 'tv' ? 'episode' : 'movie';
        for (const old of complete.filter((r) => r.id !== row.id))
          await db.copyProfileState({ type, id: old.id }, { type, id: row.id });
      }
      changes[key] = { ...h, state: 'ready', readyAt: now, retry: 0 };
      status = notify = name + ' ready to watch';
      sooner(now + 24 * hour);
      continue;
    }
    if (h?.state === 'ready' && !rows.length && store().activeProfile) {
      changes[key] = { state: 'skipped', retry: 0 };
      continue;
    }
    if (now < (h?.retry ?? 0) && (!rows.length || h?.state === 'ready')) {
      sooner(h.retry);
      status = name + ' · Waiting for a copy';
      continue;
    }
    let quality = rule.quality;
    let previous: string | undefined;
    if (complete.length) {
      const main = complete.find((r) => transfer?.filePaths.includes(r.file_path)) ?? complete[0];
      if (!h || h.state !== 'ready') changes[key] = { state: 'ready', retry: 0 };
      status = name + ' ready to watch';
      if (h?.hash && !rule.pin && !prefs.paused && !actionTaken) {
        if (h.previous && prefs.upgrades && now - (h.readyAt ?? now) >= 24 * hour) {
          permitted(rule);
          if (is4k(main) && (await retire(rule, slot, h.previous, true, main))) changes[key] = { ...h, previous: undefined };
        } else if (prefs.retention && rule.kind === 'tv' && !h.previous) {
          permitted(rule);
          if (await retire(rule, slot, h.hash, false)) {
            changes[key] = { state: 'skipped', retry: 0 };
            continue;
          }
        }
      }
      if (
        !prefs.upgrades ||
        rule.pin ||
        quality === '1080p' ||
        !h?.hash ||
        complete.some(is4k) ||
        !localStorage.getItem(receipt(h.hash))
      )
        continue;
      previous = h.hash;
      quality = '4K';
    } else if (rows.length) {
      const cached = torrentForFile(rows[0].file_path, store().torrents);
      if (
        cached?.mode === 'stream' &&
        !actionTaken &&
        canRun(prefs) &&
        (quality === 'Auto' || (quality === '4K') === is4k(rows[0]))
      ) {
        await keepStreamPermanently(cached.infoHash, undefined, () => permitted(rule));
        actionTaken = true;
      }
      status = name + ' · Already in transfers';
      sooner(now + 5 * 60000);
      continue;
    }
    if (actionTaken || !canRun(prefs)) {
      // Save each new transfer before the next episode. Revisit this series
      // promptly if more of its verified episodes can run now.
      if (actionTaken && priority?.has(key) && canRun(prefs)) remaining.add(key);
      if (!actionTaken) status = prefs.paused ? 'Downloads paused' : 'Waiting for download window';
      sooner(now + 60000);
      continue;
    }
    actionTaken = true;
    permitted(rule);
    const sourceOrigin = configuredOrigin();
    try {
      const hash = await acquire(detail, slot, quality, false, () => permitted(rule));
      changes[key] = { state: 'fetching', hash, previous, quality, retry: 0, since: now };
      localStorage.setItem(receipt(hash), 'pending');
      status = 'Downloading ' + name;
      if (h?.verification?.origin === sourceOrigin) void resumeVerified(sourceOrigin).catch(console.warn);
      sooner(now + 60000);
    } catch (error) {
      const message = (error as Error).message;
      const retry = /busy|checking a download|cancelled|abort/i.test(message)
        ? now + 60000
        : retryAt(Math.max(at, h?.since ?? now), now);
      changes[key] = previous ? { ...h, retry, since: h.since ?? now } : { state: 'waiting', retry, since: h?.since ?? now };
      if (message === 'Source needs verification' && sourceOrigin && configuredOrigin() === sourceOrigin) {
        changes[key].verification = { origin: sourceOrigin, imdbId: detail.imdbId };
      } else if (/busy|checking a download|cancelled|abort/i.test(message) && h?.verification) {
        changes[key].verification = h.verification;
      } else delete changes[key].verification;
      status = changes[key].verification ? 'Verification needed' : /space|folder|Set up a source/.test(message)
        ? message
        : name + ' · Waiting for ' + (quality === 'Auto' ? 'a copy' : quality);
      sooner(retry);
    }
  }
  await change((a) => {
    const live = a.rules.find((r) => r.revision === rule.revision);
    if (!live) return;
    Object.assign(a.history, changes);
    Object.assign(live, { status, upcoming: upcoming.slice(0, 30), check: remaining.size ? 0 : next, homeRelease: detail.homeRelease,
      ended: ['Ended', 'Canceled'].includes(detail.status) });
  });
  if (remaining.size) expedited.set(rule.revision, remaining);
  window.dispatchEvent(new Event('tf-following-change'));
  if(notify)void import('./maintenance').then(m=>m.announce('release',rule.title+' · '+notify));
  if (notify && store().activeProfile?.id === rule.owner && !store().profileGate && !store().playerSession)
    store().toast(rule.title + ' · ' + notify, 'success');
}

let running = false;
export const automationRunning = () => running || busy.size > 0;
export async function checkFollowing() {
  if (running || !navigator.onLine) return;
  running = true;
  try {
    const now = Date.now();
    const { rules, prefs } = automation();
    const profiles = store().profiles;
    if (!profiles.length || !rules.length || !store().activeProfile) return;
    if (rules.some((r) => !profiles.some((p) => p.id === r.owner)))
      await change((a) => {
        a.rules = a.rules.filter((r) => profiles.some((p) => p.id === r.owner));
        for (const key of Object.keys(a.history)) {
          if (!profiles.some((p) => key.startsWith(p.id + '/'))) delete a.history[key];
        }
      });
    const revision = expedited.keys().next().value;
    const priority = revision ? expedited.get(revision) : undefined;
    if (revision) expedited.delete(revision);
    const rule = rules
      .filter((r) => (r.check <= now || r.revision === revision) && r.mode !== 'request' && profiles.some((p) => p.id === r.owner && p.maturity === 'all'))
      .sort((a, b) => Number(b.revision === revision) - Number(a.revision === revision) || a.check - b.check)[0];
    if (!rule) return;
    try {
      if (rule.mode === 'download' && !prefs.battery && await runningOnBattery()) {
        await change((a) => {
          const live = a.rules.find((r) => r.revision === rule.revision);
          if (live) Object.assign(live, { check: now + 5 * 60000, status: 'Waiting for power' });
        });
        return;
      }
      await scanRule(rule, rule.revision === revision ? priority : undefined);
    } catch (e) {
      await change((a) => {
        const live = a.rules.find((r) => r.revision === rule.revision);
        if (live) {
          live.check = now + 15 * 60000;
          live.status = (e as Error).message === 'Downloads paused' ? 'Downloads paused' : 'Checking again later';
        }
      });
    }
  } finally {
    running = false;
    if (started && expedited.size && navigator.onLine && store().activeProfile && store().profiles.length && automation().rules.length)
      window.setTimeout(wake, 250);
  }
}
const wake = () => void checkFollowing().catch((e) => console.warn('[following]', e));
let started = false;
export function startFollowing() {
  if (started) return;
  started = true;
  window.addEventListener('tf-source-verified', e => {
    void resumeVerified((e as CustomEvent<string>).detail).catch(console.warn);
  });
  wake();
  window.setInterval(wake, 15000);
  window.addEventListener('online', wake);
}
