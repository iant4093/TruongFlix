import { forwardRef, type ButtonHTMLAttributes, type ReactNode } from 'react';

type Variant = 'ghost' | 'plain' | 'filled' | 'surface' | 'overlay';
type Size = 'sm' | 'md' | 'lg';

interface Props extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children'> {
  /** Icon-only buttons need a spoken name. */
  'aria-label': string;
  children: ReactNode;
  variant?: Variant;
  size?: Size;
}

const SIZES: Record<Size, string> = { sm: 'h-8 w-8', md: 'h-9 w-9', lg: 'h-10 w-10' };

/** Round icon-only button. */
const IconButton = forwardRef<HTMLButtonElement, Props>(function IconButton(
  { variant = 'ghost', size = 'md', className = '', type = 'button', title, children, ...rest },
  ref,
) {
  return (
    <button
      ref={ref}
      type={type}
      data-variant={variant}
      title={title ?? rest['aria-label']}
      className={`nf-circle-btn focus-visible:ring-2 focus-visible:ring-white ${SIZES[size]} ${className}`}
      {...rest}
    >
      {children}
    </button>
  );
});

export default IconButton;
