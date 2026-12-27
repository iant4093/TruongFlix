import test from 'node:test';
import { chromium } from 'playwright-core';
import { mkdtemp, writeFile, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { startServer } from '../../server/test-host.mjs';

// Windows keeps SQLite and media files locked until the processes exit.
// Node runs after-hooks in registration order and stops on the first error.
async function clientFixture(t, prefix) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const media = join(root, 'media');
  let server, browser;
  t.after(async () => {
    try {
      await browser?.close();
    } finally {
      try {
        await server?.close();
      } finally {
        await rm(root, { recursive: true, force: true, maxRetries: 5 });
      }
    }
  });
  await mkdir(media);
  async function start(options) {
    server = await startServer({ port: 0, media, data: join(root, 'data'), ...options });
    browser = await chromium.launch({
      channel: 'chrome',
      headless: true,
      args: ['--autoplay-policy=no-user-gesture-required'],
    });
    return { browser, origin: 'http://127.0.0.1:' + server.address().port };
  }
  return { media, start };
}

const padSupport = async (page) => {
  await page.evaluate(() => {
    const pad = {
      id: 'Testing controller',
      index: 0,
      mapping: 'standard',
      buttons: Array.from({ length: 17 }, () => ({ pressed: false, value: 0 })),
      axes: [0, 0],
      connected: true,
    };
    Object.defineProperty(navigator, 'getGamepads', { value: () => [pad] });
    window.dispatchEvent(Object.assign(new Event('gamepadconnected'), { gamepad: pad }));
  });
  return async (...buttons) => {
    for (const key of buttons)
      await page.evaluate(async (index) => {
        const frame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const button = navigator.getGamepads()[0].buttons[index];
        button.pressed = true;
        button.value = 1;
        await frame();
        button.pressed = false;
        button.value = 0;
        await frame();
      }, key);
  };
};

test(
  'Web and TV clients share a library, resume video and music and honor device sign-out',
  { timeout: 120000 },
  async (t) => {
    const { media, start } = await clientFixture(t, 'tf-clients-');
    const make = (...a) => execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', ...a], { timeout: 20000 });
    make(
      '-i',
      'testsrc2=size=320x180:rate=12',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=330',
      '-t',
      '120',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-c:a',
      'aac',
      '-pix_fmt',
      'yuv420p',
      '-movflags',
      '+faststart',
      join(media, 'Arrival.mp4')
    );
    make(
      '-i',
      'sine=frequency=330:duration=30',
      '-metadata',
      'title=Sunrise',
      '-metadata',
      'album=Sky',
      '-metadata',
      'artist=Clouds',
      join(media, 'Sunrise.mp3')
    );
    await writeFile(join(media, 'Sunrise.lrc'), '[00:00.0]Hello world\n[00:04.00]Look at the stars');
    await writeFile(
      join(media, 'Arrival.nfo'),
      '<movie><title>Arrival</title><year>2025</year><plot>A journey to another world.</plot><mpaa>PG</mpaa><genre>Adventure</genre></movie>'
    );
    const errors = [],
      unauthorized = [];
    let revoked;
    const { browser, origin } = await start({
      scanMinutes: 0,
      code: '111111',
      profiles: [{ name: 'Family' }, { name: 'Owner', pin: '2222' }],
      onError: (e) => errors.push(e),
    });
    const requests = [];
    async function connect(opts = {}) {
      const page = await browser.newPage({ viewport: { width: 1280, height: 720 }, ...opts });
      page.setDefaultTimeout(15000);
      page.on('response', (res) => {
        if (res.url().startsWith(origin + '/api/')) {
          const path = new URL(res.url()).pathname;
          requests.push(path);
          if (res.status() === 401 && page === revoked) unauthorized.push(path);
          else if (res.status() >= 400) errors.push(path + ' ' + res.status());
        }
      });
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(origin);
      return page;
    }
    const btn = (p, name) => p.getByRole('button', { name, exact: true });
    const login = async (p) => {
      await p.locator('input').fill('111111');
      await p.keyboard.press('Enter');
      await btn(p, 'Family').click();
      await p.locator('[data-browser-app]').waitFor();
    };
    const remote = async (p, ...actions) => {
      for (const action of actions) {
        await p.evaluate((action) => {
          for (const release of [false, true])
            window.dispatchEvent(new CustomEvent('tf-tv-input', { detail: { action, release, controller: true } }));
        }, action);
        await delay(150);
      }
    };
    const tvOpts = {
      userAgent: 'Mozilla/5.0 (Linux; Android 12) AppleWebKit/537.36 Chrome/143.0.0.0 Safari/537.36 TruongFlixTV/3.0',
    };

    const p = await connect();
    await login(p);
    await btn(p, 'Play').first().click();
    await p.waitForFunction(() => document.querySelector('video')?.currentTime > 0.3);
    await btn(p, 'Pause').click();
    await p.getByRole('slider', { name: 'Seek' }).hover();
    await p.waitForFunction(() =>
      [...document.images].some((img) => img.src.startsWith('data:image/jpeg;base64,') && img.naturalWidth > 0)
    );
    await btn(p, 'Settings').click();
    const skipIntro = (page) => page.getByRole('switch', { name: 'Skip intros automatically' });
    await skipIntro(p).click();
    await btn(p, 'Sleep timer').click();
    await btn(p, '15 min').click();
    await btn(p, '15 min').waitFor({ state: 'hidden' });
    await btn(p, 'Settings').click();
    await btn(p, 'Sleep timer').click();
    await p.getByText(/Pausing in /).waitFor();
    await btn(p, 'Back to settings').click();
    await btn(p, 'Speed').click();
    await btn(p, '1.25×').click();
    await btn(p, 'Close menu').waitFor({ state: 'hidden' });
    await btn(p, 'Forward 10 seconds').click();
    await p.waitForFunction(() => document.querySelector('video')?.currentTime > 10);
    await btn(p, 'Back').click();
    await btn(p, 'Resume').waitFor();
    await btn(p, 'Add to My List').click();
    await btn(p, 'Remove from My List').waitFor();
    await btn(p, 'Home').click();
    await p.getByText('Continue Watching', { exact: true }).first().waitFor();
    assert.equal(await p.getByText('No matching titles.').count(), 0);
    await btn(p, 'Switch profile').click();
    await btn(p, 'Viewing activity').click();
    await btn(p, 'Hide Arrival from viewing history').waitFor();
    await p.keyboard.press('Escape');
    await btn(p, 'Switch profile').click();
    await btn(p, 'TruongFlix Wrapped').click();
    await p.getByText(/Your Wrapped fills in/).waitFor();
    await p.keyboard.press('Escape');
    await btn(p, 'Library').click();
    await btn(p, 'Music').first().click();
    await btn(p, 'Play Sky').click();
    await btn(p, 'Lyrics').click();
    const music = p.getByRole('dialog', { name: 'Now Playing' });
    await music.getByText('Hello world').first().waitFor();
    await music.getByRole('button', { name: 'Pause', exact: true }).click();
    await btn(p, 'Close Now Playing').click();
    await music.waitFor({ state: 'hidden' });
    await btn(p, 'Overview').click();
    const tv = await connect(tvOpts);
    // The loading screen must never give a remote's first OK press to Sign out.
    await tv.route(
      '**/api/profiles',
      async (route) => {
        await delay(350);
        await route.continue();
      },
      { times: 1 }
    );
    const focused = (page, label) =>
      page.waitForFunction(
        (label) =>
          document.activeElement?.textContent?.trim() === label ||
          document.activeElement?.getAttribute('aria-label') === label,
        label
      );
    await focused(tv, '1');
    await remote(tv, ...Array(6).fill('accept'));
    await focused(tv, 'Continue');
    await remote(tv, 'accept');
    await focused(tv, 'Family');
    await remote(tv, 'accept');
    await tv.locator('[data-browser-app]').waitFor();
    await btn(tv, 'Remove from My List').waitFor();
    await focused(tv, 'Resume');
    await remote(tv, 'accept');
    await tv.waitForFunction(() => document.querySelector('video')?.currentTime > 10);
    await remote(tv, 'accept');
    await tv.waitForFunction(() => document.querySelector('video')?.paused);
    const status = () =>
      tv.locator('video').evaluate((v) => ({ rate: v.playbackRate, position: v.currentTime, paused: v.paused }));
    const before = await status();
    assert.equal(before.rate, 1.25);
    await remote(tv, 'seekForward');
    await tv.waitForFunction((start) => document.querySelector('video')?.currentTime > start + 9, before.position);
    assert.equal((await status()).paused, true);
    // On a D-pad the volume slider must not block the playback menus.
    await remote(tv, 'down');
    await focused(tv, 'Play');
    await remote(tv, 'right', 'right', 'right');
    await focused(tv, 'Mute');
    const level = () => tv.locator('video').evaluate((v) => v.volume);
    await remote(tv, 'down');
    assert.ok(Math.abs((await level()) - 0.95) < 0.001);
    await focused(tv, 'Mute');
    await remote(tv, 'up');
    assert.equal(await level(), 1);
    await remote(tv, 'right');
    await focused(tv, 'Audio & Subtitles');
    await remote(tv, 'right');
    await focused(tv, 'Queue and playback info');
    await remote(tv, 'right');
    await focused(tv, 'Settings');
    await remote(tv, 'accept');
    assert.equal(await skipIntro(tv).getAttribute('aria-checked'), 'true');
    await focused(tv, 'Speed');
    await remote(tv, 'accept');
    await focused(tv, '1.25×');
    await remote(tv, 'back');
    await focused(tv, 'Speed');
    await remote(tv, 'back');
    await focused(tv, 'Settings');
    await tv.getByRole('switch', { name: 'Skip intros automatically' }).waitFor({ state: 'hidden' });
    // Joining briefly holds playback for both players. A real Pause at that
    // point should reach the room even if the automatic pause just echoed.
    await btn(p, 'Resume').first().click();
    await p.waitForFunction(() => document.querySelector('video')?.currentTime > 10);
    await btn(p, 'Watch together').click();
    await btn(p, 'Start a watch party').click();
    await btn(p, 'Leave party').waitFor();
    await btn(p, 'Close').click();
    await tv.mouse.move(300, 620);
    await btn(tv, 'Watch together').click();
    await tv.getByRole('button', { name: /Arrival.*Family/ }).click();
    await btn(tv, 'Leave party').waitFor();
    await remote(tv, 'back');
    await btn(tv, 'Leave party').waitFor({ state: 'hidden' });
    const poll = (page) =>
      page.waitForResponse(async (response) => {
        if (!response.url().endsWith('/together/poll')) return false;
        const state = await response.json();
        return state.members.length === 2 && !state.held && state.playing;
      });
    await Promise.all([poll(p), poll(tv)]);
    const playing = (page) => page.waitForFunction(() => document.querySelector('video')?.paused === false);
    await Promise.all([playing(p), playing(tv)]);
    await p.mouse.move(540, 620);
    await btn(p, 'Pause').click();
    await tv.waitForFunction(() => document.querySelector('video')?.paused);
    const position = await p.locator('video').evaluate((v) => v.currentTime);
    // Hold the first seek across a room poll. Three rapid presses should
    // advance both screens by 30 seconds even on a slow connection.
    const gate = Promise.withResolvers();
    const seeks = [];
    await p.route('**/api/together/report', async (route) => {
      const report = route.request().postDataJSON();
      if (report.action === 'seek') {
        seeks.push(report.position);
        if (seeks.length === 1) await gate.promise;
      }
      await route.continue();
    });
    try {
      for (let i = 0; i < 3; i++) await btn(p, 'Forward 10 seconds').click();
      await p.waitForResponse((response) => response.url().endsWith('/api/together/poll'));
      assert.equal(seeks.length, 1);
    } finally {
      gate.resolve();
    }
    for (const page of [p, tv]) {
      await page.waitForFunction(
        (start) => Math.abs(document.querySelector('video')?.currentTime - start - 30) < 0.6,
        position
      );
    }
    assert.equal(seeks.length, 2);
    await p.unroute('**/api/together/report');
    assert.equal((await status()).paused, true);
    await remote(tv, 'play');
    await playing(p);
    await remote(tv, 'back');
    await btn(tv, 'Resume').waitFor();
    await p.mouse.move(300, 600);
    await btn(p, 'Back').click();
    await btn(p, 'Resume').first().waitFor();
    await btn(p, 'Switch profile').click();
    await btn(p, 'Manage Profiles').click();
    await p.getByLabel('Profile PIN').fill('2222');
    await btn(p, 'Signed-in devices').click();
    await btn(p, 'Sign out').click();
    await btn(p, 'Cancel').waitFor();
    await p.keyboard.press('Escape');
    await btn(p, 'Scan library').click();
    await p.getByText('Library scan complete.').waitFor();
    await btn(p, 'Sign out').click();
    await btn(p, 'Cancel').waitFor();
    revoked = tv;
    await btn(p, 'Sign out').click();
    await p.getByText(/signed out\./).waitFor();
    await tv.reload();
    await btn(tv, '1').waitFor();
    assert.ok(unauthorized.length);
    // Vega uses standard key events and the Gamepad API instead of Android's
    // input bridge. Exercise the polling loop and focus through a nested title.
    const vega = await connect({ userAgent: tvOpts.userAgent + ' VegaTV/3.0' });
    await vega.bringToFront();
    const pad = await padSupport(vega);
    await focused(vega, '1');
    await vega.keyboard.press('ArrowRight');
    await focused(vega, '2');
    await pad(14);
    await focused(vega, '1');
    await pad(0, 0, 0, 0, 0, 0);
    await focused(vega, 'Continue');
    await pad(0);
    await focused(vega, 'Family');
    await pad(0);
    await focused(vega, 'Resume');
    await pad(13);
    await vega.waitForFunction(
      () =>
        document.activeElement?.closest('[data-browser-app] main') && !document.activeElement.closest('[data-nav-hero]')
    );
    await pad(13);
    await vega.waitForFunction(() => document.activeElement?.dataset.itemKey);
    const originCard = () =>
      vega.evaluate(() => [
        document.activeElement?.dataset.itemKey,
        document.activeElement?.closest('[data-nav-row]')?.querySelector('h2')?.textContent,
      ]);
    const card = await originCard();
    await pad(0);
    const detail = vega.getByRole('dialog');
    await detail.getByRole('button', { name: 'Resume', exact: true }).waitFor();
    await focused(vega, 'Resume');
    await pad(0);
    await vega.waitForFunction(() => document.querySelector('video')?.currentTime > 19);
    await pad(9);
    await vega.waitForFunction(() => document.querySelector('video')?.paused);
    const where = await vega.locator('video').evaluate((v) => v.currentTime);
    await pad(7);
    await vega.waitForFunction((where) => document.querySelector('video')?.currentTime > where + 9, where);
    await pad(13, 15, 15, 15, 15);
    await focused(vega, 'Audio & Subtitles');
    await pad(14);
    await focused(vega, 'Mute');
    await pad(15, 15, 15);
    await focused(vega, 'Settings');
    await pad(0, 13, 13);
    await focused(vega, 'Quality');
    await pad(0);
    await vega.getByRole('switch', { name: /Quality for this device only/ }).waitFor();
    await pad(1);
    await focused(vega, 'Quality');
    await pad(1);
    await focused(vega, 'Settings');
    await btn(vega, 'Watch together').click();
    const partyCode = vega.getByRole('textbox', { name: 'Party code' });
    await partyCode.focus();
    await pad(0);
    await focused(vega, '1');
    const codeKeys = vega.locator('[data-tv-keyboard] button');
    assert.equal(await codeKeys.filter({ hasText: /^[A-Z0-9]$/ }).count(), 36);
    assert.equal(await codeKeys.filter({ hasText: /Space|#\+=/ }).count(), 0);
    await pad(13, 13, 13);
    await focused(vega, 'Z');
    await pad(0, 1);
    await focused(vega, 'Party code');
    assert.equal(await partyCode.inputValue(), '');
    await pad(1);
    await partyCode.waitFor({ state: 'hidden' });
    await pad(1);
    await detail.getByRole('button', { name: 'Resume', exact: true }).waitFor();
    await pad(1);
    await detail.waitFor({ state: 'hidden' });
    await vega.waitForFunction(() => document.activeElement?.dataset.itemKey);
    assert.deepEqual(await originCard(), card);
    // A controller can type a search without a system keyboard. Moving focus
    // to the keys must not collapse the empty search field.
    await pad(3);
    const search = vega.locator('#library-search input');
    await focused(vega, 'Search titles and library');
    // Vega sends a real Enter after its own keyboard closes.
    await vega.keyboard.press('Enter');
    await focused(vega, 'Search titles and library');
    assert.equal(await vega.locator('[data-tv-keyboard]').count(), 0);
    await delay(150); // A new press after the 110 ms key/gamepad echo filter.
    await pad(0);
    await focused(vega, '1');
    await pad(13, 13, 0, 12, 15, 15, 15, 0, 0);
    assert.equal(await vega.locator('[data-tv-keyboard] output').textContent(), 'arr');
    await pad(15, 15, 15, 15, 15, 15, 13, 13, 13);
    await focused(vega, 'Done');
    await pad(0);
    await focused(vega, 'Search titles and library');
    assert.equal(await search.inputValue(), 'arr');
    await vega.getByText('Arrival', { exact: true }).first().waitFor();
    await pad(0);
    await focused(vega, '1');
    await pad(0, 1);
    await focused(vega, 'Search titles and library');
    assert.equal(await search.inputValue(), 'arr');
    await pad(13);
    await vega.waitForFunction(() => document.activeElement?.dataset.itemKey);
    await pad(1);
    await search.waitFor({ state: 'hidden' });
    await focused(vega, 'Search');
    assert.equal(await vega.locator('[data-tv-entry]').count(), 0);
    await btn(p, 'Back').click();
    await btn(p, 'Done').click();
    await btn(p, 'Family Watching now').click();
    await btn(p, 'Overview').click();
    await p.locator('[data-item-key]').first().click({ button: 'right' });
    await p.getByText('Add to queue', { exact: true }).first().click();
    await btn(p, 'All titles').click();
    await btn(p, 'Display style').click();
    const saved = p.waitForResponse(
      (res) => res.url().endsWith('/api/sync') && res.request().method() === 'POST' && res.ok()
    );
    await p.getByText('List', { exact: true }).click();
    await saved;
    await vega.reload();
    await btn(vega, 'Family').or(btn(vega, 'Display style')).first().waitFor();
    if (await btn(vega, 'Family').isVisible()) await btn(vega, 'Family').click();
    await btn(vega, 'Display style').waitFor();
    assert.match(await btn(vega, 'Display style').innerText(), /List/);
    await btn(vega, 'Library options').click();
    await vega.getByText('Play queue · 1', { exact: true }).waitFor();
    // A title dialog bleeds outside the safe area on mobile. The download
    // picker must stay on screen and own Back, and the saved movie must open
    // from a fresh navigation while the server is unreachable.
    for (const temporary of [false, true]) {
      const phone = await connect({
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: true,
        userAgent: 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/143.0.0.0 Mobile Safari/537.36',
      });
      await login(phone);
      if (temporary) await phone.evaluate(() => {
        // Temporary WebKit sessions can reject a Blob when committing the
        // transaction. Reproduce the rollback in Chromium and let the real
        // IndexedDB store, reload and play the replacement bytes.
        const put = IDBObjectStore.prototype.put;
        IDBObjectStore.prototype.put = function (...args) {
          const request = put.apply(this, args);
          if (this.name === 'chunks' && args[0].data instanceof Blob) {
            const tx = this.transaction;
            Object.defineProperty(tx, 'error', { value: new DOMException('Error preparing Blob/File data', 'UnknownError') });
            queueMicrotask(() => tx.abort());
            window.rejectedChunk = true;
          }
          return request;
        };
      });
      await btn(phone, 'Shelves').tap();
      await btn(phone, 'Info').first().tap();
      const download = btn(phone, 'Download: Arrival');
      await download.tap();
      const save = btn(phone, 'Save on this device');
      await save.waitFor();
      await phone.keyboard.press('Escape');
      await save.waitFor({ state: 'hidden' });
      await download.tap();
      await save.tap();
      await btn(phone, 'Downloaded: Arrival').tap();
      await btn(phone, 'Play Arrival').waitFor();
      assert.equal(await phone.evaluate(() => document.documentElement.scrollWidth), 390);
      if (temporary) assert.equal(await phone.evaluate(() => window.rejectedChunk), true);
      await phone.context().setOffline(true);
      await phone.goto(origin + '/offline');
      await btn(phone, 'Play Arrival').tap();
      await phone.waitForFunction(() => document.querySelector('video')?.currentTime > 0.5);
      // The phone's Back gesture should return to this offline entry,
      // and leaving via the player button should pop the same history step.
      await phone.goBack();
      await btn(phone, 'Play Arrival').waitFor();
      assert.equal(phone.url(), origin + '/offline');
      await btn(phone, 'Play Arrival').tap();
      await phone.waitForFunction(() => document.querySelector('video')?.currentTime > 0.5);
      await btn(phone, 'Back').tap();
      await btn(phone, 'Play Arrival').waitFor();
      await phone.waitForFunction(() => !history.state?.tf);
      assert.equal(phone.url(), origin + '/offline');
      await phone.context().setOffline(false);
      await phone.close();
    }
    for (const path of [
      'download',
      'together/report',
      'sync',
      'activity',
      'wrapped',
      'music/stream',
      'music/lyrics',
      'play/preview',
      'profiles/revoke',
      'profiles/scan',
    ])
      assert.ok(requests.includes('/api/' + path), path);
    assert.deepEqual(errors, []);
  }
);

test('Quick sign-in and playback handoff work between independent screens', { timeout: 100000 }, async (t) => {
  const { media, start } = await clientFixture(t, 'tf-handoff-');
  execFileSync('ffmpeg', [
    '-loglevel',
    'error',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=size=320x180:rate=12',
    '-f',
    'lavfi',
    '-i',
    'sine=sample_rate=48000',
    '-t',
    '100',
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-g',
    '48',
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'pcm_s16le',
    join(media, 'Departure.mkv'),
  ]);
  const problems = [];
  const { browser, origin } = await start({
    scanMinutes: 0,
    code: '123456',
    profiles: [{ name: 'Home', role: 'admin' }],
    onError: (e) => problems.push(e),
  });
  const newPage = async (options) => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 }, ...options });
    page.setDefaultTimeout(15000);
    page.on('pageerror', (e) => problems.push(e.message));
    await page.goto(origin);
    return page;
  };
  const button = (page, name) => page.getByRole('button', { name, exact: true });
  const panel = (page, name) => page.getByRole('dialog', { name, exact: true });
  const owner = await newPage();
  await owner.locator('input').fill('123456');
  await owner.keyboard.press('Enter');
  await button(owner, 'Home').first().click();
  await button(owner, 'Switch profile').click();
  await button(owner, 'Link a device').click();
  const tv = await newPage({
    userAgent: 'Mozilla/5.0 (Linux; Android 12) AppleWebKit/537.36 Chrome/143.0.0.0 Safari/537.36 TruongFlixTV/3.0',
  });
  await button(tv, 'Sign in with your phone').click();
  const code = await tv.getByText(/^\d{6}$/).innerText();
  assert.notEqual(code, '123456');
  await owner.getByLabel('Link code').fill(code);
  await button(owner, 'Check device').click();
  await button(owner, 'Approve').waitFor();
  await owner.getByText('Android TV', { exact: true }).waitFor();
  assert.equal(await tv.locator('[data-browser-app]').count(), 0);
  await button(owner, 'Approve').click();
  await owner.getByText(/Approved. Choose a profile/).waitFor();
  await button(owner, 'Done').click();
  await button(owner, 'Home Watching now').click();
  await button(tv, 'Home').first().click();
  await tv.locator('[data-browser-app]').waitFor();
  // PCM in Matroska requires AAC audio while preserving the H.264 video.
  const opening = owner.waitForResponse(origin + '/api/play');
  await button(owner, 'Play').first().click();
  assert.equal((await (await opening).json()).remux, 'audio');
  await owner.waitForFunction(() => document.querySelector('video')?.currentTime > 0.3);
  await owner.mouse.move(540, 340);
  await button(owner, 'Forward 10 seconds').click();
  // A seek may reopen HLS at another keyframe, resetting the element's local clock.
  const reached = (page, time) =>
    page.waitForFunction(
      (t) =>
        document.querySelector('[data-tv-seek]')?.valueAsNumber >= t &&
        !document.querySelector('video')?.seeking &&
        document.querySelector('video')?.readyState >= 2,
      time
    );
  await reached(owner, 10);
  await owner.mouse.move(640, 360);
  await button(owner, 'Move playback').click();
  const transfer = tv.waitForResponse(origin + '/api/play');
  await button(owner, 'Move here').click();
  const playback = await (await transfer).json();
  assert.equal(playback.remux, 'audio');
  await tv.waitForFunction(
    (offset) => document.querySelector('video')?.currentTime + offset > 10 && !document.querySelector('video').paused,
    playback.offset
  );
  await owner.locator('[data-tv-player]').waitFor({ state: 'detached' });
  await button(owner, 'Switch profile').click();
  await button(owner, 'Playback devices').click();
  const players = panel(owner, 'Playback devices');
  const waiting = players.getByText(/^Waiting for /);
  const focused = control => control.evaluate(el => document.activeElement === el);
  await button(players, 'Pause').press('Enter');
  await tv.waitForFunction(() => document.querySelector('video')?.paused);
  await waiting.waitFor({ state: 'hidden' });
  assert.ok(await focused(button(players, 'Resume')), 'Pause keeps focus as it changes to Resume');
  const paused = await tv.locator('[data-tv-seek]').evaluate((el) => el.valueAsNumber);
  const forward = button(players, 'Forward 10 seconds');
  let commands = 0;
  owner.on('request', request => {
    if (request.url() === origin + '/api/players/send') commands++;
  });
  await forward.press('Enter');
  await owner.keyboard.press('Enter'); // A held select key must not send twice or close the dialog.
  await reached(tv, paused + 8);
  await waiting.waitFor({ state: 'hidden' });
  assert.ok(await focused(forward), 'The next press stays on Forward');
  assert.equal(commands, 1);
  await owner.keyboard.press('Enter');
  await reached(tv, paused + 18);
  await waiting.waitFor({ state: 'hidden' });
  assert.equal(commands, 2);
  await button(players, 'Resume').click();
  await tv.waitForFunction(() => !document.querySelector('video')?.paused);
  await button(players, 'Stop').click();
  await tv.locator('[data-tv-player]').waitFor({ state: 'detached' });
  await players.getByText('Ready', { exact: true }).waitFor();
  await owner.keyboard.press('Escape');
  await players.waitFor({ state: 'hidden' });
  await button(owner, 'Server activity').click();
  await button(owner, 'Scan library').waitFor();
  assert.deepEqual(problems, []);
});

test('Owner settings round-trip across web, TV remote and gamepad through the released web client', { timeout: 90000 }, async t => {
  const { start } = await clientFixture(t, 'tf-management-');
  const { browser, origin } = await start({
    code: '111111',
    profiles: [{ name: 'Owner', pin: '1111' }], discovery: false,
  });
  const errors = [];
  async function open(kind) {
    const tv = kind !== 'web';
    const vega = kind === 'vega';
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 },
      ...(tv && { userAgent: 'Mozilla/5.0 (Linux; Android 12) AppleWebKit/537.36 Chrome/143.0.0.0 Safari/537.36 TruongFlixTV/4.0' + (vega ? ' VegaTV/4.0' : '') }),
    });
    page.on('pageerror', error => errors.push(error.message));
    page.setDefaultTimeout(10000);
    await page.goto(origin);
    await page.bringToFront();
    const button = name => page.getByRole('button', { name, exact: true });
    const focused = label => page.waitForFunction(name => {
      const el = document.activeElement;
      return el?.getAttribute('aria-label') === name || el?.textContent?.trim() === name;
    }, label);
    const pad = vega ? await padSupport(page) : undefined;
    const key = async action => {
      if (pad) await pad({ accept: 0, back: 1, down: 13, left: 14, right: 15 }[action]);
      else {
        await page.evaluate(action => {
          for (const release of [false, true])
            window.dispatchEvent(new CustomEvent('tf-tv-input', { detail: { action, release } }));
        }, action);
        await delay(150);
      }
    };
    async function ones(count) {
      await focused('1');
      for (let i = 0; i < count; i++) await key('accept');
    }
    if (tv) {
      await ones(6);
      await focused('Continue');
      await key('accept');
      await focused('Owner');
      await key('down');
      await focused('Manage Profiles');
      await key('accept');
      await ones(4);
      await button('Server settings').waitFor();
      // The closest button below Close varies with the installed fonts.
      // Verify the whole route with directional input on each platform.
      for (let i = 0; i < 3 && !await page.evaluate(() =>
        ['Signed-in devices', 'Server settings', 'Done'].includes(document.activeElement.textContent.trim())); i++)
        await key('down');
      for (let i = 0; i < 2 && !await button('Done').evaluate(el => el === document.activeElement); i++)
        await key('right');
      await focused('Done');
      assert.ok(await button('Done').evaluate(el => parseFloat(getComputedStyle(el).outlineOffset) > 0));
      await key('left');
      await focused('Server settings');
      await key('accept');
      await page.waitForFunction(() => document.activeElement?.getAttribute('role') === 'switch');
      assert.ok(await page.getByRole('switch').first().evaluate(el => el === document.activeElement));
    } else {
      await page.locator('input').fill('111111');
      await page.keyboard.press('Enter');
      await button('Manage Profiles').click();
      await page.getByLabel('Profile PIN').fill('1111');
      await button('Server settings').click();
    }
    const dialog = page.getByRole('dialog', { name: 'Server settings' });
    const skip = dialog.getByRole('switch', { name: 'Skip intros automatically' });
    await skip.waitFor();
    return { page, dialog, skip, key, focused, button };
  }
  const web = await open('web');
  const initial = await web.skip.getAttribute('aria-checked');
  await web.skip.click();
  await web.button('Save changes').click();
  await web.dialog.getByText('Server settings saved.').waitFor();
  const remote = await open('android');
  assert.notEqual(await remote.skip.getAttribute('aria-checked'), initial);
  for (let i = 0; i < 10 && !await remote.skip.evaluate(el => el === document.activeElement); i++)
    await remote.key('down');
  await remote.focused('Skip intros automatically');
  await remote.key('accept');
  for (let i = 0; i < 10 && !await remote.page.evaluate(() =>
    ['Cancel', 'Save changes'].includes(document.activeElement.textContent.trim())); i++) await remote.key('down');
  if (await remote.button('Cancel').evaluate(el => el === document.activeElement)) await remote.key('right');
  await remote.focused('Save changes');
  await remote.key('accept');
  await remote.dialog.getByText('Server settings saved.').waitFor();
  await remote.focused('Back');
  await remote.key('back');
  await remote.focused('Server settings');
  const gamepad = await open('vega');
  assert.equal(await gamepad.skip.getAttribute('aria-checked'), initial);
  await gamepad.key('down');
  await gamepad.key('accept');
  await gamepad.button('Cancel').waitFor();
  await gamepad.key('back');
  await gamepad.focused('Server settings');
  await gamepad.dialog.waitFor({ state: 'hidden' });
  assert.deepEqual(errors, []);
});
