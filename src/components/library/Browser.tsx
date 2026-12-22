import { useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { ArrowLeft, ChartColumn, Check, Ellipsis, Layers, Play, Shuffle, SlidersHorizontal } from 'lucide-react';
import {
  availableModes,
  empty,
  identity,
  inSection,
  results,
  shuffled,
  surprisePool,
  type Entry,
  type Layout,
  type LibraryIndex,
  type List,
  type Mode,
  type Person,
  type QueueItem,
  type Rule,
  type Section,
} from '../../lib/library';
import { formatBytes, formatDuration } from '../../lib/format';
import { errorMessage } from '../../lib/errors';
import type { CollectionPart } from '../../types/media';
import { useSectionState } from '../../lib/sectionMemory';
import { topDialogRoot } from '../../hooks/useModalDialog';
import { rowPosition } from '../../remote/scrollMemory';
import { editChoices, useProfileChoices } from '../../lib/profileStore';
import { useTvActive } from '../../lib/tvMode';
import Artwork from '../common/Artwork';
import Dropdown from '../common/Dropdown';
import PosterGrid from '../common/PosterGrid';
import { Slider, useItemsPerRow } from '../common/Slider';
import TitleMenu, { titleMenuItem } from '../common/TitleMenu';
import { usePanelBack, Panel, useLibrary, useTask } from './Provider';
import { FilterBar, FilterDialog } from './Filters';
import { CollectionHeader, Collections, groupsFor, ListEditor, type Group } from './Collections';
import { Customize, PeopleShelf, shelfPlan } from './Shelves';
import Statistics from './Statistics';
import { ListVideo, PenLine } from 'lucide-react';
import { useVideoQueue } from '../../lib/videoQueue';
import { queueKey } from '../../lib/library';
import { QueueContents } from './Queue';
import Field from './Field';
import Metadata from './Metadata';
import { newList } from './Actions';

type Props = {
  updated?: unknown;
  section: Section;
  items: Entry[];
  continuing: Entry[];
  hero: ReactNode;
  wide: (i: Entry, continuing: boolean) => ReactNode;
  top: (items: Entry[]) => ReactNode;
  open: (key: string) => void;
  person: (p: Person) => void;
  missing?: (part: CollectionPart) => void;
  menu?: (event: MouseEvent, i: Entry, open: () => void) => void;
  health?: () => void;
  downloads?: ReactNode;
  blocked?: boolean;
};
function remember<T>(store: Storage, key: string, fallback: T): T {
  try {
    return JSON.parse(store.getItem(key) ?? 'null') ?? fallback;
  } catch {
    return fallback;
  }
}
const modes: Mode[] = ['Shelves', 'All titles', 'Collections'];
const layouts: Layout[] = ['Posters', 'Landscape', 'List'];
const reset: Rule = { filter: {}, sort: 'Title', desc: false };

function PosterArt({ item: i, list = false }: { item: Entry; list?: boolean }) {
  return (
    <span
      data-tv-card=""
      className={'relative block aspect-[2/3] overflow-hidden rounded-md ' + (list ? 'w-12 shrink-0' : 'w-full')}
    >
      <Artwork
        src={i.poster ?? i.backdrop}
        alt=""
        fallbackTitle={i.title}
        className="size-full transition-transform group-hover:scale-105"
      />
      {i.watched && <Check size={20} className="absolute right-1 top-1 rounded-full bg-black/75 p-0.5" />}
    </span>
  );
}

function Poster({
  item: i,
  open,
  list = false,
  menu,
}: {
  menu?: Props['menu'];
  item: Entry;
  open: Props['open'];
  list?: boolean;
}) {
  const tags = [
    i.year,
    i.facts?.edition,
    i.runtime ? formatDuration(i.runtime * 60) : null,
    i.facts?.resolution,
    i.facts?.hdr,
    i.facts?.video,
    i.facts?.sound?.[0],
    i.facts?.bytes ? formatBytes(i.facts.bytes) : null,
  ].filter(Boolean);
  return (
    <button
      data-item-key={i.key}
      data-context-title={i.key}
      onContextMenu={(e) => menu?.(e, i, () => open(i.key))}
      aria-label={i.title}
      className={
        'group w-full min-w-0 rounded-md text-left ' +
        (list ? 'flex items-center gap-4 bg-white/[.035] p-2 pr-4 hover:bg-white/10' : 'block')
      }
      onClick={() => open(i.key)}
    >
      <PosterArt item={i} list={list} />
      <span className={'block min-w-0 flex-1 ' + (list ? '' : 'mt-2')}>
        <span className="block truncate text-sm font-semibold">{i.title}</span>
        <span className="block truncate text-xs text-white/60">
          {list ? tags.join(' · ') : [i.year, i.imdbRating ? '★ ' + i.imdbRating : null].filter(Boolean).join(' · ')}
        </span>
      </span>
      {list && (
        <span className="hidden text-sm text-white/70 sm:block">{i.imdbRating ? 'IMDb ' + i.imdbRating : ''}</span>
      )}
    </button>
  );
}

function Surprise({ items, close }: { items: Entry[]; close: () => void }) {
  const lib = useLibrary()!;
  const { run, busy, issue } = useTask();
  const dismiss = usePanelBack(close);
  const [selection, set] = useState<{ item: Entry; target: QueueItem }>();
  const [tried, mark] = useState(new Set<string>());
  const pick = (mode: string) =>
    run(async () => {
      const pool = shuffled(surprisePool(items, mode));
      const fresh = pool.filter((i) => !tried.has(i.key));
      const eligible = fresh.length ? [...fresh, ...pool.filter((i) => tried.has(i.key))] : pool;
      for (let start = 0; start < eligible.length; start += 64) {
        const batch = eligible.slice(start, start + 64);
        const [target] = await lib.client.queue({
          keys: batch.map(identity),
          episodes: mode === 'Random episode' ? 'one' : undefined,
          first: true,
        });
        const item = batch.find((i) => identity(i) === target?.key) ?? batch[0];
        if (target) {
          set({ item, target });
          mark(new Set([...(tried.has(item.key) ? [] : tried), item.key]));
          return;
        }
      }
      throw Error('No available files in this selection. Try another choice.');
    });
  const [mode, choose] = useState('Anything');
  useEffect(() => {
    void pick('Anything');
  }, []);
  const i = selection?.item;
  return (
    <Panel
      managed
      title="Surprise me"
      close={close}
      footer={
        <div className="grid w-full grid-cols-[auto_minmax(0,1fr)] gap-2 sm:flex sm:w-auto">
          {/* Keep D-pad focus on the footer while a replacement is loading. */}
          <button
            className="nf-btn-ghost aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
            aria-disabled={busy || undefined}
            onClick={() => pick(mode)}
          >
            <Shuffle size={16} />
            Pick another
          </button>
          <button
            className="nf-btn-play max-sm:!px-2 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
            disabled={!selection}
            aria-disabled={busy || undefined}
            onClick={() => !busy && selection && dismiss(() => lib.play([selection.target]))}
          >
            <Play size={16} fill="currentColor" />
            Play
          </button>
        </div>
      }
    >
      <div className="mb-5 flex items-center justify-between gap-3">
        <Dropdown
          ariaLabel="Pick from"
          value={mode}
          options={['Anything', ...availableModes]
            .filter((m) => m === 'Anything' || surprisePool(items, m).length > 0)
            .map((value) => ({ value, label: value }))}
          onChange={(m) => {
            if (!busy) {
              choose(m);
              set(undefined);
              void pick(m);
            }
          }}
        />
        {busy && (
          <span role="status" className="text-xs text-white/60">
            Choosing…
          </span>
        )}
      </div>
      <div aria-live="polite" className="flex items-center gap-4 sm:gap-6">
        <div className="w-[38%] max-w-[12rem] shrink-0">
          {i ? <PosterArt item={i} /> : <div className="aspect-[2/3] rounded-md bg-white/5" />}
        </div>
        {i && (
          <div className="min-w-0">
            <h3 className="text-lg font-bold leading-tight sm:text-2xl">{i.title}</h3>
            <p className="mt-2 text-sm text-white/70">
              {[i.year, i.runtime ? formatDuration(i.runtime * 60) : null, i.imdbRating ? '★ ' + i.imdbRating : null]
                .filter(Boolean)
                .join(' · ')}
            </p>
            {selection?.target.type === 'episode' && (
              <p className="mt-2 text-sm font-semibold">
                {selection.target.label.replace(i.title, '').replace(/^[ ·—-]+/, '')}
              </p>
            )}
            <p className="mt-2 text-xs text-white/60">{i.genres.slice(0, 3).join(' · ')}</p>
            <p className="mt-3 hidden text-sm leading-relaxed text-white/80 sm:line-clamp-5">{i.overview}</p>
          </div>
        )}
      </div>
      {i && <p className="mt-4 line-clamp-4 text-sm text-white/80 sm:hidden">{i.overview}</p>}
      {issue}
    </Panel>
  );
}
const initial: LibraryIndex = { facts: {}, franchises: [] };
export default function LibraryBrowser({
  updated,
  section,
  items,
  continuing,
  wide,
  top,
  hero,
  person,
  open,
  menu,
  downloads,
  blocked,
  health,
  missing,
}: Props) {
  const lib = useLibrary();
  const prefs = lib?.prefs ?? empty;
  const prefix = 'tf-library:' + (lib?.generation ?? 'local') + ':' + (lib?.profile ?? 'preview') + ':';
  const key = prefix + section;
  const [localMode, switchMode] = useState<Mode>(() => remember(localStorage, key, 'Shelves'));
  const [localRule, setRule] = useState<Rule>(() => remember(sessionStorage, key + '-rule', reset));
  const [localLayout, display] = useState<Layout>(() => remember(localStorage, prefix + 'layout', 'Posters'));
  const [localDensity, resize] = useState<string>(() => remember(localStorage, prefix + 'density', 'Normal'));
  const shared = useProfileChoices(s => s.owner === lib?.profile ? s.choices : undefined);
  const mode = shared?.[`${section}Mode`] ?? localMode;
  const rule = shared?.[`${section}Rule`] ?? localRule;
  const layout = shared?.layout ?? localLayout;
  const density = shared?.density ?? localDensity;
  const [index, setIndex] = useState(initial);
  const [err, error] = useState('');
  const [retry, refresh] = useState(0);
  const { run, busy, issue } = useTask();
  const [name, setName] = useState('');
  const tracks = useVideoQueue((s) => s.tracks);
  const [dialog, panel] = useState<'queue' | 'metadata' | 'filters' | 'stats' | 'custom' | 'surprise'>();
  const [edit, editor] = useState<List>();
  const [localDetail, showLocal] = useSectionState<string | undefined>(key + ':detail', undefined);
  const { detail, show } = lib?.route ?? { detail: localDetail, show: showLocal };
  const restore = useRef<{ y: number; label?: string | null; id: string }>();
  const backButton = useRef<HTMLButtonElement>(null);
  const per = useItemsPerRow();
  const tv = useTvActive();
  const client = lib?.client;
  // Batch updates from scans and multiple quick changes to watch state.
  const loaded = useRef(false);
  useEffect(() => {
    if (!client) return;
    let live = true;
    const timer = setTimeout(
      () => {
        void client
          .index()
          .then((data) => {
            if (live && data?.facts) {
              loaded.current = true;
              setIndex(data);
              error('');
            }
          })
          .catch((e) => {
            if (live) error(errorMessage(e));
          });
      },
      loaded.current ? 300 : 0
    );
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [client, items, updated, retry]);
  const all = useMemo(() => items.map((i) => ({ ...i, facts: index.facts[identity(i)] ?? i.facts })), [items, index]);
  const local = useMemo(() => all.filter((i) => inSection(i, section)), [all, section]);
  const clips = useMemo(() => prefs.clips?.filter((i) => inSection(i, section)) ?? [], [prefs.clips, section]);
  const groups = useMemo(
    () => groupsFor(local, prefs.lists, index.franchises, clips),
    [local, prefs.lists, index.franchises, clips]
  );
  const { rows, visible } = useMemo(
    () => shelfPlan(section, local, continuing, groups, prefs),
    [section, local, continuing, groups, prefs]
  );
  const group = groups.find((g) => g.key === detail);
  const row = visible.find((r) => r.id === detail);
  const browsing = !!detail;
  const shelves = !browsing && mode === 'Shelves';
  const showHero = shelves && !prefs.settings.noHero && !!hero;
  const filtered = useMemo(() => (mode === 'All titles' ? results(local, rule) : local), [local, rule, mode]);
  const grid = group?.items ?? row?.items ?? (browsing ? [] : filtered);
  const close = () => panel(undefined);
  const play = (keys: string[]) =>
    run(async () => {
      if (!lib) return;
      const queue: QueueItem[] = [];
      for (let n = 0; n < keys.length; n += 1000)
        queue.push(...(await lib.client.queue({ keys: keys.slice(n, n + 1000) })));
      if (!queue.length) throw Error('No playable files available.');
      close();
      lib.play(queue);
    });
  const showItem = (key: string) => (key.startsWith('episode-') ? void play([key]) : open(key));
  const managed = grid.filter((i) => !i.episodeRef);
  const dismissQueue = usePanelBack(close, dialog === 'queue');
  const change = (next: Mode) => {
    show(undefined);
    switchMode(next);
    editChoices({ [section+'Mode']: next });
    try {
      localStorage.setItem(key, JSON.stringify(next));
    } catch {
      /* session only */
    }
    window.scrollTo({ top: 0, behavior: 'instant' });
  };
  const select = (id: string) => {
    restore.current = { y: window.scrollY, label: document.activeElement?.getAttribute('aria-label'), id };
    show(id);
  };
  const goBack = () => show(undefined);
  useLayoutEffect(() => {
    if (detail) {
      window.scrollTo({ top: 0, behavior: 'instant' });
      backButton.current?.focus({ preventScroll: true });
    } else if (restore.current) {
      window.scrollTo({ top: restore.current.y, behavior: 'instant' });
      const { id, label } = restore.current;
      const buttons = [...document.querySelectorAll<HTMLButtonElement>('.tf-library button')];
      const target =
        buttons.find((b) => b.dataset.collection === id) ??
        buttons.find((b) => label && b.getAttribute('aria-label') === label) ??
        buttons.find((b) => b.matches('[data-browse-tab][aria-pressed="true"]'));
      target?.focus({ preventScroll: true });
      restore.current = undefined;
    }
  }, [detail]);
  useEffect(() => {
    if (!browsing || blocked) return;
    const escape = (e: KeyboardEvent) => {
      if (
        e.key !== 'Escape' ||
        e.defaultPrevented ||
        topDialogRoot() ||
        document.querySelector('[aria-haspopup][aria-expanded="true"]')
      )
        return;
      e.preventDefault();
      goBack();
    };
    window.addEventListener('keydown', escape, true);
    return () => window.removeEventListener('keydown', escape, true);
  }, [browsing, blocked]);
  const set = (r: Rule) => {
    setRule(r);
    editChoices({ [section+'Rule']: r });
    try {
      sessionStorage.setItem(key + '-rule', JSON.stringify(r));
    } catch {
      /* optional */
    }
  };
  const chooseLayout = (v: Layout) => {
    display(v);
    editChoices({layout:v});
    try {
      localStorage.setItem(prefix + 'layout', JSON.stringify(v));
    } catch {
      /* optional */
    }
  };
  const saveSmart = (r: Rule) => {
    if (!lib) return;
    const filter = { ...r.filter };
    if (section !== 'home') filter.kind = section === 'tv' ? 'tv' : 'movie';
    editor(newList(lib.profile, { ...r, filter }));
  };
  const shuffle = (
    <button
      className="nf-btn-ghost size-10 max-sm:!p-0 sm:w-auto"
      data-nav-return="surprise"
      aria-label="Surprise me"
      title="Surprise me"
      disabled={!lib?.ready || !grid.length}
      onClick={() => panel('surprise')}
    >
      <Shuffle size={17} />
      <span className="hidden sm:inline">Surprise me</span>
    </button>
  );
  return (
    <section className="tf-library pb-16">
      {showHero && hero}
      <div
        className={
          'relative z-10 flow-root ' + (showHero ? (lib?.web ? 'lg:-mt-24' : '-mt-32') : lib?.web ? 'pt-5' : 'pt-24')
        }
      >
        <div className="mb-5 flex items-center justify-between gap-1 px-[4%]">
          {browsing ? (
            <button
              ref={backButton}
              className="flex min-w-0 items-center gap-3 rounded-md py-2 text-left text-lg font-bold sm:text-2xl"
              onClick={goBack}
            >
              <ArrowLeft size={20} className="shrink-0" />
              <span className="truncate">{group?.name ?? row?.title ?? 'Back to Library'}</span>
            </button>
          ) : (
            <div
              data-library-tabs=""
              role="group"
              aria-label="Library view"
              className="no-scrollbar flex min-w-0 gap-0.5 overflow-x-auto py-1 sm:gap-1.5"
            >
              {modes.map((m) => (
                <button
                  data-browse-tab=""
                  key={m}
                  aria-label={m}
                  aria-pressed={mode === m}
                  onClick={() => change(m)}
                  className="shrink-0 whitespace-nowrap rounded-full px-2 py-2.5 text-xs font-semibold text-white/70 transition-colors hover:bg-white/10 aria-pressed:bg-white aria-pressed:text-black sm:px-4 sm:text-sm"
                >
                  {m}
                </button>
              ))}
            </div>
          )}
          <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
            {shuffle}
            <TitleMenu label="Library options" className="nf-circle-btn size-10" trigger={<Ellipsis size={18} />}>
              <button role="menuitem" className={titleMenuItem} disabled={!lib?.ready} onClick={() => panel('queue')}>
                <ListVideo size={16} />
                Play queue · {tracks.length}
              </button>
              {!group && !!grid.length && (
                <>
                  <button
                    role="menuitem"
                    className={titleMenuItem}
                    disabled={busy || !lib?.ready}
                    onClick={() => play(grid.map(identity))}
                  >
                    <Play size={16} />
                    Play all
                  </button>
                  <button
                    role="menuitem"
                    className={titleMenuItem}
                    disabled={busy || !lib?.ready}
                    onClick={() => play(shuffled(grid.map(identity)))}
                  >
                    <Shuffle size={16} />
                    Shuffle all
                  </button>
                </>
              )}
              {lib?.admin && managed.length > 0 && (
                <button role="menuitem" className={titleMenuItem} onClick={() => panel('metadata')}>
                  <PenLine size={16} />
                  Manage metadata
                </button>
              )}
              <button role="menuitem" className={titleMenuItem} disabled={!lib?.ready} onClick={() => panel('custom')}>
                <SlidersHorizontal size={16} />
                Customize Library
              </button>
              <button role="menuitem" className={titleMenuItem} onClick={() => panel('stats')}>
                <ChartColumn size={16} />
                Library statistics
              </button>
              <button role="menuitem" className={titleMenuItem} onClick={() => change('Collections')}>
                <Layers size={16} />
                Manage collections
              </button>
            </TitleMenu>
          </div>
        </div>
        {dialog !== 'queue' && (
          <div className="px-[4%]">
            {issue}
            {busy && <p role="status">Checking availability…</p>}
          </div>
        )}
        {err && (
          <button className="mx-[4%] mb-5 text-sm text-white/70" onClick={() => refresh((n) => n + 1)}>
            Library details unavailable · Retry
          </button>
        )}
        {shelves ? (
          <>
            {downloads}
            {!visible.length && (
              <p className="mx-[4%] py-8 text-white/70">No shelves to show. Try customizing your Library.</p>
            )}
            {visible.map((r) => {
              if (r.id === 'people') return <PeopleShelf key={r.id} open={person} />;
              if (r.id === 'top') return <div key={r.id}>{top(r.items)}</div>;
              const isContinue = r.id === 'continue',
                portrait = prefs.settings.portrait && !isContinue;
              const count = Math.min(r.items.length, 40);
              const rowKey = key + ':' + r.id;
              return (
                <Slider
                  key={r.id}
                  memoryKey={rowKey}
                  title={r.title}
                  count={count}
                  perPage={portrait ? per + 1 : per}
                  savedPosition={lib?.web ? rowPosition(rowKey) : undefined}
                  shape={portrait ? 'portrait' : 'wide'}
                  onSeeAll={r.group || r.items.length > per ? () => select(r.id) : undefined}
                  itemKey={(n) => r.items[n].key}
                  renderItem={(n) =>
                    portrait || r.items[n].episodeRef ? (
                      <Poster menu={r.items[n].episodeRef ? undefined : menu} item={r.items[n]} open={showItem} />
                    ) : (
                      wide(r.items[n], isContinue)
                    )
                  }
                />
              );
            })}
          </>
        ) : (
          <div className="px-[4%]">
            {!browsing && mode === 'Collections' ? (
              <Collections
                groups={groups}
                show={(g: Group) => select(g.key)}
                create={() => lib && editor(newList(lib.profile))}
              />
            ) : (
              <>
                {group && lib && <CollectionHeader group={group} edit={editor} missing={missing} />}
                <div className="mb-4 flex items-center justify-between gap-2">
                  {browsing ? (
                    <h2 className="text-lg font-bold sm:text-2xl">
                      {grid.length} {grid.length === 1 ? 'title' : 'titles'}
                    </h2>
                  ) : (
                    <span role="status" className="text-sm text-white/65">
                      {grid.length.toLocaleString()} {grid.length === 1 ? 'title' : 'titles'}
                    </span>
                  )}
                  <Dropdown
                    ariaLabel="Display style"
                    value={layout}
                    options={layouts.map((value) => ({ value, label: value }))}
                    onChange={chooseLayout}
                    align="right"
                  />
                </div>
                {!browsing && (
                  <FilterBar rule={rule} set={set} edit={() => panel('filters')} save={() => saveSmart(rule)} />
                )}
                {!grid.length && (
                  <div className="py-10 text-center text-white/65">
                    {browsing ? 'No titles in this section.' : 'No matches.'}
                    {!browsing && (
                      <button className="nf-btn-ghost ml-3" onClick={() => set(reset)}>
                        Reset filters
                      </button>
                    )}
                  </div>
                )}
                <PosterGrid
                  items={grid}
                  landscape={layout === 'Landscape'}
                  density={tv ? 'Large' : density}
                  list={layout === 'List'}
                  itemKey={identity}
                  renderItem={(i) =>
                    layout === 'Landscape' && !i.episodeRef ? (
                      wide(i, false)
                    ) : (
                      <Poster
                        menu={i.episodeRef ? undefined : menu}
                        item={i}
                        open={showItem}
                        list={layout === 'List'}
                      />
                    )
                  }
                />
              </>
            )}
          </div>
        )}
      </div>
      {dialog === 'metadata' && !!managed.length && <Metadata items={managed} close={close} />}
      {dialog === 'queue' && lib && (
        <Panel
          managed
          title="Play queue"
          close={close}
          footer={
            !!tracks.length && (
              <button
                className="nf-btn-play"
                disabled={busy}
                onClick={() => dismissQueue(() => void play(tracks.map(queueKey)))}
              >
                <Play size={16} />
                Play queue
              </button>
            )
          }
        >
          <QueueContents />
          {!!tracks.length && (
            <div className="mt-5 flex flex-wrap gap-2">
              <Field
                aria-label="Collection name"
                value={name}
                change={setName}
                placeholder="Collection name"
                maxLength={80}
                className="nf-input min-w-0 flex-1"
              />
              <button
                className="nf-btn-ghost"
                disabled={busy || !name.trim()}
                onClick={() =>
                  run(async () => {
                    await lib.save({
                      action: 'save',
                      list: { ...newList(lib.profile), name: name.trim(), members: tracks.map(queueKey) },
                    });
                    setName('');
                    close();
                    change('Collections');
                  })
                }
              >
                Save as collection
              </button>
            </div>
          )}
          {issue}
        </Panel>
      )}
      {dialog === 'filters' && (
        <FilterDialog
          initial={rule.filter}
          items={local}
          apply={(filter) => {
            set({ ...rule, filter });
            close();
          }}
          close={close}
          save={
            lib?.ready
              ? (filter) => {
                  close();
                  saveSmart({ ...rule, filter });
                }
              : undefined
          }
        />
      )}
      {dialog === 'custom' && (
        <Customize
          rows={rows}
          close={close}
          density={density}
          setDensity={(d) => {
            resize(d);
            if (d === 'Normal' || d === 'Large' || d === 'Small') editChoices({density:d});
            localStorage.setItem(prefix + 'density', JSON.stringify(d));
          }}
        />
      )}
      {dialog === 'stats' && <Statistics items={local} close={close} health={health} />}
      {dialog === 'surprise' && <Surprise items={grid} close={close} />}
      {edit && (
        <ListEditor
          initial={edit}
          items={[...all, ...clips]}
          close={() => editor(undefined)}
          done={(id) => {
            editor(undefined);
            if (!id) {
              goBack();
              return;
            }
            if (!edit.id) {
              change('Collections');
              select('list-' + id);
            }
          }}
        />
      )}
    </section>
  );
}
