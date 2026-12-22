import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Delete } from 'lucide-react';
import { useTvMode } from '../../lib/tvMode';
import { useBackToClose } from '../../remote/backStack';
import { BTN, BTN_PRIMARY } from '../settings/ui';
import Dialog from './Dialog';

const letters = '1234567890qwertyuiopasdfghjkl.zxcvbnm-:/';
const codeKeys = letters.replace(/[^a-z0-9]/g, '').toUpperCase();
const symbols = '1234567890!@#$%^&*()[]{}<>_+=~?.,:;/\'-"\\';

interface KeyboardProps {
  title: string;
  initial: string;
  limit: number;
  address?: boolean;
  numeric?: boolean;
  masked?: boolean;
  code?: boolean;
  done: (value: string) => void;
  close: () => void;
}

/** The keyboard sits above scrolling setup, settings and player panels. */
export function TextKeyboard({ title, initial, limit, address, numeric, masked, code, done, close }: KeyboardProps) {
  const first = useRef<HTMLButtonElement>(null);
  const preview = useRef<HTMLOutputElement>(null);
  const [value, type] = useState(initial);
  const [shift, setShift] = useState(false);
  const [special, setSpecial] = useState(false);
  const alphabet = shift ? letters.toUpperCase() : letters;
  const keys = numeric ? '1234567890' : code ? codeKeys : special ? symbols : alphabet;
  const append = (key: string) => type((v) => (v.length < limit ? v + key : v));
  const erase = () => type((v) => Array.from(v).slice(0, -1).join(''));
  useLayoutEffect(() => {
    if (preview.current) preview.current.scrollLeft = preview.current.scrollWidth;
  }, [value]);

  // Back belongs to the keyboard even inside a player or Watch Together.
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      close();
    };
    window.addEventListener('keydown', key, true);
    return () => window.removeEventListener('keydown', key, true);
  }, [close]);

  return createPortal(
    <Dialog
      title={title}
      priority={250}
      onClose={close}
      initialFocus={first}
      backdropProps={{ 'data-tv-keyboard': '' }}
    >
      <output
        ref={preview}
        aria-live="polite"
        className="mb-4 block overflow-hidden whitespace-pre rounded-md bg-black/40 p-3 font-mono text-lg"
      >
        {value ? (masked ? '•'.repeat(value.length) : value) : address ? 'Enter an address' : 'Enter text'}
      </output>
      <div className={numeric ? 'mx-auto grid max-w-xs grid-cols-3 gap-2' : 'grid grid-cols-10 gap-1.5'}>
        {Array.from(keys, (key, i) => (
          <button
            type="button"
            ref={i === 0 ? first : undefined}
            key={i}
            className={
              'h-10 rounded-md bg-white/10 text-lg hover:bg-white/20 focus:bg-white focus:text-black' +
              (numeric && key === '0' ? ' col-start-2' : '') +
              (code && key === 'Z' ? ' col-start-1' : '')
            }
            onClick={() => append(key)}
          >
            {key}
          </button>
        ))}
      </div>
      <div className={'mt-3 flex flex-wrap items-center gap-2' + (numeric ? ' mx-auto max-w-xs' : '')}>
        <button type="button" className={BTN} onClick={() => type('')}>
          Clear
        </button>
        <button type="button" aria-label="Backspace" className={BTN} onClick={erase}>
          <Delete size={17} />
        </button>
        {!numeric && !code && (
          <button type="button" className={BTN} aria-pressed={special} onClick={() => setSpecial(!special)}>
            {special ? 'ABC' : '#+='}
          </button>
        )}
        {address ? (
          <button
            type="button"
            className={BTN}
            onClick={() => type((v) => ('https://' + v.replace(/^https?:\/\//, '')).slice(0, limit))}
          >
            https://
          </button>
        ) : (
          !numeric &&
          !code && (
            <>
              <button
                type="button"
                className={BTN}
                aria-label="Shift"
                aria-pressed={shift}
                onClick={() => {
                  setSpecial(false);
                  setShift(!shift);
                }}
              >
                Aa
              </button>
              <button type="button" className={BTN + ' flex-1'} onClick={() => append(' ')}>
                Space
              </button>
            </>
          )
        )}
        <button
          type="button"
          className={BTN_PRIMARY + ' ml-auto'}
          onClick={() => {
            done(value);
            close();
          }}
        >
          Done
        </button>
      </div>
    </Dialog>,
    document.fullscreenElement ?? document.body
  );
}

type Field = HTMLInputElement | HTMLTextAreaElement;

/** Use the native input setter so React's controlled inputs run their existing validation. */
function commit(field: Field, value: string) {
  if (!field.isConnected || field.disabled || field.readOnly || field.value === value) return;
  const proto = field instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(field, value);
  field.dispatchEvent(new Event('input', { bubbles: true }));
}

export default function ControllerKeyboard({
  web = false,
  nativeInput = false,
}: {
  web?: boolean;
  nativeInput?: boolean;
}) {
  const [field, setField] = useState<Field | null>(null);
  const close = () => setField(null);
  useBackToClose(web && !!field, close);
  useLayoutEffect(() => {
    if (!field) return;
    // A profile lock, sign-out, or navigation can remove the editor while a
    // draft is still open. Never carry it into the next screen.
    const guard = new MutationObserver(() => {
      if (!field.isConnected || field.closest('[hidden], [inert], [aria-hidden="true"], :disabled')) close();
    });
    for (let node: HTMLElement | null = field; node; node = node.parentElement) {
      guard.observe(node, { childList: true, attributeFilter: ['hidden', 'inert', 'aria-hidden', 'disabled'] });
    }
    return () => guard.disconnect();
  }, [field]);
  useEffect(() => {
    let typing: EventTarget | null = null;
    const input = (e: Event) => {
      if (e.target === document.activeElement) typing = e.target;
    };
    const blur = () => {
      typing = null;
    };
    const open = (event: KeyboardEvent) => {
      if (
        event.key !== 'Enter' ||
        event.repeat ||
        event.defaultPrevented ||
        event.isComposing ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey ||
        event.altKey
      )
        return;
      const el = event.target;
      if (
        !(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) ||
        el.disabled ||
        el.readOnly ||
        el.closest('[data-tv-own-keys], [data-live-browser], dialog[open]')
      )
        return;
      if (el instanceof HTMLInputElement && !['text', 'search', 'url', 'email', 'tel', 'password'].includes(el.type))
        return;
      // Enter after typing still submits, even when confirmed by a remote.
      // Vega also uses a native keyboard for its own remote.
      if (!useTvMode.getState().keyboard) return;
      if (typing === el || (nativeInput && event.isTrusted)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      setField(el);
    };
    window.addEventListener('input', input, true);
    window.addEventListener('blur', blur, true);
    window.addEventListener('keydown', open, true);
    return () => {
      window.removeEventListener('input', input, true);
      window.removeEventListener('blur', blur, true);
      window.removeEventListener('keydown', open, true);
    };
  }, [nativeInput]);
  if (!field) return null;
  const codeLength = Number(field.dataset.tvCode);
  return (
    <TextKeyboard
      title={field.getAttribute('aria-label') || field.placeholder || 'Enter text'}
      initial={field.value}
      limit={codeLength || (field.maxLength < 0 ? Infinity : field.maxLength)}
      masked={field.type === 'password'}
      numeric={field.inputMode === 'numeric'}
      address={field.type === 'url' || field.inputMode === 'url'}
      code={!!codeLength}
      done={(value) => commit(field, value)}
      close={close}
    />
  );
}
