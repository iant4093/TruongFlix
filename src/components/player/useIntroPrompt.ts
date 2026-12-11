import { useEffect, useState } from 'react';

export function useIntroPrompt(playback: string, start: number | undefined, controlsShown: boolean) {
  const [expired, setExpired] = useState<string | null>(null);
  const key = start == null ? null : `${playback}:${start}`;
  useEffect(() => {
    setExpired(null);
    if (!key) return;
    const timer = window.setTimeout(() => setExpired(key), 6000);
    return () => window.clearTimeout(timer);
  }, [key]);
  return controlsShown || key == null || expired !== key;
}
