import { act, cleanup, render, renderHook, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { browserAddress } from '../src/lib/browserAddress';
import { api, login, SERVER_RECOVERED, SERVER_UNREACHABLE } from '../src/remote/api';
import { ReconnectingLibrary, ServerUnavailable, useServerConnection } from '../src/remote/ServerConnection';

const { items } = vi.hoisted(() => ({ items: vi.fn(() => [] as unknown[]) }));
vi.mock('../src/remote/offline', () => ({ useOfflineItems: items }));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Browser access QR addresses', () => {
  const host = { port: 8732, local_name: 'truongflix-dcb100.local', addresses: ['192.168.1.6'] };
  it('keeps the LAN origin after a DHCP change and allows an IP fallback without a VPN', () => {
    const local = browserAddress(host, null, 'auto');
    expect(local).toMatchObject({ url: 'http://truongflix-dcb100.local:8732', canSwitch: true });
    const moved = { ...host, addresses: ['192.168.1.18'] };
    expect(browserAddress(moved, null, 'auto')).toEqual(local);
    expect(browserAddress(moved, null, 'ip').url).toBe('http://192.168.1.18:8732');
    expect(browserAddress({ ...host, local_name: null }, null, 'auto')).toMatchObject({
      url: 'http://192.168.1.6:8732', canSwitch: false,
    });
    expect(browserAddress({ ...host, addresses: [] }, null, 'ip').url).toBe(local.url);
    expect(browserAddress(null, null, 'auto').url).toBeNull();
  });
  it('prefers configured HTTPS and keeps both local options available', () => {
    const secure = 'https://host.example.ts.net';
    expect(browserAddress(host, secure, 'auto')).toMatchObject({ url: secure, local: false });
    expect(browserAddress(host, secure, 'local').url).toBe('http://truongflix-dcb100.local:8732');
    expect(browserAddress(host, secure, 'ip').url).toBe('http://192.168.1.6:8732');
  });
});

const connected = () => Response.json({ type: 'truongflix', version: 1 });
const fire = async (type: string) => act(async () => { window.dispatchEvent(new Event(type)); });
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

describe('the browser reconnect screen', () => {
  it('checks the LAN directly even without internet and sends no session token', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    const fetch = vi.fn(async () => connected());
    vi.stubGlobal('fetch', fetch);
    const { result } = renderHook(() => useServerConnection(true));
    await act(async () => {});
    expect(fetch).toHaveBeenCalledWith('/api/server/info', {
      credentials: 'omit', cache: 'no-store', redirect: 'error', signal: expect.any(AbortSignal),
    });
    expect(result.current.unavailable).toBe(false);
  });

  it('recovers automatically from a cold cached launch, with bounded retries and no polling after success', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('navigator', { onLine: true, serviceWorker: { controller: {} } });
    const fetch = vi.fn(async () => Response.json({ type: 'other' }));
    vi.stubGlobal('fetch', fetch);
    const { result } = renderHook(() => useServerConnection(true));
    await advance(0);
    expect(result.current.unavailable).toBe(true);
    await fire(SERVER_UNREACHABLE);
    expect(fetch).toHaveBeenCalledTimes(1);
    for (const interval of [2000, 4000, 8000, 16000, 30000, 30000]) {
      const before = fetch.mock.calls.length;
      await advance(interval - 1);
      expect(fetch).toHaveBeenCalledTimes(before);
      await advance(1);
      expect(fetch).toHaveBeenCalledTimes(before + 1);
    }
    const recovered = vi.fn();
    window.addEventListener(SERVER_RECOVERED, recovered);
    fetch.mockImplementation(async () => connected());
    await advance(30000);
    expect(recovered).toHaveBeenCalledOnce();
    await fire('online');
    expect(recovered).toHaveBeenCalledOnce();
    window.removeEventListener(SERVER_RECOVERED, recovered);
    expect(result.current.unavailable).toBe(false);
    fetch.mockClear();
    await advance(90000);
    expect(fetch).not.toHaveBeenCalled();
    await fire(SERVER_UNREACHABLE);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('stops hidden work, ignores stale checks and supports manual retry', async () => {
    vi.useFakeTimers();
    let finish!: (r: Response) => void;
    const fetch = vi.fn(async () => connected())
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockImplementationOnce(() => new Promise<Response>(done => { finish = done; }));
    vi.stubGlobal('fetch', fetch);
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    const { result, unmount } = renderHook(() => useServerConnection(true));
    await fire('offline');
    expect(result.current.unavailable).toBe(true);
    await act(async () => result.current.retry());
    hidden.mockReturnValue(true);
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    await advance(60000);
    expect(fetch).toHaveBeenCalledTimes(2);
    hidden.mockReturnValue(false);
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    await act(async () => { finish(new Response(null, { status: 500 })); });
    expect(result.current.unavailable).toBe(false);
    unmount();
    await fire('online');
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('distinguishes a failed connection from access errors and cancelled requests', async () => {
    vi.stubGlobal('localStorage', { getItem: () => null });
    const listener = vi.fn();
    window.addEventListener(SERVER_UNREACHABLE, listener);
    try {
      const fetch = vi.fn()
        .mockResolvedValueOnce(Response.json({ error: 'Wrong code' }, { status: 403 }))
        .mockRejectedValueOnce(new DOMException('Cancelled', 'AbortError'))
        .mockRejectedValueOnce(new TypeError('Network error'))
        .mockResolvedValueOnce(new Response(null, { status: 502 }));
      vi.stubGlobal('fetch', fetch);
      await expect(login('000000')).rejects.toThrow('Wrong code');
      const ctrl = new AbortController();
      ctrl.abort();
      await expect(api('/library', { signal: ctrl.signal })).rejects.toThrow();
      expect(listener).not.toHaveBeenCalled();
      await expect(login('000000')).rejects.toThrow('Network error');
      await expect(api('/library')).rejects.toThrow();
      expect(listener).toHaveBeenCalledTimes(2);
    } finally {
      window.removeEventListener(SERVER_UNREACHABLE, listener);
    }
  });

  it('keeps search, filters, focus and browsing position through repeated reconnect attempts', () => {
    vi.stubGlobal('scrollTo', vi.fn());
    vi.stubGlobal('scrollY', 680);
    const page = (status?: string) => <ReconnectingLibrary fallback={status && <button>{status}</button>}>
      <input type="search" /><select><option>All</option><option>TV</option></select>
    </ReconnectingLibrary>;
    const { rerender } = render(page());
    const search = screen.getByRole<HTMLInputElement>('searchbox');
    search.value = 'Dexter';
    screen.getByRole<HTMLSelectElement>('combobox').value = 'TV';
    search.focus();
    rerender(page('Try again'));
    expect(screen.queryByRole('searchbox')).toBeNull();
    screen.getByRole('button').focus();
    vi.stubGlobal('scrollY', 0);
    rerender(page('Checking'));
    rerender(page());
    expect(screen.getByRole<HTMLInputElement>('searchbox').value).toBe('Dexter');
    expect(screen.getByRole<HTMLSelectElement>('combobox').value).toBe('TV');
    expect(document.activeElement).toBe(search);
    expect(window.scrollTo).toHaveBeenLastCalledWith({ top: 680, behavior: 'instant' });
  });

  it('offers downloads only for a complete copy belonging to the active profile and library', () => {
    const props = { checking: false, retry: vi.fn(), openDownloads: vi.fn(), viewer: { id: 1, profile: { generation: 'a' } } };
    items.mockReturnValue([
      { profile: 2, generation: 'a', state: 'done' },
      { profile: 1, generation: 'b', state: 'done' },
      { profile: 1, generation: 'a', state: 'failed' },
    ]);
    const { rerender } = render(<ServerUnavailable {...props} />);
    expect(screen.queryByText('Open downloads')).toBeNull();
    items.mockReturnValue([{ profile: 1, generation: 'a', state: 'done' }]);
    rerender(<ServerUnavailable {...props} />);
    screen.getByText('Open downloads').click();
    expect(props.openDownloads).toHaveBeenCalledOnce();
    rerender(<ServerUnavailable {...props} viewer={null} />);
    expect(screen.queryByText('Open downloads')).toBeNull();
  });
});
