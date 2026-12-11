/* The browser app's public shell. Saved videos and all account data stay in IndexedDB. */
const CACHE = 'truongflix-browser-shell-v1';
const PAGE = '/remote.html';
const routes = ['/', PAGE, '/offline'];
const timeout = (ms) => {
  if (typeof AbortSignal.timeout === 'function') return AbortSignal.timeout(ms);
  const controller = new AbortController();
  setTimeout(() => controller.abort(), ms);
  return controller.signal;
};

async function saveShell(page) {
  if (!page.ok || !page.headers.get('content-type')?.includes('text/html')) return false;
  const html = await page.clone().text();
  const assets = [...new Set([...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((match) => match[1]))];
  if (!assets.some((path) => path.startsWith('/assets/remote-') && path.endsWith('.js'))) return false;
  const cache = await caches.open(CACHE);
  await Promise.all(assets.map(async (path) => {
    if (!await cache.match(path)) await cache.add(path);
  }));
  await cache.put(PAGE, page);
  const active = new Set(assets);
  for (const key of await cache.keys()) {
    const path = new URL(key.url).pathname;
    if (path.startsWith('/assets/') && !active.has(path)) await cache.delete(key);
  }
  return true;
}

self.addEventListener('install', (event) => {
  event.waitUntil(fetch(PAGE, { cache: 'no-store', signal: timeout(8000) }).then(saveShell).then((saved) => {
    if (!saved) throw new Error('The offline library page could not be saved.');
    return self.skipWaiting();
  }));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || request.method !== 'GET') return;
  if (request.mode === 'navigate' && routes.includes(url.pathname)) {
    const network = fetch(request, { signal: timeout(4000) });
    event.waitUntil(network.then((page) => saveShell(page.clone())).catch(() => {}));
    event.respondWith(network.catch(() => null).then(async (page) => {
      if (page && page.status < 500) return page;
      return (await (await caches.open(CACHE)).match(PAGE)) ?? page ?? Response.error();
    }));
  } else if (url.pathname.startsWith('/assets/')) {
    event.respondWith(caches.open(CACHE).then(async (cache) => (await cache.match(request)) ?? fetch(request)));
  }
});
