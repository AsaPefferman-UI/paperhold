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

test('edit: text outside the Latin range is flagged as it is typed', async ({ page }) => {
  await page.goto('/edit');
  await page.getByLabel(PICK).setInputFiles(fixture('simple.pdf'));
  await page.getByRole('button', { name: 'Text', exact: true }).click();
  const box = page.locator('#edit-text');
  await box.fill('Hi 日本');
  await expect(box).toHaveAttribute('aria-invalid', 'true');
  await expect(page.locator('#edit-text-error')).toContainText('“日”, “本”');
  await expect(page.getByRole('button', { name: 'Save edited PDF' })).toBeDisabled();
  await box.fill('Hi there');
  await expect(box).not.toHaveAttribute('aria-invalid', 'true');
  await expect(page.getByRole('button', { name: 'Save edited PDF' })).toBeEnabled();
});

test('edit: Alt+arrow keys resize and never go Back or Forward', async ({ page }) => {
  await page.goto('/');
  await page.goto('/edit');
  await page.getByLabel(PICK).setInputFiles(fixture('simple.pdf'));
  await page.getByRole('button', { name: 'Rectangle', exact: true }).click();
  const rect = page.locator('.edit-rectangle');
  await expect(rect).toBeFocused();
  const width = await rect.evaluate((el) => (el as HTMLElement).style.width);
  await page.keyboard.press('Alt+ArrowLeft');
  await page.keyboard.press('Alt+ArrowLeft');
  await page.keyboard.press('Alt+ArrowRight');
  await expect(page).toHaveURL(/\/edit$/);
  await expect(rect).toBeFocused();
  expect(await rect.evaluate((el) => (el as HTMLElement).style.width)).not.toBe(width);
  // The page cancels the key, so the browser never treats it as Back or Forward.
  const cancelled = await rect.evaluate((el) =>
    ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].map(
      (key) =>
        !el.dispatchEvent(
          new KeyboardEvent('keydown', { key, altKey: true, bubbles: true, cancelable: true }),
        ),
    ),
  );
  expect(cancelled).toEqual([true, true, true, true]);
});

test('edit: asks before leaving with unsaved edits', async ({ page }) => {
  // Arrive from the home page through the menu, so Back has somewhere to go.
  await page.goto('/');
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await page.getByRole('link', { name: 'Edit PDF' }).first().click();
  await page.getByLabel(PICK).setInputFiles(fixture('simple.pdf'));
  await page.getByRole('button', { name: 'Ellipse', exact: true }).click();
  const link = page.locator('header a.wordmark');

  const messages: string[] = [];
  page.once('dialog', (d) => {
    messages.push(d.message());
    void d.dismiss();
  });
  await link.click();
  await expect(page).toHaveURL(/\/edit$/);
  await expect(items(page)).toHaveCount(1);
  expect(messages[0]).toContain('lose your changes');

  // The browser's Back button asks too, and staying keeps the edits.
  page.once('dialog', (d) => void d.dismiss());
  await page.goBack();
  await expect(page).toHaveURL(/\/edit$/);
  await expect(items(page)).toHaveCount(1);

  page.once('dialog', (d) => void d.accept());
  await link.click();
  await expect(page).not.toHaveURL(/\/edit/);
  expect(new URL(page.url()).pathname).toBe('/');
});

test('edit: warns when a cover overlaps a link or comment', async ({ page }) => {
  await page.goto('/edit');
  await page.getByLabel(PICK).setInputFiles(fixture('annotations.pdf'));
  await page.getByRole('button', { name: 'Cover', exact: true }).click();
  const warning = page.getByText('This cover overlaps a form field, comment or link');
  await expect(warning).toHaveCount(0);
  await page.getByLabel('From top (%)').fill('9');
  await expect(warning).toBeVisible();
  await page.getByRole('button', { name: 'Save edited PDF' }).click();
  await expect(page.getByText(DONE)).toBeVisible();
  await expect(
    page.getByText('2 form fields, comments or links overlap cover boxes'),
  ).toBeVisible();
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

test('edit: the preview puts text where the saved PDF does', async ({ page }) => {
  await page.goto('/edit');
  await page.getByLabel(PICK).setInputFiles(fixture('simple.pdf'));
  await expect(page.getByRole('img', { name: 'Page 1 of 3' })).toBeVisible();
  await page.getByRole('button', { name: 'Text', exact: true }).click();
  await page.locator('#edit-text').fill('Baseline check');
  await page.getByLabel('Size (pt)').fill('48');
  const text = page.locator('.edit-text');
  await expect(text).toHaveCSS('font-size', /px/);
  // The preview's first baseline, as a fraction of the page height from the top.
  const preview = await text.evaluate((el) => {
    const mark = document.createElement('span');
    mark.style.cssText = 'display:inline-block;width:0;height:0;vertical-align:baseline';
    el.prepend(mark);
    const y = mark.getBoundingClientRect().bottom;
    mark.remove();
    const stage = el.parentElement!.getBoundingClientRect();
    return (y - stage.top) / stage.height;
  });

  await page.getByRole('button', { name: 'Save edited PDF' }).click();
  const bytes = await download(page, /Download simple-edited\.pdf/);
  const task = getDocument({ data: new Uint8Array(bytes), verbosity: 0 });
  const pdfPage = await (await task.promise).getPage(1);
  const height = pdfPage.getViewport({ scale: 1 }).height;
  const item = (await pdfPage.getTextContent()).items.find(
    (it) => 'str' in it && it.str === 'Baseline check',
  ) as { transform: number[] } | undefined;
  await task.destroy();
  expect(item).toBeDefined();
  const saved = (height - item!.transform[5]!) / height;
  // Within 2 pt: without the preview offset, they differ by about 11 pt at 48 pt.
  expect(Math.abs(preview - saved) * height).toBeLessThan(2);
});

test('edit: two quick image picks give two different images', async ({ page }) => {
  await page.goto('/edit');
  await page.getByLabel(PICK).setInputFiles(fixture('simple.pdf'));
  await expect(page.getByRole('img', { name: 'Page 1 of 3' })).toBeVisible();
  const png = [...readFileSync(fixture('graphic.png'))];
  const jpg = [...readFileSync(fixture('photo.jpg'))];
  await page.evaluate(
    ([a, b]) => {
      const input = document.querySelector<HTMLInputElement>(
        'input[type=file][accept="image/png,image/jpeg"]',
      )!;
      const pick = (bytes: number[], name: string, type: string) => {
        const dt = new DataTransfer();
        dt.items.add(new File([new Uint8Array(bytes)], name, { type }));
        input.files = dt.files;
        input.dispatchEvent(new Event('change', { bubbles: true }));
      };
      // Both start before either image has loaded.
      pick(a!, 'graphic.png', 'image/png');
      pick(b!, 'photo.jpg', 'image/jpeg');
    },
    [png, jpg],
  );
  const imgs = page.locator('.edit-image img');
  await expect(imgs).toHaveCount(2);
  const sources = await imgs.evaluateAll((els) => els.map((el) => (el as HTMLImageElement).src));
  expect(new Set(sources).size).toBe(2);
});

test('edit: no prompt with nothing to lose', async ({ page }) => {
  const dialogs: string[] = [];
  page.on('dialog', (d) => {
    dialogs.push(d.type());
    void d.dismiss();
  });
  const home = page.locator('header a.wordmark');

  // A file but no edits.
  await page.goto('/edit');
  await page.getByLabel(PICK).setInputFiles(fixture('simple.pdf'));
  await expect(page.getByRole('img', { name: 'Page 1 of 3' })).toBeVisible();
  await home.click();
  expect(new URL(page.url()).pathname).toBe('/');

  // Edits that were saved.
  await page.goto('/edit');
  await page.getByLabel(PICK).setInputFiles(fixture('simple.pdf'));
  await page.getByRole('button', { name: 'Rectangle', exact: true }).click();
  await page.getByRole('button', { name: 'Save edited PDF' }).click();
  await download(page, /Download simple-edited\.pdf/);
  await home.click();
  expect(new URL(page.url()).pathname).toBe('/');
  expect(dialogs).toEqual([]);
});

test('edit: closing the tab with unsaved edits asks first', async ({ page }) => {
  await page.goto('/edit');
  await page.getByLabel(PICK).setInputFiles(fixture('simple.pdf'));
  await page.getByRole('button', { name: 'Rectangle', exact: true }).click();
  await expect(items(page)).toHaveCount(1);
  const dialog = page.waitForEvent('dialog');
  await page.close({ runBeforeUnload: true });
  const d = await dialog;
  expect(d.type()).toBe('beforeunload');
  await d.dismiss();
});

test('edit: image picks that fail do not use up image slots', async ({ page }) => {
  await page.goto('/edit');
  await page.getByLabel(PICK).setInputFiles(fixture('simple.pdf'));
  await expect(page.getByRole('img', { name: 'Page 1 of 3' })).toBeVisible();
  const pick = (count: number, bytes: number[], name: string, type: string) =>
    page.evaluate(
      ([n, b, fileName, mime]) => {
        const input = document.querySelector<HTMLInputElement>(
          'input[type=file][accept="image/png,image/jpeg"]',
        )!;
        for (let i = 0; i < n; i++) {
          const dt = new DataTransfer();
          dt.items.add(new File([new Uint8Array(b)], fileName, { type: mime }));
          input.files = dt.files;
          input.dispatchEvent(new Event('change', { bubbles: true }));
        }
      },
      [count, bytes, name, type] as const,
    );
  // As many damaged images as the limit allows (50): each fails to load.
  await pick(50, [1, 2, 3, 4], 'broken.png', 'image/png');
  await expect(page.getByRole('alert')).toHaveText('That image could not be read.');
  // A good image still fits, because the failed picks gave their slots back.
  await pick(1, [...readFileSync(fixture('graphic.png'))], 'graphic.png', 'image/png');
  await expect(page.locator('.edit-image img')).toHaveCount(1);
  await expect(page.getByText('You can add up to')).toHaveCount(0);
});

const existingText = (page: Page) =>
  page.getByRole('button', { name: 'Existing text', exact: true });

test('edit: remove text already on the page', async ({ page }) => {
  await page.goto('/edit');
  await page.getByLabel(PICK).setInputFiles(fixture('simple.pdf'));
  await expect(page.getByRole('img', { name: 'Page 1 of 3' })).toBeVisible();
  await existingText(page).click();
  const list = page.getByRole('list', { name: 'Text on this page' });
  await list.getByRole('button', { name: 'Hello from page 1' }).click();
  await page.locator('#edit-properties').getByRole('button', { name: 'Remove' }).click();
  await expect(page.locator('.edit-removed')).toHaveCount(1);
  await expect(
    page.getByRole('button', { name: 'Removed text “Hello from page 1”' }),
  ).toBeVisible();

  await page.getByRole('button', { name: 'Save edited PDF' }).click();
  await expect(page.getByText(DONE)).toBeVisible();
  await expect(page.getByText('One piece of text was removed.')).toBeVisible();
  const bytes = await download(page, /Download simple-edited\.pdf/);
  expect(await pageText(bytes, 1)).not.toContain('Hello from page 1');
  expect(await pageText(bytes, 2)).toContain('Hello from page 2');
});

test('edit: replace text, with the keyboard only', async ({ page }) => {
  await page.goto('/edit');
  await page.getByLabel(PICK).setInputFiles(fixture('simple.pdf'));
  await expect(page.getByRole('img', { name: 'Page 1 of 3' })).toBeVisible();
  await existingText(page).focus();
  await page.keyboard.press('Enter');
  const run = page.locator('.edit-run').first();
  await expect(run).toHaveAccessibleName('Existing text “Hello from page 1”');
  await run.focus();
  await page.keyboard.press('Enter');
  const replace = page.locator('#edit-properties').getByRole('button', { name: 'Replace' });
  await replace.focus();
  await page.keyboard.press('Enter');
  const box = page.locator('#edit-text');
  await expect(box).toBeFocused();
  await expect(box).toHaveValue('Hello from page 1');
  await expect(page.locator('.edit-removed')).toHaveCount(1);

  // Undo takes back the replacement in one step: the removal and the new text together.
  await page.locator('.edit-stage').focus();
  await page.keyboard.press('Control+z');
  await expect(page.locator('.edit-removed')).toHaveCount(0);
  await expect(items(page)).toHaveCount(0);
  await page.keyboard.press('Control+y');
  await expect(page.locator('.edit-removed')).toHaveCount(1);
  await expect(items(page)).toHaveCount(1);
  await items(page).first().focus();
  await page.keyboard.press('Enter');
  await box.fill(TYPED);

  await page.getByRole('button', { name: 'Save edited PDF' }).click();
  await expect(page.getByText(DONE)).toBeVisible();
  const bytes = await download(page, /Download simple-edited\.pdf/);
  const text = await pageText(bytes, 1);
  expect(text).toContain(TYPED);
  expect(text).not.toContain('Hello from page 1');
});

test('no axe violations on edit with existing text shown', async ({ page, browserName }) => {
  test.skip(browserName === 'firefox', 'axe is skipped in Firefox, see a11y.spec.ts');
  await page.goto('/edit');
  await page.getByLabel(PICK).setInputFiles(fixture('simple.pdf'));
  await expect(page.getByRole('img', { name: 'Page 1 of 3' })).toBeVisible();
  await existingText(page).click();
  await page.locator('.edit-run').first().click();
  await page.locator('#edit-properties').getByRole('button', { name: 'Remove' }).click();
  await page.getByRole('button', { name: 'Rectangle', exact: true }).click();
  await page.evaluate(() =>
    Promise.all(document.getAnimations().map((a) => a.finished.catch(() => undefined))),
  );
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .options({ resultTypes: ['violations'] })
    .analyze();
  expect(results.violations).toEqual([]);
});
