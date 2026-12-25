// Service worker for offline use. Generated at build time from apps/web/build/sw-template.js.
// - The app shell is precached on install; tool code works with no network afterwards.
// - WASM, pdf.js data and OCR files are cached the first time they are used.
// - A new version installs in the background but only takes over when the page asks
//   (the "Reload for update" button, which is disabled while a file is being processed).
// - Open tabs may still run an older version, and the server only has the newest version's files.
//   Older ones stay cached until a page that runs this version is the only one open.
// - Only same-origin GET requests are handled; nothing is ever sent anywhere.
const VERSION = '__VERSION__';
const PRECACHE = __PRECACHE__;
const VERSIONED_DIRS = __VERSIONED_DIRS__;
const SHELL = `shell-${VERSION}`;
const RUNTIME = 'runtime';

// Browsers refuse a redirected response for a page navigation. Static hosts redirect file URLs
// such as /index.html to /, so store a plain copy of the body instead.
const unredirect = async (res) =>
  res.redirected
    ? new Response(await res.blob(), {
        status: res.status,
        statusText: res.statusText,
        headers: res.headers,
      })
    : res;

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(SHELL);
      await Promise.all(
        PRECACHE.map(async (url) => {
          const res = await fetch(url, { cache: 'reload' });
          if (!res.ok) throw new Error(`Precache failed: ${url} ${res.status}`);
          await cache.put(url, await unredirect(res));
        }),
      );
    })(),
  );
});

self.addEventListener('message', (event) => {
  if (event.data === 'SKIP_WAITING') self.skipWaiting();
  // Sent by each page once it has loaded, with the address of its own script.
  const loaded = event.data?.loaded;
  if (loaded && PRECACHE.includes(loaded)) event.waitUntil(dropOldVersions());
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

async function dropOldVersions() {
  const tabs = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  if (tabs.length > 1) return;
  for (const key of await caches.keys()) {
    // A version about to take over needs its files, and after a rollback it is an old one. A page
    // loaded later clears up.
    if (self.registration.installing || self.registration.waiting) return;
    if (key.startsWith('shell-') && key !== SHELL) await caches.delete(key);
  }
  // Old pdf.js / OCR directories, and assets: those were kept here up to 1.7.1.
  const runtime = await caches.open(RUNTIME);
  for (const req of await runtime.keys()) {
    const path = new URL(req.url).pathname;
    const current = VERSIONED_DIRS.some((dir) => path.startsWith(dir));
    if (path.startsWith('/assets/') || (!current && /^\/(ocr|pdfjs)-/.test(path))) {
      await runtime.delete(req);
    }
  }
}

const routeKey = (pathname) => {
  const path = pathname.replace(/\/+$/, '') || '/';
  return path === '/' ? '/index.html' : `${path}.html`;
};

async function navigate(request) {
  const shell = await caches.open(SHELL);
  const cached = await shell.match(routeKey(new URL(request.url).pathname), { ignoreVary: true });
  if (cached) return unredirect(cached);
  try {
    return await fetch(request);
  } catch {
    return (await shell.match('/404.html')) ?? Response.error();
  }
}

async function cacheFirst(event) {
  const { request } = event;
  // In the background, and allowed to fail (storage can be full): the file is at hand either way.
  const keep = (name, response) =>
    event.waitUntil(
      caches
        .open(name)
        .then((cache) => cache.put(request, response))
        .catch(() => {}),
    );
  // ignoreVary: servers send `Vary: Origin`, and module scripts are requested with an Origin.
  const how = { ignoreSearch: true, ignoreVary: true };
  // This version first: files such as /theme.js have the same name in every version.
  const shell = await caches.open(SHELL);
  const own = await shell.match(request, how);
  if (own) return own;
  const path = new URL(request.url).pathname;
  const kept = await caches.match(request, how);
  if (kept) {
    // Often the same file in this version: keep it when the older version's cache goes.
    if (path.startsWith('/assets/')) keep(SHELL, kept.clone());
    return kept;
  }
  const response = await fetch(request);
  if (response.ok && /^\/(assets|ocr-[^/]+|pdfjs-[^/]+)\//.test(path)) {
    // Assets go with their version; the engine folders are often the same in the next one.
    keep(path.startsWith('/assets/') ? SHELL : RUNTIME, response.clone());
  }
  return response;
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin) return;
  if (request.headers.has('range')) return;
  event.respondWith(request.mode === 'navigate' ? navigate(request) : cacheFirst(event));
});
