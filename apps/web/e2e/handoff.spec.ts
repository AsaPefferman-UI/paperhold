// "Open in another tool" (docs/plans/single-page-workspace.md, step 1): a result that is one PDF
// opens in the next tool as if chosen there, from memory, and is never offered twice.
import { readFileSync } from 'node:fs';
import { PDFDocument } from 'pdf-lib';
import type { Page } from '@playwright/test';
import { expect, fixture, test } from './fixtures.ts';

const DONE = 'Done on this device. Nothing was uploaded.';

/** Show `path` the way the app's own links do (client-side, no reload). */
async function go(page: Page, path: string) {
  await page.evaluate((to) => {
    window.history.pushState(null, '', to);
    window.dispatchEvent(new PopStateEvent('popstate'));
  }, path);
  await expect(page).toHaveURL((url) => url.pathname === path);
}

test('a result opens in another tool and chains', async ({ page }) => {
  await page.goto('/organize');
  await page.getByLabel('Choose a PDF or drop it here').setInputFiles(fixture('simple.pdf'));
  await page.getByRole('button', { name: 'Delete page 2' }).press('Enter');
  await page.getByRole('button', { name: 'Save PDF' }).click();
  await expect(page.getByText(DONE)).toBeVisible();

  const summary = page.getByText('Open in another tool');
  const menu = page.getByRole('list', { name: 'Open simple-organized.pdf in' });
  // Escape closes the list and gives focus back to its button.
  await summary.click();
  await expect(menu).toBeVisible();
  await menu.getByRole('link').first().focus();
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
  await expect(summary).toBeFocused();
  await summary.click();
  // Not the tool the result came from.
  await expect(menu.getByRole('link', { name: 'Organize pages' })).toHaveCount(0);
  await menu.getByRole('link', { name: 'Page numbers' }).click();

  await expect(page).toHaveURL(/\/page-numbers$/);
  await expect(page.getByText('simple-organized.pdf', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Add page numbers' }).click();
  await expect(page.getByText(DONE)).toBeVisible();
  const pending = page.waitForEvent('download');
  await page.getByRole('link', { name: /^Download .*numbered/ }).click();
  const pdf = await PDFDocument.load(readFileSync(await (await pending).path()));
  expect(pdf.getPageCount()).toBe(2);

  // Taken once: the same tool opened again in the app (client-side, as its links do) starts
  // empty, which it would not if the file were still held for it.
  await go(page, '/');
  await go(page, '/page-numbers');
  await expect(page.getByLabel('Choose a PDF or drop it here')).toBeVisible();
  await expect(page.getByText('simple-organized.pdf', { exact: true })).toHaveCount(0);
});

test('a result opens in the workspace, and is still there after its file is closed', async ({
  page,
}) => {
  await page.goto('/organize');
  await page.getByLabel('Choose a PDF or drop it here').setInputFiles(fixture('simple.pdf'));
  await page.getByRole('button', { name: 'Delete page 2' }).press('Enter');
  await page.getByRole('button', { name: 'Save PDF' }).click();
  await expect(page.getByText(DONE)).toBeVisible();
  await page.getByText('Open in another tool').click();
  const menu = page.getByRole('list', { name: 'Open simple-organized.pdf in' });
  // Offered first.
  await expect(menu.getByRole('link').first()).toHaveAttribute('href', '/workspace');
  await menu.getByRole('link').first().click();
  await expect(page).toHaveURL(/\/workspace$/);
  await expect(
    page.getByRole('heading', { name: 'Workspace: simple-organized.pdf' }),
  ).toBeAttached();
  await expect(page.getByText('2 pages ·')).toBeVisible();

  let asked = '';
  page.once('dialog', (d) => {
    asked = d.message();
    void d.dismiss();
  });
  await page.getByRole('banner').getByRole('link').click();
  expect(asked).toContain('kept only on this page');

  await page.getByRole('button', { name: 'Close file' }).click();
  const pending = page.waitForEvent('download');
  await page.getByRole('link', { name: 'Download simple-organized.pdf' }).click();
  const pdf = await PDFDocument.load(readFileSync(await (await pending).path()));
  expect(pdf.getPageCount()).toBe(2);
  // Another file takes its place.
  await page.getByLabel('Choose a PDF or drop it here').setInputFiles(fixture('simple.pdf'));
  await expect(page.getByText('3 pages ·')).toBeVisible();
  await page.getByRole('button', { name: 'Close file' }).click();
  await expect(page.getByLabel('Choose a PDF or drop it here')).toBeAttached();
  await expect(page.getByRole('link', { name: /^Download simple/ })).toHaveCount(0);
});

/** Make a two-page PDF with Organize, then choose the workspace for it. */
async function organizeIntoWorkspace(page: Page) {
  await page.goto('/organize');
  await page.getByLabel('Choose a PDF or drop it here').setInputFiles(fixture('simple.pdf'));
  await page.getByRole('button', { name: 'Delete page 2' }).press('Enter');
  await page.getByRole('button', { name: 'Save PDF' }).click();
  await expect(page.getByText(DONE)).toBeVisible();
  await page.getByText('Open in another tool').click();
  await page.getByRole('link', { name: 'Workspace (use several tools)' }).click();
  await expect(page).toHaveURL(/\/workspace$/);
}

test('a result in the workspace outlasts files that don’t open there', async ({ page }) => {
  await organizeIntoWorkspace(page);
  await page.getByRole('button', { name: 'Close file' }).click();
  const drop = page.getByLabel('Choose a PDF or drop it here');
  const link = page.getByRole('link', { name: 'Download simple-organized.pdf' });
  await expect(link).toBeVisible();

  await drop.setInputFiles({
    name: 'damaged.pdf',
    mimeType: 'application/pdf',
    buffer: Buffer.from('%PDF-1.7 nothing else'),
  });
  await expect(page.getByText('This PDF is damaged or is not a PDF')).toBeVisible();
  await page.getByRole('button', { name: 'Close file' }).click();
  await expect(link).toBeVisible();

  // Waiting for a password that is never given.
  await drop.setInputFiles(fixture('encrypted.pdf'));
  await expect(page.getByRole('heading', { name: /has a password$/ })).toBeVisible();
  await page.getByRole('button', { name: 'Choose another file' }).click();
  const pending = page.waitForEvent('download');
  await link.click();
  const pdf = await PDFDocument.load(readFileSync(await (await pending).path()));
  expect(pdf.getPageCount()).toBe(2);
});

test('a result too large for the workspace can still be downloaded', async ({ page }) => {
  // Only the size is made up: the file handed over says it is over the 1 GB limit.
  await page.addInitScript(() => {
    const size = Object.getOwnPropertyDescriptor(Blob.prototype, 'size')!;
    Object.defineProperty(File.prototype, 'size', {
      get(this: File) {
        return this.name === 'simple-organized.pdf' ? 2 ** 31 : (size.get!.call(this) as number);
      },
    });
  });
  await organizeIntoWorkspace(page);
  await expect(page.getByText(/^simple-organized\.pdf: This file is 2\.00 GB/)).toBeVisible();
  const pending = page.waitForEvent('download');
  await page.getByRole('link', { name: 'Download simple-organized.pdf' }).click();
  const pdf = await PDFDocument.load(readFileSync(await (await pending).path()));
  expect(pdf.getPageCount()).toBe(2);
});

// The page that made the result is gone, so a tool that can't use the file must still give it back.
test('a result handed to a tool that can’t use it can still be downloaded', async ({ page }) => {
  await page.goto('/organize');
  await page.getByLabel('Choose a PDF or drop it here').setInputFiles(fixture('simple.pdf'));
  await page.getByRole('button', { name: 'Delete page 2' }).press('Enter');
  await page.getByRole('button', { name: 'Save PDF' }).click();
  await expect(page.getByText(DONE)).toBeVisible();
  const saveLink = page.getByRole('link', { name: 'Download simple-organized.pdf' });
  const saved = async () => {
    const pending = page.waitForEvent('download');
    await saveLink.click();
    return readFileSync(await (await pending).path());
  };
  const made = await saved();

  await page.getByText('Open in another tool').click();
  await page.getByRole('link', { name: 'Fill form', exact: true }).last().click();
  await expect(page).toHaveURL(/\/fill-form$/);
  await expect(page.getByText('This PDF has no fillable fields.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Save filled PDF' })).toBeDisabled();
  expect((await saved()).equals(made)).toBe(true);
  // Taking it out of the tool doesn't lose it either.
  await page.getByRole('button', { name: 'Remove simple-organized.pdf' }).click();
  expect((await saved()).equals(made)).toBe(true);
  // Another file takes its place.
  await page.getByLabel('Choose a PDF form or drop it here').setInputFiles(fixture('acroform.pdf'));
  await expect(page.getByText('acroform.pdf', { exact: true })).toBeVisible();
  await expect(saveLink).toHaveCount(0);
});

test('a file handed on is dropped by a detour before the tool opens', async ({ page }) => {
  await page.goto('/organize');
  await page.getByLabel('Choose a PDF or drop it here').setInputFiles(fixture('simple.pdf'));
  await page.getByRole('button', { name: 'Save PDF' }).click();
  await expect(page.getByText(DONE)).toBeVisible();
  await page.getByText('Open in another tool').click();
  // Hand the file to Sign, but show Home before Sign can open: the file must not wait for it.
  await page.evaluate(() => {
    const link = [...document.querySelectorAll<HTMLAnchorElement>('.open-in-list a')].find(
      (a) => a.getAttribute('href') === '/sign',
    )!;
    link.click();
    window.history.pushState(null, '', '/');
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  await expect(page).toHaveURL(/\/$/);
  await go(page, '/sign');
  await expect(page.getByLabel('Choose a PDF or drop it here')).toBeVisible();
  await expect(page.getByText('simple-organized.pdf', { exact: true })).toHaveCount(0);
});

for (const path of ['/protect', '/protect/']) {
  test(`a protected result is not offered to other tools (${path})`, async ({ page }) => {
    await page.goto(path);
    await page.getByLabel('Choose a PDF or drop it here').setInputFiles(fixture('simple.pdf'));
    await page.getByLabel('Password', { exact: true }).fill('correct horse battery');
    await page.getByLabel('Type it again').fill('correct horse battery');
    await page.getByRole('button', { name: 'Protect PDF' }).click();
    await expect(page.getByText(DONE)).toBeVisible();
    await expect(page.getByText('Open in another tool')).toHaveCount(0);
  });
}
