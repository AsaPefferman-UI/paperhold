// The workspace: one PDF stays open while several tools change it in place, with undo and one
// download at the end.
import type { Page } from '@playwright/test';
import { PDFDict, PDFDocument, PDFName } from 'pdf-lib';
import { unzipSync } from 'fflate';
import { readFileSync } from 'node:fs';
import AxeBuilder from './axe.ts';
import { expect, fixture, test } from './fixtures.ts';

test('applies tools in turn to the open PDF, undoes, and downloads the current version', async ({
  page,
}) => {
  await page.goto('/workspace');
  await page.getByLabel('Choose a PDF or drop it here').setInputFiles(fixture('simple.pdf'));
  const pages = page.getByRole('list', { name: 'Pages' });
  await expect(pages.getByRole('img', { name: 'Page 1' })).toBeVisible();
  const download = page.getByRole('button', { name: 'Download PDF' });
  await expect(download).toBeVisible();

  // Each tool's panel opens under the tool picker.
  await page.getByRole('button', { name: 'Watermark', pressed: false }).click();
  await expect(page.getByRole('heading', { name: 'Watermark', level: 2 })).toBeVisible();
  await page.getByRole('button', { name: 'Apply' }).click();
  await expect(page.getByText('Changes (1)')).toBeVisible();

  await page.getByRole('button', { name: 'Numbers' }).click();
  await expect(page.getByRole('heading', { name: 'Page numbers', level: 2 })).toBeVisible();
  await page.getByRole('button', { name: 'Apply' }).click();
  await expect(page.getByText('Changes (2)')).toBeVisible();

  // Organize shows the page grid in place of the page view, and deletes a page.
  await page.getByRole('button', { name: 'Organize' }).click();
  await page.getByRole('button', { name: 'Delete page 3' }).click();
  await page.getByRole('button', { name: 'Apply' }).click();
  await expect(page.getByText('Changes (3)')).toBeVisible();
  await expect(page.getByText('2 pages ·')).toBeVisible();

  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(page.getByText('Changes (2)')).toBeVisible();
  await expect(page.getByText('3 pages ·')).toBeVisible();
  await page.getByRole('button', { name: 'Redo' }).click();
  await expect(page.getByText('2 pages ·')).toBeVisible();

  const [file] = await Promise.all([page.waitForEvent('download'), download.click()]);
  expect(file.suggestedFilename()).toBe('simple-edited.pdf');
  const bytes = await file.createReadStream().then(async (s) => {
    const chunks: Buffer[] = [];
    for await (const c of s) chunks.push(c as Buffer);
    return Buffer.concat(chunks);
  });
  expect(bytes.subarray(0, 5).toString()).toBe('%PDF-');
});

test('a tool not in the workspace yet opens the current version on its own page', async ({
  page,
}) => {
  await page.goto('/workspace');
  await page.getByLabel('Choose a PDF or drop it here').setInputFiles(fixture('simple.pdf'));
  await page.getByRole('button', { name: 'Watermark' }).click();
  await page.getByRole('button', { name: 'Apply' }).click();
  await expect(page.getByText('Changes (1)')).toBeVisible();
  await page.getByText('More tools').click();
  await page.getByRole('button', { name: 'Edit PDF' }).click();
  await expect(page).toHaveURL(/\/edit$/);
  await expect(page.getByText('simple.pdf', { exact: true })).toBeVisible();
});

test('reads scanned pages in place, and adds a password to the download only', async ({ page }) => {
  await page.goto('/workspace');
  await page.getByLabel('Choose a PDF or drop it here').setInputFiles(fixture('scanned.pdf'));
  await page.getByRole('button', { name: 'OCR' }).click();
  await page.getByRole('button', { name: 'Apply' }).click();
  await expect(page.getByText('Changes (1)')).toBeVisible({ timeout: 45_000 });

  await page.getByRole('button', { name: 'Protect' }).click();
  await page.getByLabel('Password', { exact: true }).fill('correct horse');
  // Half a password never downloads an unprotected file by mistake.
  await expect(page.getByRole('button', { name: 'Download PDF' })).toBeDisabled();
  await page.getByLabel('Type it again').fill('correct horse');
  const [file] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: 'Download with password' }).click(),
  ]);
  const chunks: Buffer[] = [];
  for await (const c of await file.createReadStream()) chunks.push(c as Buffer);
  expect(Buffer.concat(chunks).toString('latin1')).toContain('/Encrypt');
  // The open document is unchanged: no new version, and tools still work on it.
  await expect(page.getByText('Changes (1)')).toBeVisible();
});

test('the pages stay on screen while a change is drawn', async ({ page }) => {
  await page.goto('/workspace');
  await page.getByLabel('Choose a PDF or drop it here').setInputFiles(fixture('simple.pdf'));
  const first = page.getByRole('list', { name: 'Pages' }).getByRole('img', { name: 'Page 1' });
  await expect(first).toBeVisible();
  const before = await first.getAttribute('src');
  await page.evaluate(() => {
    const seen = { blank: false };
    (window as unknown as { seen: typeof seen }).seen = seen;
    const list = document.querySelector('.ws-pages')!;
    new MutationObserver(() => {
      if (!list.querySelector('img[src]')) seen.blank = true;
    }).observe(list, { childList: true, subtree: true, attributes: true });
  });
  await page.getByRole('button', { name: 'Watermark' }).click();
  await page.getByRole('button', { name: 'Apply' }).click();
  await expect.poll(() => first.getAttribute('src')).not.toBe(before);
  expect(
    await page.evaluate(() => (window as unknown as { seen: { blank: boolean } }).seen.blank),
  ).toBe(false);
});

async function downloaded(page: Page): Promise<PDFDocument> {
  const pending = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download PDF' }).click();
  return PDFDocument.load(readFileSync(await (await pending).path()));
}

/** Which pages have a picture on them (simple.pdf has none of its own). */
const picturesOn = (doc: PDFDocument) =>
  doc
    .getPages()
    .map(
      (p) => (p.node.Resources()?.lookupMaybe(PDFName.of('XObject'), PDFDict)?.keys() ?? []).length,
    )
    .map((n) => n > 0);

const toolButton = (page: Page, name: string) =>
  page
    .getByRole('navigation', { name: 'Choose a tool' })
    .getByRole('button', { name, exact: true });

test('sign: drag the signature to another page, apply, and later changes are locked', async ({
  page,
}) => {
  await page.goto('/workspace');
  await page.getByLabel('Choose a PDF or drop it here').setInputFiles(fixture('simple.pdf'));
  await expect(page.getByRole('img', { name: 'Page 2' })).toBeVisible();
  await toolButton(page, 'Sign').click();
  await expect(page.getByRole('note')).toContainText(
    'not a certified or cryptographic e-signature',
  );
  await page.getByRole('radio', { name: 'Type' }).check();
  await page.getByLabel('Your name').fill('Ada Lovelace');
  const sig = page.getByRole('slider', { name: /Signature position/ });
  await expect(sig).toHaveAttribute('aria-valuetext', /^Page 1,/);
  await expect(page.getByText('Not in the download yet: the signature.')).toBeVisible();

  // Bring the gap between pages 1 and 2 into view, then drag across it.
  await page.getByRole('img', { name: 'Page 2' }).evaluate((el) => {
    el.scrollIntoView({ block: 'center' });
  });
  await sig.evaluate((el) => el.scrollIntoView({ block: 'nearest' }));
  const from = (await sig.boundingBox())!;
  const pageTwo = (await page.getByRole('img', { name: 'Page 2' }).boundingBox())!;
  await page.mouse.move(from.x + 10, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(pageTwo.x + 60, pageTwo.y + 40, { steps: 12 });
  await page.mouse.up();
  await expect(sig).toHaveAttribute('aria-valuetext', /^Page 2,/);
  // Let go means let go: moving on doesn't carry it along.
  const rested = await sig.getAttribute('aria-valuetext');
  await page.mouse.move(pageTwo.x + 200, pageTwo.y + 90);
  await expect(sig).toHaveAttribute('aria-valuetext', rested!);

  // Keys and the size slider keep it whole on the page.
  await sig.focus();
  for (let i = 0; i < 30; i++) await page.keyboard.press('Shift+ArrowRight');
  await page.getByLabel(/^Size:/).fill('60');
  const shown = (await sig.boundingBox())!;
  const on = (await page.getByRole('img', { name: 'Page 2' }).boundingBox())!;
  expect(shown.x + shown.width).toBeLessThanOrEqual(on.x + on.width + 1);
  expect(shown.y + shown.height).toBeLessThanOrEqual(on.y + on.height + 1);

  await page.getByRole('button', { name: 'Apply' }).click();
  await expect(page.getByText('Changes (1)')).toBeVisible();
  await expect(sig).toHaveCount(0);
  expect(picturesOn(await downloaded(page))).toEqual([false, true, false]);

  // Signing is the last change: other tools are closed until it is undone.
  await toolButton(page, 'Numbers').click();
  await expect(page.getByText('Signing is the last change.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Apply' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(page.getByRole('button', { name: 'Apply' })).toBeVisible();

  // The signature is still there to use, now on every page, and more than once.
  await toolButton(page, 'Sign').click();
  await expect(sig).toBeVisible();
  await page.getByLabel('Same place on every page').check();
  await page.getByRole('button', { name: 'Apply' }).click();
  await expect(page.getByText('Changes (1)')).toBeVisible();
  expect(picturesOn(await downloaded(page))).toEqual([true, true, true]);
  await page.getByRole('button', { name: 'Add another signature' }).click();
  await expect(sig).toBeVisible();
});

test('fill form: on the page and in the list, kept until applied', async ({ page }) => {
  await page.goto('/workspace');
  await page.getByLabel('Choose a PDF or drop it here').setInputFiles(fixture('acroform.pdf'));
  await toolButton(page, 'Fill form').click();

  // The page and the list are the same fields.
  const onPage = page.getByLabel('full_name, on page 1');
  const inList = page.getByLabel('full_name', { exact: true });
  await onPage.fill('Ada Lovelace');
  await expect(inList).toHaveValue('Ada Lovelace');
  await inList.fill('Ada King');
  await expect(onPage).toHaveValue('Ada King');
  await page.getByLabel('agree, on page 1').check();
  await page.getByLabel('color, on page 1').selectOption('Blue');
  await page.getByLabel('M: size, on page 1').check();
  await expect(page.getByRole('radio', { name: 'M', exact: true })).toBeChecked();
  await page.getByLabel('notes', { exact: true }).fill('First line\nSecond line');

  // Each box on the page lies over the field's own box (72, 600, 300 x 24 on a 612 x 792 page).
  const sheet = (await page.getByRole('img', { name: 'Page 1' }).boundingBox())!;
  const field = (await onPage.boundingBox())!;
  expect((field.x - sheet.x) / sheet.width).toBeCloseTo(72 / 612, 1);
  expect((field.y - sheet.y) / sheet.height).toBeCloseTo((792 - 624) / 792, 1);

  // Another tool's change keeps the answers, and the download says they aren't in it.
  const missing = page.getByText('Not in the download yet: form answers.');
  await expect(missing).toBeVisible();
  await toolButton(page, 'Numbers').click();
  await page.getByRole('button', { name: 'Apply' }).click();
  await expect(page.getByText('Changes (1)')).toBeVisible();
  await expect(missing).toBeVisible();
  await toolButton(page, 'Fill form').click();
  await expect(onPage).toHaveValue('Ada King');

  await page.getByRole('button', { name: 'Apply' }).click();
  await expect(page.getByText('Changes (2)')).toBeVisible();
  await expect(missing).toHaveCount(0);
  await expect(onPage).toHaveValue('Ada King');
  const form = (await downloaded(page)).getForm();
  expect(form.getTextField('full_name').getText()).toBe('Ada King');
  expect(form.getCheckBox('agree').isChecked()).toBe(true);
  expect(form.getDropdown('color').getSelected()).toEqual(['Blue']);
  expect(form.getRadioGroup('size').getSelected()).toBe('M');
  expect(form.getTextField('notes').getText()).toBe('First line\nSecond line');

  // Undo brings back the empty form; Redo the answers.
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(onPage).toHaveValue('');
  await page.getByRole('button', { name: 'Redo' }).click();
  await expect(onPage).toHaveValue('Ada King');

  await page.getByLabel(/^Flatten/).check();
  await page.getByRole('button', { name: 'Apply' }).click();
  await expect(page.getByText('This PDF has no form fields to fill in.')).toBeVisible();
  expect((await downloaded(page)).getForm().getFields()).toHaveLength(0);
});

/** Click a button that downloads a file, and read what it saved. */
async function fileFrom(page: Page, button: string) {
  const pending = page.waitForEvent('download');
  await page.getByRole('button', { name: button }).click();
  const file = await pending;
  return { name: file.suggestedFilename(), bytes: new Uint8Array(readFileSync(await file.path())) };
}

test('split: makes files from the current version, even when signed, and changes nothing', async ({
  page,
}) => {
  await page.goto('/workspace');
  await page.getByLabel('Choose a PDF or drop it here').setInputFiles(fixture('simple.pdf'));
  await toolButton(page, 'Split').click();
  const go = page.getByRole('button', { name: 'Split and download' });
  await expect(go).toBeDisabled();
  await page.getByRole('textbox', { name: 'Pages' }).fill('7');
  await go.click();
  await expect(page.getByRole('alert')).toContainText('goes past the last page');

  // Before any change it keeps the file's own name.
  await page.getByRole('textbox', { name: 'Pages' }).fill('3, 1');
  const one = await fileFrom(page, 'Split and download');
  expect(one.name).toBe('simple-pages-3,1.pdf');
  expect((await PDFDocument.load(one.bytes)).getPageCount()).toBe(2);
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(page.getByText(/^Downloaded simple-pages-3,1\.pdf \(/)).toBeVisible();
  await expect(page.getByText('Changes (0)')).toBeVisible();

  // Sign page 1, then split: signing doesn't close it, and the signature is in the first file.
  await toolButton(page, 'Sign').click();
  await page.getByRole('radio', { name: 'Type' }).check();
  await page.getByLabel('Your name').fill('Ada Lovelace');
  await page.getByRole('button', { name: 'Apply' }).click();
  await expect(page.getByText('Changes (1)')).toBeVisible();
  await toolButton(page, 'Split').click();
  await page.getByLabel('Split every N pages').check();
  await page.getByLabel('Pages per file').fill('1');
  const zip = await fileFrom(page, 'Split and download');
  expect(zip.name).toBe('simple-edited-split.zip');
  const parts = Object.values(unzipSync(zip.bytes));
  expect(parts).toHaveLength(3);
  const signed = [];
  for (const part of parts) signed.push(...picturesOn(await PDFDocument.load(part)));
  expect(signed).toEqual([true, false, false]);
  await expect(page.getByText('Changes (1)')).toBeVisible();
});

test('PDF to images: saves the current pages, and says what they leave out', async ({ page }) => {
  await page.goto('/workspace');
  await page.getByLabel('Choose a PDF or drop it here').setInputFiles(fixture('simple.pdf'));
  await toolButton(page, 'Organize').click();
  await page.getByRole('button', { name: 'Delete page 3' }).click();
  await toolButton(page, 'Images').click();
  // An arrangement that isn't applied isn't in the images, and nor is a password.
  await expect(page.getByText('These files won’t have the new page order')).toBeVisible();
  await toolButton(page, 'Organize').click();
  await page.getByRole('button', { name: 'Apply' }).click();
  await expect(page.getByText('Changes (1)')).toBeVisible();
  await toolButton(page, 'Protect').click();
  await page.getByLabel('Password', { exact: true }).fill('correct horse');
  await toolButton(page, 'Images').click();
  await expect(page.getByText('These files won’t have')).toHaveCount(0);
  await expect(page.getByText('The password from Protect isn’t added')).toBeVisible();

  await page.getByLabel('Resolution').selectOption('72');
  const zip = await fileFrom(page, 'Download images');
  expect(zip.name).toBe('simple-edited-images.zip');
  expect(Object.keys(unzipSync(zip.bytes))).toEqual([
    'simple-edited-page-1.png',
    'simple-edited-page-2.png',
  ]);

  await page.getByLabel('Format').selectOption('jpeg');
  await page.getByLabel('Only these pages (optional)').fill('2');
  const jpg = await fileFrom(page, 'Download images');
  expect(jpg.name).toBe('simple-edited-page-2.jpg');
  expect([...jpg.bytes.subarray(0, 2)]).toEqual([0xff, 0xd8]);
  await expect(page.getByText('Changes (1)')).toBeVisible();
});

test('asks before leaving with answers that were never applied', async ({ page }) => {
  await page.goto('/workspace');
  await page.getByLabel('Choose a PDF or drop it here').setInputFiles(fixture('acroform.pdf'));
  await toolButton(page, 'Fill form').click();
  await page.getByLabel('full_name, on page 1').fill('Ada');
  await page.getByText('More tools').click();
  const asked = page.waitForEvent('dialog');
  const click = page.getByRole('button', { name: 'Edit PDF' }).click();
  await (await asked).dismiss();
  await click;
  await expect(page).toHaveURL((url) => url.pathname === '/workspace');
  await expect(page.getByLabel('full_name, on page 1')).toHaveValue('Ada');
});

test('asks before leaving with changes', async ({ page }) => {
  await page.goto('/workspace');
  await page.getByLabel('Choose a PDF or drop it here').setInputFiles(fixture('simple.pdf'));
  await page.getByRole('button', { name: 'Numbers' }).click();
  await page.getByRole('button', { name: 'Apply' }).click();
  await expect(page.getByText('Changes (1)')).toBeVisible();
  page.once('dialog', (d) => void d.dismiss());
  await page.getByRole('link', { name: 'Edit', exact: true }).click();
  await expect(page).toHaveURL(/\/workspace$/);
  await expect(page.getByText('Changes (1)')).toBeVisible();
});

for (const width of [1280, 320]) {
  for (const tool of ['Watermark', 'Sign', 'Fill form', 'Split', 'Images']) {
    test(`no axe violations or sideways scroll with ${tool} open at ${width}px`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 800 });
      await page.goto('/workspace');
      await page.getByLabel('Choose a PDF or drop it here').setInputFiles(fixture('acroform.pdf'));
      await expect(page.getByRole('img', { name: 'Page 1' })).toBeVisible();
      await toolButton(page, tool).click();
      if (tool === 'Sign') {
        await page.getByRole('radio', { name: 'Type' }).check();
        await page.getByLabel('Your name').fill('Ada Lovelace');
        await expect(page.getByRole('slider', { name: /Signature position/ })).toBeVisible();
      }
      if (tool === 'Fill form')
        await page.getByLabel('full_name', { exact: true }).fill('Ada Lovelace');
      await page.evaluate(() =>
        Promise.all(document.getAnimations().map((a) => a.finished.catch(() => undefined))),
      );
      const results = await new AxeBuilder({ page })
        .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
        .options({ resultTypes: ['violations'] })
        .analyze();
      expect(results.violations).toEqual([]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        width,
      );
    });
  }
}
