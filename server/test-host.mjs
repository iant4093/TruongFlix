// Integration tests drive the real server through HTTP. Provider fixtures live
// in this test runner and are available only to a test-fixture Cargo build.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

export const executable = process.env.TF_SERVER_EXE || fileURLToPath(
  new URL('./target/debug/truongflix-server' + (process.platform === 'win32' ? '.exe' : ''), import.meta.url)
);
const dist = process.env.TF_TEST_DIST || fileURLToPath(new URL('../dist', import.meta.url));

async function listen(handler) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server;
}

function providers({ fetcher, trailerResolver }) {
  return listen(async (req, res) => {
    const controller = new AbortController();
    res.on('close', () => { if (!res.writableFinished) controller.abort(); });
    try {
      let body = '';
      for await (const part of req) body += part;
      if (req.url === '/resolve') {
        const result = await trailerResolver(...JSON.parse(body));
        return res.end(JSON.stringify(result));
      }
      const original = new URL(req.headers['x-fixture-url']);
      const query = new URL(req.url, 'http://localhost').searchParams;
      for (const [k, v] of query) original.searchParams.append(k, v);
      const headers = {};
      for (const name of ['Range', 'Authorization', 'Api-Key', 'Content-Type', 'X-TF-Token', 'Cookie']) {
        const value = req.headers[name.toLowerCase()];
        if (value !== undefined) headers[name] = value;
      }
      const response = await fetcher(original.href, {
        method: req.method, redirect: 'error', headers, body: body || undefined, signal: controller.signal,
      });
      res.writeHead(response.status, Object.fromEntries(response.headers));
      if (!response.body || req.method === 'HEAD') return res.end();
      const reader = Readable.fromWeb(response.body);
      res.once('close', () => reader.destroy());
      reader.on('error', () => res.destroy()).pipe(res);
    } catch (e) {
      if (process.env.TF_TEST_DEBUG) console.error(e);
      res.destroy();
    }
  });
}

// TV harnesses serve their instrumented shells and forward application requests.
function forward(port) {
  return listen((req, res) => {
    const target = request({ host: '127.0.0.1', port, method: req.method, path: req.url, headers: req.headers }, (up) => {
      res.writeHead(up.statusCode, up.headers);
      up.on('error', () => res.destroy()).pipe(res);
    });
    target.on('error', () => res.destroy());
    res.on('close', () => target.destroy());
    req.pipe(target);
  });
}

export async function startServer({ onError, fetcher, trailerResolver, intercept, ...options }) {
  await mkdir(options.data, { recursive: true });
  const clock = join(options.data, 'test-clock');
  const provider = fetcher || trailerResolver ? await providers({ fetcher, trailerResolver }) : null;
  if (provider) {
    const base = 'http://127.0.0.1:' + provider.address().port;
    if (fetcher) options.provider = base + '/fetch';
    if (trailerResolver) options.resolver = base + '/resolve';
  }
  const child = spawn(executable, [], {
    stdio: ['ignore','pipe','pipe'],
    env: {
      ...process.env, TF_TEST_OPTIONS: JSON.stringify(options), TF_TEST_CLOCK: clock, TF_DIST: resolve(dist),
      TF_CODE: options.code, TF_MEDIA: options.media, TF_DATA: options.data, TF_HOST: '127.0.0.1', TF_PORT: '0',
      TF_PROFILES: JSON.stringify(options.profiles || [{ name: 'Home' }]),
    },
  });
  const stop = () => child.kill();
  process.once('exit', stop);
  let errors = '';
  child.stderr.on('data', (chunk) => {
    const message = String(chunk);
    errors = (errors + message).slice(-8192);
    if (process.env.TF_TEST_DEBUG) process.stderr.write(message);
    if (/Request failed:|panicked at/.test(message)) onError?.(message);
  });
  let closing = false;
  const ended = new Promise(done => child.once('close', (code) => {
    process.removeListener('exit', stop);
    provider?.close();
    provider?.closeAllConnections();
    if (code && !closing) onError?.(errors);
    done();
  }));
  try {
    const port = await new Promise((ready, fail) => {
      const timeout = setTimeout(() => { stop(); fail(new Error('Server launch timed out\n' + errors)); }, 60000);
      child.once('error', fail);
      child.once('close', () => { clearTimeout(timeout); fail(new Error('Server exited\n' + errors)); });
      createInterface({ input: child.stdout }).on('line', line => {
        const m = /^TruongFlix listening on port (\d+)/.exec(line);
        if (m) { clearTimeout(timeout); ready(Number(m[1])); }
      });
    });
    const host = intercept ? await forward(port) : {
      get listening() { return !closing && child.exitCode === null; },
      address: () => ({ port }), closeAllConnections() {},
    };
    const closeProxy = intercept && host.close.bind(host);
    host.setClock = ms => writeFile(clock, String(ms));
    host.close = (callback) => {
      if (!closing) {
        closing = true;
        if (closeProxy) closeProxy();
        stop();
      }
      return ended.then(callback);
    };
    return host;
  } catch (error) {
    stop();
    await ended;
    throw error;
  }
}
