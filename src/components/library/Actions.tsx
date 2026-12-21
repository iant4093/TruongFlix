import { ListStart, ListEnd, EyeOff, RotateCcw, PenLine } from 'lucide-react';
import { requestQueue } from '../../lib/videoQueue';
import Versions from './Versions';
import Metadata from './Metadata';
import Field from './Field';
import { useEffect, useState, type ReactNode } from 'react';
import { Check, Ellipsis, Heart, Images, ListPlus, Plus, Shuffle } from 'lucide-react';
import {
  identity,
  personKey,
  type Art,
  type Entry,
  type List,
  type Options,
  type Person,
  type QueueRequest,
  type Rule,
} from '../../lib/library';
import { errorMessage } from '../../lib/errors';
import TitleMenu, { titleMenuItem } from '../common/TitleMenu';
import { usePanelBack, Panel, useLibrary, useTask } from './Provider';
import { pill } from './Filters';

export function FavoritePerson({ person }: { person: Person }) {
  const lib = useLibrary();
  const { run, busy, issue } = useTask();
  if (!lib?.ready) return null;
  const hit = lib.prefs.people.some((p) => personKey(p) === personKey(person));
  return (
    <div className="mt-3">
      <button
        className="nf-btn-ghost"
        aria-pressed={hit}
        disabled={busy}
        onClick={() => run(() => lib.save({ action: 'favorite', person, add: !hit }))}
      >
        <Heart size={16} fill={hit ? 'currentColor' : 'none'} />
        {hit ? 'Favorited' : 'Favorite'}
      </button>
      {issue}
    </div>
  );
}
export function newList(owner: number, rule?: Rule): List {
  return { id: 0, version: 0, owner, name: '', description: '', members: [], shared: false, rule };
}

export function Membership({ item, close }: { item: Entry; close: () => void }) {
  const lib = useLibrary()!;
  const { busy, issue, run } = useTask();
  const [name, set] = useState('');
  const id = identity(item);
  const lists = lib.prefs.lists.filter((l) => l.owner === lib.profile && !l.rule);
  const change = (list: List) =>
    run(async () => {
      const members = list.members.includes(id) ? list.members.filter((k) => k !== id) : [...list.members, id];
      await lib.save({ action: 'save', list: { ...list, members, cover: list.cover === id ? undefined : list.cover } });
      set('');
    });
  return (
    <Panel
      title="Add to collection"
      close={close}
      footer={
        <button className="nf-btn-play" onClick={close}>
          Done
        </button>
      }
    >
      <p className="mb-3 text-white/70">{item.title}</p>
      {lists.map((l) => (
        <button
          key={l.id}
          disabled={busy}
          className={titleMenuItem}
          aria-pressed={l.members.includes(id)}
          onClick={() => change(l)}
        >
          <span className="grid size-5 shrink-0 place-items-center rounded border border-white/40">
            {l.members.includes(id) && <Check size={16} />}
          </span>
          <span className="truncate">{l.name}</span>
        </button>
      ))}
      <form
        className="mt-4 flex items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (name.trim()) void change({ ...newList(lib.profile), name });
        }}
      >
        <Field
          aria-label="New collection name"
          className="nf-input min-w-0 flex-1"
          maxLength={80}
          value={name}
          placeholder="New collection name"
          change={set}
        />
        <button className="nf-btn-ghost" disabled={busy || !name.trim()}>
          <Plus size={16} />
          Create
        </button>
      </form>
      {issue}
    </Panel>
  );
}

function ArtworkPicker({ item, close }: { item: Entry; close: () => void }) {
  const lib = useLibrary()!;
  const key = identity(item);
  const [art, set] = useState<Art>(lib.prefs.art[key] ?? {});
  const [field, choose] = useState<keyof Art>('poster');
  const [data, loaded] = useState<Options>();
  const [error, fail] = useState('');
  const { busy, issue, run } = useTask();
  useEffect(() => {
    let live = true;
    void lib.client
      .artwork(key)
      .then((d) => {
        if (live) loaded(d);
      })
      .catch((e) => {
        if (live) fail(errorMessage(e));
      });
    return () => {
      live = false;
    };
  }, [key, lib.client]);
  return (
    <Panel
      title="Change artwork"
      close={close}
      large
      footer={
        <>
          <button className="mr-auto text-sm text-white/70" onClick={() => set({})}>
            Reset all to automatic
          </button>
          <button
            className="nf-btn-play"
            disabled={busy}
            onClick={() =>
              run(async () => {
                await lib.save({ action: 'art', key, art });
                close();
              })
            }
          >
            Save
          </button>
        </>
      }
    >
      <p className="mb-4 text-sm text-white/70">{item.title} · Changes apply to all profiles.</p>
      <div className="mb-4 flex gap-2">
        {(['poster', 'backdrop', 'logo'] as const).map((f) => (
          <button
            key={f}
            aria-pressed={f === field}
            className={pill(f === field) + ' capitalize'}
            onClick={() => choose(f)}
          >
            {f}s
          </button>
        ))}
      </div>
      {error ? (
        <p role="alert">{error}</p>
      ) : !data ? (
        <p role="status">Finding artwork…</p>
      ) : (
        <div
          className={
            'grid gap-3 p-1 ' + (field === 'poster' ? 'grid-cols-3 sm:grid-cols-5' : 'grid-cols-2 sm:grid-cols-3')
          }
        >
          {[undefined, ...data[field]].map((url, index) => (
            <button
              key={url ?? 'default'}
              aria-pressed={url === art[field]}
              aria-label={url ? field + ' ' + index : 'Automatic'}
              className={
                'relative grid place-items-center overflow-hidden rounded-md bg-white/10 text-sm font-semibold aria-pressed:ring-2 aria-pressed:ring-white ' +
                (field === 'poster' ? 'aspect-[2/3]' : 'aspect-video')
              }
              onClick={() => set({ ...art, [field]: url })}
            >
              {url ? (
                <img
                  src={url.replace('/w1280/', '/w500/')}
                  loading="lazy"
                  alt=""
                  className={'absolute inset-0 size-full ' + (field === 'logo' ? 'object-contain p-3' : 'object-cover')}
                />
              ) : (
                'Automatic'
              )}
              {url === art[field] && (
                <Check size={21} className="absolute right-1 top-1 rounded-full bg-white p-1 text-black" />
              )}
            </button>
          ))}
        </div>
      )}
      {issue}
    </Panel>
  );
}

function ShuffleShow({ item, season, close }: { item: Entry; season?: number | null; close: () => void }) {
  const lib = useLibrary()!;
  const { run, busy, issue } = useTask();
  const dismiss = usePanelBack(close);
  const options: [string, QueueRequest['episodes'], number?][] = [
    ['Entire series', 'all'],
    ['Unwatched episodes', 'unwatched'],
    ['Watched episodes', 'watched'],
  ];
  if (season != null) options.splice(1, 0, [season === 0 ? 'Specials' : 'Season ' + season, 'all', season]);
  return (
    <Panel managed title="Shuffle episodes" close={close}>
      <p className="mb-2 text-white/65">{item.title}</p>
      {options.map(([label, episodes, season]) => (
        <button
          className={titleMenuItem}
          key={label}
          disabled={busy}
          onClick={() =>
            run(async () => {
              const queue = await lib.client.queue({ keys: [identity(item)], episodes, season });
              if (!queue.length) throw Error('No playable episodes match this choice.');
              dismiss(() => lib.play(queue));
            })
          }
        >
          <Shuffle size={16} />
          {label}
        </button>
      ))}
      {issue}
    </Panel>
  );
}

export function TitleActions({
  item,
  season,
  children,
}: {
  item: Entry;
  season?: number | null;
  children?: ReactNode;
}) {
  const lib = useLibrary();
  const [panel, set] = useState<'versions' | 'list' | 'art' | 'shuffle' | 'metadata' | 'reset' | 'hide'>();
  const { run, busy, issue } = useTask();
  const dismissed = lib?.prefs.settings.dismissed ?? [];
  const key = identity(item);
  const hidden = dismissed.includes(key);
  const close = () => set(undefined);
  if (!lib?.ready && !children) return null;
  return (
    <>
      <TitleMenu label="More actions" trigger={<Ellipsis size={20} />} className="nf-circle-btn size-11">
        {lib?.ready && (
          <>
            <button role="menuitem" className={titleMenuItem} onClick={() => set('list')}>
              <ListPlus size={16} />
              Add to collection
            </button>
            <button role="menuitem" className={titleMenuItem} onClick={() => requestQueue(item, true)}>
              <ListStart size={16} />
              Play next
            </button>
            <button role="menuitem" className={titleMenuItem} onClick={() => requestQueue(item)}>
              <ListEnd size={16} />
              Add to queue
            </button>
            <button role="menuitem" className={titleMenuItem} onClick={() => set('hide')}>
              <EyeOff size={16} />
              {hidden ? 'Restore to' : 'Hide from'} Continue Watching
            </button>
            <button role="menuitem" className={titleMenuItem} onClick={() => set('reset')}>
              <RotateCcw size={16} />
              Reset progress
            </button>
            {lib.client.files && (
              <button role="menuitem" className={titleMenuItem} onClick={() => set('versions')}>
                <ListPlus size={16} />
                Extras and versions
              </button>
            )}
            {lib.admin && (
              <button role="menuitem" className={titleMenuItem} onClick={() => set('metadata')}>
                <PenLine size={16} />
                Edit metadata
              </button>
            )}
            {item.kind === 'tv' && (
              <button role="menuitem" className={titleMenuItem} onClick={() => set('shuffle')}>
                <Shuffle size={16} />
                Shuffle episodes
              </button>
            )}
            {lib.admin && !!item.tmdbId && item.tmdbId > 0 && (
              <button role="menuitem" className={titleMenuItem} onClick={() => set('art')}>
                <Images size={16} />
                Change artwork
              </button>
            )}
            {children && <div role="separator" className="my-1 border-t border-white/10" />}
          </>
        )}
        {children}
      </TitleMenu>
      {panel === 'versions' && <Versions item={item} close={close} />}
      {panel === 'metadata' && <Metadata items={[item]} close={close} />}
      {(panel === 'reset' || panel === 'hide') && lib && (
        <Panel
          title={panel === 'reset' ? 'Reset progress?' : 'Continue Watching'}
          close={close}
          footer={
            <>
              <button className="nf-btn-ghost" onClick={close}>
                Cancel
              </button>
              <button
                className="nf-btn-play"
                disabled={busy}
                onClick={() =>
                  run(async () => {
                    if (panel === 'reset') await lib.save({ action: 'reset', key });
                    else
                      await lib.save({
                        action: 'settings',
                        settings: {
                          ...lib.prefs.settings,
                          dismissed: hidden ? dismissed.filter((k) => k !== key) : [...dismissed, key],
                        },
                      });
                    close();
                  })
                }
              >
                {panel === 'reset' ? 'Reset' : hidden ? 'Restore' : 'Hide'}
              </button>
            </>
          }
        >
          <h4 className="mb-2 font-semibold">{item.title}</h4>
          {panel === 'reset'
            ? 'Clear unfinished playback positions for this profile? Completed titles and watch history will stay intact.'
            : hidden
              ? 'Show this title when it has something to resume.'
              : 'Hide this title for this profile and keep your progress. Restore it in Customize Library.'}
          {issue}
        </Panel>
      )}
      {panel === 'list' && <Membership item={item} close={close} />}
      {panel === 'art' && <ArtworkPicker item={item} close={close} />}
      {panel === 'shuffle' && <ShuffleShow item={item} season={season} close={close} />}
    </>
  );
}
