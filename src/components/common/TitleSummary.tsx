import { Fragment, type ReactNode } from 'react';
import { ChevronDown } from 'lucide-react';

export function TitleSummary({ text, plain }: { text: string; plain?: boolean }) {
  return <p className={plain ? 'text-[15px] leading-relaxed text-white/90' :
    'whitespace-pre-line text-[15px] leading-relaxed text-white/90 [overflow-wrap:anywhere]'}>{text}</p>;
}

export function stingerNote(stinger?: 'during' | 'after' | 'both' | null) {
  if (stinger === 'during') return 'Scene during the credits';
  if (stinger === 'after') return 'Scene after the credits';
  return stinger === 'both' ? 'Scenes during & after the credits' : null;
}

type Credit = { name: string; job?: string | null; role?: string | null };

/** Keep the same credit order and limits whether people are links or plain
 * names. Adapters supply the interactive links and any source-specific rows. */
export function TitleFacts({ genres, cast, castLinks, crew, crewLinks, rows = [] }: {
  genres?: string[];
  cast?: Credit[];
  castLinks?: ReactNode;
  crew?: Credit[];
  crewLinks?: ReactNode;
  rows?: [string, ReactNode][];
}) {
  const facts: [string, ReactNode][] = [];
  if (genres?.length) facts.push(['Genres', genres.join(', ')]);
  if (cast?.length) facts.push(['Cast', castLinks ?? cast.slice(0, 3).map(person => person.name).join(', ')]);
  if (crew?.length) facts.push([(crew[0].job ?? crew[0].role) === 'Creator' ? 'Creator' : 'Director', crewLinks]);
  facts.push(...rows);
  return (
    <dl className="grid min-w-0 grid-cols-[max-content_minmax(0,1fr)] content-start items-baseline gap-x-4 gap-y-2.5 self-start text-sm leading-relaxed empty:hidden md:border-l md:border-white/10 md:pl-5">
      {facts.map(([label, value]) => value ? (
        <Fragment key={label}>
          <dt className="text-nf-muted">{label}</dt>
          <dd className="text-white/90 [overflow-wrap:anywhere]">{value}</dd>
        </Fragment>
      ) : null)}
    </dl>
  );
}

export function ExtraDetails({ label, children }: { label: string; children: ReactNode }) {
  return <details className="group text-sm">
    <summary className="inline-flex cursor-pointer items-center gap-2 rounded-sm font-medium text-white/70 hover:text-white [&::-webkit-details-marker]:hidden">
      {label}<ChevronDown className="h-4 w-4 transition-transform group-open:rotate-180" />
    </summary>
    <div className="tf-enter mt-2 space-y-2 text-white/80">{children}</div>
  </details>;
}
