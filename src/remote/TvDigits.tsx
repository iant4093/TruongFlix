import { DigitPad } from '../components/profiles/PinInput';

/** TV remotes frequently have neither number keys nor a software PIN keyboard. */
export default function TvDigits({ value, length, onChange, disabled, label }: {
  value: string; length: number; onChange: (value: string) => void; disabled: boolean; label: string;
}) {
  return <div className="flex flex-col items-center gap-4" aria-label={label} role="group" data-tv-digits="">
    <output className="flex gap-3" aria-label={`${value.length} of ${length} digits`}>
      {Array.from({ length }, (_, i) => <span key={i} className={`size-4 rounded-full border border-white/60 ${i < value.length ? 'bg-white' : ''}`} />)}
    </output>
    <DigitPad compact value={value} length={length} onChange={onChange} disabled={disabled} />
  </div>;
}
