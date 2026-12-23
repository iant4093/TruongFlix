import { useEffect, useRef, useState } from 'react';
import { Search, X } from 'lucide-react';
import { focusAndReveal } from '../../lib/scroll';

export function BrowseTabs<T extends string>({ value, options, onChange, ariaLabel, primary = false }: {
  value: T; options: readonly { value: T; label: string }[]; onChange: (value: T) => void; ariaLabel: string; primary?: boolean;
}) {
  return <div data-nav-tabs="" role="group" aria-label={ariaLabel} className={`flex items-stretch ${primary ? 'h-full gap-9' : 'gap-5 sm:gap-7'}`}>
    {options.map(option => <button key={option.value} data-browse-tab="" type="button" aria-pressed={option.value === value}
      onClick={() => { if (option.value !== value) onChange(option.value); }}
      className={`relative -mx-2.5 whitespace-nowrap rounded-lg px-2.5 py-2 font-semibold transition-colors motion-reduce:transition-none ${primary ? 'text-base' : 'text-sm sm:text-base'} ${option.value === value ? 'text-white' : 'text-white/55 hover:text-white/90'}`}>
      {option.label}
      <span aria-hidden className={`tf-indicator absolute inset-x-2.5 bottom-0 h-0.5 rounded-full ${primary ? 'bg-nf-red' : 'bg-white'}`} />
    </button>)}
  </div>;
}

export type CatalogView = 'discover' | 'explore' | 'ratings';
export function CatalogTabs({ value, onChange }: { value: CatalogView; onChange: (view: CatalogView) => void }) {
  return <BrowseTabs<CatalogView> ariaLabel="Browse view" value={value} onChange={onChange}
    options={[{ label: 'Discover', value: 'discover' }, { label: 'Explore', value: 'explore' },
      { label: 'Ratings', value: 'ratings' }]} />;
}

export function BrowseSearch({ value, onChange, placeholder, ariaLabel }: {
  value: string; onChange: (v: string) => void; placeholder: string; ariaLabel: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const open = expanded || !!value;
  const expand = () => {
    setExpanded(true);
    requestAnimationFrame(() => focusAndReveal(input.current));
  };
  useEffect(() => {
    window.addEventListener('browse-search', expand);
    return () => window.removeEventListener('browse-search', expand);
  }, []);
  const close = () => {
    onChange('');
    setExpanded(false);
    requestAnimationFrame(() => trigger.current?.focus({ preventScroll: true }));
  };
  return open ? <div className="flex h-10 w-64 max-w-full items-center gap-2 rounded-md border border-white/25 bg-black/30 px-3 focus-within:border-white/60"
    onBlur={e => { if (!value && !e.currentTarget.contains(e.relatedTarget) &&
      !(e.relatedTarget instanceof Element && e.relatedTarget.closest('[data-tv-keyboard]'))) setExpanded(false); }}>
    <Search className="h-4 w-4 shrink-0 text-white/60" aria-hidden />
    <input ref={input} aria-label={ariaLabel} value={value} onChange={e => onChange(e.target.value)} placeholder={placeholder}
      onKeyDown={e => { if (e.key === 'Escape') { e.stopPropagation(); e.preventDefault(); close(); } }}
      className="min-w-0 flex-1 scroll-mt-36 bg-transparent text-sm outline-none" />
    <button aria-label="Close search" type="button" onMouseDown={e => e.preventDefault()} onClick={close} className="p-1 text-white/60 hover:text-white"><X className="h-4 w-4" /></button>
  </div> : <button ref={trigger} type="button" aria-label={ariaLabel} title={placeholder} onClick={expand}
    className="flex h-10 w-10 items-center justify-center rounded-full text-white/80 hover:bg-white/10 hover:text-white"><Search className="h-5 w-5" /></button>;
}
