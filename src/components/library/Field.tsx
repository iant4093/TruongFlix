import { useState, type InputHTMLAttributes } from 'react';
import { Delete } from 'lucide-react';
import { useTvMode } from '../../lib/tvMode';
import { Panel } from './Provider';

type Props = Omit<InputHTMLAttributes<HTMLInputElement>, 'onChange' | 'value'> & {
  value: string | number;
  change: (value: string) => void;
  'aria-label': string;
};

/** Keep native typing and touch. OK also works on TVs without a system keyboard. */
export default function Field({ value, change, ...props }: Props) {
  const [draft, set] = useState<string>();
  const [caps, shift] = useState(false);
  const decimal = props.inputMode === 'decimal',
    numeric = decimal || props.inputMode === 'numeric';
  const keys = numeric ? '1234567890' + (decimal ? '.' : '') : '1234567890qwertyuiopasdfghjkl-zxcvbnm.,!';
  const close = () => set(undefined);
  return (
    <>
      <input
        {...props}
        data-tv-own-keys=""
        value={value}
        onChange={(e) => change(e.target.value)}
        onKeyDown={(e) => {
          if (
            e.key !== 'Enter' ||
            e.nativeEvent.isComposing ||
            (e.nativeEvent.isTrusted && (!useTvMode.getState().keyboard || document.documentElement.classList.contains('tf-native-tv')))
          )
            return;
          e.preventDefault();
          set(String(value));
          shift(!value);
        }}
      />
      {draft !== undefined && (
        <Panel
          priority={145}
          title={props['aria-label']}
          close={close}
          footer={
            <>
              <button type="button" className="nf-btn-ghost mr-auto" onClick={() => set('')}>
                Clear
              </button>
              <button
                type="button"
                className="nf-btn-play"
                onClick={() => {
                  change(draft);
                  close();
                }}
              >
                Done
              </button>
            </>
          }
        >
          <p className="mb-4 min-h-12 overflow-x-auto whitespace-pre rounded-md bg-black/30 p-3" aria-live="polite">
            {draft}▏
          </p>
          <div className={numeric ? 'mx-auto grid max-w-xs grid-cols-3 gap-2' : 'grid grid-cols-10 gap-1'}>
            {[...keys].map((k) => (
              <button
                type="button"
                className="min-h-11 rounded bg-white/10 hover:bg-white/20"
                key={k}
                onClick={() => {
                  if (k === '.' && decimal && draft.includes(k)) return;
                  set((draft + (caps ? k.toUpperCase() : k)).slice(0, props.maxLength));
                  shift(false);
                }}
              >
                {caps ? k.toUpperCase() : k}
              </button>
            ))}
            {!numeric && (
              <>
                <button type="button" className="col-span-2 min-h-11 rounded bg-white/10" onClick={() => shift(!caps)}>
                  Aa
                </button>
                <button
                  type="button"
                  className="col-span-6 rounded bg-white/10"
                  onClick={() => set((draft + ' ').slice(0, props.maxLength))}
                >
                  Space
                </button>
              </>
            )}
            <button
              type="button"
              className={'grid min-h-11 place-items-center rounded bg-white/10 ' + (numeric ? '' : 'col-span-2')}
              aria-label="Backspace"
              onClick={() => set(draft.slice(0, -1))}
            >
              <Delete size={17} />
            </button>
          </div>
        </Panel>
      )}
    </>
  );
}
