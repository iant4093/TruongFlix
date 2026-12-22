import type { RemoteTitle } from '../../remote/types';
import {
  identity,
  personKey,
  type Entry,
  type LibraryIndex,
  type Preferences,
  type QueueItem,
  type ShelfSettings,
} from '../library.ts';
import { chooseLanguage } from '../profileSync.ts';
import type { SyncReply } from '../profileSync';
import {
  action,
  folder,
  grid,
  id,
  line,
  link,
  refresh,
  text,
  current,
  type Page,
  type Reply,
  type Row,
  type TvApi,
} from './menu.ts';
import { enqueue } from './queue.ts';
import { addToLists, collectionMenu, tile } from './collections.ts';
import { metadataMenu } from './metadata.ts';

type Home = { all: Entry[]; shelves: { id: string; title: string }[] };
const toggle = <T>(items: T[], value: T, add: boolean) => {
  const next = items.filter((k) => k !== value);
  if (add) next.push(value);
  return next;
};

export async function libraryMenu(api: TvApi, input: Page): Promise<Reply> {
  const { view } = input;
  if (view === 'library.playback') {
    const patch: Record<string, unknown> = {};
    const scope = text(input.scope);
    if (input.quality) patch.playQuality = input.quality;
    if (input.style) patch.subStyle = input.style;
    if (input.speed) patch.speed = input.speed;
    if (scope && (input.kind === 'audio' || input.kind === 'sub')) {
      const { choices } = await api.get<SyncReply>('/sync');
      Object.assign(patch, chooseLanguage(scope, choices.languages?.[scope], input.kind, text(input.language, 24)));
    }
    if (!Object.keys(patch).length) return api.fail('Unknown preference');
    await api.post('/sync', { changes: patch });
    return { message: 'Playback preferences saved' };
  }
  if (view === 'library.manage') {
    const rows = [
      link('Manage collections', 'library.collections', { filters: input.filters, section: input.section }),
      link('Customise Home', 'library.shelves'),
      link('Library layout', 'library.layout', { section: input.section }),
      link('Favourite people', 'library.favorites'),
    ];
    if (!api.standalone) rows.push(link('Control computer playback', 'pc.state'));
    return { title: 'Manage library', rows };
  }
  if (view === 'library.layout' || view === 'library.style') {
    const section = input.section === 'movies' || input.section === 'tv' ? input.section : 'home';
    if (view === 'library.style') {
      if (!['layout', 'density', section + 'Mode'].includes(String(input.field))) return api.fail('Unknown layout');
      await api.post('/sync', { changes: { [String(input.field)]: input.value } });
      return refresh('Library layout saved', true);
    }
    const { choices } = await api.get<SyncReply>('/sync');
    const choice = (label: string, key: string, values: string[], selected?: string) =>
      folder(
        line(label, selected || values[0]),
        values.map((value) =>
          action(current(value, value === (selected || values[0])), 'library.style', { section, field: key, value })
        )
      );
    const mode = `${section}Mode` as const;
    return {
      title: 'Library layout',
      hint: 'Shared with your other devices',
      rows: [
        choice('Titles', 'layout', ['Posters', 'Landscape', 'List'], choices.layout),
        choice('Size', 'density', ['Normal', 'Small', 'Large'], choices.density),
        choice(
          section === 'movies' ? 'Movies' : section === 'tv' ? 'TV shows' : 'Home',
          mode,
          ['Shelves', 'All titles', 'Collections'],
          choices[mode]
        ),
      ],
    };
  }
  if (view === 'library.files' || view === 'library.optimize') {
    const item = text(input.item);
    const optimize = view === 'library.optimize';
    if (optimize && (!api.admin || ![480, 720].includes(Number(input.height))))
      return api.fail('Choose an available resolution', 403);
    const files = await api.post<QueueItem[]>('/shelves/files', {
      item,
      ...(optimize ? { height: input.height } : {}),
    });
    if (optimize) return refresh('Creating a compatible version');
    const rows: Row[] = files.map((file) => ({ label: file.label, play: file }));
    if (api.admin)
      rows.push(
        folder(
          'Create a compatible version',
          [480, 720].map((height) => ({
            ...action(height + 'p', 'library.optimize', { item, height }),
            confirm: 'Create a ' + height + 'p copy on the server? This uses additional disk space.',
          }))
        )
      );
    return { title: 'Versions and extras', rows };
  }
  if (view === 'library.info') {
    const index = await api.get<LibraryIndex>('/shelves/index');
    const facts = index.facts[text(input.item)];
    if (!facts) return api.fail('Details unavailable', 404);
    const rows: Row[] = [];
    for (const [name, entry] of Object.entries(facts)) {
      if (
        name === 'locations' ||
        entry === false ||
        entry == null ||
        entry === '' ||
        (Array.isArray(entry) && !entry.length)
      )
        continue;
      const label = name[0].toUpperCase() + name.slice(1).replace(/[A-Z]/g, (m) => ' ' + m.toLowerCase());
      const value = Array.isArray(entry)
        ? entry.join(', ')
        : entry === true
          ? 'Yes'
          : name === 'bytes'
            ? (Number(entry) / 1e9).toFixed(2) + ' GB'
            : String(entry);
      rows.push({ label: line(label, value), info: value });
    }
    return { title: 'Media information', rows };
  }
  if (view === 'library.reset') {
    await api.post('/shelves/change', { change: { action: 'reset', key: text(input.item) } });
    return refresh('Resume position cleared', true);
  }
  const prefs = await api.get<Preferences>('/shelves');
  const settings = prefs.settings;
  if (view.startsWith('library.meta')) return metadataMenu(api, input, prefs);
  if (view === 'library.shelves' || view === 'library.settings') {
    if (view === 'library.settings') {
      const next = { ...settings };
      const { field, change } = input;
      if (field === 'noHero' || field === 'portrait' || field === 'hideWatched') next[field] = input.value === true;
      else if (field === 'resumeDays') next.resumeDays = Number(input.value);
      else if (field === 'dismissed')
        next.dismissed = toggle(next.dismissed ?? [], text(input.item), input.value === true);
      else if (field === 'restore') next.dismissed = [];
      else if (field === 'reset') {
        next.order = [];
        next.hidden = [];
      } else if (field === 'shelf') {
        const { shelves } = await api.get<Home>('/library', { tv: 1 });
        const key = text(input.item);
        const order = shelves.map((s) => s.id);
        const at = order.indexOf(key);
        if (at < 0) return api.fail('This shelf has changed', 409);
        if (change === 'hide' || change === 'show') next.hidden = toggle(next.hidden, key, change === 'hide');
        else {
          order.splice(at, 1);
          order.splice(change === 'first' ? 0 : Math.max(0, at + (change === 'up' ? -1 : 1)), 0, key);
          next.order = order;
        }
      } else return api.fail('Unknown Home setting');
      await api.post('/shelves/change', { change: { action: 'settings', settings: next } });
      return refresh('Home updated', true);
    }
    return shelfMenu(api, settings);
  }
  if (view === 'library.favorite') {
    const person = {
      name: text(input.name, 198),
      id: input.id ? id(api, input.id) : undefined,
      profile: text(input.photo, 500),
    };
    await api.post('/shelves/change', { change: { action: 'favorite', person, add: input.add === true } });
    return refresh('Favourite people updated', true);
  }
  if (view === 'library.favorites') {
    return {
      title: 'Favourite people',
      hint: 'Choose a cast or crew member in Library options to add them.',
      rows: prefs.people.map((p) =>
        folder(p.name, [
          link('Find in library', 'library.person', { name: p.name }),
          action('Remove from favourites', 'library.favorite', { id: p.id, name: p.name, add: false }),
        ])
      ),
    };
  }
  if (view === 'library.person') {
    const person = text(input.name);
    const [{ all }, { keys }] = await Promise.all([
      api.get<Home>('/library'),
      api.post<{ keys: string[] }>('/shelves/browse', { person }),
    ]);
    const found = new Set(keys);
    return grid(person, all.filter((i) => found.has(i.key)).map(tile));
  }
  if (view !== 'library.title') return collectionMenu(api, input, prefs);
  const title = await api.get<RemoteTitle>('/title', { item: text(input.item) });
  const { item, play } = title;
  const episode = input.episode ? title.episodes.find((e) => e.id === input.episode) : undefined;
  if (input.episode && !episode) return api.fail('Episode unavailable', 404);
  const active = episode ? { type: 'episode', id: episode.id } : play;
  const key = episode ? 'episode-' + episode.id : identity(item);
  const rows: Row[] = [enqueue(key), addToLists(api, prefs, key)];
  if (!api.standalone && active) rows.push(action('Play on computer', 'pc.play', { id: active.id, type: active.type }));
  if (item.kind === 'tv') {
    const episodes = [
      action('Play all', 'queue.play', { keys: [identity(item)], episodes: 'all' }),
      action('Shuffle episodes', 'queue.play', { keys: [identity(item)], episodes: 'all', shuffle: true }),
      action('Add unwatched to queue', 'queue.add', { keys: [identity(item)], episodes: 'unwatched' }),
    ];
    if (episode)
      episodes.push(
        action('Play this season', 'queue.play', { keys: [identity(item)], episodes: 'all', season: episode.season })
      );
    rows.push(folder('Play episodes', episodes));
  }
  if (!episode) {
    rows.push(
      link('Versions and extras', 'library.files', { item: key }),
      link('Media information', 'library.info', { item: key })
    );
    const hidden = settings.dismissed?.includes(key);
    rows.push(
      action(hidden ? 'Restore to Continue Watching' : 'Hide from Continue Watching', 'library.settings', {
        field: 'dismissed',
        item: key,
        value: !hidden,
      })
    );
    rows.push({
      ...action('Reset progress', 'library.reset', { item: key }),
      confirm: 'Clear resume positions for ' + item.title + ' on this profile?',
    });
    const people = [...(title.people ?? []), ...(title.crew ?? [])];
    if (people.length)
      rows.push(
        folder(
          'Favourite cast and crew',
          people.map((p) => {
            const marked = prefs.people.some((f) => personKey(f) === personKey(p));
            return action(line(p.name, marked ? 'Remove from favourites' : 'Add to favourites'), 'library.favorite', {
              id: p.id,
              name: p.name,
              photo: p.photo,
              add: !marked,
            });
          })
        )
      );
    if (api.admin)
      rows.push(
        link('Edit metadata and artwork', 'library.meta', { item: key, matched: !!item.tmdbId && item.tmdbId > 0 })
      );
  }
  return {
    title: episode?.title || item.title,
    header: {
      poster: item.poster,
      backdrop: item.backdrop,
      eyebrow: 'LIBRARY OPTIONS',
      caption: episode
        ? line(item.title, 'S' + episode.season + ' E' + episode.episode)
        : line(item.year, ...item.genres),
    },
    rows,
  };
}

async function shelfMenu(api: TvApi, s: ShelfSettings): Promise<Reply> {
  const { shelves } = await api.get<Home>('/library', { tv: 1 });
  const setting = (label: string, field: string, value?: unknown) =>
    action(label, 'library.settings', { field, value });
  const rows: Row[] = [
    setting(s.noHero ? 'Show featured banner' : 'Hide featured banner', 'noHero', !s.noHero),
    setting(s.hideWatched ? 'Show watched titles' : 'Hide watched titles', 'hideWatched', !s.hideWatched),
    setting(s.portrait ? 'Use landscape shelves' : 'Use poster shelves', 'portrait', !s.portrait),
    folder(
      'Continue Watching history',
      [0, 7, 14, 30, 60, 90, 180, 365].map((days) =>
        setting(current(days ? days + ' days' : 'Always', (s.resumeDays || 0) === days), 'resumeDays', days)
      )
    ),
    setting('Restore hidden titles', 'restore'),
    setting('Reset shelf order and visibility', 'reset'),
  ];
  for (const [i, shelf] of shelves.entries()) {
    const hidden = s.hidden.includes(shelf.id);
    const edit = (label: string, change: string) =>
      action(label, 'library.settings', { field: 'shelf', item: shelf.id, change });
    const changes = [edit(hidden ? 'Show shelf' : 'Hide shelf', hidden ? 'show' : 'hide')];
    if (i) changes.push(edit('Move up', 'up'), edit('Move to top', 'first'));
    if (i + 1 < shelves.length) changes.push(edit('Move down', 'down'));
    rows.push(folder(line(shelf.title, hidden && 'Hidden'), changes));
  }
  return { title: 'Customise Home', rows, hint: 'Select a shelf to move or hide it.' };
}
