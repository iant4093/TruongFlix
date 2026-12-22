import Dropdown from '../common/Dropdown';
import { useState } from 'react';
import { Check, User } from 'lucide-react';
import { defaults, identity, type Person } from '../../lib/library';
import type { Row } from '../../lib/shelfPlan';
export { shelfPlan } from '../../lib/shelfPlan';
import { Slider, useItemsPerRow } from '../common/Slider';
import Artwork from '../common/Artwork';
import Order from './Order';
import { Panel, useLibrary, useTask } from './Provider';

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
