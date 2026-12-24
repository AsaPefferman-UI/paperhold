import type { Page } from '@playwright/test';
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, fixture, test } from './fixtures.ts';

const DONE = 'Done on this device. Nothing was uploaded.';

async function waitForServiceWorker(page: Page) {
  await page.evaluate(() => navigator.serviceWorker.ready);
  await expect
    .poll(() => page.evaluate(() => navigator.serviceWorker.controller !== null), {
      timeout: 15_000,
    })
    .toBe(true);
}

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
      await page.waitForFunction(
        async () => (await navigator.serviceWorker.ready).active?.state === 'activated',
      );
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
            controller: {},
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
  let sw = await built.text();
  // Its own security headers too; the body is sent as it is, not compressed.
  const swHeaders = Object.fromEntries(
    [...built.headers].filter(
      ([name]) =>
        !/^(content-(encoding|length)|etag|connection|keep-alive|transfer-encoding)$/.test(name),
    ),
  );
  const server = createServer((req, res) => {
    if (req.url === '/sw.js') {
      res.writeHead(200, swHeaders);
      res.end(sw);
      return;
    }
    // Only ever the preview server: the request chooses the path, never the host.
    const ask = request({ hostname, port, path: req.url, headers: req.headers }, (got) => {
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
