// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkForUpdate, serverHasNewVersion } from '../src/remote/updateCheck';

const page = (script: string) => `<!doctype html><html><head><script type="module" crossorigin src="${script}"></script></head><body></body></html>`;

describe('browser app update check', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    document.head.innerHTML = '';
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('waits for editors and open dialogs, including ones opened during a version check', async () => {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    document.head.innerHTML = '<script type="module" src="/assets/remote-old.js"></script>';
    const reload = vi.fn();
    const fetchPage = vi.fn(async () => new Response(page('/assets/remote-new.js')));
    vi.stubGlobal('fetch', fetchPage);
    for (const markup of ['<form><select></select></form>', '<input value="unsaved">', '<dialog open></dialog>',
      '<section role="dialog"></section>', '<div aria-modal="true"></div>']) {
      document.body.innerHTML = markup;
      await checkForUpdate(reload);
    }
    expect(fetchPage).not.toHaveBeenCalled();
    document.body.replaceChildren();
    const checking = checkForUpdate(reload);
    document.body.innerHTML = '<textarea>draft</textarea>';
    await checking;
    expect(fetchPage).toHaveBeenCalledTimes(1);
    expect(reload).not.toHaveBeenCalled();
    document.body.innerHTML = '<dialog></dialog><input type="range"><input type="search">';
    await checkForUpdate(reload);
    expect(reload).toHaveBeenCalledOnce();
  });

  it('sees a new build on the PC', async () => {
    document.head.innerHTML = '<script type="module" src="/assets/remote-old.js"></script>';
    vi.stubGlobal('fetch', vi.fn(async () => new Response(page('/assets/remote-new.js'))));
    expect(await serverHasNewVersion()).toBe(true);
  });

  it('stays put on the same build', async () => {
    document.head.innerHTML = '<script type="module" src="/assets/remote-same.js"></script>';
    vi.stubGlobal('fetch', vi.fn(async () => new Response(page('/assets/remote-same.js'))));
    expect(await serverHasNewVersion()).toBe(false);
  });
});
