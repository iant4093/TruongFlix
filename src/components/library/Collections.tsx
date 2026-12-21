import Field from './Field';
import { useMemo, useState } from 'react';
import { Check, Image, Layers, Pin, Play, Plus, Shuffle, SlidersHorizontal, Trash2, X } from 'lucide-react';
import { formatDuration } from '../../lib/format';
import {
  identity,
  indexEntries,
  members,
  shuffled,
  type Entry,
  type Franchise,
  type List,
  type Rule,
} from '../../lib/library';
import type { CollectionPart } from '../../types/media';
import Artwork from '../common/Artwork';
import { usePanelBack, Panel, useLibrary, useTask } from './Provider';
import { FilterDialog } from './Filters';
import Order from './Order';
import { newList } from './Actions';

export type Group = {
  key: string;
  name: string;
  items: Entry[];
  list?: List;
  franchise?: Franchise;
  missing?: CollectionPart[];
  art?: string | null;
};
export function groupsFor(items: Entry[], lists: List[], franchises: Franchise[], clips: Entry[] = []) {
  const index = indexEntries([...items, ...clips]);
  const groups: Group[] = lists.map((list) => {
    const contents = members(list, items, index);
    return {
      key: 'list-' + list.id,
      name: list.name,
      items: contents,
      list,
      art: index.get(list.cover ?? '')?.backdrop ?? index.get(list.cover ?? '')?.poster,
    };
  });
  const series = new Map<number, Entry[]>();
  const meta = new Map(franchises.map((f) => [f.id, f]));
  for (const item of items) {
    const id = item.facts?.collection;
    if (!id) continue;
    if (!series.has(id)) series.set(id, []);
    series.get(id)!.push(item);
  }
  for (const [id, owned] of series) {
    const franchise = meta.get(id) ?? { id, name: owned[0].facts?.franchise ?? 'Collection', parts: [] };
    const order = new Map(franchise.parts.map((p, n) => [p.tmdb_id, n]));
    const titleIds = new Set(owned.map((i) => i.tmdbId));
    owned.sort(
      (a, b) =>
        (order.get(a.tmdbId ?? 0) ?? Infinity) - (order.get(b.tmdbId ?? 0) ?? Infinity) || (a.year ?? 0) - (b.year ?? 0)
    );
    groups.push({
      key: 'series-' + id,
      name: franchise.name,
      items: owned,
      franchise,
      art: franchise.art,
      missing: franchise.parts.filter((p) => !titleIds.has(p.tmdb_id)),
    });
  }
  return groups;
}
export function Collections({
  groups,
  show,
  create,
}: {
  groups: Group[];
  show: (g: Group) => void;
  create: () => void;
}) {
  const lib = useLibrary();
  const sections: [string, Group[]][] = [
    ['My collections', groups.filter((g) => g.list && !g.list.rule && g.list.owner === lib?.profile)],
    ['Smart collections', groups.filter((g) => g.list?.rule && g.list.owner === lib?.profile)],
    ['Shared with me', groups.filter((g) => g.list && g.list.owner !== lib?.profile)],
    ['Movie franchises', groups.filter((g) => g.franchise).sort((a, b) => b.items.length - a.items.length)],
  ];
  return (
    <div className="space-y-10">
      {sections.map(([name, rows], n) =>
        !n || rows.length ? (
          <section key={name}>
            <div className="mb-4 flex items-center justify-between gap-2">
              <h2 className="text-lg font-bold sm:text-2xl">{name}</h2>
              {!n && (
                <button className="nf-btn-ghost max-sm:!px-3" disabled={!lib?.ready} onClick={create}>
                  <Plus size={16} />
                  New collection
                </button>
              )}
            </div>
            {!rows.length && (
              <p className="text-sm text-white/60">
                Choose “Add to collection” on a title, or save filters from All titles.
              </p>
            )}
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 2xl:grid-cols-5">
              {rows.map((g) => (
                <button
                  key={g.key}
                  data-collection={g.key}
                  onClick={() => show(g)}
                  className="group relative aspect-video overflow-hidden rounded-lg bg-nf-raised text-left"
                >
                  {g.art || g.items.length < 3 ? (
                    <Artwork
                      src={g.art ?? g.items[0]?.backdrop ?? g.items[0]?.poster}
                      alt=""
                      className="absolute inset-0 size-full"
                    />
                  ) : (
                    <div className="absolute inset-0 grid grid-cols-3">
                      {g.items.slice(0, 3).map((i) => (
                        <Artwork key={i.key} src={i.poster ?? i.backdrop} alt="" className="h-full w-full" />
                      ))}
                    </div>
                  )}
                  <span className="absolute inset-0 flex flex-col justify-end bg-gradient-to-t from-black via-black/45 to-transparent p-3 group-hover:from-black/80 sm:p-4">
                    <span className="line-clamp-2 break-words text-sm font-bold sm:text-lg">{g.name}</span>
                    <span className="mt-1 flex items-center gap-1.5 text-xs text-white/80">
                      {g.list?.rule ? <SlidersHorizontal size={13} /> : <Layers size={13} />}
                      {g.items.length} {g.items.length === 1 ? 'title' : 'titles'}
                      {g.list?.shared ? ' · Shared' : ''}
                    </span>
                  </span>
                </button>
              ))}
            </div>
          </section>
        ) : null
      )}
    </div>
  );
}

export function ListEditor({
  initial,
  items,
  close,
  done,
}: {
  initial: List;
  items: Entry[];
  close: () => void;
  done: (id?: number) => void;
}) {
  const lib = useLibrary()!;
  const dismiss = usePanelBack(close);
  const [draft, set] = useState(initial);
  const [confirm, ask] = useState(false);
  const dismissConfirm = usePanelBack(() => ask(false), confirm);
  const [filters, edit] = useState(false);
  const [query, search] = useState('');
  const { busy, issue, run } = useTask();
  const index = useMemo(() => indexEntries(items), [items]);
  const matches = useMemo(() => members(draft, items, index), [items, index, draft]);
  const selections = new Set(draft.members);
  const patch = (changes: Partial<List>) => set({ ...draft, ...changes });
  const add = (id: string) =>
    patch({
      members: selections.has(id) ? draft.members.filter((k) => k !== id) : [...draft.members, id],
      cover: draft.cover === id ? undefined : draft.cover,
    });
  const cover = (id: string) => patch({ cover: draft.cover === id ? undefined : id });
  const save = () =>
    run(async () => {
      const next = await lib.save({ action: 'save', list: draft });
      dismiss(() => done(draft.id || next.lists.find((l) => l.owner === lib.profile)?.id));
    });
  const rule = (r?: Rule) => {
    patch({ rule: r });
    edit(false);
  };
  const smart = draft.rule;
  const canShare = lib.unrestricted && !smart?.filter.location;
  return (
    <Panel
      managed
      large
      title={draft.id ? 'Edit collection' : smart ? 'Save smart collection' : 'New collection'}
      close={close}
      footer={
        <>
          {draft.id > 0 && (
            <button
              className="nf-btn-ghost mr-auto text-red-300"
              aria-label="Delete collection"
              onClick={() => ask(true)}
            >
              <Trash2 size={16} />
            </button>
          )}
          <button className="nf-btn-ghost" onClick={close}>
            Cancel
          </button>
          <button className="nf-btn-play" disabled={busy || !draft.name.trim()} onClick={save}>
            Save
          </button>
        </>
      }
    >
      <div className="space-y-4">
        <Field
          className="nf-input w-full"
          maxLength={80}
          aria-label="Collection name"
          placeholder="Collection name"
          value={draft.name}
          change={(name) => patch({ name })}
        />
        <Field
          className="nf-input w-full"
          maxLength={600}
          aria-label="Description"
          placeholder="Description (optional)"
          value={draft.description}
          change={(description) => patch({ description })}
        />
        <div className="flex flex-wrap gap-2">
          {(canShare || draft.shared) && (
            <button
              className="nf-btn-ghost"
              aria-pressed={draft.shared}
              onClick={() => patch({ shared: !draft.shared })}
            >
              {draft.shared && <Check size={16} />}Share with other profiles
            </button>
          )}
          {(smart || (!draft.id && !draft.members.length)) && (
            <button className="nf-btn-ghost" onClick={() => edit(true)}>
              <SlidersHorizontal size={16} />
              {smart ? 'Edit smart filters' : 'Use smart filters'}
            </button>
          )}
        </div>
        {smart ? (
          <p className="text-sm text-white/70">{matches.length} titles · Updates automatically</p>
        ) : (
          <>
            <Field
              type="search"
              className="nf-input w-full"
              maxLength={120}
              aria-label="Find titles"
              value={query}
              change={search}
              placeholder="Search your library to add titles"
            />
            {!!query && (
              <div className="max-h-52 overflow-auto">
                {items
                  .filter((i) => i.title.toLowerCase().includes(query.toLowerCase()))
                  .slice(0, 80)
                  .map((i) => (
                    <button
                      className="flex w-full items-center gap-3 rounded-lg p-2 text-left hover:bg-white/10"
                      key={i.key}
                      aria-pressed={selections.has(identity(i))}
                      onClick={() => add(identity(i))}
                    >
                      {selections.has(identity(i)) ? <Check size={16} /> : <Plus size={16} />}
                      {i.title} {i.year}
                    </button>
                  ))}
              </div>
            )}
            <Order
              ids={draft.members}
              change={(members) => patch({ members })}
              render={(id) => {
                const i = index.get(id);
                return (
                  <div className="flex items-center gap-1">
                    <span className="min-w-0 flex-1 truncate text-sm">{i?.title ?? 'Unavailable title'}</span>
                    {i && (
                      <button
                        className="nf-circle-btn size-9"
                        aria-pressed={draft.cover === id}
                        aria-label={'Use artwork from ' + i.title}
                        title="Use as cover"
                        onClick={() => cover(id)}
                      >
                        <Image size={15} />
                      </button>
                    )}
                    <button className="nf-circle-btn size-9" aria-label={'Remove ' + i?.title} onClick={() => add(id)}>
                      <X size={15} />
                    </button>
                  </div>
                );
              }}
            />
          </>
        )}
        {!!matches.length && (
          <div>
            <p className="mb-2 text-sm text-white/65">Cover artwork</p>
            <div className="flex gap-2 overflow-x-auto p-1">
              <button
                className="h-16 w-28 shrink-0 rounded-md bg-white/10 text-xs aria-pressed:ring-2"
                aria-pressed={!draft.cover}
                onClick={() => patch({ cover: undefined })}
              >
                Automatic
              </button>
              {matches.slice(0, 32).map((i) => (
                <button
                  key={i.key}
                  className="h-16 w-28 shrink-0 overflow-hidden rounded-md aria-pressed:ring-2 aria-pressed:ring-white"
                  aria-label={'Cover · ' + i.title}
                  aria-pressed={identity(i) === draft.cover}
                  onClick={() => cover(identity(i))}
                >
                  <Artwork src={i.backdrop ?? i.poster} alt="" className="size-full" />
                </button>
              ))}
            </div>
          </div>
        )}
        {issue}
      </div>
      {filters && (
        <FilterDialog
          items={items}
          initial={smart?.filter ?? {}}
          close={() => edit(false)}
          apply={(filter) => rule({ ...(smart ?? { sort: 'Title', desc: false }), filter })}
        />
      )}
      {confirm && (
        <Panel
          managed
          title="Delete collection?"
          close={() => ask(false)}
          priority={140}
          footer={
            <>
              <button className="nf-btn-ghost" onClick={() => ask(false)}>
                Cancel
              </button>
              <button
                className="nf-btn-red"
                disabled={busy}
                onClick={() =>
                  run(async () => {
                    await lib.save({ action: 'delete', id: draft.id, version: draft.version });
                    dismissConfirm(() => dismiss(() => done()));
                  })
                }
              >
                Delete
              </button>
            </>
          }
        >
          Your files and viewing history will stay in the library.{issue}
        </Panel>
      )}
    </Panel>
  );
}

export function CollectionHeader({
  group,
  edit,
  missing,
}: {
  group: Group;
  edit: (l: List) => void;
  missing?: (p: CollectionPart) => void;
}) {
  const lib = useLibrary()!;
  const { issue, busy, run } = useTask();
  const list = group.list;
  const settings = lib.prefs.settings;
  const id = list?.id ?? 0;
  const pinned = settings.pins.includes(id);
  const start = (random: boolean) =>
    run(async () => {
      const keys = group.items.map(identity);
      const queue = await lib.client.queue({ keys: random ? shuffled(keys) : keys });
      if (!queue.length) throw Error('No playable files available.');
      lib.play(queue);
    });
  const pin = () =>
    run(() =>
      lib.save({
        action: 'settings',
        settings: { ...settings, pins: pinned ? settings.pins.filter((k) => k !== id) : [...settings.pins, id] },
      })
    );
  return (
    <div className="mb-6 space-y-3">
      <div className="text-sm text-white/65">
        {group.items.length} owned · {group.items.filter((i) => i.watched).length} watched{' '}
        {group.missing?.length ? '· ' + group.missing.length + ' missing ' : ''} ·{' '}
        {formatDuration(group.items.reduce((sum, i) => sum + (i.facts?.minutes ?? i.runtime ?? 0), 0) * 60)}
      </div>
      {list?.description && <p className="max-w-2xl break-words text-white/80">{list.description}</p>}
      <div className="flex flex-wrap gap-2">
        {group.items.length > 0 && (
          <>
            <button className="nf-btn-play" disabled={busy} onClick={() => start(false)}>
              <Play size={17} fill="currentColor" />
              Play all
            </button>
            <button className="nf-btn-ghost" disabled={busy} onClick={() => start(true)}>
              <Shuffle size={16} />
              Shuffle
            </button>
          </>
        )}
        {list && (
          <button className="nf-btn-ghost" disabled={busy} aria-pressed={pinned} onClick={pin}>
            <Pin size={16} />
            {pinned ? 'Unpin' : 'Pin to Library'}
          </button>
        )}
        {list?.owner === lib.profile && (
          <button className="nf-btn-ghost" onClick={() => edit(list)}>
            Edit collection
          </button>
        )}
        {group.franchise && (
          <button
            className="nf-btn-ghost"
            onClick={() => edit({ ...newList(lib.profile), name: group.name, members: group.items.map(identity) })}
          >
            Save custom order
          </button>
        )}
      </div>
      {!!group.missing?.length && (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm text-white/60">Missing</span>
          {group.missing.map((p) => (
            <button key={p.tmdb_id} className="nf-btn-ghost" disabled={!missing} onClick={() => missing?.(p)}>
              {p.title}
            </button>
          ))}
        </div>
      )}
      {issue}
    </div>
  );
}
