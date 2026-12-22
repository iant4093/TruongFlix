import { createTrailers } from './trailers.mjs';
import { catalogGenres } from '../src/lib/catalogGenres.ts';
import { createFeed } from '../src/services/discovery/createFeed.ts';
import { discoverySources } from '../src/services/discovery/discoverySources.ts';
import { trainingFor } from '../src/services/discovery/profile.ts';
import { rank, rankMore } from '../src/services/discovery/rank.ts';
import { createVideoTransfers } from './videoTransfers.mjs';
import { createFollowing } from './following.mjs';
import { titleKey, successor } from '../src/lib/following.ts';
import { createScores } from './scores.mjs';
import { card } from './metadata.mjs';
import { dayOf, random, requireValue, validId } from './state.mjs';

const kindOf = (kind) => {
  requireValue(kind === 'movie' || kind === 'tv');
  return kind;
};
const idOf = (value) => {
  const n = Number(value);
  requireValue(validId(n));
  return n;
};
const homeRows = (rows) =>
  rows.map(({ key, title, reasons, items }) => ({ key, title, reasons, items: items.slice(0, 32) }));
export function createCatalog(shared) {
  const { store, metadata, auth, signal } = shared;
  const scores = createScores(shared);
  const { imports } = shared;
  const transfers = createVideoTransfers(shared);
  const following = createFollowing(shared, transfers, detail, seasonData);
  const { tmdb, enabled } = metadata;
  const cursors = new Map(),
    trailers = createTrailers(shared);
  const sources = discoverySources(tmdb);
  const discover = createFeed({
    preview: sources.preview,
    getCatalogDetail: tmdb.getCatalogDetail,
    readDiscoveryCache: async (key) => store.read('discover', 0, key),
    writeDiscoveryCache: async (key, items) => {
      if (!signal.aborted) store.put('discover', 0, key, { items, time: Date.now() }, 192);
    },
    enrichDiscoveryHistory: async (profile, item) => {
      if (!signal.aborted) store.put('enriched', profile, titleKey(item), card(item), 256);
    },
  });
  const values = (area, p) => store.rows(area, p.id).map(([, v]) => v);
  function revoke({ user, profile }) {
    transfers.revoke({ user, profile });
    trailers.revoke({ user, profile });
    for (const [key, v] of cursors) if (v.user === user || v.p.id === profile) cursors.delete(key);
  }
  function sweep() {
    transfers.sweep();
    following.refresh();
    trailers.sweep();
    for (const [key, v] of cursors) if (v.until < Date.now()) cursors.delete(key);
  }
  const close = () => {
    cursors.clear();
    trailers.close();
  };

  async function home(kind, ctx) {
    if (!enabled) return [];
    const { user, p, library, authorize } = ctx;
    const lib = library();
    const history = store.db
      .prepare('SELECT id,seconds,day FROM history WHERE profile=? AND hidden=0 ORDER BY day DESC LIMIT 4000')
      .all(p.id)
      .flatMap((r) => {
        const f = lib.files.get(r.id);
        if (!f) return [];
        const t = lib.title(f.key);
        return [
          {
            kind: t.item.kind,
            tmdbId: t.item.tmdbId,
            title: t.item.title,
            day: r.day,
            seconds: r.seconds,
            duration: f.duration,
            genres: t.item.genres,
            overview: t.item.overview,
            people: t.people.map((c) => c.name),
            year: t.item.year,
            season: f.season,
          },
        ];
      });
    const { training, owned, suppressed } = trainingFor(
      kind,
      history,
      values('ratings', p),
      values('saved', p),
      lib.all
    );
    let pools = [],
      timer,
      active = true;
    const valid = () => {
      try {
        return active && !signal.aborted && authorize() === p;
      } catch {
        return false;
      }
    };
    try {
      await Promise.race([
        discover(p.id, kind, training, valid, (rows) => {
          pools = rows;
        }),
        new Promise((resolve) => {
          timer = setTimeout(resolve, 5500);
        }),
      ]);
      authorize();
    } finally {
      active = false;
      clearTimeout(timer);
    }
    const input = { kind, name: p.name, seeds: training, owned, suppressed, pools, today: dayOf() };
    const rows = rank(input);
    if (!rows.length) return [];
    const cursor = random();
    const read = sources.homeContinuation(input, rows, () => cursors.has(cursor), {
      more: async (next, previous) => rankMore({ ...input, pools: next }, previous),
    });
    if (cursors.size >= 12) cursors.delete(cursors.keys().next().value);
    cursors.set(cursor, { p, user, kind, read, step: 0, until: Date.now() + 3600000 });
    return homeRows(rows).map((r, i) => (i ? r : { ...r, cursor }));
  }
  async function more(kind, ctx) {
    const { query, p, user } = ctx;
    const s = cursors.get(query.cursor),
      step = Number(query.step);
    requireValue(
      s && s.kind === kind && s.p === p && s.user === user && s.until > Date.now(),
      410,
      'Refresh Home to keep browsing.'
    );
    if (step === s.step && s.last) return s.last;
    requireValue(step === s.step + 1 && s.last?.more !== false);
    const batch = await s.read();
    ctx.authorize();
    s.step = step;
    s.until = Date.now() + 3600000;
    return (s.last = { rows: homeRows(batch.rows), more: batch.more });
  }
  function local(ctx, kind, id) {
    return ctx.library().titles.get(kind + ':' + id);
  }
  async function detail(ctx, kind, id) {
    if (enabled)
      return tmdb.getCatalogDetail({
        kind,
        id,
        title: '',
        year: null,
        overview: '',
        poster: null,
        backdrop: null,
        voteAverage: 0,
      });
    const t = local(ctx, kind, id);
    requireValue(t, 404, 'This title is unavailable.');
    const seasons = [...new Set(t.ordered.map((f) => f.season).filter(Boolean))].map((number) => ({
      number,
      name: 'Season ' + number,
      count: t.ordered.filter((f) => f.season === number).length,
    }));
    return {
      ...card(t.item),
      seasons,
      imdbId: t.item.imdbId ?? '',
      certification: t.item.certification ?? '',
      runtime: t.item.runtime,
      cast: [...t.people.map((c) => ({ ...c, character: c.role })), ...t.crew.map((c) => ({ ...c, job: c.role }))],
      status: t.item.status ?? '',
    };
  }
  async function seasonData(ctx, d, n) {
    if (!n || !d.seasons.some((s) => s.number === n)) return { episodes: [], complete: false };
    if (enabled) return tmdb.getCatalogSeason(d, n);
    return {
      complete: false,
      episodes: local(ctx, d.kind, d.id)
        .ordered.filter((f) => f.season === n)
        .map((f) => ({
          season_number: n,
          episode_number: f.episode,
          title: f.episodeName || f.label,
          runtime: Math.round(f.duration / 60) || null,
          air_date: null,
        })),
    };
  }
  async function browse(q, ctx) {
    const kind = kindOf(q.kind),
      term = (q.q ?? '').trim(),
      page = idOf(q.page ?? 1);
    requireValue(term.length <= 120 && page <= 500);
    const list = ['top', 'new', 'upcoming', 'popular', 'discover'].includes(q.list) ? q.list : 'trending';
    const genre = q.genre || undefined,
      language = q.language || undefined,
      year = q.year ? idOf(q.year) : undefined,
      rating = q.rating ? idOf(q.rating) : undefined;
    requireValue(
      (!genre || catalogGenres(kind).includes(genre)) &&
        (!language || /^[a-z]{2}$/.test(language)) &&
        (!year || (year >= 1880 && year <= 2100)) &&
        (!rating || rating <= 10)
    );
    if (!enabled) return { items: [], pages: 1 };
    const result =
      q.similar && !term
        ? await tmdb.getRecommendations(kind, idOf(q.similar), page)
        : await tmdb.getCatalog(kind, list, page, term, {
            genre,
            language,
            year,
            rating,
            limited: kind === 'tv' && q.limited === '1',
          });
    ctx.authorize();
    return { ...result, items: result.items.filter((i) => i.title && (i.poster || i.backdrop)) };
  }
  async function feedback(path, ctx) {
    const { p, body, method } = ctx;
    const ratings = path === '/catalog/ratings';
    if (method === 'GET') return values(ratings ? 'ratings' : 'saved', p);
    const kind = kindOf(body.kind),
      id = idOf(body.id);
    const value = body.value;
    requireValue(
      ratings ? value === null || ['love', 'like', 'dislike', 'hide'].includes(value) : typeof value === 'boolean'
    );
    const item = value ? card(await detail(ctx, kind, id)) : { kind, id };
    ctx.authorize();
    if (ratings) store.put('ratings', p.id, titleKey(item), value ? { item, value } : null, 5000);
    else {
      metadata.save(p, item, value);
      const match = local(ctx, kind, id);
      if (match) store.put('listed', p.id, match.item.key, value ? true : null);
    }
    return { ok: true };
  }

  async function route(path, ctx) {
    const { user, p, body, query, method } = ctx;
    const q = method === 'GET' ? query : body;
    auth.rateLimit(user, 'catalog', 240, 60000);
    if (path === '/catalog/person') {
      const id = q.id ? idOf(q.id) : null,
        name = (q.name ?? '').trim().slice(0, 200);
      requireValue(id || name);
      const credits = ctx
        .library()
        .values.flatMap((t) => {
          const person = [...t.people, ...t.crew].find((c) =>
            id && c.id ? c.id === id : c.name.toLowerCase() === name.toLowerCase()
          );
          return person ? [{ item: t.item, role: person.role ?? '' }] : [];
        })
        .sort((a, b) => (b.item.year ?? 0) - (a.item.year ?? 0));
      const person = enabled && p.maturity === 'all' ? await tmdb.getPerson({ id, name }).catch(() => null) : null;
      return { person, credits };
    }
    if (path === '/scores') {
      const kind = kindOf(q.kind),
        id = idOf(q.id);
      const t = local(ctx, kind, id);
      requireValue((p.maturity === 'all' && !p.folders) || (t && t.item.key === q.item), 404);
      auth.rateLimit(user, 'scores', 40, 60000);
      const response = await scores(kind, id, t?.item);
      ctx.authorize();
      return response;
    }
    requireValue(p.maturity === 'all', 403, 'Catalog unavailable for this profile.');
    if (path === '/catalog/saved' || path === '/catalog/ratings') return feedback(path, ctx);
    if (path === '/catalog/following') return following.route(ctx);
    if (['/catalog/status', '/catalog/decision', '/catalog/stream/status', '/catalog/stream/cancel'].includes(path))
      return transfers.action(path, ctx);
    if (path === '/catalog/auto-check') return { count: 0 };
    if (path === '/catalog/discover') return home(kindOf(q.kind), ctx);
    if (path === '/catalog/discover/more') return more(kindOf(q.kind), ctx);
    if (path === '/catalog/people')
      return enabled && q.q?.trim().length >= 2 ? tmdb.searchPeople(q.q.slice(0, 100)) : [];
    if (path === '/catalog/credits') {
      if (!enabled) return [];
      const id = idOf(q.id);
      return (await Promise.all(['movie', 'tv'].map((k) => tmdb.getPersonTitles(k, { id, name: '' })))).flat();
    }
    if (path === '/catalog') return browse(q, ctx);
    const kind = kindOf(q.kind),
      id = idOf(q.id);
    if (path === '/catalog/logo')
      return { logo: enabled ? await tmdb.getCatalogLogo(kind, id) : (local(ctx, kind, id)?.item.logo ?? null) };
    if (path === '/catalog/trailer') return trailers.grant(ctx, kind, id, local(ctx, kind, id));
    if (['/catalog/title', '/catalog/request', '/catalog/stream'].includes(path)) {
      const d = await detail(ctx, kind, id);
      const season = kind === 'tv' ? idOf(q.season ?? d.seasons[0]?.number ?? 1) : 0;
      const data = await seasonData(ctx, d, season);
      const episodes = data.episodes.filter(
        (e) => !enabled || (e.air_date && (e.airTime != null ? e.airTime <= Date.now() : e.air_date <= dayOf()))
      );
      const complete = data.complete && !!episodes.length && episodes.length === data.episodes.length;
      const upcoming = kind === 'movie' && !!d.releaseDate && d.releaseDate > dayOf();
      if (method === 'GET')
        return {
          detail: d,
          season,
          episodes,
          complete,
          allowed: imports.allowed(p, kind),
          enabled: true,
          configured: imports.enabled,
          upcoming,
        };
      auth.rateLimit(user, 'video-request', 16, 60000);
      const stream = path === '/catalog/stream',
        pack = body.fullSeason === true;
      requireValue(!upcoming && (!pack || (season && complete && !stream)), 409, 'Choose an available release.');
      if (stream)
        requireValue(typeof body.request === 'string' && body.request.length > 0 && body.request.length < 120);
      const selection = !season || pack ? episodes : episodes.filter((ep) => ep.episode_number === idOf(body.episode));
      const result = await transfers.acquire(ctx, d, { episodes: selection, quality: body.quality, stream, pack });
      if (!stream) return result;
      return { type: result.type, id: result.id, label: result.label, resume: -1, sourceQuality: body.quality };
    }
    requireValue(false, 409, 'No download source is configured on this server.');
  }
  async function next(ctx, s) {
    if (!imports.enabled || !s.f.importKey || s.f.type !== 'episode' || !s.f.expires || !imports.allowed(ctx.p, 'tv'))
      return { message: 'You’re caught up' };
    const d = await detail(ctx, 'tv', s.f.local.tmdbId);
    const slot = successor(d, s.f.season, s.f.episode);
    if (!slot) return { message: 'You’re caught up' };
    const data = await seasonData(ctx, d, slot.season);
    const ep = data.episodes.find(
      (e) =>
        e.episode_number === slot.episode &&
        e.air_date &&
        (e.airTime != null ? e.airTime <= Date.now() : e.air_date <= dayOf())
    );
    if (!ep) return { message: 'You’re caught up' };
    const quality = ctx.body.quality || s.f.importKey.split('/').pop();
    const result = await transfers.acquire(ctx, d, { episodes: [ep], quality, stream: true });
    return { ready: { id: result.id, label: result.label } };
  }
  return { route, revoke, sweep, refresh: sweep, close, trailer: trailers.resource, next };
}
