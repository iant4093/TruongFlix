import { timeoutSignal } from '../lib/timeout';
import { clearHomeRotation } from '../services/discovery/rotation';

/** Tiny client for the TruongFlix media server's `/api`. */

const TOKEN = 'tf-remote-token';

export class AuthError extends Error {}

/** Fired on `window` when the media server no longer accepts this browser's sign-in. */
export const SIGNED_OUT = 'tf-signed-out';
export const SERVER_UNREACHABLE = 'tf-server-unreachable';
export const SERVER_RECOVERED = 'tf-server-recovered';

// A failed request is a reason to check the server, never a reason to discard
// the session or replay a write. Normal cancellations and API errors are local.
async function request(path: string, options: RequestInit, cancelled?: AbortSignal) {
  try {
    const response = await fetch(path, options);
    if ([502, 503, 504].includes(response.status)) window.dispatchEvent(new Event(SERVER_UNREACHABLE));
    return response;
  } catch (error) {
    if (!cancelled?.aborted) window.dispatchEvent(new Event(SERVER_UNREACHABLE));
    throw error;
  }
}

/** A refused request, with its HTTP status (e.g. 403 "Playing on another profile"). */
export class ApiStatusError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export const getToken = () => localStorage.getItem(TOKEN) ?? '';
export function setToken(t: string) {
  if (t) localStorage.setItem(TOKEN, t);
  else {
    localStorage.removeItem(TOKEN);
    clearHomeRotation(localStorage);
  }
}

/** `keepalive`: the request still completes if the page is closing (saving progress on the way out). */
/** `timeout`: give up after this many ms (default 45 s). */
export async function api<T>(path: string, init: { method?: string; body?: unknown; keepalive?: boolean; timeout?: number; signal?: AbortSignal } = {}): Promise<T> {
  // A PC that went away mid-request (asleep, off the Wi-Fi) can leave a request hanging for minutes;
  // giving up counts as being offline (downloads pause and resume later, progress is queued).
  const token = getToken();
  const controller = init.signal ? new AbortController() : null;
  const abort = () => controller?.abort(init.signal?.reason);
  const timeout = init.timeout ?? (init.keepalive ? 4000 : 45_000);
  const timer = controller ? setTimeout(() => controller.abort(new DOMException('The request took too long', 'TimeoutError')), timeout) : undefined;
  if (init.signal?.aborted) abort();
  else init.signal?.addEventListener('abort', abort, { once: true });
  try {
    const res = await request(`/api${path}`, {
      method: init.method ?? (init.body ? 'POST' : 'GET'),
      headers: { 'Content-Type': 'application/json', 'X-TF-Token': token },
      body: init.body ? JSON.stringify(init.body) : undefined,
      keepalive: init.keepalive,
      signal: controller?.signal ?? timeoutSignal(timeout),
    }, init.signal);
    const data = await res.json().catch(() => ({}));
    if (controller?.signal.aborted) throw controller.signal.reason;
    if (res.status === 401) {
      if (token === getToken()) {
        setToken('');
        window.dispatchEvent(new Event(SIGNED_OUT));
        throw new AuthError(data.error ?? 'Sign in again');
      }
      throw new ApiStatusError(401, data.error ?? 'The browser session changed');
    }
    if (!res.ok) throw new ApiStatusError(res.status, data.error ?? `Request failed (${res.status})`);
    return data as T;
  } finally {
    clearTimeout(timer);
    init.signal?.removeEventListener('abort', abort);
  }
}

export async function login(code: string) {
  const res = await request('/api/login', { signal: timeoutSignal(12000), method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? 'Wrong code');
  setToken(data.token);
}

export const qs = (params: Record<string, string | number | null | undefined>) =>
  '?' +
  Object.entries(params)
    .filter(([, v]) => v != null && v !== '')
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
    .join('&');
