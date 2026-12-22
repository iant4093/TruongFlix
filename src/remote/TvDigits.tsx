import { useEffect, useRef } from 'react';
import { Delete } from 'lucide-react';

/** TV remotes frequently have neither number keys nor a software PIN keyboard. */
export default function TvDigits({ value, length, onChange, disabled, label }: {
  value: string; length: number; onChange: (value: string) => void; disabled: boolean; label: string;
}) {
  const first = useRef<HTMLButtonElement>(null);
  const digits = useRef(value);
  digits.current = value;
  const input = (key: string) => {
    if (disabled) return;
    if (key === 'Backspace') digits.current = digits.current.slice(0, -1);
    else if (key === 'Clear') digits.current = '';
    else if (digits.current.length < length) digits.current += key;
    else return;
    onChange(digits.current);
  };
  useEffect(() => {
    if (!disabled) first.current?.focus({ preventScroll: true });
  }, [disabled]);
  useEffect(() => {
    function key(e: KeyboardEvent) {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || document.querySelector('dialog[open]')) return;
      if (!/^\d$/.test(e.key) && e.key !== 'Backspace') return;
      e.preventDefault();
      input(e.key);
    }
    window.addEventListener('keydown', key, true);
    return () => window.removeEventListener('keydown', key, true);
  });
  return <div className="flex flex-col items-center gap-4" aria-label={label} role="group" data-tv-digits="">
    <output className="flex gap-3" aria-label={`${value.length} of ${length} digits`}>
      {Array.from({ length }, (_, i) => <span key={i} className={`size-4 rounded-full border border-white/60 ${i < value.length ? 'bg-white' : ''}`} />)}
    </output>
    <div className="grid grid-cols-3 gap-2">
      {['1','2','3','4','5','6','7','8','9','Clear','0','Backspace'].map(key =>
        <button key={key} ref={key === '1' ? first : undefined} type="button" aria-label={key}
          disabled={disabled} onClick={() => input(key)}
          className="flex h-11 w-20 items-center justify-center rounded-md bg-white/10 text-lg font-semibold hover:bg-white/20 focus:bg-white focus:text-black">
          {key === 'Backspace' ? <Delete size={24} /> : key}
        </button>
      )}
    </div>
  </div>;
}
