import { formatBytes, formatDuration } from '../../lib/format';
import type { Entry } from '../../lib/library';
import { Panel, useLibrary } from './Provider';

function ranks(values: (string | undefined)[]) {
  const counts = new Map<string, number>();
  for (const name of values) if (name) counts.set(name, (counts.get(name) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1]).slice(0, 6);
}
function Bars({ title, rows, bytes }: { title: string; rows: [string, number][]; bytes?: boolean }) {
  if (!rows.length) return null;
  const max = Math.max(1, ...rows.map(([, n]) => n));
  return (
    <section>
      <h3 className="mb-3 font-bold">{title}</h3>
      {rows.map(([name, n]) => (
        <div key={name} className="mb-3 text-sm">
          <div className="mb-1 flex justify-between gap-3">
            <span className="truncate" title={name}>
              {name}
            </span>
            <span className="shrink-0 tabular-nums text-white/75">{bytes ? formatBytes(n) : n.toLocaleString()}</span>
          </div>
          <div className="h-1 overflow-hidden rounded bg-white/10">
            <div style={{ width: (n / max) * 100 + '%' }} className="h-full rounded bg-white/65" />
          </div>
        </div>
      ))}
    </section>
  );
}
export default function Statistics({
  items,
  close,
  health,
}: {
  items: Entry[];
  close: () => void;
  health?: () => void;
}) {
  const lib = useLibrary();
  const movies = items.filter((i) => i.kind === 'movie'),
    shows = items.filter((i) => i.kind === 'tv');
  const sum = (key: 'minutes' | 'left' | 'bytes' | 'episodes') => items.reduce((n, i) => n + (i.facts?.[key] ?? 0), 0);
  const pct = Math.round((items.filter((i) => i.watched).length * 100) / Math.max(1, items.length));
  const stats = [
    ['Movies', movies.length],
    ['TV shows', shows.length],
    ['Episodes', sum('episodes')],
    ['Runtime', formatDuration(sum('minutes') * 60)],
    ['Unwatched time', formatDuration(sum('left') * 60)],
    ['Complete series', shows.filter((i) => i.facts?.complete).length],
  ];
  if (lib?.admin)
    stats.push(
      ['Storage', formatBytes(sum('bytes'))],
      ['Unmatched titles', items.filter((i) => !i.tmdbId || i.tmdbId < 0).length],
      ['Missing subtitles', items.filter((i) => i.facts?.missingSubs).length]
    );
  const years = movies.filter((i) => i.year).sort((a, b) => a.year! - b.year!);
  return (
    <Panel
      large
      title="Library statistics"
      close={close}
      footer={
        lib?.admin && health ? (
          <button
            className="nf-btn-ghost"
            onClick={() => {
              close();
              health();
            }}
          >
            Library health
          </button>
        ) : undefined
      }
    >
      <div className="grid grid-cols-2 gap-4 sm:grid-cols-3">
        {stats.map(([label, v]) => (
          <div key={label}>
            <p className="text-xl font-black sm:text-2xl">{v.toLocaleString()}</p>
            <span className="text-sm text-white/65">{label}</span>
          </div>
        ))}
      </div>
      <p className="mb-2 mt-6 font-semibold">{pct}% of titles watched</p>
      <div className="mb-6 h-1.5 overflow-hidden rounded-full bg-white/10">
        <div className="h-full bg-nf-red" style={{ width: pct + '%' }} />
      </div>
      <div className="grid gap-5 sm:grid-cols-2">
        <Bars title="Video quality" rows={ranks(items.map((i) => i.facts?.resolution))} />
        <Bars title="Genres" rows={ranks(items.flatMap((i) => i.genres))} />
        <Bars title="Top actors" rows={ranks(items.flatMap((i) => i.facts?.people ?? []))} />
        <Bars title="Directors & creators" rows={ranks(items.flatMap((i) => i.facts?.directors ?? []))} />
        <Bars title="Audio formats" rows={ranks(items.flatMap((i) => i.facts?.sound ?? []))} />
        <Bars title="Video codecs" rows={ranks(items.map((i) => i.facts?.video))} />
        <Bars title="Subtitle languages" rows={ranks(items.flatMap((i) => i.facts?.subtitles ?? []))} />
        <Bars title="HDR formats" rows={ranks(items.map((i) => i.facts?.hdr))} />
        <Bars title="Largest franchises" rows={ranks(movies.map((i) => i.facts?.franchise))} />
        <Bars
          title="Added by month"
          rows={ranks(items.map((i) => i.facts?.added?.slice(0, 7))).sort(([a], [b]) => a.localeCompare(b))}
        />
        {lib?.admin && (
          <Bars
            bytes
            title="Largest titles"
            rows={[...items]
              .sort((a, b) => (b.facts?.bytes ?? 0) - (a.facts?.bytes ?? 0))
              .slice(0, 6)
              .map((i) => [i.title + ' · ' + (i.year ?? '—'), i.facts?.bytes ?? 0])}
          />
        )}
      </div>
      {!!years.length && (
        <p className="text-sm text-white/65">
          Oldest · {years[0].title} ({years[0].year})<br />
          Newest · {years.at(-1)!.title} ({years.at(-1)!.year})
        </p>
      )}
    </Panel>
  );
}
