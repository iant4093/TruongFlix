import { forwardRef, useEffect, useRef, type ComponentPropsWithoutRef } from 'react';
import { Delete } from 'lucide-react';

export const PIN_DIGITS = 4;

type PinProps = Omit<ComponentPropsWithoutRef<'input'>, 'onChange'> & { onChange: (pin: string) => void };

export const PinInput = forwardRef<HTMLInputElement, PinProps>(function PinInput({ onChange, ...props }, ref) {
  return <input ref={ref} autoComplete="off" {...props} type="password" inputMode="numeric" maxLength={PIN_DIGITS}
    onChange={event => onChange(event.target.value.replace(/\D/g, '').slice(0, PIN_DIGITS))} />;
});

const keys = ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'Clear', '0', 'Backspace'];

/** Number buttons and hardware keys feed the same masked input. TV clients
 * also use this pad for six-digit pairing codes. */
export function DigitPad({ value, length = PIN_DIGITS, onChange, disabled, active = true, compact }: {
  value: string;
  length?: number;
  onChange: (digits: string) => void;
  disabled: boolean;
  active?: boolean;
  compact?: boolean;
}) {
  const first = useRef<HTMLButtonElement>(null);
  const digits = useRef(value);
  digits.current = value;
  const input = (key: string) => {
    if (disabled || !active) return;
    if (key === 'Backspace') digits.current = digits.current.slice(0, -1);
    else if (key === 'Clear') digits.current = '';
    else if (digits.current.length < length) digits.current += key;
    else return;
    onChange(digits.current);
  };
  useEffect(() => {
    if (compact && !disabled && active) first.current?.focus({ preventScroll: true });
  }, [compact, disabled, active]);
  useEffect(() => {
    if (!active) return;
    function key(e: KeyboardEvent) {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || (compact && document.querySelector('dialog[open]'))) return;
      if (!/^\d$/.test(e.key) && e.key !== 'Backspace') return;
      e.preventDefault();
      e.stopImmediatePropagation();
      input(e.key);
    }
    window.addEventListener('keydown', key, true);
    return () => window.removeEventListener('keydown', key, true);
  });
  return <div className={compact ? 'grid grid-cols-3 gap-2' : 'grid grid-cols-3 gap-3'}>
    {keys.map(key => {
      if (!compact && key === 'Clear') return <span key={key} />;
      const remove = key === 'Backspace';
      return <button key={key} ref={key === '1' ? first : undefined} type="button"
        data-nav-autofocus={!compact && key === '1' ? '' : undefined}
        aria-label={remove && !compact ? 'Delete' : key}
        disabled={!!compact && disabled} onClick={() => input(key)}
        className={compact ? 'flex h-11 w-20 items-center justify-center rounded-md bg-white/10 text-lg font-semibold hover:bg-white/20 focus:bg-white focus:text-black' :
          remove ? 'flex h-14 w-20 items-center justify-center rounded hover:bg-white/10' :
            'h-14 w-20 rounded bg-white/10 text-2xl font-semibold hover:bg-white/20'}>
        {remove ? <Delete size={24} /> : key}
      </button>;
    })}
  </div>;
}
