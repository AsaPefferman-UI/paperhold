// "Open in another tool" (docs/plans/single-page-workspace.md, step 1): a result that is one PDF
// opens in the next tool as if chosen there, from memory, and is never offered twice.
import { readFileSync } from 'node:fs';
import { PDFDocument } from 'pdf-lib';
import { expect, fixture, test } from './fixtures.ts';

const DONE = 'Done on this device. Nothing was uploaded.';

test('a result opens in another tool and chains', async ({ page }) => {
  await page.goto('/organize');
  await page.getByLabel('Choose a PDF or drop it here').setInputFiles(fixture('simple.pdf'));
  await page.getByRole('button', { name: 'Delete page 2' }).press('Enter');
  await page.getByRole('button', { name: 'Save PDF' }).click();
  await expect(page.getByText(DONE)).toBeVisible();

  await page.getByText('Open in another tool').click();
  const menu = page.getByRole('list', { name: 'Open simple-organized.pdf in' });
  // Not the tool the result came from.
  await expect(menu.getByRole('link', { name: 'Organize pages' })).toHaveCount(0);
  await menu.getByRole('link', { name: 'Page numbers' }).click();

  await expect(page).toHaveURL(/\/page-numbers$/);
  await expect(page.getByText('simple-organized.pdf')).toBeVisible();
  await page.getByRole('button', { name: 'Add page numbers' }).click();
  await expect(page.getByText(DONE)).toBeVisible();
  const pending = page.waitForEvent('download');
  await page.getByRole('link', { name: /^Download / }).click();
  const pdf = await PDFDocument.load(readFileSync(await (await pending).path()));
  expect(pdf.getPageCount()).toBe(2);

  // Taken once: the next tool opened in the app (client-side, as its links do) starts empty.
  await page.evaluate(() => {
    window.history.pushState(null, '', '/watermark');
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  await expect(page).toHaveURL(/\/watermark$/);
  await expect(page.getByLabel('Choose a PDF or drop it here')).toBeVisible();
  await expect(page.getByText('simple-organized.pdf')).toHaveCount(0);
});

test('a protected result is not offered to other tools', async ({ page }) => {
  await page.goto('/protect');
  await page.getByLabel('Choose a PDF or drop it here').setInputFiles(fixture('simple.pdf'));
  await page.getByLabel('Password', { exact: true }).fill('correct horse battery');
  await page.getByLabel('Type it again').fill('correct horse battery');
  await page.getByRole('button', { name: 'Protect PDF' }).click();
  await expect(page.getByText(DONE)).toBeVisible();
  await expect(page.getByText('Open in another tool')).toHaveCount(0);
});
