import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';
import SourceVerification from '../src/components/browse/SourceVerification';
import CatalogDialog from '../src/components/browse/CatalogDialog';
import SourceBrowser from '../src/components/browse/SourceBrowser';
import Dialog from '../src/components/common/Dialog';
import { browseSource } from '../src/services/browse';
import type { CatalogDetail } from '../src/types/browse';
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('../src/services/browse', () => ({ browseSource: vi.fn() }));
beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(invoke).mockResolvedValue(undefined);
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { queueMicrotask(() => callback(0)); return 1; });
  vi.stubGlobal('cancelAnimationFrame', () => {});
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
    x: 40, y: -20, left: 40, top: -20, right: 740, bottom: 400, width: 700, height: 420, toJSON: () => ({}),
  });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
it('clips the native verification view away from the close control and hides it on unmount', async () => {
  const view = render(<SourceVerification requestId="request-fixture" onRetry={vi.fn()} onCancel={vi.fn()} />);
  await waitFor(() => expect(invoke).toHaveBeenCalledWith('source_browser_place', { requestId: 'request-fixture', rect: {
    x: 40, y: 64, width: 700, height: 336, viewportWidth: window.innerWidth, viewportHeight: window.innerHeight,
  } }));
  view.unmount();
  expect(invoke).toHaveBeenLastCalledWith('source_browser_place', { requestId: 'request-fixture', rect: null });
});
it('offers a retry if the native panel cannot be displayed', async () => {
  vi.mocked(invoke).mockRejectedValueOnce(new Error('Native view unavailable'));
  const restart = vi.fn();
  render(<SourceVerification requestId="request-fixture" onRetry={restart} onCancel={vi.fn()} />);
  await screen.findByRole('alert');
  fireEvent.click(screen.getByRole('button', { name: 'Retry verification' }));
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  const shown = vi.mocked(invoke).mock.calls.filter(([, args]) => (args as { rect: unknown }).rect != null);
  expect(shown).toHaveLength(2);
  expect(restart).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Retry verification' }));
  expect(restart).toHaveBeenCalledOnce();
});

it('keeps the manual browser within the title and hides native content under menus and dialogs', async () => {
  vi.mocked(browseSource).mockResolvedValue({ requestId: 'manual', control: vi.fn(), close: vi.fn() });
  const item = { title: 'Example', imdbId: 'tt1234567' } as CatalogDetail;
  const closeTitle = vi.fn(), closeBrowser = vi.fn();
  const title = (menu: boolean, overlay: boolean) => <>
    <CatalogDialog title="Example" active onClose={closeTitle} onEscape={closeBrowser}>
      <button aria-haspopup="listbox" aria-expanded={menu}>Season</button>
      <SourceBrowser item={item} sourceUrl="https://example.org" onBack={closeBrowser} onSelected={vi.fn()} />
    </CatalogDialog>
    {overlay && <Dialog title="Confirm" priority={120} onClose={vi.fn()}>Review</Dialog>}
  </>;
  const view = render(title(false, false));
  const expectPane = async (shown: boolean) => waitFor(() => expect(invoke).toHaveBeenLastCalledWith(
    'source_browser_place', { requestId: 'manual', rect: shown ? expect.objectContaining({ y: 64, height: 336 }) : null },
  ));
  await expectPane(true);
  expect(screen.getByRole('dialog', { name: 'Example' }).contains(screen.getByRole('region', { name: 'Browse torrents for Example' }))).toBe(true);
  view.rerender(title(true, false));
  await expectPane(false);
  view.rerender(title(false, false));
  await expectPane(true);
  view.rerender(title(false, true));
  await expectPane(false);
  view.rerender(title(false, false));
  await expectPane(true);
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(closeBrowser).toHaveBeenCalledOnce();
  expect(closeTitle).not.toHaveBeenCalled();
  const signal = vi.mocked(browseSource).mock.calls[0][3]?.signal;
  view.unmount();
  expect(signal?.aborted).toBe(true);
  await expectPane(false);
});
