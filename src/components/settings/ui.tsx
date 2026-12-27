import { Minus, Plus } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';

/** Shared building blocks so every settings page looks the same. */

export const BTN = 'nf-btn-ghost h-9 shrink-0 px-3 py-0 text-sm';
export const BTN_PRIMARY = 'nf-btn-red h-9 shrink-0 px-4 py-0 text-sm';
export const BTN_DANGER = 'nf-btn-ghost h-9 shrink-0 px-3 py-0 text-sm hover:!border-nf-red hover:!bg-nf-red/20 hover:!text-white';
export const INPUT = 'h-9 min-w-0 rounded border border-white/15 bg-black/40 px-3 text-sm text-white outline-none placeholder:text-white/40 focus:border-white/40';

export function Page({ title, description, children }: { title: string; description?: string; children: ReactNode }) {
  return (
    <div className="space-y-6">
      <header>
        <h2 className="text-2xl font-bold">{title}</h2>
        {description && <p className="mt-1 text-sm text-nf-secondary">{description}</p>}
      </header>
      {children}
    </div>
  );
}

/** A titled card; its rows are separated by hairlines. */
export function Group({ title, description, children, footer }: { title?: string; description?: ReactNode; children: ReactNode; footer?: ReactNode }) {
  return (
    <section>
      {(title || description) && (
        <div className="mb-2 px-1">
          {title && <h3 className="text-xs font-semibold uppercase tracking-widest text-nf-muted">{title}</h3>}
          {description && <p className="mt-1 text-xs leading-relaxed text-nf-muted">{description}</p>}
        </div>
      )}
      <div className="divide-y divide-white/[0.08] overflow-hidden rounded-lg border border-white/10 bg-white/[0.03]">{children}</div>
      {footer && <div className="mt-2 px-1 text-xs leading-relaxed text-nf-muted">{footer}</div>}
    </section>
  );
}

/** Label and description on the left, the control on the right (or below with `stacked`). */
export function Row({
  label,
  description,
  children,
  stacked,
}: {
  label: ReactNode;
  description?: ReactNode;
  children?: ReactNode;
  stacked?: boolean;
}) {
  return (
    <div data-setting={typeof label === 'string' ? label : ''} className={`px-4 py-3.5 ${stacked ? 'space-y-3' : 'flex items-center gap-4'}`}>
      <div className="min-w-0 flex-1">
        <div className="text-sm font-semibold">{label}</div>
        {description && <div className="mt-0.5 text-xs leading-relaxed text-nf-muted">{description}</div>}
      </div>
      {children != null && <div className={stacked ? '' : 'flex shrink-0 items-center gap-2'}>{children}</div>}
    </div>
  );
}

/** Free-form content inside a group (lists, previews…). */
export function Block({ children, className = '', onContextMenu }: { children: ReactNode; className?: string; onContextMenu?: React.MouseEventHandler }) {
  return <div data-context-card={onContextMenu ? '' : undefined} onContextMenu={onContextMenu} className={`px-4 py-3.5 ${className}`}>{children}</div>;
}

export function Advanced({ label, children }: { label: string; children: ReactNode }) {
  return <details className="group">
    <summary className="cursor-pointer rounded-md bg-white/5 px-4 py-3 text-sm font-semibold hover:bg-white/10">
      Advanced <span className="ml-2 font-normal text-nf-secondary">{label}</span>
    </summary>
    <div className="tf-enter mt-5 space-y-6">{children}</div>
  </details>;
}

export function Switch({ checked, onChange, label, disabled }: { checked: boolean; onChange: (v: boolean) => void; label?: string; disabled?: boolean }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={`relative h-6 w-11 shrink-0 rounded-full transition-colors disabled:opacity-50 ${checked ? 'bg-nf-red' : 'bg-nf-track'}`}
    >
      <span className={`absolute inset-y-[3px] left-[3px] aspect-square rounded-full bg-white shadow transition-transform ${checked ? 'translate-x-[1.25rem]' : 'translate-x-0'}`} />
    </button>
  );
}

export function ToggleRow({ label, description, checked, onChange, disabled }: { label: string; description?: ReactNode; checked: boolean; onChange: (v: boolean) => void; disabled?: boolean }) {
  return (
    <Row label={label} description={description}>
      <Switch checked={checked} onChange={onChange} label={label} disabled={disabled} />
    </Row>
  );
}

/** Small segmented choice (e.g. subtitle size S / M / L / XL). */
export function Segmented<T extends string | number>({ value, options, onChange }: { value: T; options: [T, string][]; onChange: (v: T) => void }) {
  return (
    <div className="flex flex-wrap justify-end gap-1.5">
      {options.map(([v, label]) => (
        <button
          key={String(v)}
          aria-pressed={value === v}
          type="button"
          onClick={() => onChange(v)}
          className={`rounded border px-2.5 py-1 text-xs transition-colors ${
            value === v ? 'border-white bg-white font-semibold text-black' : 'border-white/25 text-nf-secondary hover:text-white'
          }`}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

export function StatusText({ tone = 'muted', children }: { tone?: 'muted' | 'good' | 'warn' | 'bad'; children: ReactNode }) {
  const color = tone === 'good' ? 'text-nf-green' : tone === 'warn' ? 'text-nf-warn' : tone === 'bad' ? 'text-nf-red' : 'text-nf-muted';
  return <span className={`text-xs ${color}`}>{children}</span>;
}

/**
 * A number setting that's saved when you leave the field or press Enter, not on every keystroke
 * (typing a port used to save, and restart the torrent engine, once per digit, and clamping each
 * partial value made some numbers impossible to type). Out-of-range values are clamped on save.
 */
export function NumberField({
  value,
  onCommit,
  min,
  max = Infinity,
  step,
  integer = true,
  empty = min,
  label,
  className,
}: {
  value: number;
  onCommit: (v: number) => void;
  min: number;
  max?: number;
  step?: number;
  integer?: boolean;
  /** Saved when the field is left empty. */
  empty?: number;
  label: string;
  className?: string;
}) {
  const [text, setText] = useState(String(value));
  const [editing, setEditing] = useState(false);
  useEffect(() => {
    if (!editing) setText(String(value));
  }, [value, editing]);
  const commit = (direction = 0) => {
    setEditing(false);
    const raw = text.trim() === '' ? empty : Number(text);
    const next = Number(((Number.isFinite(raw) ? raw : value) + direction * (step ?? 1)).toFixed(6));
    const n = Math.max(min, Math.min(max, integer ? Math.round(next) : next));
    setText(String(n));
    if (n !== value) onCommit(n);
  };
  const adjust = (direction: number) => <button type="button" aria-label={`${direction > 0 ? 'Increase' : 'Decrease'} ${label}`}
    disabled={direction > 0 ? Number(text) >= max : Number(text) <= min}
    onMouseDown={e => e.preventDefault()} onClick={() => commit(direction)}
    className="grid h-9 w-8 place-items-center rounded-md text-white/85 hover:bg-white/15 disabled:opacity-30">
    {direction > 0 ? <Plus size={15} /> : <Minus size={15} />}
  </button>;
  return (
    <div className="nf-stepper inline-flex items-center rounded-md border border-white/15 bg-black/30">
    {adjust(-1)}
    <input
      type="number"
      min={min}
      max={Number.isFinite(max) ? max : undefined}
      step={step}
      value={text}
      onFocus={() => setEditing(true)}
      onChange={(e) => {
        setEditing(true);
        setText(e.target.value);
      }}
      onBlur={() => commit()}
      onKeyDown={(e) => {
        if (e.key === 'Enter') e.currentTarget.blur();
        if (e.key === 'Escape' && editing) {
          e.stopPropagation();
          setEditing(false);
          setText(String(value));
        }
      }}
      aria-label={label}
      className={className}
    />
    {adjust(1)}
    </div>
  );
}
