import { useState } from 'react';
import { SlidersHorizontal, X } from 'lucide-react';
import Dialog from '../common/Dialog';
import Dropdown from '../common/Dropdown';
import { catalogGenres } from '../../lib/catalogGenres';
import type { CatalogFilters, CatalogList } from '../../services/tmdb';

const languages = [
  ['', 'Any language'], ['en', 'English'], ['es', 'Spanish'], ['fr', 'French'], ['de', 'German'],
  ['it', 'Italian'], ['pt', 'Portuguese'], ['ja', 'Japanese'], ['ko', 'Korean'], ['zh', 'Chinese'],
  ['hi', 'Hindi'], ['vi', 'Vietnamese'], ['th', 'Thai'], ['tr', 'Turkish'], ['ar', 'Arabic'],
].map(([value, label]) => ({ value, label }));
const currentYear = new Date().getFullYear();
const years = [{ value: 0, label: 'Any year' }, ...Array.from({ length: currentYear - 1898 }, (_, i) => ({
  value: currentYear + 1 - i, label: String(currentYear + 1 - i),
}))];
const lists = [
  ['trending', 'Trending'], ['discover', 'Popular'], ['new', 'New releases'], ['top', 'Top rated'], ['upcoming', 'Coming soon'],
] as const;
const pill = (active: boolean) => `rounded-full px-4 py-2 text-sm font-semibold transition-colors motion-reduce:transition-none ${active ? 'bg-white text-black' : 'bg-white/[.07] text-white/75 hover:bg-white/15 hover:text-white'}`;

export default function ExploreFilters({ searching, kind, filters, setFilters, list, setList, score, setScore }: {
  searching: boolean; kind: 'movie' | 'tv'; filters: CatalogFilters; setFilters: (filters: CatalogFilters) => void;
  score?: string; setScore: (value: string) => void;
  list: CatalogList; setList: (list: CatalogList) => void;
}) {
  const [draft, edit] = useState<CatalogFilters | null>(null);
  const [rating, setRating] = useState('');
  const sources = [
    { key: 'rt', name: 'Rotten Tomatoes', levels: [60, 75, 90], unit: '%' },
    { key: 'metacritic', name: 'Metacritic', levels: [60, 75, 90], unit: '' },
    ...(kind === 'movie' ? [{ key: 'letterboxd', name: 'Letterboxd', levels: [3, 3.5, 4, 4.5], unit: ' ★' }] : []),
  ];
  const without = (value: string, key: string) => value.split(',').filter(v => v && !v.startsWith(key + ':'));
  const chips: [string | undefined, keyof CatalogFilters | 'score', string?][] = [
    [filters.genre, 'genre'], [filters.year?.toString(), 'year'],
    [languages.find(l => l.value && l.value === filters.language)?.label, 'language'],
    [filters.rating ? 'TMDB ≥ ' + filters.rating : undefined, 'rating'],
    [filters.limited ? 'Limited series' : undefined, 'limited'],
  ];
  for (const { key, name, unit } of sources) {
    const value = score?.split(',').find(v => v.startsWith(key + ':'));
    if (value) chips.push([name + ' ≥ ' + value.split(':')[1] + unit, 'score', key]);
  }
  const active = chips.filter(([label]) => label);
  const apply = (values: CatalogFilters, critic: string) => {
    const next = Object.fromEntries(Object.entries(values).filter(([, v]) => !!v));
    setFilters(next);
    setScore(critic);
    if (list === 'trending' && Object.keys(next).length) setList('discover');
    edit(null);
  };
  return <div className="mb-6 space-y-3">
    <div className="flex flex-wrap items-center gap-2">
      {!searching && lists.map(([id, label]) => {
        const current = list === id || (list === 'popular' && id === 'discover');
        if (id === 'trending' && Object.keys(filters).length) return null;
        return <button key={id} type="button" aria-pressed={current} className={pill(current)} onClick={() => setList(id)}>{label}</button>;
      })}
      <button type="button" className="nf-btn-ghost ml-auto gap-2 rounded-full text-sm" aria-label="Filters"
        onClick={() => { edit(filters); setRating(score ?? ''); }}>
        <SlidersHorizontal size={16} />Filters{active.length > 0 && ' · ' + active.length}
      </button>
    </div>
    {!!active.length && <div className="tf-enter flex flex-wrap items-center gap-2">
      {active.map(([label, field, source]) => <button type="button" key={source ?? field} aria-label={'Remove ' + label}
        className="inline-flex items-center gap-2 rounded-full border border-white/20 px-3 py-1 text-xs hover:bg-white/10"
        onClick={() => field === 'score' ? setScore(without(score ?? '', source!).join(',')) : apply({ ...filters, [field]: undefined }, score ?? '')}>
        {label}{searching && field === 'limited' && ' (paused)'}<X size={13} />
      </button>)}
      <button type="button" className="px-2 py-1 text-sm text-white/65 hover:text-white" onClick={() => apply({}, '')}>Clear filters</button>
    </div>}
    {draft && <Dialog title="Filters" priority={102} size="lg" onClose={() => edit(null)}
      footer={<div className="flex w-full items-center justify-between gap-4">
        <button className="nf-btn-ghost" onClick={() => { edit({}); setRating(''); }}>Reset</button>
        <button className="nf-btn-play" onClick={() => apply(draft, rating)}>Apply filters</button>
      </div>}>
      <div className="space-y-6">
        <fieldset><legend className="mb-3 font-semibold">Genre</legend>
          <div className="flex flex-wrap gap-2">{catalogGenres(kind).map(genre =>
            <button key={genre} aria-pressed={draft.genre === genre} className={pill(draft.genre === genre)}
              onClick={() => edit({ ...draft, genre: genre === draft.genre ? undefined : genre })}>{genre}</button>)}</div>
        </fieldset>
        <div className="flex flex-wrap gap-3">
          <Dropdown ariaLabel="Release year" options={years} value={draft.year ?? 0} onChange={year => edit({ ...draft, year })} />
          <Dropdown ariaLabel="Original language" options={languages} value={draft.language ?? ''} onChange={language => edit({ ...draft, language })} />
          {!searching && kind === 'tv' && <button className={pill(!!draft.limited)} aria-pressed={!!draft.limited}
            onClick={() => edit({ ...draft, limited: !draft.limited })}>Limited series</button>}
        </div>
        <fieldset><legend className="mb-3 font-semibold">Minimum TMDB rating</legend>
          <div className="flex flex-wrap gap-2">{[0, 6, 7, 8, 9].map(n =>
            <button key={n} className={pill((draft.rating ?? 0) === n)} aria-pressed={(draft.rating ?? 0) === n}
              onClick={() => edit({ ...draft, rating: n })}>{n ? n + '+' : 'Any'}</button>)}</div>
        </fieldset>
        {score !== undefined && <fieldset>
          <legend className="mb-3 font-semibold">Minimum scores</legend>
          <div className="space-y-3">
            {sources.map(({ key, name, levels, unit }) => {
              const chosen = rating.split(',').find(v => v.startsWith(key + ':'));
              return <div key={key} className="flex flex-wrap items-center gap-2">
                <span className="w-36 text-sm text-nf-secondary">{name}</span>
                {[0, ...levels].map(n => {
                  const selected = n ? chosen === key + ':' + n : !chosen;
                  return <button key={n} type="button" aria-pressed={selected} className={pill(selected)}
                    aria-label={name + (n ? ' ≥ ' + n + unit : ' any score')}
                    onClick={() => setRating([...without(rating, key), ...(n ? [key + ':' + n] : [])].join(','))}>
                    {n ? n + unit : 'Any'}
                  </button>;
                })}
              </div>;
            })}
          </div>
        </fieldset>}
      </div>
    </Dialog>}
  </div>;
}
