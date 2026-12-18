import { useState } from 'react';
import { SlidersHorizontal, X } from 'lucide-react';
import Dialog from '../common/Dialog';
import Dropdown from '../common/Dropdown';
import { catalogGenres, type CatalogFilters, type CatalogList } from '../../services/tmdb';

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
  const scores = [
    { value: '', label: 'Any critic score' },
    ...[60, 75, 90].map(n => ({ value: 'rt:' + n, label: 'Rotten Tomatoes ≥ ' + n + '%' })),
    ...[60, 75, 90].map(n => ({ value: 'metacritic:' + n, label: 'Metacritic ≥ ' + n })),
    ...(kind === 'movie' ? [3, 3.5, 4, 4.5].map(n => ({ value: 'letterboxd:' + n, label: 'Letterboxd ≥ ' + n })) : []),
  ];
  const chips: [string | undefined, keyof CatalogFilters | 'score'][] = [
    [filters.genre, 'genre'], [filters.year?.toString(), 'year'],
    [languages.find(l => l.value && l.value === filters.language)?.label, 'language'],
    [filters.rating ? 'TMDB ≥ ' + filters.rating : undefined, 'rating'],
    [filters.limited ? 'Limited series' : undefined, 'limited'],
    [scores.find(s => s.value && s.value === score)?.label, 'score'],
  ];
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
      {active.map(([label, field]) => <button type="button" key={field} aria-label={'Remove ' + label}
        className="inline-flex items-center gap-2 rounded-full border border-white/20 px-3 py-1 text-xs hover:bg-white/10"
        onClick={() => field === 'score' ? setScore('') : apply({ ...filters, [field]: undefined }, score ?? '')}>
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
        {score !== undefined && <Dropdown ariaLabel="Minimum critic score" value={rating} onChange={setRating} options={scores} />}
      </div>
    </Dialog>}
  </div>;
}
