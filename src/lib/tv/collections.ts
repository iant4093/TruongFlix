import {
  groupsFor,
  identity,
  type Entry,
  type LibraryIndex,
  type List,
  type Preferences,
  type Rule,
} from '../library.ts';
import {
  action,
  folder,
  grid,
  id,
  line,
  link,
  refresh,
  text,
  type Page,
  type Reply,
  type Row,
  type TvApi,
} from './menu.ts';

export const newList = (label: string, params: Record<string, unknown> = {}): Row => ({
  ...action(label, 'library.create', params),
  ask: 'Collection name',
});
export function addToLists(api: TvApi, prefs: Preferences, key: string): Row {
  const lists = prefs.lists.filter((l) => l.owner === api.profile && !l.rule);
  return folder('Collections', [
    newList('New collection', { item: key }),
    ...lists.map((l) => {
      const included = l.members.includes(key);
      return action((included ? 'Remove from ' : 'Add to ') + l.name, 'library.member', {
        id: l.id,
        version: l.version,
        item: key,
        move: included ? 'remove' : 'add',
      });
    }),
  ]);
}

export function tile(item: Entry): Row {
  const base = {
    label: item.title,
    poster: item.poster || item.backdrop,
    badge: line(item.year, item.watched && 'Watched'),
    progress: item.progress,
  };
  return item.episodeRef
    ? { ...base, play: { type: 'episode', id: item.episodeRef, label: item.title, resume: item.watched ? 0 : -1 } }
    : { ...base, local: item.key };
}
const moveItem = (values: string[], key: string, move: unknown) => {
  const at = values.indexOf(key);
  const next = values.filter((k) => k !== key);
  if (move === 'add') next.push(key);
  else if (move === 'up' || move === 'down') next.splice(Math.max(0, at + (move === 'up' ? -1 : 1)), 0, key);
  return next;
};
export async function collectionMenu(api: TvApi, input: Page, prefs: Preferences): Promise<Reply> {
  const { view } = input;
  const save = async (list: List) => {
    if (!list.name) return api.fail('Enter a collection name');
    await api.post('/shelves/change', { change: { action: 'save', list } });
    return refresh('Collection saved', true);
  };
  if (view === 'library.create') {
    let rule: Rule | undefined;
    if (input.smart) {
      const section = input.section;
      const selection = await api.post<{ rule: Rule }>('/shelves/browse', { section, selections: input.filters ?? {} });
      rule = selection.rule;
      if (section === 'movies' || section === 'tv') rule.filter.kind = section === 'tv' ? 'tv' : 'movie';
    }
    return save({
      id: 0,
      version: 0,
      name: text(input.text, 80),
      owner: api.profile,
      description: '',
      members: input.item ? [text(input.item)] : [],
      shared: false,
      rule,
    });
  }
  if (view === 'library.collections') {
    const rows: Row[] = [
      newList('New collection'),
      newList('Save current filters as a smart collection', {
        filters: input.filters,
        section: input.section,
        smart: true,
      }),
    ];
    for (const l of prefs.lists)
      rows.push(link(line(l.name, l.rule && 'Smart', l.shared && 'Shared'), 'library.collection', { id: l.id }));
    return {
      title: 'Manage collections',
      rows,
      hint: 'For a smart collection, choose filters in Library options first.',
    };
  }
  const key = id(api, input.id);
  const list = prefs.lists.find((l) => l.id === key);
  if (!list) return api.fail('This collection is no longer available', 404);
  const own = list.owner === api.profile;
  const target = { id: key, version: list.version };
  const pinned = prefs.settings.pins.includes(key);
  if (input.version != null && input.version !== list.version)
    return api.fail('This collection changed. Refresh it and try again.', 409);
  if (view === 'library.pin') {
    const pins = prefs.settings.pins.filter((p) => p !== key);
    if (input.add === true) pins.push(key);
    await api.post('/shelves/change', { change: { action: 'settings', settings: { ...prefs.settings, pins } } });
    return refresh(input.add ? 'Pinned to Home' : 'Unpinned from Home', true);
  }
  if (view === 'library.update' || view === 'library.member') {
    if (!own || input.version !== list.version) return api.fail('You can only edit your own collections', 403);
    if (view === 'library.member') {
      const item = text(input.item);
      if (list.rule || !item || !['add', 'remove', 'cover', 'up', 'down'].includes(String(input.move)))
        return api.fail('Choose a manual collection');
      if (input.move === 'cover') return save({ ...list, cover: item });
      const members = moveItem(list.members, item, input.move);
      return save({ ...list, members, cover: list.cover && members.includes(list.cover) ? list.cover : undefined });
    }
    if (input.field === 'delete') {
      await api.post('/shelves/change', { change: { action: 'delete', ...target } });
      return { back: true, changed: true, message: 'Collection deleted' };
    }
    if (input.field === 'name') return save({ ...list, name: text(input.text, 80) });
    if (input.field === 'description') return save({ ...list, description: text(input.text, 600) });
    if (input.field === 'shared' && api.adult) return save({ ...list, shared: input.value === true });
    return api.fail('Unknown collection option');
  }
  if (view !== 'library.collection') return api.fail('Unknown collection');
  const [{ all }, index] = await Promise.all([
    api.get<{ all: Entry[] }>('/library'),
    api.get<LibraryIndex>('/shelves/index'),
  ]);
  const contents = groupsFor(
    all.map((i) => ({ ...i, facts: index.facts[identity(i)] })),
    [list],
    [],
    prefs.clips
  )[0].items;
  const rows: Row[] = [];
  const keys = contents.map(identity);
  if (keys.length) {
    rows.push({ label: 'Browse titles', group: grid(list.name, contents.map(tile)) });
    rows.push(
      action('Play all', 'queue.play', { keys }),
      action('Shuffle', 'queue.play', { keys, shuffle: true }),
      action('Add all to queue', 'queue.add', { keys })
    );
  }
  rows.push(action(pinned ? 'Unpin from Home' : 'Pin to Home', 'library.pin', { ...target, add: !pinned }));
  if (own) {
    const update = (label: string, field: string, value?: boolean) =>
      action(label, 'library.update', { ...target, field, value });
    if (!list.rule && keys.length)
      rows.push(
        folder(
          'Edit titles',
          contents.map((entry, i) => {
            const item = identity(entry);
            const change = (label: string, move: string) => action(label, 'library.member', { ...target, item, move });
            const options = [change('Use as cover', 'cover')];
            if (i) options.push(change('Move up', 'up'));
            if (i < keys.length - 1) options.push(change('Move down', 'down'));
            options.push(change('Remove from collection', 'remove'));
            return folder(entry.title, options);
          })
        )
      );
    rows.push(
      { ...update('Rename', 'name'), ask: 'Collection name' },
      { ...update('Edit description', 'description'), ask: 'Description' }
    );
    if (api.adult)
      rows.push(update(list.shared ? 'Make private' : 'Share with other profiles', 'shared', !list.shared));
    rows.push({
      ...update('Delete collection', 'delete'),
      confirm: 'Delete “' + list.name + '”? All media files will stay in your library.',
    });
  }
  const cover = contents.find((i) => identity(i) === list.cover) ?? contents[0];
  return {
    title: list.name,
    rows,
    header: {
      eyebrow: list.rule ? 'SMART COLLECTION' : 'COLLECTION',
      poster: cover?.poster,
      backdrop: cover?.backdrop,
      caption: line(contents.length + ' titles', list.shared ? 'Shared' : 'Private'),
      overview: list.description,
    },
    hint: 'Add titles from a movie, show or episode’s Library options.',
  };
}
