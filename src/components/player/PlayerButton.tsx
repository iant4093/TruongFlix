import type { ReactNode } from 'react';

interface Props {
  label: string;
  title?: string;
  children: ReactNode;
  onClick: () => void;
  active?: boolean;
  autoFocus?: boolean;
  responsive?: boolean;
  className?: string;
}

/** Values belong in the menu and tooltip, so every transport control stays circular. */
export function PlayerButton({
  label,
  title = label,
  children,
  onClick,
  active,
  autoFocus,
  responsive,
  className = '',
}: Props) {
  return (
    <button
      type="button"
      title={title}
      aria-label={label}
      aria-expanded={active}
      data-nav-autofocus={autoFocus ? '' : undefined}
      onClick={(event) => {
        event.stopPropagation();
        onClick();
      }}
      className={`relative nf-glass shrink-0 ${responsive ? 'size-9 md:size-10 lg:size-12' : 'size-12'} ${active ? 'bg-white/20' : ''} ${className}`}
    >
      {children}
    </button>
  );
}

export function SkipTen({ forward }: { forward?: boolean }) {
  return (
    <svg
      viewBox="0 0 24 24"
      className="h-full w-full"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
    >
      <g transform={forward ? 'translate(24 0) scale(-1 1)' : undefined}>
        <path d="M4.5 12a7.5 7.5 0 1 0 2.2-5.3" />
        <path d="M4 3.5v3.7h3.7" strokeLinejoin="round" />
      </g>
      <text
        x="12"
        y="15.4"
        textAnchor="middle"
        fontSize="7.4"
        fontWeight="700"
        fill="currentColor"
        stroke="none"
        fontFamily="Helvetica Neue, Arial"
      >
        10
      </text>
    </svg>
  );
}
