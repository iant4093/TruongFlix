import { schedule, titleKey, retryAt } from '../src/lib/following.ts';
import { dayOf, random, requireValue, validId } from './state.mjs';
import { card } from './metadata.mjs';
import { libraryFor } from './library.mjs';

// One background queue per server. Keep only the next check and visible
// schedule. Never persist an unlock, access code, provider URL or job callback.
export function createFollowing(
  { store, index, metadata, imports, auth, signal, options },
  transfers,
  detail,
  seasonData
) {
  const approvals = options.approvals === true && imports.enabled;
  const permitted = (p) => p.maturity === 'all' && (!p.folders || p.folders.includes('Downloads'));
  const owner = (p) => p.role === 'admin' && p.pin;
  const rules = (p) => store.rows('following', p.id).map(([, r]) => r);
  const save = (r) => store.put('following', r.owner, titleKey(r), r);
  const pending = new Map();
  let running = false;

  function current(r) {
    return !signal.aborted && store.read('following', r.owner, titleKey(r))?.revision === r.revision;
  }
  function status(r, fields) {
    if (!current(r)) return;
    save({ ...store.read('following', r.owner, titleKey(r)), ...fields });
  }
  async function check(r) {
    const p = auth.profiles.get(r.owner);
    if (!p || !current(r) || p.maturity !== 'all' || r.mode === 'request') return;
    const authorize = () => {
      requireValue(current(r) && auth.profiles.get(p.id) === p, 409, 'Following changed.');
      return p;
    };
    let snapshot;
    const ctx = {
      p,
      body: {},
      authorize,
      approved: approvals && r.approved === true,
      library: () => (snapshot ??= libraryFor(store, index, metadata, p)),
    };
    const d = await detail(ctx, r.kind, r.id);
    authorize();
    const seasons = [];
    if (d.kind === 'tv') {
      const available = d.seasons.filter((s) => s.number === r.season || (r.future && s.number > r.season));
      for (const row of available.slice(-12)) {
        seasons.push(await seasonData(ctx, d, row.number));
        authorize();
      }
    }
    const now = Date.now();
    const slots = schedule(d, seasons, r);
    const upcoming = slots.filter((s) => s.at > now).slice(0, 32);
    const aired = slots.filter((s) => s.at <= now);
    const owned = ctx.library().titles.get(titleKey(r))?.files ?? [];
    const missing = aired.filter(
      (slot) =>
        !owned.some((f) => (!slot.season || (f.season === slot.season && f.episode === slot.episode)) && !f.expires)
    );
    const ended = ['Ended', 'Canceled'].includes(d.status);
    const base = {
      upcoming,
      ended,
      homeRelease: d.homeRelease,
      check: now,
      nextCheck: Math.max(now + 60000, Math.min(now + 6 * 3600000, upcoming[0]?.at ?? Infinity)),
    };
    if (!missing.length || r.mode === 'notify') {
      status(r, {
        ...base,
        skipped: 0,
        status: missing.length
          ? 'Released'
          : upcoming.length
            ? 'Following'
            : aired.length
              ? 'In Library'
              : ended
                ? 'Series complete'
                : 'Waiting for release dates',
      });
      return;
    }
    if (!imports.enabled || !permitted(p) || (!ctx.approved && !imports.allowed(p, r.kind))) {
      status(r, { ...base, status: 'Downloads paused' });
      return;
    }
    const episodeData = seasons.flatMap((s) => s.episodes);
    // Limit automatic work per title so a long backfill cannot monopolize the server.
    const batch = missing.slice(0, 2);
    const episodes = batch
      .filter((s) => s.season)
      .map((s) => episodeData.find((e) => e.season_number === s.season && e.episode_number === s.episode));
    status(r, { ...base, status: 'Preparing download' });
    let missed = 0;
    for (const ep of episodes.length ? episodes : [null]) {
      authorize();
      try {
        await transfers.acquire(ctx, d, { quality: r.quality, episodes: ep ? [ep] : [], automatic: true });
      } catch {
        missed++;
      }
    }
    const more = missing.length > batch.length;
    status(r, {
      ...base,
      skipped: missed,
      nextCheck: missed ? retryAt(batch[0].at, now) : more ? now + 60000 : base.nextCheck,
      status: missed ? 'Waiting for a matching copy' : more ? 'Adding to Library' : 'In Library',
    });
  }
  async function drain() {
    if (running) return;
    running = true;
    try {
      while (pending.size && !signal.aborted) {
        const [key, r] = pending.entries().next().value;
        pending.delete(key);
        try {
          await check(r);
        } catch {
          status(r, {
            check: Date.now(),
            nextCheck: Date.now() + 3600000,
            status: 'Schedule unavailable. Will retry.',
          });
        }
      }
    } finally {
      running = false;
    }
  }
  function enqueue(r) {
    pending.set(r.owner + '/' + titleKey(r), r);
    void drain().catch(() => {});
  }
  let next = 0;
  function refresh() {
    if (signal.aborted || next > Date.now()) return;
    next = Date.now() + 30000;
    for (const p of auth.profiles.values())
      if (p.maturity === 'all') {
        for (const r of rules(p)) if (r.mode !== 'request' && (!r.nextCheck || r.nextCheck <= Date.now())) enqueue(r);
      }
  }
  async function route({ body, p, authorize, ...rest }) {
    const c = body.change;
    const can = ['movie', 'tv'].filter((k) => imports.enabled && imports.allowed(p, k));
    const approval = approvals && permitted(p);
    if (c) {
      requireValue(['movie', 'tv'].includes(c.kind) && validId(c.id));
      const key = titleKey(c);
      const deciding = ['approve', 'deny'].includes(c.action);
      if (deciding) requireValue(owner(p) && validId(c.owner) && (approvals || c.action === 'deny'), 403);
      const id = deciding ? c.owner : p.id;
      const old = store.read('following', id, key);
      if (c.action !== 'follow') requireValue(old, 404, 'This title is no longer followed.');
      if (c.action === 'unfollow') store.put('following', id, key, null);
      else if (c.action === 'pin') save({ ...old, pin: !old.pin });
      else {
        let r;
        if (c.action === 'follow') {
          const download = c.download === true;
          const permitted = can.includes(c.kind);
          requireValue(
            !download || permitted || approval,
            403,
            'Set up a download source and check profile permissions first.'
          );
          const d = await detail({ p, body, authorize, ...rest }, c.kind, c.id);
          authorize();
          requireValue(
            old?.revision === store.read('following', id, key)?.revision,
            409,
            'This title changed. Refresh Following.'
          );
          requireValue(old || rules(p).length < 500, 409, 'Following limit reached.');
          r = {
            ...card(d),
            owner: id,
            web: true,
            pin: old?.pin ?? false,
            season: old?.season ?? (d.lastSeason || d.seasons[0]?.number || 1),
            mode: download ? (permitted ? 'download' : 'request') : 'notify',
            since: old && !(download && old.mode === 'notify') ? old.since : dayOf(),
            future: c.future !== false,
            backfill: c.backfill === true,
            quality: ['1080p', '4K'].includes(c.quality) ? c.quality : 'Auto',
            upcoming: old?.upcoming ?? [],
            homeRelease: d.homeRelease,
          };
        } else if (deciding) {
          requireValue(old.mode === 'request' && old.revision === c.revision, 409, 'Request expired.');
          r = { ...old, approved: c.action === 'approve', mode: c.action === 'approve' ? 'download' : 'notify' };
        } else {
          requireValue(['retry', 'refresh'].includes(c.action));
          r = { ...old };
        }
        Object.assign(r, {
          status: r.mode === 'request' ? 'Awaiting approval' : 'Checking release schedule…',
          check: 0,
          nextCheck: 0,
          revision: random(),
        });
        save(r);
        if (r.mode !== 'request') enqueue(r);
      }
    }
    const requests = owner(p)
      ? [...auth.profiles.values()].flatMap((user) =>
          rules(user)
            .filter((r) => r.mode === 'request')
            .map((r) => ({ ...r, requester: user.name }))
        )
      : [];
    const transfersForProfile = transfers.status({ p, user: rest.user }).transfers;
    return {
      rules: rules(p).map((r) => ({
        ...r,
        transfers: transfersForProfile
          .filter((t) => t.kind === r.kind && t.tmdbId === r.id && t.status === 'Downloading')
          .map((t) => ({ name: t.title, state: t.status, percent: t.percent })),
      })),
      requests,
      can,
      approvals: approval,
      paused: false,
    };
  }
  return { route, refresh };
}
