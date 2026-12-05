import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { PDFDocument } from 'pdf-lib';
import { readFileSync } from 'node:fs';
import type { Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { expect, fixture, test } from './fixtures.ts';

const DONE = 'Done on this device. Nothing was uploaded.';
const PICK = 'Choose a PDF or drop it here';
const TYPED = 'Zephyrine quokka 4711';

async function download(page: Page, name: RegExp): Promise<Buffer> {
  const pending = page.waitForEvent('download');
  await page.getByRole('link', { name }).click();
  return readFileSync(await (await pending).path());
}

async function pageText(bytes: Buffer, n: number): Promise<string> {
  const task = getDocument({ data: new Uint8Array(bytes), verbosity: 0 });
  const doc = await task.promise;
  const c = await (await doc.getPage(n)).getTextContent();
  const text = c.items.map((it) => ('str' in it ? it.str : '')).join(' ');
  await task.destroy();
  return text;
}

const items = (page: Page) => page.locator('.edit-item');

test('edit: add text, image, rectangle and highlight, then save', async ({ page }) => {
  await page.goto('/edit');
  await page.getByLabel(PICK).setInputFiles(fixture('simple.pdf'));
  await expect(page.getByRole('img', { name: 'Page 1 of 3' })).toBeVisible();

  await page.getByRole('button', { name: 'Text', exact: true }).click();
  const box = page.locator('#edit-text');
  await expect(box).toHaveValue('Your text');
  await box.fill(TYPED);

  await page
    .locator('input[type=file][accept="image/png,image/jpeg"]')
    .setInputFiles(fixture('graphic.png'));
  await page.getByRole('button', { name: 'Rectangle', exact: true }).click();
  await page.getByRole('button', { name: 'Highlight', exact: true }).click();
  await expect(items(page)).toHaveCount(4);
  await expect(page.locator('.edit-image img')).toBeVisible();

  await page.getByRole('button', { name: 'Save edited PDF' }).click();
  await expect(page.getByText(DONE)).toBeVisible();
  const bytes = await download(page, /Download simple-edited\.pdf/);
  expect(bytes.subarray(0, 5).toString()).toBe('%PDF-');
  const doc = await PDFDocument.load(bytes);
  expect(doc.getPageCount()).toBe(3);
  expect(await pageText(bytes, 1)).toContain(TYPED);
});

test('edit: keyboard only', async ({ page }) => {
  await page.goto('/edit');
  await page.getByLabel(PICK).setInputFiles(fixture('simple.pdf'));
  await expect(page.getByRole('img', { name: 'Page 1 of 3' })).toBeVisible();

  await page.getByRole('button', { name: 'Rectangle', exact: true }).focus();
  await page.keyboard.press('Enter');
  const rect = page.locator('.edit-rectangle');
  await expect(rect).toBeFocused();
  await expect(rect).toHaveAttribute('aria-pressed', 'true');

  const style = (name: string) =>
    rect.evaluate((el, n) => (el as HTMLElement).style.getPropertyValue(n), name);
  const left = await style('left');
  await page.keyboard.press('Shift+ArrowRight');
  expect(await style('left')).not.toBe(left);

  const height = await style('height');
  await page.keyboard.press('Alt+ArrowDown');
  expect(await style('height')).not.toBe(height);

  await page.keyboard.press('Control+z');
  await expect(rect).toBeFocused();
  expect(await style('height')).toBe(height);

  await page.keyboard.press('Delete');
  await expect(items(page)).toHaveCount(0);
  await expect(page.getByText('None yet.')).toBeVisible();

  await page.getByRole('button', { name: 'Text', exact: true }).focus();
  await page.keyboard.press('Space');
  await expect(page.locator('#edit-text')).toBeFocused();
  await page.keyboard.type(TYPED);

  const save = page.getByRole('button', { name: 'Save edited PDF' });
  await save.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByText(DONE)).toBeVisible();
  const bytes = await download(page, /Download simple-edited\.pdf/);
  expect(await pageText(bytes, 1)).toContain(TYPED);
});

test('edit: text outside the Latin range is refused with an explanation', async ({ page }) => {
  await page.goto('/edit');
  await page.getByLabel(PICK).setInputFiles(fixture('simple.pdf'));
  await page.getByRole('button', { name: 'Text', exact: true }).click();
  await page.locator('#edit-text').fill('日本語');
  await page.getByRole('button', { name: 'Save edited PDF' }).click();
  await expect(page.getByRole('alert')).toContainText('Latin');
});

test('edit: a password-protected PDF is explained', async ({ page }) => {
  await page.goto('/edit');
  await page.getByLabel(PICK).setInputFiles(fixture('encrypted.pdf'));
  await expect(page.getByRole('alert')).toContainText('password-protected');
  await expect(page.getByRole('button', { name: 'Save edited PDF' })).toHaveCount(0);
});

test('edit: ?page= opens that page', async ({ page }) => {
  await page.goto('/edit?page=2');
  await page.getByLabel(PICK).setInputFiles(fixture('simple.pdf'));
  await expect(page.locator('.toolbar select')).toHaveValue('1');
  await expect(page.getByRole('img', { name: 'Page 2 of 3' })).toBeVisible();
});

test('no axe violations on edit with items placed', async ({ page, browserName }) => {
  test.skip(browserName === 'firefox', 'axe is skipped in Firefox, see a11y.spec.ts');
  await page.goto('/edit');
  await page.getByLabel(PICK).setInputFiles(fixture('simple.pdf'));
  await expect(page.getByRole('img', { name: 'Page 1 of 3' })).toBeVisible();
  for (const name of ['Text', 'Rectangle', 'Ellipse', 'Line', 'Highlight', 'Cover']) {
    await page.getByRole('button', { name, exact: true }).click();
  }
  await page
    .locator('input[type=file][accept="image/png,image/jpeg"]')
    .setInputFiles(fixture('graphic.png'));
  await expect(items(page)).toHaveCount(7);
  await page.evaluate(() =>
    Promise.all(document.getAnimations().map((a) => a.finished.catch(() => undefined))),
  );
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .options({ resultTypes: ['violations'] })
    .analyze();
  expect(results.violations).toEqual([]);
});
