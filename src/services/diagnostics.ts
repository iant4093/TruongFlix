import { invoke } from '@tauri-apps/api/core';

// Only send the exception message. Avoid serializing state, media, request payloads or stacks.
export function reportFailure(source: 'error' | 'render' | 'promise' | 'startup', error: unknown) {
  if (typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window)) return;
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : 'Unexpected error';
  void invoke('log_error', { source, message: message.slice(0, 2000) }).catch(() => {});
}
