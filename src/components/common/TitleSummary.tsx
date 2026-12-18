import { Fragment, type ReactNode } from 'react';
import { ChevronDown } from 'lucide-react';

export function TitleSummary({ text }: { text: string }) {
  return <p className="whitespace-pre-line text-[15px] leading-relaxed text-white/90 [overflow-wrap:anywhere]">{text}</p>;
}

export function TitleFacts({ rows }: { rows: [string, ReactNode][] }) {
  return (
    <dl className="grid min-w-0 grid-cols-[max-content_minmax(0,1fr)] content-start items-baseline gap-x-4 gap-y-2.5 self-start text-sm leading-relaxed empty:hidden md:border-l md:border-white/10 md:pl-5">
      {rows.map(([label, value]) => value ? (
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
