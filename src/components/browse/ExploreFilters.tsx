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
const ratings = [0, 6, 7, 8, 9].map(value => ({ value, label: value ? value + '+ on TMDB' : 'Any rating' }));

export default function ExploreFilters({ searching, kind, filters, setFilters, list, setList, score, setScore }: {
  searching: boolean; kind: 'movie' | 'tv'; filters: CatalogFilters; setFilters: (filters: CatalogFilters) => void;
  score?: string; setScore: (value: string) => void;
  list: CatalogList; setList: (list: CatalogList) => void;
}) {
  const genres = [{ value: '', label: 'All genres' }, ...catalogGenres(kind).map(value => ({ value, label: value }))];
  const filtered = Object.keys(filters).length > 0;
  const change = (next: CatalogFilters) => {
    setFilters(Object.fromEntries(Object.entries({ ...filters, ...next }).filter(([, v]) => v)));
    if (list === 'trending') setList('discover');
  };
  return <div className="mb-7 flex flex-wrap items-center gap-3">
    {!searching && <Dropdown ariaLabel="Browse list" value={list} options={[
      ...(!filtered ? [{ value: 'trending' as const, label: 'Trending this week' }] : []),
      { value: 'discover', label: 'Most popular' }, { value: 'new', label: 'New releases' },
      { value: 'top', label: 'Top rated' }, { value: 'upcoming', label: 'Coming soon' },
    ]} onChange={setList} />}
    <Dropdown ariaLabel="Genre" options={genres} value={filters.genre ?? ''} onChange={genre => change({ genre })} />
    <Dropdown ariaLabel="Release year" options={years} value={filters.year ?? 0} onChange={year => change({ year })} />
    <Dropdown ariaLabel="Original language" options={languages} value={filters.language ?? ''} onChange={language => change({ language })} />
    <Dropdown ariaLabel="Minimum rating" options={ratings} value={filters.rating ?? 0} onChange={rating => change({ rating })} />
    {score !== undefined && <Dropdown ariaLabel="Minimum critic score" value={score} onChange={setScore} options={[
            { value: '', label: 'Any critic score' },
            ...[60, 75, 90].map(n => ({ value: 'rt:' + n, label: 'Rotten Tomatoes ≥ ' + n + '%' })),
            ...[60, 75, 90].map(n => ({ value: 'metacritic:' + n, label: 'Metacritic ≥ ' + n })),
            ...(kind === 'movie' ? [3, 3.5, 4, 4.5].map(n => ({ value: 'letterboxd:' + n, label: 'Letterboxd ≥ ' + n })) : []),
          ]} />}
    {searching && filters.limited && <span className="text-sm text-white/70">Limited series filter paused during search</span>}
    {!searching && kind === 'tv' && <button className="nf-btn-ghost aria-pressed:bg-white/20" aria-pressed={!!filters.limited}
      onClick={() => change({ limited: !filters.limited })}>Limited series</button>}
    {(filtered || score) && <button className="text-sm font-medium text-white/70 hover:text-white" onClick={() => { setFilters({}); setScore(''); }}>Clear filters</button>}
  </div>;
}
