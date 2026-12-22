import {
  inSection,
  showResume,
  identity,
  results,
  ultra,
  groupsFor,
  empty,
  type Entry,
  type Preferences,
  type Section,
  type LibraryIndex,
  type Group,
} from './library.ts';

export type Row = { id: string; title: string; items: Entry[]; group?: Group };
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

export function tvHome(
  items: Entry[],
  continuing: Entry[],
  index: LibraryIndex,
  prefs: Preferences | null,
  featured?: Entry | null,
  choices: import('./profileSync').ProfileChoices = {}
) {
  const preferences = prefs ?? empty;
  const { settings, art, lists, clips } = preferences;
  const watching = new Map(continuing.map((i) => [i.key, i]));
  const all = items.map((i) => {
    const resume = watching.get(i.key);
    return {
      ...i,
      ...art[identity(i)],
      ...(resume && showResume(resume, settings) ? { progress: resume.progress, hint: resume.hint } : {}),
    };
  });
  const entries = all.map((i) => ({ ...i, facts: index.facts[identity(i)] }));
  const groups = groupsFor(entries, lists, index.franchises, clips);
  const plan = shelfPlan('home', entries, continuing, groups, preferences);
  // References instead of full titles keep the TV payload small, especially for
  // custom shelves with the same movie on several rows.
  const rows = plan.visible
    .filter((row) => row.items.length)
    .map((row) => ({
      id: row.id,
      title: row.title,
      keys: row.items.map((item) => item.key),
    }));
  const pool = settings.hideWatched ? all.filter((i) => !i.watched) : all;
  const hero =
    pool.find((i) => i.key === featured?.key) ?? pool.find((i) => i.backdrop) ?? pool.find((i) => i.poster) ?? pool[0];
  const sections = {} as Partial<
    Record<
      Section,
      {
        keys?: string[];
        featured?: string;
        rows?: typeof rows;
        mode: string;
      }
    >
  >;
  for (const section of ['home', 'movies', 'tv'] as const) {
    const mode = choices[`${section}Mode`];
    if (!mode || (section === 'home' && mode === 'Shelves')) continue;
    const list = entries.filter((i) => inSection(i, section));
    const rule = choices[`${section}Rule`];
    if (mode === 'All titles') {
      sections[section] = { mode, keys: rule ? results(list, rule).map((i) => i.key) : undefined };
      continue;
    }
    const sectionGroups = groupsFor(
      list,
      lists,
      index.franchises,
      clips?.filter((i) => inSection(i, section))
    );
    const strips =
      mode === 'Collections'
        ? sectionGroups.map((g) => ({ id: g.key, title: g.name, items: g.items }))
        : shelfPlan(
            section,
            list,
            continuing.filter((i) => inSection(i, section)),
            sectionGroups,
            preferences
          ).visible;
    const first =
      settings.noHero || mode === 'Collections'
        ? undefined
        : list.find((i) => i.backdrop && (!settings.hideWatched || !i.watched));
    sections[section] = {
      mode,
      featured: first?.key,
      rows: strips
        .filter((r) => r.items.length)
        .map((r) => ({ id: r.id, title: r.title, keys: r.items.map((i) => i.key) })),
    };
  }
  return {
    all,
    rows,
    clips,
    sections,
    menus: true,
    layout: choices.layout,
    density: choices.density,
    featured: settings.noHero ? null : (hero ?? null),
    shelves: plan.rows.map(({ id, title }) => ({ id, title })),
    portrait: !!settings.portrait,
  };
}
