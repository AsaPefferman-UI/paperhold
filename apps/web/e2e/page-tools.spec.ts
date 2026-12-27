import { unzipSync } from 'fflate';
import { PDFDocument } from 'pdf-lib';
import { readFileSync } from 'node:fs';
import type { Page } from '@playwright/test';
import { expect, fixture, test } from './fixtures.ts';

const DONE = 'Done on this device. Nothing was uploaded.';

async function download(page: Page, name: RegExp): Promise<Buffer> {
  const pending = page.waitForEvent('download');
  await page.getByRole('link', { name }).click();
  return readFileSync(await (await pending).path());
}

test('split: extract pages into one PDF', async ({ page }) => {
  await page.goto('/split');
  await page.getByLabel('Choose a PDF or drop it here').setInputFiles(fixture('simple.pdf'));
  await expect(page.getByText('3 pages')).toBeVisible();
  await expect(
    page.getByRole('list', { name: 'Pages in this PDF' }).getByRole('listitem'),
  ).toHaveCount(3);
  await page.getByLabel('Pages', { exact: true }).fill('3, 1');
  await page.getByRole('button', { name: 'Split PDF' }).click();
  await expect(page.getByText(DONE)).toBeVisible();
  const pdf = await PDFDocument.load(await download(page, /Download simple-pages-3,1\.pdf/));
  expect(pdf.getPageCount()).toBe(2);
});

test('split: every N pages gives a zip, and bad ranges explain themselves', async ({ page }) => {
  await page.goto('/split');
  await page.getByLabel('Choose a PDF or drop it here').setInputFiles(fixture('simple.pdf'));
  await page.getByLabel('Pages', { exact: true }).fill('7');
  await page.getByRole('button', { name: 'Split PDF' }).click();
  await expect(page.getByRole('alert')).toContainText('goes past the last page');
  await page.getByLabel('Split every N pages').check();
  await page.getByLabel('Pages per file').fill('1');
  await page.getByRole('button', { name: 'Split PDF' }).click();
  const zip = unzipSync(new Uint8Array(await download(page, /Download simple-split\.zip/)));
  expect(Object.keys(zip)).toHaveLength(3);
});

test('organize: keyboard reorder, rotate and delete with thumbnails', async ({ page }) => {
  await page.goto('/organize');
  await page.getByLabel('Choose a PDF or drop it here').setInputFiles(fixture('simple.pdf'));
  const grid = page.getByRole('list', { name: 'Pages, in output order' });
  await expect(grid.getByRole('listitem')).toHaveCount(3);
  // Thumbnails render (blob: images, allowed by the CSP).
  await expect(grid.locator('img')).toHaveCount(3);
  await page.getByRole('button', { name: 'Move page 3 earlier' }).press('Enter');
  await page.getByRole('button', { name: 'Rotate page 1 right' }).press('Enter');
  await page.getByRole('button', { name: 'Delete page 2' }).press('Enter');
  await expect(page.getByText('2 of 3 pages kept')).toBeVisible();
  await page.getByRole('button', { name: 'Save PDF' }).click();
  await expect(page.getByText(DONE)).toBeVisible();
  const pdf = await PDFDocument.load(await download(page, /Download simple-organized\.pdf/));
  expect(pdf.getPageCount()).toBe(2);
  expect(pdf.getPages().map((p) => p.getRotation().angle)).toEqual([90, 0]);
});

test('organize: a damaged PDF shows a friendly error', async ({ page }) => {
  await page.goto('/organize');
  await page.getByLabel('Choose a PDF or drop it here').setInputFiles(fixture('truncated.pdf'));
  await expect(page.getByRole('alert')).toContainText(/damaged|not a PDF/);
});

test('organize: thumbnails for 1000 pages arrive progressively', async ({
  page,
  browserName,
}, info) => {
  // The first 20 thumbnails' time, measured in the page: from the file input's change event to the
  // 20th thumbnail, so neither the upload nor Playwright's polling counts.
  await page.addInitScript(() => {
    const w = window as unknown as { firstTwenty?: number };
    let chosen = 0;
    document.addEventListener('change', () => (chosen = performance.now()), { capture: true });
    new MutationObserver((_, mo) => {
      const grid = document.querySelector('[aria-label="Pages, in output order"]');
      if (chosen && grid && grid.querySelectorAll('img').length >= 20) {
        w.firstTwenty = performance.now() - chosen;
        mo.disconnect();
      }
    }).observe(document, { subtree: true, childList: true });
  });
  // On CI, only Chromium checks speed: WebKit renders in software and Firefox's timing varies run
  // to run on shared runners. Every browser still checks that thumbnails arrive progressively.
  const slow = browserName !== 'chromium' && !!process.env.CI;
  await page.goto('/organize');
  await page
    .getByLabel('Choose a PDF or drop it here')
    .setInputFiles(fixture('large-page-count.pdf'));
  const grid = page.getByRole('list', { name: 'Pages, in output order' });
  await expect(grid.getByRole('listitem')).toHaveCount(1000);
  await expect
    .poll(() => grid.locator('img').count(), { timeout: 45_000 })
    .toBeGreaterThanOrEqual(20);
  const ms = await page.evaluate(() => (window as unknown as { firstTwenty: number }).firstTwenty);
  info.annotations.push({ type: 'first 20 thumbnails', description: `${Math.round(ms)} ms` });
  // Spec target is <1s for the first 20 on a mid-range laptop; CI machines vary, so assert loosely.
  // Always on CI. Locally, only in a run of a few workers: with many browsers rendering at once,
  // the time measures the machine's load (it doubles at 16 workers), not the app. `pnpm build`
  // then `playwright test -g "1000 pages" --workers=1` checks it locally.
  if (!slow && (process.env.CI || info.config.workers <= 4)) expect(ms).toBeLessThan(8_000);
});

test('page numbers', async ({ page }) => {
  await page.goto('/page-numbers');
  await page.getByLabel('Choose a PDF or drop it here').setInputFiles(fixture('simple.pdf'));
  await page.getByLabel('Style').selectOption('Page {n} of {total}');
  await page.getByLabel('Position').selectOption('bottom-right');
  await page.getByRole('button', { name: 'Add page numbers' }).click();
  await expect(page.getByText(DONE)).toBeVisible();
  const pdf = await PDFDocument.load(await download(page, /Download simple-numbered\.pdf/));
  expect(pdf.getPageCount()).toBe(3);
});

test('watermark, including a non-Latin text error', async ({ page }) => {
  await page.goto('/watermark');
  await page.getByLabel('Choose a PDF or drop it here').setInputFiles(fixture('simple.pdf'));
  await page.getByLabel('Text', { exact: true }).fill('草稿');
  await page.getByRole('button', { name: 'Add watermark' }).click();
  await expect(page.getByRole('alert')).toContainText('Latin characters');
  await page.getByLabel('Text', { exact: true }).fill('DRAFT');
  await page.getByRole('button', { name: 'Add watermark' }).click();
  await expect(page.getByText(DONE)).toBeVisible();
  const pdf = await PDFDocument.load(await download(page, /Download simple-watermarked\.pdf/));
  expect(pdf.getPageCount()).toBe(3);
});

for (const how of ['Cancel', 'Remove simple.pdf']) {
  test(`compress: a run stopped with ${how} shows no error when it fails later`, async ({
    page,
  }) => {
    // Reading the file waits until told to fail.
    await page.addInitScript(() => {
      const read = Blob.prototype.arrayBuffer;
      Blob.prototype.arrayBuffer = function (this: Blob) {
        if (!(this instanceof File) || this.name !== 'simple.pdf') return read.call(this);
        return new Promise((_, reject) => {
          (window as unknown as { fail: () => void }).fail = () =>
            reject(new DOMException('The file could not be read.', 'NotReadableError'));
        });
      };
    });
    const fail = () => page.evaluate(() => (window as unknown as { fail: () => void }).fail());
    await page.goto('/compress');
    const choice = page.getByLabel('Choose a PDF or drop it here');
    const go = page.getByRole('button', { name: 'Compress PDF' });
    await choice.setInputFiles(fixture('simple.pdf'));
    await go.click();
    await page.getByRole('button', { name: how }).click();
    await fail();
    await page.waitForTimeout(300);
    await expect(page.getByRole('alert')).toHaveCount(0);

    // One that fails while it is waited for still says so.
    if (how !== 'Cancel') await choice.setInputFiles(fixture('simple.pdf'));
    await go.click();
    await expect(page.getByRole('button', { name: 'Cancel' })).toBeVisible();
    await fail();
    await expect(page.getByRole('alert')).toBeVisible();
  });
}
