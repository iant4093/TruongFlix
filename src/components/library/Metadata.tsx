import { useState } from 'react';
import { identity, type Entry, type Edits } from '../../lib/library';
import { Panel, useLibrary, useTask } from './Provider';
import Field from './Field';

const fields = {
  title: 'Title',
  sortTitle: 'Sort title',
  year: 'Year',
  overview: 'Overview',
  genres: 'Genres',
  edition: 'Edition',
  tags: 'Tags and labels',
};
export default function Metadata({ items, close }: { items: Entry[]; close: () => void }) {
  const lib = useLibrary()!;
  const bulk = items.length > 1;
  const { busy, issue, run } = useTask();
  const [selected, select] = useState(items.map(identity));
  const initial = bulk ? {} : (lib.prefs.edits?.[identity(items[0])] ?? {});
  const [changes, change] = useState<Record<string, string>>({});
  const [append, add] = useState(bulk);
  const submit = (refresh: boolean) =>
    run(async () => {
      if (refresh) {
        const matched = items.filter((i) => i.tmdbId && i.tmdbId > 0 && selected.includes(identity(i))).map(identity);
        for (let n = 0; n < matched.length; n += 4)
          await lib.save({ action: 'refresh', keys: matched.slice(n, n + 4) });
      } else {
        const patch: Edits = Object.fromEntries(
          Object.entries(changes).map(([key, value]) => {
            const v = value.trim();
            return [
              key,
              ['genres', 'tags'].includes(key)
                ? v
                    .split(',')
                    .map((s) => s.trim())
                    .filter(Boolean)
                : key === 'year' && v
                  ? Number(v)
                  : v,
            ];
          })
        );
        await lib.save({ action: 'edit', keys: selected, patch, appendTags: append });
      }
      close();
    });
  const [find, search] = useState('');
  return (
    <Panel
      title={bulk ? 'Manage metadata' : 'Edit metadata'}
      close={close}
      footer={
        <>
          <button
            className="mr-auto text-sm text-white/70"
            disabled={
              !selected.length || busy || !items.some((i) => i.tmdbId && i.tmdbId > 0 && selected.includes(identity(i)))
            }
            onClick={() => submit(true)}
          >
            Refresh matched titles
          </button>
          <button
            disabled={busy || !Object.keys(changes).length || !selected.length}
            className="nf-btn-play"
            onClick={() => submit(false)}
          >
            {busy ? 'Working…' : bulk ? 'Apply to ' + selected.length : 'Save'}
          </button>
        </>
      }
    >
      {bulk ? (
        <div className="mb-3">
          <div className="flex gap-2">
            <Field
              className="nf-input min-w-0 flex-1"
              aria-label="Find titles"
              value={find}
              change={search}
              maxLength={100}
              placeholder="Find titles"
            />
            <button className="nf-btn-ghost" onClick={() => select(selected.length ? [] : items.map(identity))}>
              {selected.length ? 'Clear' : 'Select all'}
            </button>
          </div>
          <div className="mt-2 max-h-36 overflow-auto">
            {items
              .filter((i) => i.title.toLowerCase().includes(find.toLowerCase()))
              .map((i) => {
                const key = identity(i);
                const on = selected.includes(key);
                return (
                  <button
                    key={key}
                    aria-pressed={on}
                    className="block w-full truncate rounded-md p-2 text-left text-sm aria-pressed:bg-white/10"
                    onClick={() => select(on ? selected.filter((k) => key !== k) : [...selected, key])}
                  >
                    {on ? '✓ ' : ''}
                    {i.title}
                  </button>
                );
              })}
          </div>
        </div>
      ) : (
        <h4 className="mb-2 font-semibold">{items[0].title}</h4>
      )}
      <p className="mb-4 text-sm text-white/60">
        Changes apply to all profiles and survive refreshes. Clear a field to restore its automatic value. Separate tags
        and genres with commas.
      </p>
      <div className="space-y-3">
        {(Object.keys(fields) as (keyof Edits)[])
          .filter((k) => !bulk || ['tags', 'genres', 'edition'].includes(k))
          .map((k) => {
            const value = initial[k];
            const fallback = items[0][k as keyof Entry];
            return (
              <label key={k} className="block text-sm">
                {fields[k]}
                {changes[k] !== undefined ? (changes[k] ? ' · Locked' : ' · Automatic') : value ? ' · Locked' : ''}
                <Field
                  aria-label={fields[k]}
                  className="nf-input mt-1 w-full"
                  inputMode={k === 'year' ? 'numeric' : 'text'}
                  maxLength={k === 'overview' ? 12000 : k === 'year' ? 4 : 300}
                  value={changes[k] ?? (Array.isArray(value) ? value.join(', ') : (value ?? ''))}
                  placeholder={bulk ? 'Leave unchanged' : String(fallback ?? 'Automatic')}
                  change={(v) => change({ ...changes, [k]: v })}
                />
              </label>
            );
          })}
        {bulk && (
          <button className="nf-btn-ghost" aria-pressed={append} onClick={() => add(!append)}>
            {append ? '✓ Add to existing tags' : 'Replace existing tags'}
          </button>
        )}
      </div>
      {issue}
    </Panel>
  );
}
