import type { CatalogDetail } from '../../types/browse';
import type { CatalogPage, PersonInfo, SearchResult } from '../../services/tmdb';
import type { EpisodeMetadata } from '../../services/db';
import type { FeedbackSignal } from '../../types/recommendations';
import type { RemoteItem, RemoteLibrary, RemotePlayable } from '../../remote/types';
import type { Following, Rule } from '../following';
import { catalogGenres } from '../catalogGenres.ts';
import {
  action,
  current,
  entry,
  folder,
  grid,
  id,
  line,
  link,
  page,
  prompt,
  refresh,
  text,
  type Page,
  type Reply,
  type Row,
  type TvApi,
} from './menu.ts';

type Detail = {
  detail: CatalogDetail;
  season: number;
  episodes: EpisodeMetadata[];
  complete: boolean;
  allowed: boolean;
  enabled: boolean;
  configured: boolean;
  upcoming: boolean;
};
type Feed = { title: string; items: SearchResult[] }[];
type Status = {
  job?: { id: string; message: string; confirm: boolean; done: boolean; verification?: string };
  transfers: { title: string; status: string; percent: number; tmdbId: number; kind: string }[];
};

const categories = [
  ['trending', 'Trending'],
  ['popular', 'Popular'],
  ['top', 'Top rated'],
  ['new', 'New releases'],
  ['upcoming', 'Coming soon'],
];
const labels = { movie: 'Movies', tv: 'TV shows' } as const;
const badge = (kind: string) => (kind === 'movie' ? 'Movie' : 'TV show');
const metadata = (item: SearchResult) =>
  line(badge(item.kind), item.year, item.voteAverage > 0 && item.voteAverage.toFixed(1) + ' / 10');
const ref = (item: Pick<SearchResult, 'id' | 'kind'>) => ({ kind: item.kind, id: item.id });
export function catalogRow(item: SearchResult): Row {
  return {
    ...link(item.title, 'catalog.title', ref(item)),
    poster: item.poster || item.backdrop,
    badge: line(badge(item.kind), item.year),
    note: metadata(item),
  };
}

function followingActions(item: Pick<Rule, 'kind' | 'id'>, state: Following): Row {
  const target = ref(item);
  const rule = state.rules.find((r) => r.id === item.id && r.kind === item.kind);
  const follow = (label: string, change: Record<string, unknown>) =>
    action(label, 'catalog.follow', { ...target, ...change });
  const rows: Row[] = [];
  if (rule) {
    if (rule.status) rows.push({ label: rule.status, info: line(rule.status, rule.quality, rule.mode) });
    rows.push(
      follow(rule.pin ? 'Unpin' : 'Pin to Home', { operation: 'pin' }),
      follow('Check now', { operation: 'refresh' })
    );
    if (rule.skipped) rows.push(follow('Retry missed releases', { operation: 'retry' }));
    if (rule.upcoming.length)
      rows.push(
        folder(
          'Upcoming',
          rule.upcoming.map((s) => ({ label: line(s.date, s.name), info: line(s.date, s.name) }))
        )
      );
    rows.push({ ...follow('Stop following', { operation: 'unfollow' }), confirm: 'Stop following this title?' });
  }
  rows.push(follow(current('Notify me when available', rule?.mode === 'notify'), { operation: 'follow' }));
  if (state.can.includes(item.kind) || state.approvals) {
    const prefix = state.can.includes(item.kind) ? 'Download' : 'Request';
    for (const quality of ['Auto', '1080p', '4K']) {
      rows.push(
        follow(
          current(
            line(prefix + ' new releases', quality),
            !!rule && rule.mode !== 'notify' && !rule.backfill && rule.quality === quality
          ),
          { operation: 'follow', download: true, quality }
        )
      );
    }
    if (item.kind === 'tv')
      rows.push({
        ...follow(prefix + ' missing and future episodes', { operation: 'follow', download: true, backfill: true }),
        confirm: prefix + ' all missing episodes too?',
      });
  }
  return folder(rule ? 'Following' : 'Follow', rows);
}

export async function catalogMenu(api: TvApi, input: Page): Promise<Reply> {
  if (!api.adult) api.fail('Catalog unavailable for this profile', 403);
  const view = input.view;
  if (view === 'catalog.home') {
    return {
      title: 'Discover',
      rows: [
        link('Movies', 'catalog.kind', { kind: 'movie' }),
        link('TV shows', 'catalog.kind', { kind: 'tv' }),
        prompt('Search movies and TV shows', 'catalog.search'),
        prompt('Find an actor or filmmaker', 'catalog.people'),
        link('My List', 'catalog.saved'),
        link('Following', 'catalog.following'),
        link('My ratings', 'catalog.ratings'),
        link('Server downloads', 'catalog.jobs'),
      ],
    };
  }
  if (view === 'catalog.saved') {
    const saved = await api.get<SearchResult[]>('/catalog/saved');
    return grid('My List', saved.slice(0, 500).map(catalogRow));
  }
  if (view === 'catalog.ratings') {
    const signals = await api.get<FeedbackSignal[]>('/catalog/ratings');
    return grid(
      'My ratings',
      signals.slice(0, 500).map(({ item, value }) => ({
        ...catalogRow(item),
        badge: { like: 'Liked', love: 'Loved', dislike: 'Disliked', hide: 'Hidden' }[value],
      }))
    );
  }
  if (view === 'catalog.people') {
    const people = await api.get<{ id: number; name: string; department?: string; profile?: string }[]>(
      '/catalog/people',
      { q: text(input.text, 100) }
    );
    return grid(
      'People',
      people.map((p) => ({
        ...link(p.name, 'catalog.person', { id: p.id, name: p.name }),
        poster: p.profile,
        badge: p.department ?? 'Person',
      }))
    );
  }
  if (view === 'catalog.person') {
    const personId = id(api, input.id);
    const { person, credits } = await api.get<{
      person: PersonInfo | null;
      credits: { item: RemoteItem; role: string }[];
    }>('/catalog/person', { id: personId, name: text(input.name) });
    const rows: Row[] = [link('Filmography', 'catalog.credits', { id: personId })];
    if (person?.biography) rows.push({ label: 'Biography', info: person.biography });
    const prefs = await api.get<{ people: { id?: number }[] }>('/shelves');
    const favorite = prefs.people.some((p) => p.id === personId);
    if (person)
      rows.push(
        action(favorite ? 'Remove from favorite people' : 'Add to favorite people', 'catalog.favorite', {
          id: personId,
          name: person.name,
          add: !favorite,
        })
      );
    if (credits.length)
      rows.push({
        label: 'In your library',
        group: grid(
          'In your library',
          credits.map(({ item, role }) => ({
            label: item.title,
            local: item.key,
            poster: item.poster,
            badge: String(item.year ?? ''),
            note: role,
          }))
        ),
      });
    return {
      title: person?.name || text(input.name),
      rows,
      header: {
        poster: person?.profile,
        caption: line(person?.birthday, person?.place_of_birth),
        overview: person?.biography,
        eyebrow: person?.known_for || 'Cast and crew',
      },
    };
  }
  if (view === 'catalog.favorite') {
    const personId = id(api, input.id);
    const { person } = await api.get<{ person: PersonInfo | null }>('/catalog/person', {
      id: personId,
      name: text(input.name),
    });
    if (!person || person.id !== personId) api.fail('Person unavailable', 404);
    await api.post('/shelves/change', {
      change: {
        action: 'favorite',
        person: { id: person.id, name: person.name, profile: person.profile },
        add: input.add === true,
      },
    });
    return refresh('Favorite people updated', true);
  }
  if (view === 'catalog.credits') {
    const items = await api.get<SearchResult[]>('/catalog/credits', { id: id(api, input.id) });
    return grid('Filmography', items.slice(0, 500).map(catalogRow));
  }
  if (view === 'catalog.search') {
    const q = text(input.text, 120);
    if (!q) api.fail('Enter a title');
    const results = await Promise.all(
      (['movie', 'tv'] as const).map((kind) => api.get<CatalogPage>('/catalog', { q, kind }))
    );
    const matches = results.flatMap((r) => r.items);
    matches.sort(
      (a, b) =>
        Number(b.title.toLowerCase() === q.toLowerCase()) - Number(a.title.toLowerCase() === q.toLowerCase()) ||
        (b.popularity || 0) - (a.popularity || 0)
    );
    return grid('Results for “' + q + '”', matches.map(catalogRow));
  }
  if (view === 'catalog.following') {
    const state = await api.get<Following>('/catalog/following');
    const rows: Row[] = state.rules.map((rule) => ({
      ...link(line(rule.title, rule.status), 'catalog.title', ref(rule)),
      note: rule.upcoming[0]?.name,
    }));
    for (const r of state.requests) {
      const decision = { ...ref(r), owner: r.owner, revision: r.revision };
      rows.push(
        folder(line(r.title, r.requester, 'Requested'), [
          action('Approve', 'catalog.follow', { ...decision, operation: 'approve' }),
          action('Decline', 'catalog.follow', { ...decision, operation: 'deny' }),
        ])
      );
    }
    return { title: 'Following', rows, hint: state.paused ? 'Automatic checks are paused on the server.' : undefined };
  }
  if (view === 'catalog.monitor') {
    const request = text(input.request, 80);
    const status =
      input.stream === true
        ? await api.post<{ verification?: string; message?: string }>('/catalog/stream/status', { request })
        : (await api.get<Status>('/catalog/status')).job;
    if (!status || ('id' in status && status.id !== request)) return { state: 'done' };
    const message = status.message;
    if (!status.verification)
      return {
        message,
        state: 'done' in status && status.done ? 'done' : 'confirm' in status && status.confirm ? 'confirm' : 'pending',
      };
    const origin = text(input.origin, 300);
    if (!/^https?:\/\/([a-z0-9.-]+|\[[a-f0-9:]+\])(:\d{1,5})?$/i.test(origin))
      return api.fail('Use a valid server address');
    const { default: qrcode } = await import('qrcode-generator');
    const qr = qrcode(0, 'M');
    qr.addData(origin + '/#verify=' + status.verification);
    qr.make();
    return { message, state: 'verify', image: qr.createDataURL(6, 24).split(',')[1] };
  }
  if (view === 'catalog.jobs') {
    const { job, transfers } = await api.get<Status>('/catalog/status');
    const rows: Row[] = [{ label: 'Refresh', command: 'refresh' }];
    if (job && !job.done) {
      if (job.confirm)
        rows.push({
          ...action('Confirm download', 'catalog.decision', { request: job.id, accept: true }),
          confirm: job.message,
        });
      rows.push(action('Cancel request', 'catalog.decision', { request: job.id, accept: false }));
    }
    for (const t of transfers)
      rows.push(link(line(t.title, t.status, t.percent + '%'), 'catalog.title', { id: t.tmdbId, kind: t.kind }));
    return {
      title: 'Server downloads',
      monitor: job && !job.done && !job.confirm ? job.id : undefined,
      rows,
      hint: job?.message ?? (!transfers.length ? 'No current downloads.' : ''),
    };
  }
  if (view === 'catalog.decision') {
    await api.post('/catalog/decision', { request: text(input.request), accept: input.accept === true });
    return refresh('Download request updated');
  }
  const kind = input.kind;
  if (kind !== 'movie' && kind !== 'tv') api.fail('Choose movies or TV shows');
  const title = labels[kind];
  if (view === 'catalog.kind') {
    const rows: Row[] = [link('For you', 'catalog.feed', { kind })];
    for (const [list, name] of categories) rows.push(link(name, 'catalog.list', { kind, list }));
    rows.push(
      folder(
        'Genres',
        catalogGenres(kind).map((genre) => link(genre, 'catalog.list', { kind, genre, list: 'discover' }))
      )
    );
    rows.push(prompt('Release year', 'catalog.list', { kind, list: 'discover', filter: 'year' }));
    rows.push(
      folder(
        'Minimum rating',
        [9, 8, 7, 6, 5].map((rating) =>
          link(rating + ' / 10 and up', 'catalog.list', { kind, rating, list: 'discover' })
        )
      )
    );
    rows.push(
      folder(
        'Original language',
        Object.entries({
          en: 'English',
          fr: 'French',
          es: 'Spanish',
          zh: 'Chinese',
          ja: 'Japanese',
          ko: 'Korean',
          de: 'German',
          hi: 'Hindi',
          pt: 'Portuguese',
          it: 'Italian',
          vi: 'Vietnamese',
        }).map(([language, name]) => link(name, 'catalog.list', { kind, language, list: 'discover' }))
      )
    );
    if (kind === 'tv') rows.push(link('Limited series', 'catalog.list', { kind, list: 'discover', limited: '1' }));
    return { title, rows };
  }
  if (view === 'catalog.feed') {
    const feed = await api.get<Feed>('/catalog/discover', { kind });
    if (!feed.length)
      return grid(
        title + ' · Popular',
        (await api.get<CatalogPage>('/catalog', { kind, list: 'popular' })).items.map(catalogRow)
      );
    return {
      title: 'For you',
      rows: feed.slice(0, 20).map((s) => ({ label: s.title, group: grid(s.title, s.items.map(catalogRow)) })),
    };
  }
  if (view === 'catalog.list') {
    const year = input.filter === 'year' ? Number(input.text) : undefined;
    if (year != null && (!Number.isInteger(year) || year < 1880 || year > 2100))
      api.fail('Choose a year between 1880 and 2100');
    const n = input.number == null ? 1 : id(api, input.number);
    const list = text(input.list);
    const filters = {
      kind,
      list,
      genre: text(input.genre),
      language: text(input.language),
      year,
      limited: text(input.limited),
      rating: input.rating ? Number(input.rating) : undefined,
      similar: input.similar ? Number(input.similar) : undefined,
    };
    const data = await api.get<CatalogPage>('/catalog', { ...filters, page: n });
    const name =
      filters.genre || (filters.similar ? 'More like this' : categories.find((c) => c[0] === list)?.[1]) || title;
    return {
      ...grid(line(name, 'Page ' + n), data.items.map(catalogRow)),
      next: n < data.pages ? { ...input, number: n + 1 } : undefined,
      previous: n > 1 ? { ...input, number: n - 1 } : undefined,
    };
  }
  const target = entry(api, input);
  if (view === 'catalog.save') {
    await api.post('/catalog/saved', { ...target, value: input.value === true });
    return refresh('My List updated', true);
  }
  if (view === 'catalog.rate') {
    await api.post('/catalog/ratings', { ...target, value: input.value ?? null });
    return { back: true, message: 'Rating updated' };
  }
  if (view === 'catalog.follow') {
    await api.post('/catalog/following', {
      change: {
        ...target,
        action: text(input.operation),
        download: input.download === true,
        quality: text(input.quality) || 'Auto',
        backfill: input.backfill === true,
        owner: input.owner,
        revision: input.revision,
      },
    });
    return { back: true, changed: true, message: 'Following updated' };
  }
  if (view === 'catalog.trailer') {
    const source = await api.post<{ videoUrl: string; audioUrl?: string }>('/catalog/trailer', {
      ...target,
      progressive: true,
    });
    if (source.audioUrl || !source.videoUrl.startsWith('/trailer/'))
      api.fail('A compatible trailer is unavailable', 404);
    return { trailer: source.videoUrl };
  }
  if (view === 'catalog.request') {
    const selection = {
      ...target,
      season: input.season,
      episode: input.episode,
      fullSeason: input.pack === true,
      quality: input.quality,
    };
    if (input.stream === true)
      return {
        play: await api.post<RemotePlayable>('/catalog/stream', {
          ...selection,
          request: text(input.request, 80) || crypto.randomUUID(),
        }),
      };
    await api.post('/catalog/request', selection);
    return { redirect: page('catalog.jobs'), message: 'Request sent to server' };
  }
  if (view !== 'catalog.title') api.fail('Unknown catalog action');
  const matches = (r: Pick<SearchResult, 'id' | 'kind'>) => r.id === target.id && r.kind === kind;
  const [data, library, saved, ratings, following] = await Promise.all([
    api.get<Detail>('/catalog/title', { ...target, season: input.season }),
    api.get<RemoteLibrary>('/library'),
    api.get<SearchResult[]>('/catalog/saved'),
    api.get<FeedbackSignal[]>('/catalog/ratings'),
    api.get<Following>('/catalog/following'),
  ]);
  const d = data.detail;
  const owned = library.all.find((item) => item.kind === kind && item.tmdbId === target.id);
  const rows: Row[] = [];
  if (owned) rows.push({ label: 'Open in your library', local: owned.key });
  if (d.imdbId && !data.upcoming && data.allowed && data.enabled && data.configured) {
    const quality = (season?: number, episode?: number, pack?: boolean) => {
      const picks: Row[] = [];
      for (const res of ['1080p', '4K']) {
        const selection = { ...target, season, episode, pack, quality: res };
        if (!pack) picks.push(action('Stream    ' + res, 'catalog.request', { ...selection, stream: true }));
        picks.push({
          ...action('Download on server    ' + res, 'catalog.request', selection),
          confirm: 'Download ' + d.title + ' in ' + res + ' on the server?',
        });
      }
      return picks;
    };
    if (kind === 'movie') rows.push(folder('Stream or download', quality()));
    else {
      if (d.seasons.length > 1)
        rows.push(
          folder(
            'Seasons',
            d.seasons.map((s) =>
              link(current(s.name, s.number === data.season), 'catalog.title', { ...target, season: s.number })
            )
          )
        );
      const episodes: Row[] = data.episodes.map((ep) =>
        folder(line('E' + ep.episode_number, ep.title), quality(data.season, ep.episode_number))
      );
      if (data.complete) episodes.unshift(folder('Download season', quality(data.season, undefined, true)));
      if (episodes.length) rows.push(folder('Season ' + data.season, episodes));
    }
  }
  const inList = saved.some(matches);
  const rating = ratings.find((f) => matches(f.item))?.value;
  rows.push(action('Watch trailer', 'catalog.trailer', target));
  rows.push(action(inList ? 'Remove from My List' : 'Add to My List', 'catalog.save', { ...target, value: !inList }));
  rows.push(
    folder(
      'Rate this title',
      Object.entries({
        love: 'Love it',
        like: 'Like',
        dislike: 'Dislike',
        hide: 'Hide from suggestions',
        clear: 'Clear rating',
      }).map(([value, label]) =>
        action(current(label, rating === value), 'catalog.rate', { ...target, value: value === 'clear' ? null : value })
      )
    )
  );
  rows.push(followingActions(target, following));
  rows.push(link('More like this', 'catalog.list', { ...target, similar: target.id }));
  if (d.cast?.length)
    rows.push(
      folder(
        'Cast and crew',
        d.cast
          .filter((c) => c.id)
          .map((c) => link(line(c.name, c.job || c.character), 'catalog.person', { id: c.id, name: c.name }))
      )
    );
  if (d.overview)
    rows.push({
      label: 'About this title',
      info: [d.tagline, d.overview, line(d.language, d.status, d.releaseDate)].filter(Boolean).join('\n\n'),
    });
  return {
    title: d.title,
    header: {
      poster: d.poster,
      backdrop: d.backdrop,
      caption: line(metadata(d), d.certification, d.runtime && d.runtime + ' min'),
      eyebrow: d.genres.join('   ·   '),
      overview: d.overview,
    },
    rows,
  };
}
