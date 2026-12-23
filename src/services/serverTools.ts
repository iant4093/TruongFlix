import { listen } from '@tauri-apps/api/event';
import { nativeReply, type ServerVideo } from './serverVideo';

interface ToolReply {
  request: string;
  id: string;
  result?: unknown;
  path?: string;
  error?: string;
  status?: number;
}

/** Rust accepts one reply per request, and resolves media tokens into scoped
 * loopback URLs. The hosted page retains the device and profile credentials. */
export function serverTool<T>(movie: ServerVideo, operation: string, input?: unknown, signal?: AbortSignal): Promise<T> {
  if (!movie.tools) return Promise.reject(Error('Update the connected desktop and server for this control.'));
  const id = crypto.randomUUID();
  return new Promise<T>((resolve, reject) => {
    let disposed = false;
    let stop: (() => void) | undefined;
    const cancel = () => fail(new DOMException('Cancelled', 'AbortError'));
    function finish() {
      disposed = true;
      window.clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      stop?.();
    }
    function fail(error: unknown) {
      if (disposed) return;
      finish();
      if (operation === 'stream' && stop)
        void serverTool(movie, 'discard', { id }).catch(() => {});
      reject(error);
    }
    // A commit drains at most one in-flight and one final progress request
    // (6.5 s each) before switching. Stay within the native staged URL lease.
    const timeout = operation === 'stream' || operation === 'cast' || operation === 'episodeNext' ? 195000
      : operation.startsWith('subtitle') ? 35000 : operation === 'commit' ? 30000 : 14000;
    const timer = window.setTimeout(() => fail(Error('The server took too long to respond.')), timeout);
    if (signal?.aborted) return cancel();
    signal?.addEventListener('abort', cancel, { once: true });
    void listen<ToolReply>('server-tool', ({ payload }) => {
      if (disposed || payload.request !== movie.request || payload.id !== id) return;
      if (payload.error) return fail(Object.assign(Error(payload.error), { status: payload.status }));
      if (operation === 'stream') {
        if (!payload.path || !/^http:\/\/127\.0\.0\.1:\d{1,5}\/_play\/[a-f0-9]{32,64}\/(?:file|index\.m3u8)$/.test(payload.path))
          return fail(Error('The server returned an invalid stream.'));
        finish();
        resolve({ ...Object(payload.result), id, path: payload.path } as T);
      } else {
        finish();
        resolve(payload.result as T);
      }
    }).then((unlisten) => {
      if (disposed) return unlisten();
      stop = unlisten;
      void nativeReply(movie, 'tool', { id, operation, input });
    }, fail);
  });
}
