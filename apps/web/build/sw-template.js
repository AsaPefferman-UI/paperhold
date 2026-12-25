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
const SIZES = __SIZES__;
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

/**
 * Whether a file arrived in full. When the connection drops and the server didn't say how much was
 * coming (hosts that compress don't), WebKit takes the part it has for the whole file. Only less
 * than the build made counts as cut off, and pages are judged by their end: a host may change them.
 */
async function isWhole(url, response) {
  const path = new URL(url, self.location.origin).pathname;
  try {
    const body = await response.clone().arrayBuffer();
    if (path.endsWith('.html')) return new TextDecoder().decode(body).includes('</html>');
    return body.byteLength >= (SIZES[path] ?? 0);
  } catch {
    return false;
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      // Everything is here before anything is stored: after an install that failed with files
      // stored, WebKit can lose those files from the next one, which still succeeds.
      const files = await Promise.all(
        PRECACHE.map(async (url) => {
          const res = await fetch(url, { cache: 'reload' });
          if (!res.ok) throw new Error(`Precache failed: ${url} ${res.status}`);
          if (!(await isWhole(url, res))) throw new Error(`Precache failed: ${url} cut off`);
          return [url, await unredirect(res)];
        }),
      );
      // After a rollback it is there already, and an open tab may need it.
      const isNew = !(await caches.has(SHELL));
      const cache = await caches.open(SHELL);
      const stored = await Promise.allSettled(files.map(([url, res]) => cache.put(url, res)));
      const failed = stored.find((s) => s.status === 'rejected');
      if (failed) {
        // For the same reason: storage was full, say.
        if (isNew) await caches.delete(SHELL);
        throw failed.reason;
      }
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
  event.waitUntil(Promise.all([self.clients.claim(), dropCutOff().catch(() => {})]));
});

/** Engine files stay from version to version, and up to 1.7.1 they were kept unchecked. */
async function dropCutOff() {
  const runtime = await caches.open(RUNTIME);
  for (const request of await runtime.keys()) {
    const response = await runtime.match(request);
    if (response && !(await isWhole(request.url, response))) await runtime.delete(request);
  }
}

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

async function store(name, request, response) {
  let whole = response;
  if (!(await isWhole(request.url, whole))) {
    // Past the browser's own cache, which may hold the same part.
    whole = await fetch(request.url, { cache: 'reload' });
    if (!whole.ok || !(await isWhole(request.url, whole))) return;
  }
  await (await caches.open(name)).put(request, whole);
}

async function cacheFirst(event) {
  const { request } = event;
  // In the background, and allowed to fail (storage can be full): the file is at hand either way.
  const keep = (name, response) => event.waitUntil(store(name, request, response).catch(() => {}));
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
