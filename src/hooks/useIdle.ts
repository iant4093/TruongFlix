import { useCallback, useEffect, useRef, useState } from 'react';

export default function useIdle(ms = 3000) {
  const [active, setActive] = useState(true);
  const timer = useRef<number>();
  const wake = useCallback(() => {
    setActive(true);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setActive(false), ms);
  }, [ms]);
  useEffect(() => {
    wake();
    return () => window.clearTimeout(timer.current);
  }, [wake]);
  return { active, wake };
}
