import { useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion, useIsPresent } from 'framer-motion';
import { Lock, X } from 'lucide-react';
import { DigitPad, PIN_DIGITS } from './PinInput';
import { useLibraryStore, type PinRequest } from '../../store/useLibraryStore';
import { FullScreenOverlay } from '../common/Dialog';
import IconButton from '../common/IconButton';

/** 4-digit PIN entry (keyboard or on-screen keypad). */
export default function PinPrompt() {
  const request = useLibraryStore((s) => s.pinRequest);
  return <AnimatePresence>{request && <Pad key={request.title} request={request} />}</AnimatePresence>;
}

function Pad({ request }: { request: PinRequest }) {
  const setRequest = useLibraryStore((s) => s.setPinRequest);
  const [pin, setPin] = useState('');
  const [wrong, setWrong] = useState(0);
  const [checking, setChecking] = useState(false);
  const present = useIsPresent();

  const reset = useRef<number>();
  useEffect(() => () => window.clearTimeout(reset.current), [request]);
  const change = (next: string) => {
    if (checking) return;
    window.clearTimeout(reset.current);
    setPin(next);
    if (next.length === PIN_DIGITS) {
      setChecking(true);
      void Promise.resolve(request.check(next))
        .catch(() => false)
        .then((ok) => {
          // The prompt may have been cancelled or replaced while the PIN was being checked.
          setChecking(false);
          if (useLibraryStore.getState().pinRequest !== request) return setPin('');
          if (ok) {
            setRequest(null);
            request.then();
          } else {
            setWrong((w) => w + 1);
            reset.current = window.setTimeout(() => setPin(''), 350);
          }
        });
    }
  };

  return (
    <FullScreenOverlay
      onClose={() => setRequest(null)}
      label={request.title}
      priority={195}
      className="flex items-center justify-center bg-black/85 backdrop-blur-sm"
    >
      <IconButton onClick={() => setRequest(null)} aria-label="Cancel" size="lg" className="absolute right-8 top-8">
        <X className="h-8 w-8" />
      </IconButton>
      <div className="flex flex-col items-center">
        <Lock className="mb-4 h-8 w-8 text-nf-secondary" />
        <h2 className="text-3xl font-medium">{request.title}</h2>
        {request.subtitle && <p className="mt-2 text-nf-secondary">{request.subtitle}</p>}
        <motion.div key={wrong} animate={wrong ? { x: [0, -12, 12, -8, 8, 0] } : {}} transition={{ duration: 0.35 }} className="my-8 flex gap-4">
          {Array.from({ length: PIN_DIGITS }, (_, i) => (
            <span
              key={i}
              className={`flex h-16 w-14 items-center justify-center border-2 text-3xl ${i === pin.length ? 'border-white' : 'border-white/40'} ${
                wrong && pin.length === PIN_DIGITS ? 'border-nf-red' : ''
              }`}
            >
              {pin[i] ? '•' : ''}
            </span>
          ))}
        </motion.div>
        <DigitPad value={pin} disabled={checking} active={present} onChange={change} />
        {wrong > 0 && <p className="mt-6 text-sm text-nf-red">Wrong PIN. Try again.</p>}
      </div>
    </FullScreenOverlay>
  );
}
