import type { ReactNode } from 'react';

export interface Segment<T> {
  value: T;
  label: ReactNode;
  icon?: ReactNode;
}

/**
 * Pill toggle between a few views (Movies / TV shows). Uses aria-pressed buttons in a labelled
 * group; the highlight fades in place even when a page scrolls.
 */
export default function SegmentedControl<T extends string | number | boolean>({
  value,
  options,
  onChange,
  ariaLabel,
  size = 'md',
  className = '',
  slide = true,
}: {
  value: T;
  options: Segment<T>[];
  onChange: (value: T) => void;
  ariaLabel: string;
  size?: 'sm' | 'md';
  className?: string;
  slide?: boolean;
}) {
  return (
    <div role="group" aria-label={ariaLabel} className={`flex shrink-0 rounded border border-white/20 bg-black/30 p-1 ${className}`}>
      {options.map((option) => {
        const selected = option.value === value;
        return (
          <button
            key={String(option.value)}
            type="button"
            aria-pressed={selected}
            onClick={() => onChange(option.value)}
            className={`relative flex items-center gap-1.5 rounded text-sm font-medium transition-colors duration-150 ${size === 'sm' ? 'px-3 py-1.5' : 'px-5 py-2'} ${
              selected ? (slide ? 'text-black' : 'bg-white text-black') : 'text-white/65 hover:text-white'
            }`}
          >
            {slide && <span aria-hidden className={`absolute inset-0 rounded bg-white transition-opacity duration-150 motion-reduce:transition-none ${selected ? 'opacity-100' : 'opacity-0'}`} />}
            <span className="relative flex items-center gap-1.5">
              {option.icon}
              {option.label}
            </span>
          </button>
        );
      })}
    </div>
  );
}
