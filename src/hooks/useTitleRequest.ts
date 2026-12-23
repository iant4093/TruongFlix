import { useEffect, useState } from 'react';
import { errorMessage } from '../lib/errors';

/** Title and season loaders may finish after the viewer moved on. Keep the
 * current title visible during a refresh, but never reuse another selection's
 * controls or metadata. Server requests can also cancel their underlying fetch. */
export default function useTitleRequest<T>(
  key: string,
  request: (signal: AbortSignal) => Promise<T> | null,
  retry = 0,
  onError?: (error: unknown) => void,
) {
  const [result, setResult] = useState<{ key: string; data: T }>();
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setError('');
    void request(signal)?.then(data => {
      if (!signal.aborted) setResult({ key, data });
    }).catch(e => {
      if (signal.aborted) return;
      setError(errorMessage(e));
      onError?.(e);
    });
    return () => controller.abort();
  }, [key, request, retry, onError]);
  return { data: result?.key === key ? result.data : null, error, setError };
}
