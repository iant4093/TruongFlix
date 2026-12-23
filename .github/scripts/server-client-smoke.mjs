// Launch a real OS webview, use the production frontend to pair and select a protected
// profile, play a silent H.264 test pattern, then return through the library switcher.
import { startServer } from '../../server/test-host.mjs';
import { join, resolve, extname } from 'node:path';
import { tmpdir } from 'node:os';
import { copyFile, mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { createServer as createViteServer } from 'vite';

async function exercise() {
  function button(text) {
    return [...document.querySelectorAll('button')].find((b) => b.textContent.includes(text));
  }
  async function wait(test) {
    for (let n = 0; n < 500; ++n) {
      const result = test();
      if (result) return result;
      await new Promise((done) => setTimeout(done, 80));
    }
    throw new Error('Timed out at ' + test.toString());
  }
  async function enter(code) {
    const field = await wait(() => document.querySelector('input[inputmode="numeric"]'));
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, code);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  }
  if (!window.__TRUONGFLIX_CLIENT__) throw new Error('Client flag missing');
  await enter('241590');
  (await wait(() => !button('Continue')?.disabled && button('Continue'))).click();
  (await wait(() => button('Test viewer'))).click();
  await enter('7204');
  await wait(() => document.querySelector('[data-browser-app]'));
  const control = (label) => wait(() => document.querySelector('[data-tv-player] button[aria-label="' + label + '"]'));
  (await wait(() => document.querySelector('[data-nav-hero] [data-nav-autofocus]'))).click();
  // Seek in mpv, browse this server with its mini player, then expand and open Watch Together.
  const mini = await wait(() => document.querySelector('[aria-label="Mini player"] video'));
  await wait(() => mini.currentTime >= 2.75 && mini.videoWidth === 160);
  await wait(() => document.querySelector('[data-browser-app]'));
  document.querySelector('[aria-label="Mini player"] [aria-label="Expand"]').click();
  await wait(() => button('Start a watch party'));
  (await control('Watch together')).click();
  const video = await wait(() => document.querySelector('[data-tv-player] video'));
  await wait(() => video.currentTime >= 2.75);
  await wait(() => video.currentTime > 0.25 && video.videoWidth === 160 && !video.paused);
  (await control('Pause')).click();
  await wait(() => video.paused);
  const position = video.currentTime;
  (await control('Forward 10 seconds')).click();
  await wait(() => !video.seeking && video.readyState >= 2 && video.currentTime > position + 9);
  (await control('Back')).click();
  await wait(() => !document.querySelector('[data-tv-player]'));
  (await wait(() => document.querySelector('button[aria-label="Switch profile"]'))).click();
  const leave = await wait(() => button('This computer'));
  await fetch('/client-tested');
  leave.click();
}

const testRoot = await mkdtemp(join(tmpdir(), 'truongflix-client-'));
const media = join(testRoot, 'media');
await mkdir(media);
// The same tiny video-only test pattern is used with or without FFmpeg on the host.
await copyFile(new URL('./fixtures/client.mp4', import.meta.url), join(media, 'Waves.mp4'));
const server = await startServer({ intercept: true,
  code: '241590',
  profiles: [{ name: 'Test viewer', pin: '7204' }],
  media,
  data: join(testRoot, 'server'),
  port: 0,
});
const origin = 'http://127.0.0.1:' + server.address().port;
const dist = resolve(process.env.TF_TEST_DIST || 'dist');
const requests = [];
const [handle] = server.listeners('request');
server.removeListener('request', handle);
server.on('request', async (req, res) => {
  const { pathname } = new URL(req.url, origin);
  if (pathname.startsWith('/stream/')) return handle(req, res);
  if (pathname.startsWith('/api/')) {
    res.on('finish', () => requests.push([pathname, res.statusCode]));
    return handle(req, res);
  }
  if (pathname === '/client-tested') {
    requests.push([pathname, 200]);
    return res.end('ok');
  }
  if (pathname === '/client-error') {
    for await (const chunk of req) console.error(chunk.toString().slice(0, 400));
    return res.end();
  }
  if (pathname === '/') {
    const html = (await readFile(join(dist, 'remote.html'), 'utf8')).replace('<html ', '<html data-standalone="true" ');
    res.setHeader('Content-Type', 'text/html;charset=utf-8');
    return res.end(
      html.replace(
        '</body>',
        '<script>(' +
          exercise.toString() +
          ')().catch(e=>fetch("/client-error",{method:"POST",body:String(e)}))</script></body>'
      )
    );
  }
  if (/^\/assets\/[\w.-]+$/.test(pathname) || pathname === '/favicon.svg') {
    const file = await readFile(join(dist, pathname)).catch(() => null);
    if (file) {
      res.setHeader(
        'Content-Type',
        { '.js': 'text/javascript', '.css': 'text/css', '.woff2': 'font/woff2', '.svg': 'image/svg+xml' }[
          extname(pathname)
        ] || 'application/octet-stream'
      );
      return res.end(file);
    }
  }
  res.writeHead(404).end();
});

try {
  const exe = resolve(
    process.env.CARGO_TARGET_DIR || 'src-tauri/target',
    'debug/examples/server_client_smoke' + (process.platform === 'win32' ? '.exe' : '')
  );
  // Exercise the desktop host separately. Its SQL plugin, access code, media,
  // webview storage and listener are all isolated from installed applications.
  const ui = await createViteServer({
    // A null override is skipped when Vite merges the project's watch settings.
    // Disable file watching after the merge so an isolated test never watches the workspace.
    plugins: [{ name: 'smoke-no-watch', config(config) { config.server.watch = null; } }],
    server: { host: '127.0.0.1', port: 0, strictPort: true, hmr: false },
    logLevel: 'warn',
  });
  try {
    await ui.listen();
    const { port } = ui.httpServer.address();
    const host = spawn(exe, [], {
      env: {
        ...process.env, TF_TEST_STORAGE: join(testRoot, 'host'), TF_TEST_VIDEO: join(media, 'Waves.mp4'),
        TF_HOST_SMOKE_URL: 'http://127.0.0.1:' + port,
      },
      stdio: 'inherit',
      timeout: 75000,
      killSignal: 'SIGKILL',
    });
    const [hostCode, hostSignal] = await once(host, 'exit');
    assert.equal(hostCode, 0, 'Desktop host did not exit cleanly (' + hostSignal + ')');
  } finally {
    await ui.close();
  }
  const converts = ['ffmpeg', 'ffprobe'].every(cmd => spawnSync(cmd, ['-version'], { stdio: 'ignore' }).status === 0);
  const proc = spawn(exe, {
    env: { ...process.env, TF_TEST_ORIGIN: origin, TF_TEST_STORAGE: join(testRoot, 'client'),
      TF_TEST_CONVERSION: converts ? '1' : undefined },
    stdio: 'inherit',
    timeout: converts ? 85000 : 55000,
    killSignal: 'SIGKILL',
  });
  const [code, signal] = await once(proc, 'exit');
  console.log('Desktop client requests', requests);
  assert.equal(code, 0, 'Client did not exit cleanly (' + signal + ')');
  assert.deepEqual(
    requests.filter(([, status]) => status >= 400),
    [],
    'The desktop client called an unavailable API'
  );
  assert.ok(
    requests.filter(([path, status]) => path === '/api/play' && status === 200).length >= (converts ? 6 : 4),
    'Native, mini, expanded and party playback'
  );
  for (const path of [
    '/api/login',
    '/api/profiles',
    '/api/unlock',
    '/api/library',
    '/api/play',
    '/api/progress',
    '/api/together/create',
    '/api/together/leave',
    '/api/stop',
    '/client-tested',
  ]) {
    assert.ok(
      requests.some(([route, status]) => route === path && status === 200),
      'Missing ' + path
    );
  }
} finally {
  server.closeAllConnections();
  await server.close();
  await rm(testRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
}
