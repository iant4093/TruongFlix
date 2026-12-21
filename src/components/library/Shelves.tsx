import Dropdown from '../common/Dropdown';
import { useState } from 'react';
import { Check, User } from 'lucide-react';
import {
  defaults,
  showResume,
  identity,
  results,
  ultra,
  type Entry,
  type Person,
  type Preferences,
  type Section,
} from '../../lib/library';
import { Slider, useItemsPerRow } from '../common/Slider';
import Artwork from '../common/Artwork';
import Order from './Order';
import { Panel, useLibrary, useTask } from './Provider';
import type { Group } from './Collections';

type Row = { id: string; title: string; items: Entry[]; group?: Group };
const rotations = ['short', 'unwatched', 'gems', 'weekend', 'again', 'decade', 'showcase', 'finished', 'saved'];
export function shelfPlan(
  section: Section,
  all: Entry[],
  continuing: Entry[],
  groups: Group[],
  prefs: Preferences,
  day = Math.floor(Date.now() / 86400000)
) {
  const { settings, people } = prefs;
  const pool = settings.hideWatched ? all.filter((i) => !i.watched) : all;
  const rows: Row[] = [];
  const add = (id: string, title: string, items: Entry[], group?: Group) => rows.push({ id, title, items, group });
  add('continue', 'Continue Watching', continuing);
  const byDate = results(pool, { filter: {}, sort: 'Date added', desc: true });
  add('recent', 'Recently Added', byDate);
  const score = (i: Entry) => i.facts?.score ?? i.imdbRating ?? 0;
  const rated = pool.filter((i) => score(i) > 0).sort((a, b) => score(b) - score(a));
  add('top', 'Top 10 in Your Library', rated.slice(0, 10));
  add(
    'mylist',
    'My List',
    pool.filter((i) => i.myList)
  );
  for (const id of settings.pins) {
    const g = groups.find((g) => g.list?.id === id);
    if (g)
      add(
        g.key,
        g.name,
        g.items.filter((i) => !settings.hideWatched || !i.watched),
        g
      );
  }
  add('people', 'Favorite People', []);
  const names = new Set(people.map((p) => p.name));
  const liked = pool.filter((i) =>
    [...(i.facts?.people ?? []), ...(i.facts?.directors ?? [])].some((n) => names.has(n))
  );
  add('favorites', 'Featuring Your Favorites', liked);
  add(
    'directors',
    'From Your Favorite Directors',
    pool.filter((i) => i.facts?.directors?.some((n) => names.has(n)))
  );
  const month = new Date(day * 86400000).getUTCMonth() + 1;
  if (month === 10)
    add(
      'seasonal',
      'Halloween Picks',
      pool.filter((i) => i.genres.includes('Horror') || /halloween|ghost|haunted/i.test(i.title))
    );
  else if (month === 12)
    add(
      'seasonal',
      'Holiday Picks',
      pool.filter((i) => /christmas|santa|xmas|holiday|hanukkah|new year/i.test(i.title))
    );
  else if (month === 2)
    add(
      'seasonal',
      'Valentine’s Picks',
      pool.filter((i) => i.genres.includes('Romance'))
    );
  const films = pool.filter((i) => i.kind === 'movie');
  const shows = pool.filter((i) => i.kind === 'tv');
  if (section === 'home') {
    add('tv', 'TV Shows', shows);
    add('movies', 'Movies', films);
  }
  const recent = results(pool, { filter: { status: 'Watched' }, sort: 'Last watched', desc: true }).filter(
    (i) => i.facts?.last
  );
  const decades = [...new Set(films.flatMap((i) => (i.year ? [Math.floor(i.year / 10) * 10] : [])))].sort();
  const decade = decades[day % decades.length];
  const smart: Row[] = [
    { id: 'short', title: 'Something Short', items: films.filter((i) => i.runtime && i.runtime < 100) },
    {
      id: 'unwatched',
      title: 'Highly Rated & Unwatched',
      items: rated.filter((i) => !i.watched && score(i) >= 8),
    },
    {
      id: 'gems',
      title: 'Hidden Gems',
      items: rated.filter((i) => score(i) >= 7.5 && i.imdbVotes && i.imdbVotes < 50000),
    },
    {
      id: 'weekend',
      title: 'Weekend Binges',
      items: shows.filter((i) => i.facts?.complete && i.facts.minutes > 0 && i.facts.minutes <= 960),
    },
    {
      id: 'again',
      title: 'Worth Watching Again',
      items: recent.filter((i) => Date.parse(i.facts!.last!) < (day - 365) * 86400000),
    },
    {
      id: 'decade',
      title: decade ? decade + 's Movies' : 'Through the Decades',
      items: films.filter((i) => Math.floor((i.year ?? 0) / 10) * 10 === decade),
    },
    {
      id: 'showcase',
      title: 'Home Theater Showcase',
      items: pool.filter((i) => ultra(i) || i.facts?.sound?.includes('Atmos')),
    },
    { id: 'finished', title: 'Recently Finished', items: recent },
    { id: 'saved', title: 'Unwatched in My List', items: pool.filter((i) => i.myList && !i.watched) },
  ];
  rows.push(...smart.slice(day % smart.length), ...smart.slice(0, day % smart.length));
  add('uhd', '4K & HDR', pool.filter(ultra));
  add('franchises', 'Movie franchises', []);
  const genres = new Map<string, Entry[]>();
  for (const item of pool)
    for (const g of item.genres) {
      if (!genres.has(g)) genres.set(g, []);
      genres.get(g)!.push(item);
    }
  for (const [title, items] of [...genres].sort((a, b) => b[1].length - a[1].length)) {
    add('genre-' + title, title, items);
  }
  add(
    'unknown',
    'Unidentified Files',
    pool.filter((i) => !i.tmdbId || i.tmdbId < 0)
  );
  const order = new Map(settings.order.map((id, n) => [id, n]));
  rows.sort((a, b) => (order.get(a.id) ?? 999) - (order.get(b.id) ?? 999));
  const seen = new Set<string>();
  const visible: Row[] = [];
  let automaticallyShown = 0,
    genreCount = 0;
  const include = (row: Row) => {
    if (row.id === 'people' && people.length) {
      visible.push(row);
      return;
    }
    if (!row.items.length || (row.id === 'top' && row.items.length < 3)) return;
    const signature = row.items.slice(0, 24).map(identity).sort().join(',');
    const rotate = rotations.includes(row.id);
    const automatic = rotate && !settings.order.includes(row.id);
    if (automatic && (automaticallyShown >= 2 || row.items.length < 2)) return;
    const genre = row.id.startsWith('genre-') && !order.has(row.id);
    if (genre && (genreCount >= 12 || (pool.length > 30 && row.items.length < 3))) return;
    if (!row.group && seen.has(signature) && (automatic || genre || row.id === 'directors')) return;
    if (genre) genreCount++;
    if (automatic) automaticallyShown++;
    seen.add(signature);
    visible.push(row);
  };
  for (const row of rows) {
    if (settings.hidden.includes(row.id)) continue;
    if (row.id === 'continue') {
      include({ ...row, items: row.items.filter((i) => showResume(i, settings)) });
      continue;
    }
    if (row.id === 'franchises') {
      for (const g of groups
        .filter((g) => g.franchise && g.items.length >= 2)
        .sort((a, b) => b.items.length - a.items.length)
        .slice(0, 6))
        include({
          id: g.key,
          title: g.name,
          items: g.items.filter((i) => !settings.hideWatched || !i.watched),
          group: g,
        });
    } else include(row);
  }
  return { rows, visible };
}
export function PeopleShelf({ open }: { open: (p: Person) => void }) {
  const people = useLibrary()!.prefs.people;
  const per = useItemsPerRow();
  return (
    <Slider
      title="Favorite People"
      perPage={per + 1}
      shape="round"
      count={people.length}
      itemKey={(i) => String(people[i].id ?? people[i].name)}
      renderItem={(i) => (
        <button onClick={() => open(people[i])} className="w-full rounded-lg p-2 text-center">
          <Artwork
            src={people[i].profile ?? null}
            alt=""
            fallback={<User />}
            className="mx-auto aspect-square w-4/5 rounded-full"
          />
          <span className="mt-2 block truncate text-sm font-semibold">{people[i].name}</span>
        </button>
      )}
    />
  );
}
export function Customize({
  rows,
  close,
  density,
  setDensity,
}: {
  rows: Row[];
  close: () => void;
  density: string;
  setDensity: (v: string) => void;
}) {
  const lib = useLibrary()!;
  const { run, issue, busy } = useTask();
  const [s, set] = useState(lib.prefs.settings);
  const [size, resize] = useState(density);
  const order = Array.from(new Set([...s.order, ...rows.map((r) => r.id)])).filter((id) =>
    rows.some((r) => r.id === id)
  );
  const labels = new Map(rows.map((r) => [r.id, r.title]));
  const toggle = (label: string, on: boolean, click: () => void) => (
    <button
      className="flex min-h-11 w-full items-center justify-between gap-2 py-1 text-left text-sm"
      onClick={click}
      aria-pressed={on}
    >
      <span className="min-w-0 truncate">{label}</span>
      <span
        className={
          'grid size-5 shrink-0 place-items-center rounded-md border ' +
          (on ? 'border-white bg-white text-black' : 'border-white/30')
        }
      >
        {on && <Check size={15} />}
      </span>
    </button>
  );
  return (
    <Panel
      title="Customize Library"
      close={close}
      footer={
        <>
          <button
            className="mr-auto text-sm text-white/70"
            onClick={() => {
              set(defaults);
              resize('Normal');
            }}
          >
            Reset to defaults
          </button>
          <button
            className="nf-btn-play"
            disabled={busy}
            onClick={() =>
              run(async () => {
                await lib.save({ action: 'settings', settings: s });
                setDensity(size);
                close();
              })
            }
          >
            Done
          </button>
        </>
      }
    >
      {issue}
      {toggle('Show featured titles', !s.noHero, () => set({ ...s, noHero: !s.noHero }))}
      {toggle('Hide watched titles on shelves', !!s.hideWatched, () => set({ ...s, hideWatched: !s.hideWatched }))}
      <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
        <span>Hide inactive Continue Watching titles after</span>
        <Dropdown
          ariaLabel="Hide inactive titles"
          align="right"
          value={String(s.resumeDays ?? 0)}
          options={[0, 7, 14, 30, 60, 90, 180, 365].map((n) => ({
            value: String(n),
            label: n ? n + ' days' : 'Never',
          }))}
          onChange={(v) => set({ ...s, resumeDays: Number(v) })}
        />
      </div>
      {!!s.dismissed?.length && (
        <div className="my-3 rounded-lg bg-white/5 p-3 text-sm">
          <button className="nf-btn-ghost" onClick={() => set({ ...s, dismissed: [] })}>
            Restore all hidden titles ({s.dismissed.length})
          </button>
          {s.dismissed.map((k) => {
            const item = rows.flatMap((r) => r.items).find((i) => identity(i) === k);
            return (
              item && (
                <button
                  key={k}
                  className="block w-full truncate p-2 text-left"
                  onClick={() => set({ ...s, dismissed: s.dismissed?.filter((id) => id !== k) })}
                >
                  Restore · {item.title}
                </button>
              )
            );
          })}
        </div>
      )}
      {toggle('Use portrait posters on shelves', !!s.portrait, () => set({ ...s, portrait: !s.portrait }))}
      <div className="mt-2 flex flex-wrap items-center gap-1 text-sm">
        <span className="mr-auto">Grid size on this device</span>
        {['Small', 'Normal', 'Large'].map((n) => (
          <button
            key={n}
            className="rounded-full px-3 py-2 aria-pressed:bg-white/15"
            onClick={() => resize(n)}
            aria-pressed={n === size}
          >
            {n}
          </button>
        ))}
      </div>
      <h3 className="mt-6 text-lg font-semibold">Shelves</h3>
      <p className="mb-2 text-sm text-white/60">
        Two smart shelves rotate daily. Reorder to keep a fixed selection. Empty shelves stay hidden.
      </p>
      <Order
        ids={order}
        change={(ids) => set({ ...s, order: [...ids, ...s.order.filter((k) => !ids.includes(k))] })}
        render={(id) =>
          toggle(labels.get(id)!, !s.hidden.includes(id), () =>
            set({ ...s, hidden: s.hidden.includes(id) ? s.hidden.filter((k) => k !== id) : [...s.hidden, id] })
          )
        }
      />
    </Panel>
  );
}
