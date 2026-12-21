import Field from './Field';
import { useMemo, useState } from 'react';
import { ArrowDown, ArrowUp, SlidersHorizontal, X } from 'lucide-react';
import { matches, sortNames, type Entry, type Filter, type Rule } from '../../lib/library';
import Dropdown from '../common/Dropdown';
import { usePanelBack, Panel } from './Provider';

export function Choice({
  label,
  value,
  values,
  change,
}: {
  label: string;
  value?: string;
  values: string[];
  change: (value: string) => void;
}) {
  return (
    <Dropdown
      className="max-w-full"
      ariaLabel={label}
      value={value ?? ''}
      onChange={change}
      options={['', ...values].map((v) => ({ value: v, label: v || label }))}
    />
  );
}
const numeric = {
  from: 'From year',
  to: 'Through year',
  min: 'Min minutes',
  max: 'Max minutes',
  size: 'Min GB',
  rating: 'Min IMDb',
};
const toggles = { copies: 'Multiple versions', missingSubs: 'Missing subtitles', unmatched: 'Unmatched' };
const statuses = ['Unwatched', 'Watched', 'In progress', 'My List', '4K & HDR'];
const distinct = (values: (string | undefined)[]) => [...new Set(values.filter((v): v is string => !!v))].sort();
export const pill = (active: boolean) =>
  'rounded-full px-3.5 py-2 text-sm font-semibold transition-colors ' +
  (active ? 'bg-white text-black' : 'bg-white/[.08] hover:bg-white/15');
export function clean(f: Filter) {
  return Object.fromEntries(Object.entries(f).filter(([, v]) => !!v && (!Array.isArray(v) || v.length))) as Filter;
}
export function FilterDialog({
  items,
  initial,
  apply,
  close,
  save,
}: {
  items: Entry[];
  initial: Filter;
  apply: (f: Filter) => void;
  close: () => void;
  save?: (f: Filter) => void;
}) {
  const dismiss = usePanelBack(close);
  const [draft, set] = useState(initial);
  const [numbers, number] = useState<Partial<Record<keyof typeof numeric, string>>>({});
  const [advanced, expand] = useState(false);
  const facets = useMemo(
    () => ({
      genres: distinct(items.flatMap((i) => i.genres)),
      quality: distinct(['HDR', ...items.flatMap((i) => [i.facts?.resolution, i.facts?.hdr])]),
      sound: distinct(items.flatMap((i) => i.facts?.sound ?? [])),
      video: distinct(items.map((i) => i.facts?.video)),
      audio: distinct(items.flatMap((i) => i.facts?.audio ?? [])),
      subtitles: distinct(items.flatMap((i) => i.facts?.subtitles ?? [])),
      library: distinct(items.flatMap((i) => i.facts?.library ?? [])),
      tag: distinct(items.flatMap((i) => i.facts?.tags ?? [])),
      studio: distinct(items.flatMap((i) => i.facts?.studios ?? [])),
      location: distinct(items.flatMap((i) => i.facts?.locations ?? [])),
      person: distinct(items.flatMap((i) => i.facts?.people ?? [])),
      director: distinct(items.flatMap((i) => i.facts?.directors ?? [])),
    }),
    [items]
  );
  const count = items.filter((i) => matches(i, draft)).length;
  const picker = (key: Exclude<keyof typeof facets, 'genres'>, label: string) =>
    facets[key].length ? (
      <Choice label={label} value={draft[key]} values={facets[key]} change={(v) => set({ ...draft, [key]: v })} />
    ) : null;
  const numericField = (key: keyof typeof numeric) => (
    <label key={key} className="text-xs text-white/70">
      {numeric[key]}
      <Field
        aria-label={numeric[key]}
        inputMode={key === 'rating' || key === 'size' ? 'decimal' : 'numeric'}
        maxLength={7}
        className="nf-input mt-1 w-full"
        value={numbers[key] ?? draft[key] ?? ''}
        placeholder="Any"
        change={(v) => {
          const decimal = key === 'rating' || key === 'size';
          if (!(decimal ? /^\d*\.?\d*$/ : /^\d*$/).test(v) || Number(v) > (key === 'rating' ? 10 : 99999)) return;
          number({ ...numbers, [key]: v });
          set({ ...draft, [key]: Number(v) || undefined });
        }}
      />
    </label>
  );
  return (
    <Panel
      managed
      title="Filters"
      close={close}
      large
      priority={135}
      footer={
        <div className="flex w-full flex-wrap items-center justify-between gap-2">
          <button
            className="nf-btn-ghost"
            onClick={() => {
              set({});
              number({});
            }}
          >
            Reset
          </button>
          {save && (
            <button className="text-sm font-semibold" onClick={() => dismiss(() => save(clean(draft)))}>
              Save as collection
            </button>
          )}
          <button className="nf-btn-play" onClick={() => apply(clean(draft))}>
            Show {count.toLocaleString()} {count === 1 ? 'title' : 'titles'}
          </button>
        </div>
      }
    >
      <div className="space-y-5">
        <Field
          aria-label="Title contains"
          placeholder="Title contains…"
          maxLength={120}
          className="nf-input w-full"
          value={draft.query ?? ''}
          change={(query) => set({ ...draft, query })}
        />
        <div className="flex flex-wrap gap-2">
          {statuses.map((s) => (
            <button
              key={s}
              className={pill(s === draft.status)}
              aria-pressed={s === draft.status}
              onClick={() => set({ ...draft, status: draft.status === s ? undefined : (s as Filter['status']) })}
            >
              {s}
            </button>
          ))}
        </div>
        <fieldset>
          <legend className="mb-2 font-semibold">Genres</legend>
          <div className="flex flex-wrap gap-2">
            {facets.genres.map((g) => {
              const selected = draft.genres?.includes(g) ?? false;
              return (
                <button
                  key={g}
                  className={pill(selected)}
                  aria-pressed={selected}
                  onClick={() =>
                    set({
                      ...draft,
                      genres: selected ? draft.genres?.filter((x) => x !== g) : [...(draft.genres ?? []), g],
                    })
                  }
                >
                  {g}
                </button>
              );
            })}
          </div>
        </fieldset>
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
          {(['from', 'to', 'min', 'max', 'rating'] as const).map(numericField)}
        </div>
        <div className="flex flex-wrap gap-2">
          {items.some((i) => i.kind === 'tv') && items.some((i) => i.kind === 'movie') && (
            <Choice
              label="Any type"
              values={['Movies', 'TV shows']}
              value={draft.kind === 'movie' ? 'Movies' : draft.kind ? 'TV shows' : ''}
              change={(v) => set({ ...draft, kind: v === 'Movies' ? 'movie' : v ? 'tv' : undefined })}
            />
          )}
          {picker('quality', 'Quality')}
          {picker('sound', 'Audio format')}
        </div>
        <button className="nf-btn-ghost" aria-expanded={advanced} onClick={() => expand(!advanced)}>
          {advanced ? 'Hide advanced filters' : 'Advanced filters'}
        </button>
        {advanced && (
          <div className="space-y-3">
            <div className="flex flex-wrap items-end gap-2">
              {picker('video', 'Video codec')}
              {picker('audio', 'Audio language')}
              {picker('subtitles', 'Subtitle language')}
              {picker('library', 'Library')}
              {picker('tag', 'Tag')}
              {picker('studio', 'Studio')}
              {picker('location', 'Storage folder')}
              {picker('person', 'Actor')}
              {picker('director', 'Director or creator')}
              <div className="w-28">{numericField('size')}</div>
            </div>
            <div className="flex flex-wrap gap-2">
              {(Object.keys(toggles) as (keyof typeof toggles)[]).map((k) => (
                <button
                  key={k}
                  className={pill(!!draft[k])}
                  aria-pressed={!!draft[k]}
                  onClick={() => set({ ...draft, [k]: !draft[k] })}
                >
                  {toggles[k]}
                </button>
              ))}
            </div>
          </div>
        )}
      </div>
    </Panel>
  );
}
export function FilterBar({
  rule,
  set,
  edit,
  save,
}: {
  rule: Rule;
  set: (r: Rule) => void;
  edit: () => void;
  save: () => void;
}) {
  const f = rule.filter;
  const filters = Object.entries(clean(f));
  const patch = (changes: Filter) => set({ ...rule, filter: clean({ ...f, ...changes }) });
  const labels: Record<string, string> = {
    ...numeric,
    ...toggles,
    query: 'Title',
    audio: 'Audio',
    subtitles: 'Subtitles',
    kind: 'Type',
  };
  return (
    <div className="mb-6 space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <button className="nf-btn-ghost" onClick={edit}>
          <SlidersHorizontal size={16} /> Filters {filters.length > 0 && '· ' + filters.length}
        </button>
        <Dropdown
          ariaLabel="Show"
          value={f.status ?? ''}
          options={['', ...statuses].map((v) => ({ value: v, label: v || 'Status' }))}
          onChange={(s) => patch({ status: s as Filter['status'] })}
        />
        <div className="flex items-center gap-1">
          <Dropdown
            ariaLabel="Sort by"
            value={rule.sort}
            options={sortNames.map((value) => ({ value, label: value }))}
            onChange={(sort) => set({ ...rule, sort, desc: sort !== 'Title' })}
          />
          <button
            className="nf-circle-btn size-10"
            aria-label={rule.desc ? 'Sort ascending' : 'Sort descending'}
            onClick={() => set({ ...rule, desc: !rule.desc })}
          >
            {rule.desc ? <ArrowDown size={16} /> : <ArrowUp size={16} />}
          </button>
        </div>
      </div>
      {!!filters.length && (
        <div className="flex flex-wrap items-center gap-2">
          {filters.map(([k, v]) => (
            <button
              key={k}
              onClick={() => patch({ [k]: undefined })}
              className="inline-flex items-center gap-1 rounded-full border border-white/20 px-3 py-1.5 text-xs hover:bg-white/10"
            >
              {labels[k] ?? ''} {v === true ? '' : Array.isArray(v) ? v.join(', ') : String(v)}
              <X size={12} />
            </button>
          ))}
          <button className="px-2 text-sm text-white/70" onClick={() => set({ ...rule, filter: {} })}>
            Clear all
          </button>
          <button className="nf-btn-ghost" onClick={save}>
            Save as collection
          </button>
        </div>
      )}
    </div>
  );
}
