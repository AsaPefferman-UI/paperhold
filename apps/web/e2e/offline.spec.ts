import type { Browser, BrowserContext, Page } from '@playwright/test';
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, fixture, photo, test } from './fixtures.ts';

const DONE = 'Done on this device. Nothing was uploaded.';

async function waitForServiceWorker(page: Page) {
  await page.evaluate(() => navigator.serviceWorker.ready);
  await expect
    .poll(() => page.evaluate(() => navigator.serviceWorker.controller !== null), {
      timeout: 15_000,
    })
    .toBe(true);
}

/**
 * Waits until the version in charge answers. (Its state, as the page sees it, can stay at
 * "activating" for good in WebKit. Chromium can answer a little before taking over is finished.)
 */
const answered = (page: Page) =>
  page.evaluate(async () => {
    if (!navigator.serviceWorker.controller) throw new Error('No version in charge');
    await (await fetch('/theme.js')).text();
  });

test('works offline after the first visit: load once, go offline, merge', async ({
  page,
  context,
  browserName,
}) => {
  // Playwright's offline emulation in Firefox fails navigations (NS_ERROR_OFFLINE) before the
  // service worker can answer, so this can't be exercised there. Covered in Chromium and WebKit.
  test.skip(browserName === 'firefox', 'Playwright offline emulation bypasses service workers');
  await page.goto('/');
  await waitForServiceWorker(page);
  await context.setOffline(true);
  await page.goto('/merge');
  await page
    .getByLabel('Choose PDFs or drop them here')
    .setInputFiles([fixture('simple.pdf'), fixture('pdf-1.4.pdf')]);
  await page.getByRole('button', { name: 'Merge 2 PDFs' }).click();
  await expect(page.getByText(DONE)).toBeVisible();
  // Pages the user never opened online are available too (precached).
  await page.goto('/privacy');
  await expect(page.getByRole('heading', { level: 1 })).toContainText('How to verify');
  await context.setOffline(false);
});

test('a returning visitor gets every page from the service worker, with no redirects', async ({
  page,
}) => {
  // Regression: the host redirects /index.html and /merge.html to clean URLs. Cached redirected
  // responses make browsers fail every navigation once the service worker is in control.
  await page.goto('/');
  await waitForServiceWorker(page);
  for (const path of ['/', '/compress', '/privacy']) {
    const res = await page.goto(path);
    expect(res?.ok(), path).toBe(true);
    await expect(page.getByRole('heading', { level: 1 }), path).toBeVisible();
  }
  const direct = await page.request.get('/merge', { maxRedirects: 0 });
  expect(direct.status()).toBe(200);
});

test('a first visit is never told that a new version is ready', async ({ browser }) => {
  // Regression: WebKit can name the first service worker as the page's controller while it is
  // still waiting, in some visits. Several fresh ones, so a return of it is likely to be caught.
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      const context = await browser.newContext();
      const page = await context.newPage();
      await page.goto('/');
      await waitForServiceWorker(page);
      // Its last state change, after which nothing more is heard from it.
      await answered(page);
      await page.waitForTimeout(500);
      await expect(page.getByRole('button', { name: 'Reload for update' })).toHaveCount(0);
      await context.close();
    }),
  );
});

test('an update already waiting when a page loads is offered', async ({ browser }) => {
  // Regression: it was found after the first render but before the banner listened, and never
  // shown. The browser's answer is made up here, and comes at several moments of the load.
  await Promise.all(
    [0, 1, 2, 5, 10, 20, 50, 200].map(async (delay) => {
      const context = await browser.newContext();
      const page = await context.newPage();
      await page.addInitScript((ms) => {
        const registration = { waiting: {}, addEventListener: () => undefined };
        Object.defineProperty(navigator, 'serviceWorker', {
          value: {
            controller: { postMessage: () => undefined },
            addEventListener: () => undefined,
            register: () =>
              ms === 0
                ? Promise.resolve(registration)
                : new Promise((resolve) => setTimeout(() => resolve(registration), ms)),
          },
        });
      }, delay);
      await page.goto('/privacy');
      await expect(
        page.getByRole('button', { name: 'Reload for update' }),
        `answered after ${delay} ms`,
      ).toBeVisible();
      await context.close();
    }),
  );
});

/**
 * The site on an address of its own, where a new version can be published without touching the
 * build the other tests use: everything comes from the preview server except sw.js.
 */
async function siteWithUpdates(baseURL: string) {
  const { hostname, port } = new URL(baseURL);
  const built = await fetch(new URL('/sw.js', baseURL));
  const original = await built.text();
  let sw = original;
  // Its own security headers too; the body is sent as it is, not compressed.
  const swHeaders = Object.fromEntries(
    [...built.headers].filter(
      ([name]) =>
        !/^(content-(encoding|length)|etag|connection|keep-alive|transfer-encoding)$/.test(name),
    ),
  );
  let gone: RegExp | undefined;
  let cut: RegExp | undefined;
  const server = createServer((req, res) => {
    if (req.url === '/sw.js') {
      res.writeHead(200, swHeaders);
      res.end(sw);
      return;
    }
    if (gone?.test(req.url!)) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end();
      return;
    }
    const half = cut?.test(req.url!) ?? false;
    const headers = half ? { ...req.headers, 'accept-encoding': 'identity' } : req.headers;
    // Only ever the preview server: the request chooses the path, never the host.
    const ask = request({ hostname, port, path: req.url, headers }, (got) => {
      if (half) {
        // Its size is not told, as when a host compresses files, and the connection drops.
        const chunks: Buffer[] = [];
        got.on('data', (chunk: Buffer) => chunks.push(chunk));
        got.on('end', () => {
          const body = Buffer.concat(chunks);
          const rest = { ...got.headers };
          delete rest['content-length'];
          res.writeHead(got.statusCode!, rest);
          res.write(body.subarray(0, body.length / 2), () => setTimeout(() => res.destroy(), 50));
        });
        return;
      }
      res.writeHead(got.statusCode!, got.headers);
      got.on('error', () => res.destroy());
      got.pipe(res);
    });
    ask.on('error', () => res.destroy());
    ask.end();
  });
  await new Promise<void>((resolve) => server.listen(0, 'localhost', resolve));
  return {
    url: `http://localhost:${(server.address() as AddressInfo).port}`,
    publish: () => void (sw += '\n// next version\n'),
    /** A version whose own files don't include these, as when a build gives them new names. */
    publishWithout: (files: RegExp, { storageFull = false } = {}) => {
      gone = files;
      sw = sw
        .replace(/const VERSION = '[^']*'/, "const VERSION = 'next'")
        .replace(/const PRECACHE = (.*);/, (_, list: string) => {
          const kept = (JSON.parse(list) as string[]).filter((f) => !files.test(f));
          return `const PRECACHE = ${JSON.stringify(kept)};`;
        });
      // Answers for itself. Chromium can ask it before it has finished taking over.
      sw = `
        self.addEventListener('fetch', (event) => {
          if (new URL(event.request.url).pathname !== '/which-version') return;
          event.stopImmediatePropagation();
          event.respondWith(new Response('next ' + self.registration.active?.state));
        });
        ${sw}`;
      if (storageFull) {
        // From the moment it takes over: nothing more can be stored.
        sw += `
          self.addEventListener('activate', () => {
            Cache.prototype.put = () =>
              Promise.reject(new DOMException('Storage is full', 'QuotaExceededError'));
          });
        `;
      }
    },
    /** From now on these files arrive only in part; without any, all are whole again. */
    cutOff: (files?: RegExp) => void (cut = files),
    /** Storage has room for only some files of a version, or, by default, for all again. */
    roomFor: (count = Infinity) => {
      sw =
        count === Infinity
          ? original
          : `
            let room = ${count};
            const put = Cache.prototype.put;
            Cache.prototype.put = function (...args) {
              if (room-- > 0) return put.apply(this, args);
              return Promise.reject(new DOMException('Storage is full', 'QuotaExceededError'));
            };
            ${original}`;
    },
    rollBack: () => {
      gone = undefined;
      sw = original;
    },
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

test('a new version waits, and the update button is disabled while a task runs', async ({
  browser,
  baseURL,
  browserName,
}) => {
  test.skip(browserName === 'firefox', 'Covered in Chromium and WebKit');
  const site = await siteWithUpdates(baseURL!);
  try {
    // Its own context: the shared one only lets requests through to the preview server. The
    // browser closes it if the test fails.
    const context = await browser.newContext({ baseURL: site.url });
    const page = await context.newPage();
    await page.goto('/ocr');
    await waitForServiceWorker(page);

    // Start a long task, then publish a new version.
    await page
      .getByLabel('Choose a PDF or drop it here')
      .setInputFiles(fixture('large-page-count.pdf'));
    await page.getByRole('button', { name: 'Make searchable' }).click();
    await expect(page.getByText(/Read \d+ of 1000 pages/)).toBeVisible({ timeout: 60_000 });
    site.publish();
    await page.evaluate(async () => (await navigator.serviceWorker.getRegistration())?.update());

    const reload = page.getByRole('button', { name: 'Reload for update' });
    await expect(reload).toBeVisible({ timeout: 15_000 });
    await expect(reload).toBeDisabled();
    await expect(page.getByText('Available when the current task finishes.')).toBeVisible();
    // The running task is untouched: still the old code, still making progress.
    await expect(page.getByText(/Read \d+ of 1000 pages/)).toBeVisible();

    await page.getByRole('button', { name: 'Cancel' }).click();
    await expect(reload).toBeEnabled();
    // Not taken yet: a page opened now is offered it too.
    const later = await context.newPage();
    await later.goto('/privacy');
    await expect(later.getByRole('button', { name: 'Reload for update' })).toBeVisible();
    await later.close();

    await Promise.all([page.waitForEvent('load'), reload.click()]);
    await waitForServiceWorker(page);
    await expect(reload).toHaveCount(0);
    await context.close();
  } finally {
    site.close();
  }
});

test('a photo decoder that is gone after an update is not blamed on the photo', async ({
  browser,
  baseURL,
  browserName,
}) => {
  test.skip(browserName === 'firefox', 'Covered in Chromium and WebKit');
  const site = await siteWithUpdates(baseURL!);
  try {
    const context = await browser.newContext({ baseURL: site.url });
    const page = await context.newPage();
    await page.goto('/images-to-pdf');
    await waitForServiceWorker(page);
    // The new version has other names for the decoder's files, which this page never needed yet.
    site.publishWithout(/^\/assets\/libheif-/);
    await page
      .getByLabel('Choose images or drop them here')
      .setInputFiles(photo('four-colours.heic'));
    const convert = page.getByRole('button', { name: 'Convert 1 image to PDF' });
    await convert.click();
    const alert = page.getByRole('alert');
    await expect(alert).toContainText('The part of this app that reads HEIC photos');
    await expect(alert).toContainText('Reload for update');
    await expect(alert).not.toContainText(/damaged|Remove it|four-colours/);

    // It is asked for again, not remembered as missing.
    site.rollBack();
    await convert.click();
    await expect(page.getByText('Done on this device. Nothing was uploaded.')).toBeVisible();
    await context.close();
  } finally {
    site.close();
  }
});

const shells = (page: Page) =>
  page.evaluate(async () => (await caches.keys()).filter((k) => k.startsWith('shell-')));

test('updating in one tab leaves another tab working, and lets it reload', async ({
  browser,
  baseURL,
  browserName,
}) => {
  test.skip(browserName === 'firefox', 'Covered in Chromium and WebKit');
  const site = await siteWithUpdates(baseURL!);
  try {
    const context = await browser.newContext({ baseURL: site.url });
    const page = await context.newPage();
    await page.goto('/privacy');
    await waitForServiceWorker(page);
    const other = await context.newPage();
    await other.goto('/workspace');
    await other.getByLabel('Choose a PDF or drop it here').setInputFiles(fixture('simple.pdf'));
    await expect(other.getByRole('button', { name: 'Download PDF' })).toBeVisible();

    // The new version has other names for Edit's files, and the server no longer has the old ones.
    const editFiles = /^\/assets\/Edit-/;
    site.publishWithout(editFiles);
    await page.evaluate(async () => (await navigator.serviceWorker.getRegistration())?.update());
    const reload = page.getByRole('button', { name: 'Reload for update' });
    await expect(reload).toBeVisible({ timeout: 15_000 });
    await Promise.all([page.waitForEvent('load'), reload.click()]);
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await expect(reload).toHaveCount(0);

    // The other tab was not reloaded, and can still open a tool it had not used yet.
    await other.getByRole('button', { name: 'Edit', exact: true }).click();
    await expect(other.getByRole('group', { name: 'Add to this page' })).toBeVisible();
    await expect(other.getByRole('button', { name: 'Download PDF' })).toBeVisible();

    // Files with the same name in both versions come from the new one.
    const theme = await page.evaluate(async () => {
      const old = (await caches.keys()).find((k) => k.startsWith('shell-') && k !== 'shell-next');
      await (await caches.open(old!)).put('/theme.js', new Response('old version'));
      return (await fetch('/theme.js')).text();
    });
    expect(theme).not.toBe('old version');

    // Its own banner still works: there is nothing left to activate, so it only reloads.
    const otherReload = other.getByRole('button', { name: 'Reload for update' });
    await Promise.all([other.waitForEvent('load'), otherReload.click()]);
    await expect(other.getByLabel('Choose a PDF or drop it here')).toBeAttached();
    await expect(otherReload).toHaveCount(0);

    // What was kept for old tabs goes once a page of the new version is the only one.
    await other.close();
    await page.reload();
    await expect.poll(() => shells(page)).toEqual(['shell-next']);
    await context.close();
  } finally {
    site.close();
  }
});

test('staying on the page when an update asks to leave keeps every tool working', async ({
  browser,
  baseURL,
  browserName,
}) => {
  test.skip(browserName === 'firefox', 'Covered in Chromium and WebKit');
  const site = await siteWithUpdates(baseURL!);
  try {
    const context = await browser.newContext({ baseURL: site.url });
    const page = await context.newPage();
    await page.goto('/workspace');
    await waitForServiceWorker(page);
    await page.getByLabel('Choose a PDF or drop it here').setInputFiles(fixture('simple.pdf'));
    await page.getByRole('button', { name: 'Watermark', exact: true }).click();
    await page.getByRole('button', { name: 'Apply' }).click();
    await expect(page.getByText('Changes (1)')).toBeVisible();

    site.publishWithout(/^\/assets\/Edit-/);
    await page.evaluate(async () => (await navigator.serviceWorker.getRegistration())?.update());
    const reload = page.getByRole('button', { name: 'Reload for update' });
    await expect(reload).toBeVisible({ timeout: 15_000 });
    // Answered as it comes: the click can wait for the reload the question is about.
    const stayed = new Promise<string>((resolve) => {
      page.once('dialog', (d) => void d.dismiss().then(() => resolve(d.type())));
    });
    await reload.click();
    expect(await stayed).toBe('beforeunload');

    // Once the new version is fully in charge, this page still runs the old one.
    await expect
      .poll(() => page.evaluate(async () => (await fetch('/which-version')).text()), {
        timeout: 15_000,
      })
      .toBe('next activated');
    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    await expect(page.getByRole('group', { name: 'Add to this page' })).toBeVisible();
    await expect(page.getByText('Changes (1)')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Download PDF' })).toBeVisible();

    page.once('dialog', (d) => void d.accept());
    await Promise.all([page.waitForEvent('load'), reload.click()]);
    await expect(reload).toHaveCount(0);
    await expect.poll(() => shells(page)).toEqual(['shell-next']);
    await context.close();
  } finally {
    site.close();
  }
});

/** One context on a site that gets new versions: what a test about them needs. */
async function withUpdates(
  browser: Browser,
  baseURL: string,
  run: (o: {
    site: Awaited<ReturnType<typeof siteWithUpdates>>;
    context: BrowserContext;
    page: Page;
    /** Finds the version just published. */
    offered: () => Promise<void>;
    apply: () => Promise<void>;
  }) => Promise<void>,
) {
  const site = await siteWithUpdates(baseURL);
  try {
    const context = await browser.newContext({ baseURL: site.url });
    const page = await context.newPage();
    const reload = page.getByRole('button', { name: 'Reload for update' });
    await page.goto('/');
    await waitForServiceWorker(page);
    await run({
      site,
      context,
      page,
      offered: async () => {
        await page.evaluate(async () =>
          (await navigator.serviceWorker.getRegistration())?.update(),
        );
        await expect(reload).toBeVisible({ timeout: 15_000 });
      },
      apply: async () => {
        await Promise.all([page.waitForEvent('load'), reload.click()]);
        await answered(page);
      },
    });
    await context.close();
  } finally {
    site.close();
  }
}

/** What is stored of the engine Protect uses, next to what the server has. */
const storedEngine = (page: Page) =>
  page.evaluate(async () => {
    for (const name of await caches.keys()) {
      const cache = await caches.open(name);
      for (const request of await cache.keys()) {
        if (!/\/qpdf-.*\.wasm$/.test(request.url)) continue;
        const stored = await (await cache.match(request))!.arrayBuffer();
        // Past the service worker, which only handles whole files.
        const all = await fetch(request.url, { headers: { Range: 'bytes=0-' }, cache: 'no-store' });
        return stored.byteLength === (await all.arrayBuffer()).byteLength ? 'whole' : 'part';
      }
    }
    return 'nothing';
  });

async function protect(page: Page) {
  await page.goto('/protect');
  await page.getByLabel('Choose a PDF or drop it here').setInputFiles(fixture('simple.pdf'));
  await page.getByLabel('Password', { exact: true }).fill('correct horse');
  await page.getByLabel('Type it again').fill('correct horse');
  await page.getByRole('button', { name: 'Protect PDF' }).click();
  await expect(page.getByText(DONE)).toBeVisible({ timeout: 20_000 });
}

test('a tool used before and after an update works offline once old files are cleared', async ({
  browser,
  baseURL,
  browserName,
}) => {
  test.skip(browserName === 'firefox', 'Playwright offline emulation bypasses service workers');
  await withUpdates(browser, baseURL!, async ({ site, context, page, offered, apply }) => {
    await protect(page); // Its engine is cached with this version, and is the same file in the next.
    const other = await context.newPage();
    await other.goto('/privacy');
    site.publishWithout(/^\/assets\/Edit-/);
    await offered();
    await apply();
    await protect(page);

    await other.close();
    await page.reload();
    await expect.poll(() => shells(page)).toEqual(['shell-next']);
    await context.setOffline(true);
    await protect(page);
    await context.setOffline(false);
  });
});

test('a version rolled back to works offline, though its files were already here', async ({
  browser,
  baseURL,
  browserName,
}) => {
  test.skip(browserName === 'firefox', 'Playwright offline emulation bypasses service workers');
  await withUpdates(browser, baseURL!, async ({ site, context, page, offered, apply }) => {
    const [first] = await shells(page);
    const other = await context.newPage();
    await other.goto('/privacy');
    site.publishWithout(/^\/assets\/Edit-/);
    await offered();
    await apply();
    expect(await shells(page)).toEqual([first, 'shell-next']);

    // The first version waits to take over again when the last other tab closes.
    site.rollBack();
    await offered();
    await other.close();
    await page.reload();
    await offered();
    await apply();
    await expect.poll(() => shells(page)).toEqual([first]);
    await context.setOffline(true);
    for (const path of ['/', '/merge', '/privacy']) {
      await page.goto(path);
      await expect(page.getByRole('heading', { level: 1 }), path).toBeVisible();
    }
    await context.setOffline(false);
  });
});

test('with storage full, an update still leaves tools working in every tab', async ({
  browser,
  baseURL,
  browserName,
}) => {
  test.skip(browserName === 'firefox', 'Covered in Chromium and WebKit');
  await withUpdates(browser, baseURL!, async ({ site, context, page, offered, apply }) => {
    const other = await context.newPage();
    await other.goto('/workspace');
    await other.getByLabel('Choose a PDF or drop it here').setInputFiles(fixture('simple.pdf'));
    await expect(other.getByRole('button', { name: 'Download PDF' })).toBeVisible();
    site.publishWithout(/^\/assets\/Edit-/, { storageFull: true });
    await offered();
    await apply();

    // From the older version's cache, and not to be copied.
    await other.getByRole('button', { name: 'Edit', exact: true }).click();
    await expect(other.getByRole('group', { name: 'Add to this page' })).toBeVisible();
    await expect(other.getByRole('button', { name: 'Download PDF' })).toBeVisible();
    // From the server, and not to be stored: this tool's engine.
    await protect(page);
  });
});

test('an engine that arrives in part is not kept, and works once it can be downloaded', async ({
  browser,
  baseURL,
  browserName,
}) => {
  test.skip(browserName === 'firefox', 'Playwright offline emulation bypasses service workers');
  await withUpdates(browser, baseURL!, async ({ site, context, page }) => {
    site.cutOff(/^\/assets\/qpdf-.*\.wasm$/);
    await page.goto('/protect');
    await page.getByLabel('Choose a PDF or drop it here').setInputFiles(fixture('simple.pdf'));
    await page.getByLabel('Password', { exact: true }).fill('correct horse');
    await page.getByLabel('Type it again').fill('correct horse');
    await page.getByRole('button', { name: 'Protect PDF' }).click();
    await expect(page.getByRole('alert')).toBeVisible({ timeout: 20_000 });

    site.cutOff();
    await protect(page);
    await expect.poll(() => storedEngine(page)).toBe('whole');
    await context.setOffline(true);
    await protect(page);
    await context.setOffline(false);
  });
});

test('an engine an earlier version kept in part is replaced after an update', async ({
  browser,
  baseURL,
  browserName,
}) => {
  test.skip(browserName === 'firefox', 'Covered in Chromium and WebKit');
  await withUpdates(browser, baseURL!, async ({ site, context, page, offered, apply }) => {
    await (await context.newPage()).goto('/privacy'); // so that nothing is cleared
    await protect(page);
    await expect.poll(() => storedEngine(page)).toBe('whole');
    // As 1.7.1 kept it: in the shared cache, and here only its first half.
    await page.evaluate(async () => {
      for (const name of await caches.keys()) {
        const cache = await caches.open(name);
        for (const request of await cache.keys()) {
          if (!/\/qpdf-.*\.wasm$/.test(request.url)) continue;
          const response = (await cache.match(request))!;
          const body = await response.arrayBuffer();
          await cache.delete(request);
          const half = new Response(body.slice(0, body.byteLength / 2), response);
          await (await caches.open('runtime')).put(request, half);
        }
      }
    });
    expect(await storedEngine(page)).toBe('part');
    site.publishWithout(/^\/assets\/Edit-/);
    await offered();
    await apply();
    await protect(page);
    await expect.poll(() => storedEngine(page)).toBe('whole');
  });
});

/** Registers the version on the server, and says how its install ended. */
const installed = (page: Page) =>
  page.evaluate(async () => {
    const registration = await navigator.serviceWorker.register('/sw.js');
    const worker = registration.installing ?? registration.waiting ?? registration.active;
    if (!worker) return 'redundant';
    while (!['redundant', 'activated'].includes(worker.state)) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return worker.state;
  });

/** How many files are not stored. A failed install once left WebKit with few after the next one. */
const missing = (page: Page) =>
  page.evaluate(async () => {
    const list = /const PRECACHE = (.*);/.exec(await (await fetch('/sw.js')).text())![1]!;
    const stored = await Promise.all((JSON.parse(list) as string[]).map((f) => caches.match(f)));
    return stored.filter((response) => !response).length;
  });

test('a first visit whose files arrive in part does not keep them', async ({
  browser,
  baseURL,
  browserName,
}) => {
  test.skip(browserName === 'firefox', 'Playwright offline emulation bypasses service workers');
  const site = await siteWithUpdates(baseURL!);
  try {
    const context = await browser.newContext({ baseURL: site.url });
    const page = await context.newPage();
    for (const files of [/^\/assets\/Edit-.*\.js$/, /^\/merge(\.html)?$/]) {
      site.cutOff(files);
      await page.goto('/');
      const outcome = await installed(page);
      expect(outcome, String(files)).toBe('redundant');
    }

    site.cutOff();
    await page.goto('/');
    await waitForServiceWorker(page);
    expect(await missing(page)).toBe(0);
    await context.setOffline(true);
    await page.goto('/merge');
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await page.goto('/edit');
    await expect(page.getByLabel('Choose a PDF or drop it here')).toBeAttached();
    await context.setOffline(false);
    await context.close();
  } finally {
    site.close();
  }
});

test('after a first visit that ran out of storage, the next one keeps every file', async ({
  browser,
  baseURL,
  browserName,
}) => {
  test.skip(browserName === 'firefox', 'Covered in Chromium and WebKit');
  const site = await siteWithUpdates(baseURL!);
  try {
    const context = await browser.newContext({ baseURL: site.url });
    const page = await context.newPage();
    site.roomFor(40);
    await page.goto('/');
    expect(await installed(page)).toBe('redundant');
    site.roomFor();
    await page.goto('/');
    await waitForServiceWorker(page);
    expect(await missing(page)).toBe(0);
    await context.close();
  } finally {
    site.close();
  }
});
