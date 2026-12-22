import type { Options, Preferences } from '../library';
import {
  action,
  folder,
  grid,
  line,
  link,
  refresh,
  text,
  type Page,
  type Reply,
  type Row,
  type TvApi,
} from './menu.ts';

const fields = {
  title: 'Title',
  sortTitle: 'Sort title',
  overview: 'Overview',
  genres: 'Genres',
  year: 'Release year',
  tags: 'Tags',
  edition: 'Edition',
};
export async function metadataMenu(api: TvApi, input: Page, prefs: Preferences): Promise<Reply> {
  if (!api.admin) return api.fail('Admin profile required', 403);
  const item = text(input.item);
  const view = input.view;
  const art = { ...prefs.art[item] };
  if (view === 'library.meta') {
    const rows: Row[] = Object.entries(fields).map(([field, label]) => {
      const stored = prefs.edits?.[item]?.[field as keyof typeof fields];
      const name = Array.isArray(stored) ? stored.join(', ') : String(stored ?? '');
      const update = {
        ...action('Edit ' + label.toLowerCase(), 'library.meta.edit', { item, field }),
        ask: label + (['genres', 'tags'].includes(field) ? ' (comma separated)' : ''),
      };
      return stored
        ? folder(line(label, name.slice(0, 64)), [
            update,
            action('Clear override', 'library.meta.edit', { item, field, clear: true }),
          ])
        : update;
    });
    if (input.matched) {
      rows.push(link('Change artwork', 'library.meta.art', { item }));
      rows.push({
        ...action('Refresh metadata', 'library.meta.refresh', { item }),
        confirm: 'Refresh this title’s metadata for all profiles?',
      });
    }
    rows.push(action('Import local metadata', 'library.meta.local', { item }));
    return { title: 'Edit metadata', rows, hint: 'Library edits affect all profiles.' };
  }
  if (view === 'library.meta.art') {
    const options = await api.get<Options>('/shelves/artwork', { item });
    const rows: Row[] = [];
    for (const field of ['poster', 'backdrop', 'logo'] as const) {
      const name = field[0].toUpperCase() + field.slice(1);
      if (options[field]?.length)
        rows.push({
          label: name,
          group: grid(
            name,
            options[field].map((url, i) => ({
              ...action(name + ' ' + (i + 1), 'library.meta.select', { item, field, url }),
              poster: url,
              badge: url === art[field] ? 'Current' : '',
            }))
          ),
        });
      if (art[field]) rows.push(action('Reset ' + field, 'library.meta.select', { item, field, clear: true }));
    }
    return { title: 'Artwork', rows };
  }
  if (view === 'library.meta.select') {
    const field = input.field;
    if (field !== 'poster' && field !== 'backdrop' && field !== 'logo') return api.fail('Unknown artwork type');
    if (input.clear) delete art[field];
    else {
      const options = await api.get<Options>('/shelves/artwork', { item });
      const url = text(input.url, 800);
      if (!options[field]?.includes(url)) return api.fail('Artwork changed. Refresh and try again.', 409);
      art[field] = url;
    }
    await api.post('/shelves/change', { change: { action: 'art', key: item, art } });
  } else if (view === 'library.meta.edit') {
    const field = text(input.field);
    if (!Object.hasOwn(fields, field)) return api.fail('Unknown metadata field');
    const value = text(input.text, field === 'overview' ? 12000 : 300);
    const next = input.clear
      ? null
      : field === 'year'
        ? Number(value)
        : field === 'tags' || field === 'genres'
          ? value
              .split(',')
              .map((t) => t.trim())
              .filter(Boolean)
          : value;
    await api.post('/shelves/change', { change: { action: 'edit', keys: [item], patch: { [field]: next } } });
  } else if (view === 'library.meta.local' || view === 'library.meta.refresh') {
    await api.post('/shelves/change', {
      change: view === 'library.meta.local' ? { action: 'local', key: item } : { action: 'refresh', keys: [item] },
    });
  } else return api.fail('Unknown metadata action');
  return refresh('Metadata updated', true);
}
