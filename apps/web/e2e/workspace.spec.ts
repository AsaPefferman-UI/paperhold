// The workspace: one PDF stays open while several tools change it in place, with undo and one
// download at the end.
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import type { Page } from '@playwright/test';
import { PDFDict, PDFDocument, PDFName } from 'pdf-lib';
import { unzipSync } from 'fflate';
import { readFileSync } from 'node:fs';
import AxeBuilder from './axe.ts';
import { expect, fixture, fixtureBytes, test } from './fixtures.ts';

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

  await page.getByRole('button', { name: 'Page numbers' }).click();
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

test('reads scanned pages in place, and adds a password to the download only', async ({ page }) => {
  await page.goto('/workspace');
  await page.getByLabel('Choose a PDF or drop it here').setInputFiles(fixture('scanned.pdf'));
  await page.getByRole('button', { name: 'Make searchable' }).click();
  await page.getByRole('button', { name: 'Apply' }).click();
  await expect(page.getByText('Changes (1)')).toBeVisible({ timeout: 45_000 });

  await page.getByRole('button', { name: 'Add password' }).click();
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
  await toolButton(page, 'Page numbers').click();
  await expect(page.locator('.ws-panel').getByText('Signing is the last change.')).toBeVisible();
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
  await toolButton(page, 'Page numbers').click();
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
  await toolButton(page, 'Split into files').click();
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
  await expect(page.getByText(/^Changes/)).toHaveCount(0);

  // Sign page 1, then split: signing doesn't close it, and the signature is in the first file.
  await toolButton(page, 'Sign').click();
  await page.getByRole('radio', { name: 'Type' }).check();
  await page.getByLabel('Your name').fill('Ada Lovelace');
  await page.getByRole('button', { name: 'Apply' }).click();
  await expect(page.getByText('Changes (1)')).toBeVisible();
  await toolButton(page, 'Split into files').click();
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
  await toolButton(page, 'Save as images').click();
  // An arrangement that isn't applied isn't in the images, and nor is a password.
  await expect(page.getByText('These files won’t have the new page order')).toBeVisible();
  await toolButton(page, 'Organize').click();
  await page.getByRole('button', { name: 'Apply' }).click();
  await expect(page.getByText('Changes (1)')).toBeVisible();
  await toolButton(page, 'Add password').click();
  await page.getByLabel('Password', { exact: true }).fill('correct horse');
  await toolButton(page, 'Save as images').click();
  await expect(page.getByText('These files won’t have')).toHaveCount(0);
  await expect(page.getByText('The password you set isn’t added')).toBeVisible();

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

/** Click page `n` (from 1) at fractions of it, once it is scrolled into view. */
async function clickPage(page: Page, n: number, at: { x: number; y: number }) {
  const sheet = page.getByRole('img', { name: `Page ${n}`, exact: true });
  await sheet.evaluate((el, y) => {
    const r = el.getBoundingClientRect();
    document.querySelector('.ws-doc')!.scrollBy(0, r.top + r.height * y - innerHeight / 2);
  }, at.y);
  const b = (await sheet.boundingBox())!;
  await page.mouse.click(b.x + b.width * at.x, b.y + b.height * at.y);
}

/** Where pdf-lib's file has text on page `n`, as pdf.js reads it (fractions from the top left). */
async function textOn(doc: PDFDocument, n: number) {
  const task = getDocument({ data: await doc.save(), verbosity: 0 });
  const p = await (await task.promise).getPage(n);
  const { width, height } = p.getViewport({ scale: 1 });
  const found = (await p.getTextContent()).items.flatMap((it) =>
    'str' in it && it.str.trim()
      ? [{ text: it.str, x: it.transform[4] / width, y: 1 - it.transform[5] / height }]
      : [],
  );
  await task.destroy();
  return found;
}

test('edit: adds to any page in place, with one Undo for edits and applied changes', async ({
  page,
}) => {
  await page.goto('/workspace');
  await page.getByLabel('Choose a PDF or drop it here').setInputFiles(fixture('simple.pdf'));
  await expect(page.getByRole('img', { name: 'Page 2' })).toBeVisible();
  await toolButton(page, 'Edit').click();
  const tools = page.getByRole('group', { name: 'Add to this page' });
  const undo = page.getByRole('button', { name: 'Undo' });
  const items = page.locator('.edit-item');
  await expect(undo).toBeDisabled();

  // Text typed straight onto page 2, while page 1 was the one worked on.
  await tools.getByRole('button', { name: 'Text', exact: true }).click();
  await clickPage(page, 2, { x: 0.3, y: 0.4 });
  await page.keyboard.type('Second page');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('heading', { name: 'Items on page 2' })).toBeVisible();

  // An item on another page: one press picks it up and drags it.
  await tools.getByRole('button', { name: 'Rectangle' }).click();
  await clickPage(page, 1, { x: 0.5, y: 0.7 });
  await expect(page.getByRole('heading', { name: 'Items on page 1' })).toBeVisible();
  await expect(items).toHaveCount(2);
  const words = items.filter({ hasText: 'Second page' });
  await words.scrollIntoViewIfNeeded();
  const from = (await words.boundingBox())!;
  await page.mouse.move(from.x + 10, from.y + 8);
  await page.mouse.down();
  await page.mouse.move(from.x + 110, from.y + 58, { steps: 6 });
  await page.mouse.up();
  await expect(page.getByRole('heading', { name: 'Items on page 2' })).toBeVisible();
  const to = (await words.boundingBox())!;
  expect(to.x - from.x).toBeGreaterThan(80);

  // Undo takes back the last edit, not an applied change.
  await undo.click();
  await expect.poll(async () => Math.round((await words.boundingBox())!.x - from.x)).toBe(0);
  await page.getByRole('button', { name: 'Redo' }).click();
  await expect.poll(async () => Math.round((await words.boundingBox())!.x - to.x)).toBe(0);

  // Edits wait while files are made from the PDF, and are applied before the pages change.
  await expect(page.getByText('Not in the download yet: the new edits.')).toBeVisible();
  await toolButton(page, 'Split into files').click();
  await expect(page.getByText('These files won’t have the new edits')).toBeVisible();
  await toolButton(page, 'Organize').click();
  await expect(
    page.locator('.ws-panel').getByText('Apply your edits first.', { exact: false }),
  ).toBeVisible();
  await expect(undo).toBeDisabled();
  await page.getByRole('button', { name: 'Back to Edit' }).click();
  await expect(items).toHaveCount(2);
  const sheet = (await page.getByRole('img', { name: 'Page 2' }).boundingBox())!;
  const shown = (await words.boundingBox())!;
  await page.getByRole('button', { name: 'Apply' }).click();
  await expect(page.getByText('Changes (1)')).toBeVisible();
  await expect(items).toHaveCount(0);

  // The words are in the file, on that page, where they were put.
  const doc = await downloaded(page);
  expect((await textOn(doc, 1)).map((t) => t.text)).not.toContain('Second page');
  const placed = (await textOn(doc, 2)).find((t) => t.text === 'Second page')!;
  expect(placed.x).toBeCloseTo((shown.x - sheet.x) / sheet.width, 2);
  expect(Math.abs(placed.y - (shown.y - sheet.y) / sheet.height)).toBeLessThan(0.03);

  // Now Undo is about the applied change.
  await undo.click();
  await expect(page.getByText('Changes (0)')).toBeVisible();
  await page.getByRole('button', { name: 'Redo' }).click();
  await expect(page.getByText('Changes (1)')).toBeVisible();
});

test('edit: buttons add to the page in view, and other tools can apply waiting edits', async ({
  page,
}) => {
  await page.goto('/workspace');
  await page.getByLabel('Choose a PDF or drop it here').setInputFiles(fixture('simple.pdf'));
  await toolButton(page, 'Edit').click();
  // Edit's own page: until Edit has loaded, the workspace's pages stand in for it under the same
  // names, and one of those can be swapped out while it is being scrolled to.
  const pageThree = page.locator('.edit-stage').getByRole('img', { name: 'Page 3' });
  await pageThree.scrollIntoViewIfNeeded();
  await pageThree.evaluate((el) => {
    el.scrollIntoView({ block: 'center' });
  });
  await page.getByRole('button', { name: 'Today’s date' }).click();
  await expect(page.getByRole('heading', { name: 'Items on page 3' })).toBeVisible();
  // An empty text box can't be applied, from Edit or from another tool.
  await page.locator('#edit-text').fill('');
  await expect(page.getByRole('button', { name: 'Apply' })).toBeDisabled();
  await toolButton(page, 'Watermark').click();
  await expect(page.getByRole('button', { name: 'Apply edits' })).toBeDisabled();
  await page.getByRole('button', { name: 'Back to Edit' }).click();
  await page.locator('#edit-text').fill('Dated');
  await toolButton(page, 'Watermark').click();
  // Once applied, the edits never come back as waiting, not even for a frame while the new
  // pages are drawn (that once moved Download away mid-click).
  await page.evaluate(() => {
    const w = window as unknown as { stale: string[] };
    w.stale = [];
    let applied = false;
    // Each change is checked as it was made: React may put things back in the same task.
    const check = (records: MutationRecord[]) => {
      for (const r of records) {
        const text = [...r.addedNodes].map((n) => n.textContent ?? '').join(' ');
        if (/Changes \(1\)|^\(1\)$|^1$/.test(text)) applied = true;
        if (applied && /Apply your edits first|Not in the download yet/.test(text))
          w.stale.push(text.slice(0, 80));
      }
      if (document.querySelector('.ws-changes')) applied = true;
    };
    new MutationObserver(check).observe(document.body, {
      subtree: true,
      childList: true,
      characterData: true,
    });
  });
  await page.getByRole('button', { name: 'Apply edits' }).click();
  await expect(page.getByText('Changes (1)')).toBeVisible();
  await expect(page.getByText('Updating pages…')).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { stale: string[] }).stale)).toEqual([]);
  // The tool that was waiting opens.
  await expect(page.getByRole('button', { name: 'Apply', exact: true })).toBeEnabled();
  expect((await textOn(await downloaded(page), 3)).map((t) => t.text)).toContain('Dated');
});

test('edit: Undo right after Apply doesn’t bring the edits back as waiting', async ({ page }) => {
  await page.goto('/workspace');
  await page.getByLabel('Choose a PDF or drop it here').setInputFiles(fixture('simple.pdf'));
  await toolButton(page, 'Edit').click();
  await page.getByRole('button', { name: 'Today’s date' }).click();
  await expect(page.locator('.edit-item')).toBeVisible();
  // Undo in the very frame the change lands, before the new pages are drawn.
  await page.evaluate(async () => {
    const button = (name: string) =>
      [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === name)!;
    button('Apply').click();
    while (!document.querySelector('.ws-changes')) await new Promise(requestAnimationFrame);
    button('Undo').click();
  });
  await expect(page.getByText('Changes (0)')).toBeVisible();
  await expect(page.locator('.edit-item')).toHaveCount(0);
  await expect(page.getByText('Not in the download yet')).toHaveCount(0);
  await toolButton(page, 'Watermark').click();
  await expect(page.getByRole('button', { name: 'Apply', exact: true })).toBeVisible();
});

test('edit: a cover is never called a removal, and the download says so', async ({ page }) => {
  await page.goto('/workspace');
  await page.getByLabel('Choose a PDF or drop it here').setInputFiles(fixture('acroform.pdf'));
  await toolButton(page, 'Edit').click();
  await page
    .getByRole('group', { name: 'Add to this page' })
    .getByRole('button', { name: 'Cover' })
    .click();
  await clickPage(page, 1, { x: 0.3, y: 0.23 });
  await page.getByRole('button', { name: 'Apply' }).click();
  await expect(page.getByText('Changes (1)')).toBeVisible();
  await expect(
    page.getByText('2 form fields, comments or links overlap cover boxes.'),
  ).toBeVisible();
  const caveat = page.locator('.ws-download').getByText('A cover box only hides what is under it.');
  await expect(caveat).toBeVisible();
  await page.getByText('Changes (1)').click();
  await expect(
    page.getByRole('button', { name: 'Covered area, page 1 (covers, does not remove)' }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(caveat).toHaveCount(0);

  // Signing closes Edit, like the other tools that change the PDF.
  await toolButton(page, 'Sign').click();
  await page.getByRole('radio', { name: 'Type' }).check();
  await page.getByLabel('Your name').fill('Ada Lovelace');
  await page.getByRole('button', { name: 'Apply' }).click();
  await expect(page.getByText('Changes (1)')).toBeVisible();
  await toolButton(page, 'Edit').click();
  await expect(page.locator('.ws-panel').getByText('Signing is the last change.')).toBeVisible();
  await expect(page.getByRole('group', { name: 'Add to this page' })).toHaveCount(0);
});

/** The logo: with a file open, the header's only way out. */
const homeLink = (page: Page) => page.locator('header a.wordmark');

test('with a file open the header has no tools, and leaving asks first', async ({ page }) => {
  await page.goto('/workspace');
  const nav = page.getByRole('navigation', { name: 'Main' });
  await expect(nav).toBeVisible();
  await page.getByLabel('Choose a PDF or drop it here').setInputFiles(fixture('simple.pdf'));
  await expect(page.getByRole('heading', { name: 'Workspace: simple.pdf' })).toBeAttached();
  await expect(nav).toHaveCount(0);
  await expect(page.getByRole('banner').getByRole('link')).toHaveCount(1);
  await expect(page.getByRole('button', { name: /^Switch to/ })).toBeVisible();

  // Nothing changed yet, but the file would still close.
  let asked = '';
  page.once('dialog', (d) => {
    asked = d.message();
    void d.dismiss();
  });
  await homeLink(page).click();
  expect(asked).toContain('The open file will close');
  await expect(page).toHaveURL(/\/workspace$/);
  await expect(page.getByText('3 pages ·')).toBeVisible();

  // Closing the file brings the tabs back, and then nothing asks.
  await page.getByRole('button', { name: 'Close file' }).click();
  await expect(nav).toBeVisible();
  await homeLink(page).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(nav).toBeVisible();
});

test('leaving a PDF made from several files says it is the only copy', async ({ page }) => {
  await page.goto('/workspace');
  await page
    .getByLabel('Choose a PDF or drop it here')
    .setInputFiles([fixture('simple.pdf'), fixture('simple.pdf')]);
  await expect(page.getByText('6 pages ·')).toBeVisible();
  let asked = '';
  page.once('dialog', (d) => {
    asked = d.message();
    void d.accept();
  });
  await homeLink(page).click();
  await expect(page).toHaveURL(/\/$/);
  expect(asked).toContain('kept only on this page');
  await expect(page.getByRole('navigation', { name: 'Main' })).toBeVisible();
});

test('asks before leaving with answers that were never applied', async ({ page }) => {
  await page.goto('/workspace');
  await page.getByLabel('Choose a PDF or drop it here').setInputFiles(fixture('acroform.pdf'));
  await toolButton(page, 'Fill form').click();
  await page.getByLabel('full_name, on page 1').fill('Ada');
  const asked = page.waitForEvent('dialog');
  const click = homeLink(page).click();
  await (await asked).dismiss();
  await click;
  await expect(page).toHaveURL((url) => url.pathname === '/workspace');
  await expect(page.getByLabel('full_name, on page 1')).toHaveValue('Ada');
});

test('asks before leaving with changes', async ({ page }) => {
  await page.goto('/workspace');
  await page.getByLabel('Choose a PDF or drop it here').setInputFiles(fixture('simple.pdf'));
  await page.getByRole('button', { name: 'Page numbers' }).click();
  await page.getByRole('button', { name: 'Apply' }).click();
  await expect(page.getByText('Changes (1)')).toBeVisible();
  page.once('dialog', (d) => void d.dismiss());
  await homeLink(page).click();
  await expect(page).toHaveURL(/\/workspace$/);
  await expect(page.getByText('Changes (1)')).toBeVisible();
});

for (const width of [1280, 320]) {
  for (const tool of [
    'Watermark',
    'Sign',
    'Fill form',
    'Split into files',
    'Save as images',
    'Edit',
    'Add PDFs',
    'Add images',
  ]) {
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
      if (tool === 'Edit') {
        await page.getByRole('button', { name: 'Today’s date' }).click();
        await expect(page.locator('.edit-item')).toBeVisible();
      }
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

// The system's own font, and the widest common ones: Verdana is on Windows and macOS, DejaVu Sans
// (as wide) on Linux.
for (const font of ['the system font', 'Verdana, "DejaVu Sans"']) {
  test(`every header tab fits the screen, down to 320px, in ${font}`, async ({ page }) => {
    await page.goto('/workspace');
    if (font !== 'the system font') {
      await page.evaluate((f) => {
        document.documentElement.style.setProperty('--font-ui', f);
      }, font);
    }
    const tabs = page.getByRole('banner').locator('.tab-link');
    await expect(tabs).toHaveCount(3);
    for (const width of [
      320, 340, 352, 353, 360, 375, 390, 400, 401, 412, 430, 441, 480, 520, 545, 600, 641, 768, 800,
      808, 900,
    ]) {
      await page.setViewportSize({ width, height: 800 });
      const right = await tabs.last().evaluate((el) => el.getBoundingClientRect().right);
      expect(right, `at ${width}px`).toBeLessThanOrEqual(width);
      const toggle = (await page.getByRole('button', { name: /^Switch to/ }).boundingBox())!;
      expect(toggle.x + toggle.width, `theme button at ${width}px`).toBeLessThanOrEqual(width);
    }
  });
}

test('edit: pasting into a settings field stays in it', async ({ page }) => {
  await page.goto('/workspace');
  await page.getByLabel('Choose a PDF or drop it here').setInputFiles(fixture('simple.pdf'));
  await toolButton(page, 'Edit').click();
  await page.getByRole('button', { name: 'Today’s date' }).click();
  await expect(page.getByRole('heading', { name: 'Items on page 1' })).toBeVisible();
  await page.getByRole('img', { name: 'Page 3' }).evaluate((el) => {
    el.scrollIntoView({ block: 'center' });
  });
  await page.locator('#edit-text').focus();
  await page.keyboard.press('ControlOrMeta+V');
  await expect(page.getByRole('heading', { name: 'Items on page 1' })).toBeVisible();
  await expect(page.locator('#edit-text')).toBeFocused();
  // The cover caveat is always in the panel, not only while a cover is selected.
  await expect(page.getByText('A cover box only hides what is under it.')).toBeVisible();
});

test('a closed tool says why out loud, and Changes reads out what was undone', async ({ page }) => {
  await page.goto('/workspace');
  await page.getByLabel('Choose a PDF or drop it here').setInputFiles(fixture('simple.pdf'));
  await toolButton(page, 'Edit').click();
  await page.getByRole('button', { name: 'Today’s date' }).click();
  await toolButton(page, 'Watermark').click();
  await expect(page.getByRole('status').filter({ hasText: 'Apply your edits first' })).toHaveCount(
    1,
  );
  await page.getByRole('button', { name: 'Apply edits' }).click();
  await expect(page.getByText('Changes (1)')).toBeVisible();
  await page.getByRole('button', { name: 'Undo' }).click();
  await page.getByText('Changes (0)').click();
  await expect(page.getByRole('button', { name: /^Added Text .*\(undone\)$/ })).toBeVisible();
});

test('asks before leaving with a signature that was never applied', async ({ page }) => {
  await page.goto('/workspace');
  await page.getByLabel('Choose a PDF or drop it here').setInputFiles(fixture('simple.pdf'));
  await toolButton(page, 'Sign').click();
  await page.getByRole('radio', { name: 'Type' }).check();
  await page.getByLabel('Your name').fill('Ada Lovelace');
  page.once('dialog', (d) => void d.dismiss());
  await homeLink(page).click();
  await expect(page).toHaveURL(/\/workspace$/);
});

const changesInASecond = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<number>((resolve) => {
        let n = 0;
        const seen = new MutationObserver((records) => (n += records.length));
        seen.observe(document.body, { subtree: true, childList: true, attributes: true });
        setTimeout(() => {
          seen.disconnect();
          resolve(n);
        }, 1000);
      }),
  );

test('edit: the page is quiet while nothing happens', async ({ page }) => {
  await page.goto('/workspace');
  await page.getByLabel('Choose a PDF or drop it here').setInputFiles(fixture('simple.pdf'));
  await toolButton(page, 'Edit').click();
  await page.getByRole('button', { name: 'Today’s date' }).click();
  await expect(page.locator('.edit-item')).toBeVisible();
  // Also with the editor hidden behind a tool that works alongside waiting edits.
  for (const tool of ['Edit', 'Split into files']) {
    if (tool !== 'Edit') await toolButton(page, tool).click();
    // Drawing the panel once is about 27 changes, and on a slow machine that can come late. A page
    // that keeps drawing never has a quiet second.
    await expect
      .poll(() => changesInASecond(page), { message: `with ${tool} open`, timeout: 15_000 })
      .toBeLessThan(20);
  }
});

test('home: a file chosen in the drop target opens in the workspace', async ({ page }) => {
  await page.goto('/');
  const target = page.getByLabel('Choose a PDF or drop it here');
  const chooser = page.waitForEvent('filechooser');
  await page.locator('.hero .drop-label').click();
  await (await chooser).setFiles(fixture('simple.pdf'));
  await expect(page).toHaveURL(/\/workspace$/);
  await expect(page.getByRole('heading', { name: 'Workspace: simple.pdf' })).toBeVisible();
  await expect(page.getByRole('img', { name: 'Page 3' })).toBeVisible();
  // Not a PDF: the workspace says so instead of opening it.
  await page.goto('/');
  await target.setInputFiles({
    name: 'notes.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('hi'),
  });
  await expect(page).toHaveURL(/\/workspace$/);
  await expect(page.getByRole('alert')).toContainText('notes.txt');
  await expect(target).toBeVisible();
});

/** Drop files on the home page's target, as a drag from the desktop does. */
async function dropOnHome(page: Page, names: string[]) {
  const files = names.map((name) => ({ name, base64: fixtureBytes(name).toString('base64') }));
  const data = await page.evaluateHandle((list) => {
    const dt = new DataTransfer();
    for (const f of list) {
      const bytes = Uint8Array.from(atob(f.base64), (c) => c.charCodeAt(0));
      dt.items.add(new File([bytes], f.name, { type: 'application/pdf' }));
    }
    return dt;
  }, files);
  await page.locator('.hero .drop').dispatchEvent('drop', { dataTransfer: data });
}

test('home: several PDFs dropped open as one; a drop with no file does nothing', async ({
  page,
}) => {
  await page.goto('/');
  await dropOnHome(page, []);
  await expect(page).toHaveURL(/\/$/);
  await dropOnHome(page, ['simple.pdf', 'simple.pdf']);
  await expect(page).toHaveURL(/\/workspace$/);
  await expect(page.getByRole('heading', { name: 'Workspace: merged.pdf' })).toBeVisible();
  await expect(page.getByRole('img', { name: 'Page 6' })).toBeVisible();
});

test('home: an image chosen opens as a new PDF', async ({ page }) => {
  await page.goto('/');
  await page.getByLabel('Choose a PDF or drop it here').setInputFiles({
    name: 'dot.png',
    mimeType: 'image/png',
    buffer: Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      'base64',
    ),
  });
  await expect(page.getByRole('heading', { name: 'Workspace: images.pdf' })).toBeVisible();
});

// ---------- Removal in the workspace (docs/plans/single-page-workspace.md, 4.3) ----------

/** A PDF with one page per content stream given, in Helvetica as /F1. */
async function rawPdf(pages: string[]): Promise<Buffer> {
  const { StandardFonts } = await import('pdf-lib');
  const doc = await PDFDocument.create();
  const ctx = doc.context;
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const content of pages) {
    const p = doc.addPage([612, 792]);
    p.node.set(PDFName.of('Contents'), ctx.register(ctx.stream(new TextEncoder().encode(content))));
    p.node.set(PDFName.of('Resources'), ctx.obj({ Font: { F1: font.ref } }));
  }
  return Buffer.from(await doc.save());
}

/** A file whose page list names page 1 with the wrong generation: readers may disagree. */
async function wrongGeneration(): Promise<Buffer> {
  const { PDFArray, PDFRef } = await import('pdf-lib');
  const doc = await PDFDocument.load(await rawPdf([SECRET, 'BT /F1 14 Tf 72 500 Td (Two) Tj ET']));
  const first = doc.getPages()[0]!.ref;
  const pages = doc.context.lookup(doc.catalog.get(PDFName.of('Pages')), PDFDict);
  pages.lookup(PDFName.of('Kids'), PDFArray).set(0, PDFRef.of(first.objectNumber, 3));
  return Buffer.from(await doc.save({ useObjectStreams: true }));
}

const SECRET =
  'BT /F1 14 Tf 72 700 Td (SECRET 4711) Tj ET BT /F1 14 Tf 72 500 Td (Keep this) Tj ET';

async function textOf(bytes: Uint8Array, n: number): Promise<string> {
  const task = getDocument({ data: new Uint8Array(bytes), verbosity: 0 });
  const content = await (await (await task.promise).getPage(n)).getTextContent();
  await task.destroy();
  return content.items.map((it) => ('str' in it ? it.str : '')).join(' ');
}

const openBytes = async (page: Page, name: string, buffer: Buffer) => {
  await page.goto('/workspace');
  await page
    .getByLabel('Choose a PDF or drop it here')
    .setInputFiles({ name, mimeType: 'application/pdf', buffer });
  await expect(page.getByRole('img', { name: 'Page 1' })).toBeVisible();
};

const panel = (page: Page) => page.locator('.ws-panel');

async function removeExisting(page: Page, label: string) {
  await panel(page)
    .getByRole('group', { name: 'Hide or remove' })
    .getByRole('button', { name: 'Existing text', exact: true })
    .click();
  await panel(page)
    .getByRole('list', { name: 'Text on this page' })
    .getByRole('button', { name: label })
    .first()
    .click();
  await page.locator('#edit-properties').getByRole('button', { name: 'Remove' }).click();
}

const savedBytes = async (pending: Promise<import('@playwright/test').Download>) =>
  new Uint8Array(readFileSync(await (await pending).path()));

test('edit: removes text already on the page of a changed version, checked there', async ({
  page,
}) => {
  await page.goto('/workspace');
  await page.getByLabel('Choose a PDF or drop it here').setInputFiles(fixture('simple.pdf'));
  // A change first, so the removal is made on a version, not on the file as opened.
  await toolButton(page, 'Watermark').click();
  await page.getByRole('button', { name: 'Apply' }).click();
  await expect(page.getByText('Changes (1)')).toBeVisible();

  await toolButton(page, 'Edit').click();
  // The short line about what removal reaches is always there while Edit is open.
  await expect(panel(page).getByText('Neither is certified redaction.')).toBeVisible();
  await removeExisting(page, 'Hello from page 1');
  await page.getByRole('button', { name: 'Apply' }).click();
  await expect(page.getByText('Changes (2)')).toBeVisible({ timeout: 30_000 });
  await expect(
    panel(page).getByText('read back by Paperhold and by a second PDF reader'),
  ).toBeVisible();
  await page.getByText('Changes (2)').click();
  await expect(page.getByRole('button', { name: 'Removed text, page 1' })).toBeVisible();
  await expect(page.locator('.ws-download')).toContainText('Neither is certified redaction.');
  // With Changes open, Download stays on a short screen.
  const button = (await page.getByRole('button', { name: 'Download PDF' }).boundingBox())!;
  expect(button.y + button.height).toBeLessThanOrEqual(page.viewportSize()!.height);

  // "Hello" and "page" are on the other pages too, so the download waits for a second choice.
  await page.getByRole('button', { name: 'Download PDF' }).click();
  await expect(page.locator('.ws-download').getByRole('alert')).toContainText(
    'Words you removed can still be read in simple-edited.pdf: page 2; page 3.',
  );
  const bytes = await savedBytes(
    Promise.all([
      page.waitForEvent('download'),
      page.getByRole('button', { name: 'Download anyway' }).click(),
    ]).then(([d]) => d),
  );
  expect(await textOf(bytes, 1)).not.toContain('Hello from page 1');
  expect(await textOf(bytes, 2)).toContain('Hello from page 2');

  // Undoing past the removal says so, and the download is the version from before it.
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(
    page.getByRole('status').filter({ hasText: 'Undone: Removed text, page 1.' }),
  ).toHaveCount(1);
  await expect(page.locator('.ws-download')).not.toContainText('certified redaction');
});

test('edit: a redaction box takes out the text under it', async ({ page }) => {
  await openBytes(page, 'r.pdf', await rawPdf([SECRET]));
  await toolButton(page, 'Edit').click();
  await panel(page)
    .getByRole('group', { name: 'Add to this page' })
    .getByRole('button', { name: 'Redact area', exact: true })
    .click();
  const s = (await page.locator('.edit-stage').first().boundingBox())!;
  await page.mouse.move(s.x + s.width * 0.1, s.y + s.height * 0.085);
  await page.mouse.down();
  await page.mouse.move(s.x + s.width * 0.32, s.y + s.height * 0.13, { steps: 5 });
  await page.mouse.up();
  await expect(page.getByText('One piece of text is under the box.')).toBeVisible();
  await page.getByRole('button', { name: 'Apply' }).click();
  await expect(page.getByText('Changes (1)')).toBeVisible({ timeout: 30_000 });
  await page.getByText('Changes (1)').click();
  await expect(page.getByRole('button', { name: 'Redacted area, page 1' })).toBeVisible();
  const [d] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: 'Download PDF' }).click(),
  ]);
  const text = await textOf(await savedBytes(Promise.resolve(d)), 1);
  expect(text).not.toContain('SECRET');
  expect(text).toContain('Keep this');
});

test('download: removed words still readable elsewhere are said before anything is saved', async ({
  page,
}) => {
  // A visible line, a hidden (OCR-style) copy of it, and a copy on page 2.
  await openBytes(
    page,
    'ocr.pdf',
    await rawPdf([
      'BT /F1 18 Tf 72 700 Td (VISIBLESECRET) Tj ET\nBT 3 Tr /F1 18 Tf 72 690 Td (VISIBLESECRET) Tj ET',
      'BT /F1 12 Tf 72 300 Td (VISIBLESECRET) Tj ET',
    ]),
  );
  await toolButton(page, 'Edit').click();
  await removeExisting(page, 'VISIBLESECRET');
  await page.getByRole('button', { name: 'Apply' }).click();
  await expect(page.getByText('Changes (1)')).toBeVisible({ timeout: 30_000 });
  await expect(
    panel(page).getByText('The same words can still be read on pages 1, 2.'),
  ).toBeVisible();

  let saved = 0;
  page.on('download', () => saved++);
  await page.getByRole('button', { name: 'Download PDF' }).click();
  const warning = page.locator('.ws-download').getByRole('alert');
  await expect(warning).toContainText(
    'Words you removed can still be read in ocr-edited.pdf: page 1; page 2.',
  );
  expect(saved).toBe(0);
  const [d] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: 'Download anyway' }).click(),
  ]);
  expect(d.suggestedFilename()).toBe('ocr-edited.pdf');
  await expect(warning).toHaveCount(0);

  // Split checks each file it makes, and names it.
  await toolButton(page, 'Split into files').click();
  await page.getByLabel('Split every N pages').check();
  await page.getByRole('button', { name: 'Split and download' }).click();
  await expect(panel(page).getByRole('alert')).toContainText(
    'ocr-edited-pages-1.pdf, page 1; ocr-edited-pages-2.pdf, page 1.',
  );
  expect(saved).toBe(1);
  const [zip] = await Promise.all([
    page.waitForEvent('download'),
    panel(page).getByRole('button', { name: 'Download anyway' }).click(),
  ]);
  const files = unzipSync(await savedBytes(Promise.resolve(zip)));
  expect(Object.keys(files).sort()).toEqual(['ocr-edited-pages-1.pdf', 'ocr-edited-pages-2.pdf']);
});

test('edit: a file read in more than one way keeps its removal tools, saying why they are off', async ({
  page,
}) => {
  await openBytes(page, 'two.pdf', await wrongGeneration());
  await expect(panel(page).getByRole('note')).toContainText(
    'This file can be read in more than one way',
  );
  await toolButton(page, 'Edit').click();
  const group = panel(page).getByRole('group', { name: 'Hide or remove' });
  for (const name of ['Redact area', 'Existing text']) {
    const button = group.getByRole('button', { name, exact: true });
    await expect(button).toHaveAttribute('aria-disabled', 'true');
    await expect(button).toHaveAccessibleDescription(/can be read in more than one way/);
    // aria-disabled, so it stays in the tab order: activating it goes to the reason.
    await button.focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('#edit-removal-off')).toBeFocused();
  }
  await expect(page.locator('.edit-run')).toHaveCount(0);
  // Adding still works.
  await panel(page).getByRole('button', { name: 'Today’s date' }).click();
  await page.getByRole('button', { name: 'Apply' }).click();
  await expect(page.getByText('Changes (1)')).toBeVisible();
  // A version saved again by a change may read one way only, but the file was decided on as
  // opened (R2): otherwise any change would launder it.
  await expect(group.getByRole('button', { name: 'Existing text', exact: true })).toHaveAttribute(
    'aria-disabled',
    'true',
  );
});

// Review of the workspace removal, blocker 1: text typed later must not hide a copy left behind.
test('download: a later watermark with a removed word still leaves the copy found', async ({
  page,
}) => {
  await openBytes(
    page,
    'w.pdf',
    await rawPdf([
      'BT /F1 18 Tf 72 700 Td (SECRET 4711) Tj ET',
      'BT 3 Tr /F1 12 Tf 72 300 Td (SECRET) Tj ET BT 3 Tr /F1 12 Tf 150 300 Td (4711) Tj ET',
    ]),
  );
  await toolButton(page, 'Edit').click();
  await removeExisting(page, 'SECRET 4711');
  await page.getByRole('button', { name: 'Apply' }).click();
  await expect(page.getByText('Changes (1)')).toBeVisible({ timeout: 30_000 });
  await toolButton(page, 'Watermark').click();
  await panel(page).getByLabel('Text', { exact: true }).fill('SECRET');
  await page.getByRole('button', { name: 'Apply' }).click();
  await expect(page.getByText('Changes (2)')).toBeVisible();
  let saved = 0;
  page.on('download', () => saved++);
  await page.getByRole('button', { name: 'Download PDF' }).click();
  await expect(page.locator('.ws-download').getByRole('alert')).toContainText('page 2');
  expect(saved).toBe(0);
});

// Blocker 2: "Download anyway" saves the download as it is asked for now, password included.
test('download: a held file is made again when the password changes', async ({ page }) => {
  await openBytes(
    page,
    'p.pdf',
    await rawPdf([
      'BT /F1 18 Tf 72 700 Td (VISIBLESECRET) Tj ET',
      'BT /F1 12 Tf 72 300 Td (VISIBLESECRET) Tj ET',
    ]),
  );
  await toolButton(page, 'Edit').click();
  await removeExisting(page, 'VISIBLESECRET');
  await page.getByRole('button', { name: 'Apply' }).click();
  await expect(page.getByText('Changes (1)')).toBeVisible({ timeout: 30_000 });
  await page.getByRole('button', { name: 'Download PDF' }).click();
  const anyway = page.locator('.ws-download').getByRole('button', { name: 'Download anyway' });
  await expect(anyway).toBeVisible();

  await toolButton(page, 'Add password').click();
  await panel(page).getByLabel('Password', { exact: true }).fill('pw-one');
  // Half typed: the held file is not what would download, so it goes.
  await expect(anyway).toHaveCount(0);
  await panel(page).getByLabel('Type it again').fill('pw-one');
  await page.getByRole('button', { name: 'Download with password' }).click();
  const [d] = await Promise.all([page.waitForEvent('download'), anyway.click()]);
  const bytes = readFileSync(await d.path());
  expect(bytes.toString('latin1')).toContain('/Encrypt');
});

// ---------- Merge and Images to PDF in the workspace ----------

const pageCount = async (bytes: Uint8Array) => (await PDFDocument.load(bytes)).getPageCount();

test('merge: adds another PDF’s pages at the end, and Undo takes them out', async ({ page }) => {
  await page.goto('/workspace');
  await page.getByLabel('Choose a PDF or drop it here').setInputFiles(fixture('simple.pdf'));
  await expect(page.getByText('3 pages ·')).toBeVisible();
  await toolButton(page, 'Add PDFs').click();
  await panel(page)
    .getByLabel('Choose PDFs or drop them here')
    .setInputFiles(fixture('acroform.pdf'));
  await expect(page.getByText('Not in the download yet: the PDFs to add.')).toBeVisible();
  await page.getByRole('button', { name: 'Apply' }).click();
  await expect(page.getByText('Changes (1)')).toBeVisible();
  const after = await pageCount(new Uint8Array(readFileSync(fixture('acroform.pdf'))));
  await expect(page.getByText(`${3 + after} pages ·`)).toBeVisible();
  await page.getByText('Changes (1)').click();
  await expect(page.getByRole('button', { name: 'Added acroform.pdf, at the end' })).toBeVisible();
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(page.getByText('3 pages ·')).toBeVisible();
});

test('merge: a job stopped with Cancel shows no error when it fails later', async ({ page }) => {
  // Reading the added file waits until told to fail.
  await page.addInitScript(() => {
    const read = Blob.prototype.arrayBuffer;
    Blob.prototype.arrayBuffer = function (this: Blob) {
      if (!(this instanceof File) || this.name !== 'acroform.pdf') return read.call(this);
      return new Promise((_, reject) => {
        (window as unknown as { fail: () => void }).fail = () =>
          reject(new DOMException('The file could not be read.', 'NotReadableError'));
      });
    };
  });
  const fail = () => page.evaluate(() => (window as unknown as { fail: () => void }).fail());
  await page.goto('/workspace');
  await page.getByLabel('Choose a PDF or drop it here').setInputFiles(fixture('simple.pdf'));
  await expect(page.getByText('3 pages ·')).toBeVisible();
  await toolButton(page, 'Add PDFs').click();
  await panel(page)
    .getByLabel('Choose PDFs or drop them here')
    .setInputFiles(fixture('acroform.pdf'));
  const apply = page.getByRole('button', { name: 'Apply' });
  const cancel = page.getByRole('button', { name: 'Cancel' });
  await apply.click();
  await cancel.click();
  await fail();
  await expect(cancel).toHaveCount(0);
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(page.getByText('3 pages ·')).toBeVisible();

  // One that fails while it is waited for still says so.
  await apply.click();
  await expect(cancel).toBeVisible();
  await fail();
  await expect(page.getByRole('alert')).toContainText('Something went wrong');
});

test('add images: each picture becomes a page, before the first page', async ({ page }) => {
  await page.goto('/workspace');
  await page.getByLabel('Choose a PDF or drop it here').setInputFiles(fixture('simple.pdf'));
  await expect(page.getByText('3 pages ·')).toBeVisible();
  await toolButton(page, 'Add images').click();
  await expect(page.getByRole('heading', { name: 'Add images', level: 2 })).toBeVisible();
  await panel(page)
    .getByLabel('Choose images or drop them here')
    .setInputFiles([fixture('graphic.png'), fixture('photo.jpg')]);
  await panel(page).getByLabel('Before the first page').check();
  await page.getByRole('button', { name: 'Apply' }).click();
  await expect(page.getByText('5 pages ·')).toBeVisible();
  const doc = await downloaded(page);
  expect(doc.getPageCount()).toBe(5);
  expect(picturesOn(doc).slice(0, 3)).toEqual([true, true, false]);
});

test('open: several PDFs open as one, and images open as a new PDF', async ({ page }) => {
  await page.goto('/workspace');
  await page
    .getByLabel('Choose a PDF or drop it here')
    .setInputFiles([fixture('simple.pdf'), fixture('simple.pdf')]);
  await expect(page.getByRole('heading', { name: 'Workspace: merged.pdf' })).toBeAttached();
  await expect(page.getByText('6 pages ·')).toBeVisible();
  await page.getByRole('button', { name: 'Close file' }).click();
  await page
    .getByLabel('Choose a PDF or drop it here')
    .setInputFiles([fixture('graphic.png'), fixture('photo.jpg')]);
  await expect(page.getByRole('heading', { name: 'Workspace: images.pdf' })).toBeAttached();
  await expect(page.getByText('2 pages ·')).toBeVisible();
});

test('open: files left out of a mixed choice are named on the open document', async ({ page }) => {
  const text = { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('hi') };
  const choice = page.getByLabel('Choose a PDF or drop it here');
  const leftOut = page.getByRole('alert', { name: 'Files left out' });
  // From the home page, where one selection can hold anything.
  await page.goto('/');
  await choice.setInputFiles([
    { name: 'photo.jpg', mimeType: 'image/jpeg', buffer: fixtureBytes('photo.jpg') },
    { name: 'simple.pdf', mimeType: 'application/pdf', buffer: fixtureBytes('simple.pdf') },
    text,
  ]);
  await expect(page.getByRole('heading', { name: 'Workspace: simple.pdf' })).toBeAttached();
  await expect(page.getByText('3 pages ·')).toBeVisible();
  await expect(leftOut.getByRole('listitem')).toHaveText([
    /^photo\.jpg was left out: .* the Add images tool adds pictures to it\.$/,
    /^notes\.txt: /,
  ]);
  expect((await new AxeBuilder({ page }).include('.ws-left-out').analyze()).violations).toEqual([]);
  // On a phone it comes before the tools, not down by the pages.
  await page.setViewportSize({ width: 375, height: 812 });
  await expect(leftOut).toBeInViewport({ ratio: 1 });
  const box = await page.locator('.ws-left-out').boundingBox();
  const tools = await page.locator('.ws-tools').boundingBox();
  expect(box!.y + box!.height).toBeLessThanOrEqual(tools!.y);
  await page.getByRole('button', { name: 'Dismiss' }).click();
  await expect(leftOut).toHaveCount(0);
  await expect(panel(page)).toBeFocused();

  // Closing the file takes the message with it, and the next file starts without one.
  await page.getByRole('button', { name: 'Close file' }).click();
  await choice.setInputFiles([fixture('simple.pdf'), fixture('photo.jpg')]);
  await expect(leftOut).toContainText('photo.jpg');
  await page.getByRole('button', { name: 'Close file' }).click();
  await expect(choice).toBeAttached();
  await expect(page.getByText('photo.jpg')).toHaveCount(0);
  await choice.setInputFiles(fixture('simple.pdf'));
  await expect(page.getByText('3 pages ·')).toBeVisible();
  await expect(leftOut).toHaveCount(0);
});

test('open: many files left out never crowd out the document', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto('/workspace');
  const jpg = fixtureBytes('photo.jpg');
  await page.getByLabel('Choose a PDF or drop it here').setInputFiles([
    { name: 'simple.pdf', mimeType: 'application/pdf', buffer: fixtureBytes('simple.pdf') },
    ...Array.from({ length: 25 }, (_, i) => ({
      name: `photo-${i}.jpg`,
      mimeType: 'image/jpeg',
      buffer: jpg,
    })),
    ...Array.from({ length: 10 }, (_, i) => ({
      name: `notes-${i}.txt`,
      mimeType: 'text/plain',
      buffer: Buffer.from('hi'),
    })),
  ]);
  const lines = page.getByRole('alert', { name: 'Files left out' }).getByRole('listitem');
  await expect(lines).toHaveText([
    /^25 images were left out: /,
    /^notes-0\.txt: /,
    /^notes-1\.txt: /,
    '8 more files were left out.',
  ]);
  await expect(page.getByText('3 pages ·')).toBeVisible();
  expect((await page.locator('.ws-doc').boundingBox())!.height).toBeGreaterThan(300);
  await expect(page.getByRole('button', { name: 'Download PDF' })).toBeInViewport({ ratio: 1 });
});

test('open: files left out while another opens are all counted', async ({ page }) => {
  // The PDF opens only when told to, and one file says it is over the size limit.
  await page.addInitScript(() => {
    const size = Object.getOwnPropertyDescriptor(Blob.prototype, 'size')!;
    Object.defineProperty(Blob.prototype, 'size', {
      get(this: Blob) {
        if (this instanceof File && this.name === 'huge.pdf') return 5 * 1024 ** 3;
        return size.get!.call(this) as number;
      },
    });
    const read = Blob.prototype.arrayBuffer;
    Blob.prototype.arrayBuffer = async function (this: Blob) {
      if (this instanceof File && this.name === 'simple.pdf') {
        await new Promise<void>((go) => {
          (window as unknown as { letGo: () => void }).letGo = go;
        });
      }
      return read.call(this);
    };
  });
  const pdf = (name: string) => ({
    name,
    mimeType: 'application/pdf',
    buffer: fixtureBytes('simple.pdf'),
  });
  const many = (n: number, name: string, mimeType: string) =>
    Array.from({ length: n }, (_, i) => ({
      name: name.replaceAll('*', String(i)),
      mimeType,
      buffer: Buffer.from('hi'),
    }));
  await page.goto('/workspace');
  const choice = page.getByLabel('Choose a PDF or drop it here');
  await choice.setInputFiles([pdf('simple.pdf'), ...many(3, 'notes-*.txt', 'text/plain')]);
  await expect(page.getByText('Opening…')).toBeVisible();
  await choice.setInputFiles([pdf('huge.pdf'), ...many(12, 'photo-*.jpg', 'image/jpeg')]);
  await expect(page.locator('.refused li')).toHaveCount(5);
  await page.evaluate(() => (window as unknown as { letGo: () => void }).letGo());
  // 12 pictures and the PDF too large to open.
  await expect(
    page.getByRole('alert', { name: 'Files left out' }).getByRole('listitem').last(),
  ).toHaveText('13 more files were left out.');
});

test('open: long names of files left out leave a short window to the document', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 600 });
  await page.goto('/workspace');
  await page.getByLabel('Choose a PDF or drop it here').setInputFiles([
    { name: 'simple.pdf', mimeType: 'application/pdf', buffer: fixtureBytes('simple.pdf') },
    ...[1, 2, 3, 4].map((n) => ({
      name: `${'long name '.repeat(23)}${n}.txt`,
      mimeType: 'text/plain',
      buffer: Buffer.from('hi'),
    })),
  ]);
  const notice = page.getByRole('alert', { name: 'Files left out' });
  await expect(notice.getByRole('listitem').first()).toHaveText(/^long name .*….* 1\.txt: /);
  await expect(page.getByText('3 pages ·')).toBeVisible();
  // How often the lines wrap depends on the font, so also with a wide one.
  for (const font of ['', 'monospace']) {
    await page.locator('.workspace').evaluate((el, f) => {
      for (const li of el.querySelectorAll<HTMLElement>('.ws-left-out li')) li.style.fontFamily = f;
    }, font);
    const said = (await notice.boundingBox())!.height;
    const doc = (await page.locator('.ws-doc').boundingBox())!.height;
    expect(doc, font || 'the page’s own font').toBeGreaterThan(said);
  }
  await expect(page.getByRole('button', { name: 'Download PDF' })).toBeInViewport({ ratio: 1 });
});

test('open: a banner that appears above the workspace leaves Download in view', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto('/workspace');
  await page.getByLabel('Choose a PDF or drop it here').setInputFiles(fixture('simple.pdf'));
  await expect(page.getByText('3 pages ·')).toBeVisible();
  const download = page.getByRole('button', { name: 'Download PDF' });
  await expect(download).toBeInViewport({ ratio: 1 });
  const before = (await page.locator('.ws-doc').boundingBox())!;
  // Where the update banner goes, and as tall.
  await page.evaluate(() => {
    const banner = document.createElement('div');
    banner.id = 'banner';
    banner.style.height = '69px';
    document.getElementById('main')!.before(banner);
  });
  await expect
    .poll(async () => {
      const now = (await page.locator('.ws-doc').boundingBox())!;
      return [now.y - before.y, now.y + now.height - (before.y + before.height)];
    })
    .toEqual([69, 0]);
  await expect(download).toBeInViewport({ ratio: 1 });
  await page.evaluate(() => document.getElementById('banner')!.remove());
  await expect
    .poll(async () => (await page.locator('.ws-doc').boundingBox())!.height)
    .toBe(before.height);
});

test('open: a password form keeps what was said, and Choose another file clears it', async ({
  page,
}) => {
  await page.goto('/workspace');
  const choice = page.getByLabel('Choose a PDF or drop it here');
  await choice.setInputFiles([fixture('encrypted.pdf'), fixture('photo.jpg')]);
  await expect(page.getByRole('heading', { name: /has a password$/ })).toBeVisible();
  // Nothing to open in this choice: the first message stays beside the new one.
  await choice.setInputFiles({
    name: 'notes.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('hi'),
  });
  await expect(page.locator('.refused li')).toHaveText([
    /^photo\.jpg was left out/,
    /^notes\.txt: /,
  ]);
  await page.getByRole('button', { name: 'Choose another file' }).click();
  await expect(page.locator('.refused')).toHaveCount(0);
});

test('merge: an added PDF read in more than one way turns removal off for the session', async ({
  page,
}) => {
  await page.goto('/workspace');
  await page.getByLabel('Choose a PDF or drop it here').setInputFiles(fixture('simple.pdf'));
  await toolButton(page, 'Edit').click();
  const existing = panel(page)
    .getByRole('group', { name: 'Hide or remove' })
    .getByRole('button', { name: 'Existing text', exact: true });
  await expect(existing).not.toHaveAttribute('aria-disabled', 'true');
  await toolButton(page, 'Add PDFs').click();
  await panel(page)
    .getByLabel('Choose PDFs or drop them here')
    .setInputFiles({
      name: 'two.pdf',
      mimeType: 'application/pdf',
      buffer: await wrongGeneration(),
    });
  await page.getByRole('button', { name: 'Apply' }).click();
  await expect(page.getByText('Changes (1)')).toBeVisible();
  // Said at once, in the Merge panel too.
  await expect(panel(page).getByRole('note')).toContainText(
    'two.pdf can be read in more than one way',
  );
  await expect(page.getByRole('status').filter({ hasText: 'applied.' })).toContainText(
    'two.pdf can be read in more than one way',
  );
  // Undoing the merge doesn't bring removal back: the file was in the session (R2).
  await page.getByRole('button', { name: 'Undo' }).click();
  await toolButton(page, 'Edit').click();
  await expect(existing).toHaveAttribute('aria-disabled', 'true');
  await expect(page.locator('#edit-removal-off')).toContainText(
    'two.pdf can be read in more than one way',
  );
});

test('merge after a removal: the scope line says so, and added copies are found', async ({
  page,
}) => {
  await page.goto('/workspace');
  await page.getByLabel('Choose a PDF or drop it here').setInputFiles(fixture('simple.pdf'));
  await toolButton(page, 'Edit').click();
  await removeExisting(page, 'Hello from page 1');
  await page.getByRole('button', { name: 'Apply' }).click();
  await expect(page.getByText('Changes (1)')).toBeVisible({ timeout: 30_000 });
  await toolButton(page, 'Add PDFs').click();
  await panel(page)
    .getByLabel('Choose PDFs or drop them here')
    .setInputFiles(fixture('simple.pdf'));
  await page.getByRole('button', { name: 'Apply' }).click();
  await expect(page.getByText('Changes (2)')).toBeVisible();
  await expect(page.locator('.ws-download')).toContainText('(or pages added after it)');
  await page.getByRole('button', { name: 'Download PDF' }).click();
  await expect(page.locator('.ws-download').getByRole('alert')).toContainText('page 4');
});

// Review of Merge, blocker: a file that never joined (the merge failed) leaves removal on.
test('merge: a file that can’t be added leaves removal on, and isn’t called read two ways', async ({
  page,
}) => {
  await page.goto('/workspace');
  await page.getByLabel('Choose a PDF or drop it here').setInputFiles(fixture('simple.pdf'));
  await toolButton(page, 'Add PDFs').click();
  await panel(page)
    .getByLabel('Choose PDFs or drop them here')
    .setInputFiles({ name: 'junk.pdf', mimeType: 'application/pdf', buffer: Buffer.from('hello') });
  await page.getByRole('button', { name: 'Apply' }).click();
  await expect(panel(page).getByRole('alert')).toContainText('junk.pdf');
  await expect(page.getByText('more than one way')).toHaveCount(0);
  await toolButton(page, 'Edit').click();
  await expect(
    panel(page)
      .getByRole('group', { name: 'Hide or remove' })
      .getByRole('button', { name: 'Existing text', exact: true }),
  ).not.toHaveAttribute('aria-disabled', 'true');
});

// ---------- Unlock: the way in for a protected PDF ----------

/** simple.pdf with a password to open it, made by the Protect page. */
async function protectedPdf(page: Page): Promise<Buffer> {
  await page.goto('/protect');
  await page.getByLabel('Choose a PDF or drop it here').setInputFiles(fixture('simple.pdf'));
  await page.getByLabel('Password', { exact: true }).fill('correct horse battery');
  await page.getByLabel('Type it again').fill('correct horse battery');
  const pending = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Protect PDF' }).click();
  await page.getByRole('link', { name: /Download simple-protected\.pdf/ }).click();
  return readFileSync(await (await pending).path());
}

const openProtected = async (page: Page, locked: Buffer) => {
  await page.goto('/workspace');
  await page.getByLabel('Choose a PDF or drop it here').setInputFiles({
    name: 'simple-protected.pdf',
    mimeType: 'application/pdf',
    buffer: locked,
  });
};

test('unlock: a protected PDF asks for its password, and the unlocked copy is version 1', async ({
  page,
}) => {
  await openProtected(page, await protectedPdf(page));
  await expect(
    page.getByRole('heading', { name: 'simple-protected.pdf has a password' }),
  ).toBeVisible();
  const field = page.getByLabel('Password', { exact: true });
  await expect(field).toBeFocused();
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze();
  expect(results.violations).toEqual([]);

  await field.fill('wrong');
  await page.getByRole('button', { name: 'Open', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('password is not correct');
  await expect(field).toHaveAttribute('aria-invalid', 'true');
  await expect(field).toBeFocused();

  await field.fill('correct horse battery');
  await page.getByRole('button', { name: 'Open', exact: true }).click();
  await expect(page.getByText('3 pages ·')).toBeVisible();
  // Said before any change, and the download isn't named like the original.
  await expect(page.getByText('This copy has no password.')).toBeVisible();
  await expect(page.getByText('simple-protected-unlocked.pdf ·')).toBeVisible();
  // Unlock's output went through the readers' check (R2): removal is on.
  await toolButton(page, 'Edit').click();
  await expect(
    panel(page)
      .getByRole('group', { name: 'Hide or remove' })
      .getByRole('button', { name: 'Existing text', exact: true }),
  ).not.toHaveAttribute('aria-disabled', 'true');
  // The Changes list shows from the first change: the opened copy is its first entry.
  await toolButton(page, 'Watermark').click();
  await page.getByRole('button', { name: 'Apply' }).click();
  await page.getByText('Changes (1)').click();
  await expect(
    page.getByRole('button', { name: 'Opened simple-protected.pdf and removed its password' }),
  ).toBeVisible();
  const doc = await downloaded(page);
  expect(doc.getPageCount()).toBe(3);
  expect(doc.isEncrypted).toBe(false);
});

test('unlock: Choose another file goes back to the drop', async ({ page }) => {
  await openProtected(page, await protectedPdf(page));
  await page.getByRole('button', { name: 'Choose another file' }).click();
  await expect(page.getByRole('heading', { name: /has a password/ })).toHaveCount(0);
  await expect(page.locator('.workspace-empty .sheet :focus')).toHaveCount(1);
  await page.getByLabel('Choose a PDF or drop it here').setInputFiles(fixture('simple.pdf'));
  await expect(page.getByText('3 pages ·')).toBeVisible();
});

// ---------- Pre-merge review of #85 ----------

const openSimple = async (page: Page) => {
  await page.goto('/workspace');
  await page.getByLabel('Choose a PDF or drop it here').setInputFiles(fixture('simple.pdf'));
  await expect(page.getByRole('img', { name: 'Page 3' })).toBeVisible();
};

test('organize: a new page order waiting is never dropped by another tool', async ({ page }) => {
  await openSimple(page);
  // A change first, so Undo and the Changes list could move away from the version.
  await toolButton(page, 'Watermark').click();
  await page.getByRole('button', { name: 'Apply' }).click();
  await expect(page.getByText('Changes (1)')).toBeVisible();
  await expect(page.getByText('Updating pages…')).toHaveCount(0);
  await toolButton(page, 'Organize').click();
  await page.getByRole('button', { name: 'Delete page 2' }).press('Enter');
  const waiting = page.getByText('Not in the download yet: the new page order.');
  await expect(waiting).toBeVisible();
  await expect(page.getByRole('button', { name: 'Undo' })).toBeDisabled();
  await page.getByText('Changes (1)').click();
  await expect(page.getByRole('button', { name: 'Opened simple.pdf' })).toBeDisabled();

  // Every tool that would change the pages is closed, and says why.
  for (const name of [
    'Edit',
    'Add PDFs',
    'Add images',
    'Page numbers',
    'Watermark',
    'Make searchable',
    'Fill form',
    'Sign',
    'Compress',
  ]) {
    await toolButton(page, name).click();
    await expect(panel(page).getByText('Apply or reset the new page order first.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Apply', exact: true })).toHaveCount(0);
  }
  // The ones that don't stay open, with the order still waiting.
  await toolButton(page, 'Split into files').click();
  await expect(page.getByRole('button', { name: 'Split and download' })).toBeVisible();
  await expect(waiting).toBeVisible();

  await toolButton(page, 'Page numbers').click();
  await page.getByRole('button', { name: 'Apply page order' }).click();
  await expect(page.getByText('Changes (2)')).toBeVisible();
  await expect(waiting).toHaveCount(0);
  await page.getByRole('button', { name: 'Apply', exact: true }).click();
  await expect(page.getByText('Changes (3)')).toBeVisible();
  const pending = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download PDF' }).click();
  const bytes = await savedBytes(pending);
  expect(await pageCount(bytes)).toBe(2);
  expect(await textOf(bytes, 1)).toContain('page 1');
  expect(await textOf(bytes, 2)).toContain('page 3');
});

test('sign: a placed signature is still said to be missing from another tool', async ({ page }) => {
  await openSimple(page);
  await toolButton(page, 'Sign').click();
  await page.getByRole('radio', { name: 'Type' }).check();
  await page.getByLabel('Your name').fill('Ada Lovelace');
  const missing = page.getByText('Not in the download yet: the signature.');
  await expect(missing).toBeVisible();
  await toolButton(page, 'Add password').click();
  await expect(missing).toBeVisible();
  let asked = 0;
  page.once('dialog', (d) => {
    asked++;
    void d.dismiss();
  });
  await page.getByRole('button', { name: 'Close file' }).click();
  expect(asked).toBe(1);
  // Taking the signature back ends it.
  await toolButton(page, 'Sign').click();
  await page.getByLabel('Your name').fill('');
  await expect(missing).toHaveCount(0);
});

test('sign: nothing gets in between Apply and the signed version', async ({ page }) => {
  // The browser's storage is slow to remember the signature.
  await page.addInitScript(() => {
    const open = indexedDB.open.bind(indexedDB);
    let slow = false;
    (window as unknown as { slowStorage: () => void }).slowStorage = () => (slow = true);
    indexedDB.open = (...args: Parameters<typeof open>) => {
      const req = open(...args);
      if (!slow) return req;
      Object.defineProperty(req, 'onsuccess', {
        set: (f: (e: Event) => void) =>
          req.addEventListener('success', (e) => setTimeout(() => f.call(req, e), 1500)),
      });
      return req;
    };
  });
  await openBytes(page, 'secret.pdf', await rawPdf([SECRET]));
  await toolButton(page, 'Edit').click();
  await removeExisting(page, 'SECRET 4711');
  await page.getByRole('button', { name: 'Apply' }).click();
  await expect(page.getByText('Changes (1)')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText('Updating pages…')).toHaveCount(0);
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(page.getByText('Updating pages…')).toHaveCount(0);
  await toolButton(page, 'Sign').click();
  await page.getByRole('radio', { name: 'Type' }).check();
  await page.getByLabel('Your name').fill('Ada Lovelace');
  await page.getByLabel(/^Remember this signature/).check();
  await expect(page.getByRole('button', { name: 'Apply' })).toBeEnabled();
  await page.evaluate(async () => {
    (window as unknown as { slowStorage: () => void }).slowStorage();
    const button = (name: string) =>
      [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === name)!;
    button('Apply').click();
    await new Promise((r) => setTimeout(r, 50));
    button('Redo').click();
  });
  await page.waitForTimeout(2500);
  // The signature is on the file that still has the text, and nothing says otherwise.
  await expect(page.getByText('Changes (1)')).toBeVisible();
  await page.getByText('Changes (1)').click();
  await expect(page.getByRole('button', { name: 'Signature, page 1' })).toBeVisible();
  await expect(page.getByRole('button', { name: /^Removed text/ })).toHaveCount(0);
});

test('split and images: a held file goes when the settings it was made with change', async ({
  page,
}) => {
  const line = 'BT /F1 18 Tf 72 700 Td (VISIBLESECRET) Tj ET';
  await openBytes(page, 'h.pdf', await rawPdf([line, line, line]));
  await toolButton(page, 'Edit').click();
  await removeExisting(page, 'VISIBLESECRET');
  await page.getByRole('button', { name: 'Apply' }).click();
  await expect(page.getByText('Changes (1)')).toBeVisible({ timeout: 30_000 });
  const anyway = panel(page).getByRole('button', { name: 'Download anyway' });

  await toolButton(page, 'Split into files').click();
  await panel(page).getByLabel('Pages', { exact: true }).fill('2');
  await page.getByRole('button', { name: 'Split and download' }).click();
  await expect(anyway).toBeVisible();
  await panel(page).getByLabel('Pages', { exact: true }).fill('2-3');
  await expect(anyway).toHaveCount(0);
  await page.getByRole('button', { name: 'Split and download' }).click();
  const [d] = await Promise.all([page.waitForEvent('download'), anyway.click()]);
  expect(await pageCount(await savedBytes(Promise.resolve(d)))).toBe(2);

  await toolButton(page, 'Save as images').click();
  await page.getByRole('button', { name: 'Download images' }).click();
  await expect(anyway).toBeVisible();
  await panel(page).getByLabel('Format').selectOption('jpeg');
  await expect(anyway).toHaveCount(0);
});

test('closing the file, or leaving, lets go of every page picture', async ({ page }) => {
  await page.addInitScript(() => {
    const live = new Set<string>();
    (window as unknown as { live: Set<string> }).live = live;
    const make = URL.createObjectURL.bind(URL);
    const revoke = URL.revokeObjectURL.bind(URL);
    URL.createObjectURL = (o: Blob) => {
      const url = make(o);
      live.add(url);
      return url;
    };
    URL.revokeObjectURL = (url) => {
      live.delete(url);
      revoke(url);
    };
  });
  const live = () => page.evaluate(() => (window as unknown as { live: Set<string> }).live.size);
  await openSimple(page);
  await toolButton(page, 'Watermark').click();
  await page.getByRole('button', { name: 'Apply' }).click();
  await expect(page.getByText('Changes (1)')).toBeVisible();
  await expect(page.getByText('Updating pages…')).toHaveCount(0);
  // The three pages shown; the version before let go of its own.
  await expect.poll(live).toBe(3);
  page.on('dialog', (d) => void d.accept());
  await page.getByRole('button', { name: 'Close file' }).click();
  await expect(page.getByLabel('Choose a PDF or drop it here')).toBeVisible();
  await expect.poll(live).toBe(0);

  await page.getByLabel('Choose a PDF or drop it here').setInputFiles(fixture('simple.pdf'));
  await expect(page.getByRole('img', { name: 'Page 3' })).toBeVisible();
  await expect.poll(live).toBe(3);
  await homeLink(page).click();
  await expect(page).toHaveURL(/\/$/);
  await expect.poll(live).toBe(0);
});

test('download: a short removed name is searched for as a whole', async ({ page }) => {
  await openBytes(
    page,
    'names.pdf',
    await rawPdf([
      'BT /F1 18 Tf 72 700 Td (Ann Lee) Tj ET',
      'BT /F1 12 Tf 72 300 Td (Lee and Ann) Tj ET',
      'BT /F1 12 Tf 72 300 Td (Signed by Ann) Tj ET BT /F1 12 Tf 160 300 Td (Lee) Tj ET',
    ]),
  );
  await toolButton(page, 'Edit').click();
  await removeExisting(page, 'Ann Lee');
  await page.getByRole('button', { name: 'Apply' }).click();
  await expect(page.getByText('Changes (1)')).toBeVisible({ timeout: 30_000 });
  await page.getByRole('button', { name: 'Download PDF' }).click();
  await expect(page.locator('.ws-download').getByRole('alert')).toContainText(
    'names-edited.pdf: page 3.',
  );
});

// The open PDF keeps its form when pages are added, moved or turned.
test('fill form: fields and answers survive a merge and a turn, and go with their page', async ({
  page,
}) => {
  await page.goto('/workspace');
  await page.getByLabel('Choose a PDF or drop it here').setInputFiles(fixture('acroform.pdf'));
  await toolButton(page, 'Fill form').click();
  await page.getByLabel('full_name, on page 1').fill('Ada Lovelace');
  await toolButton(page, 'Add PDFs').click();
  await expect(panel(page).getByText('The open PDF keeps its form fields')).toBeVisible();
  await panel(page)
    .getByLabel('Choose PDFs or drop them here')
    .setInputFiles(fixture('simple.pdf'));
  await panel(page).getByLabel('Before the first page').check();
  await page.getByRole('button', { name: 'Apply' }).click();
  await expect(page.getByText('Changes (1)')).toBeVisible();
  await toolButton(page, 'Organize').click();
  await page.getByRole('button', { name: 'Rotate all right' }).click();
  await page.getByRole('button', { name: 'Apply' }).click();
  await expect(page.getByText('Changes (2)')).toBeVisible();

  // The answer typed before both is still there, on the page's new place, and goes in.
  await toolButton(page, 'Fill form').click();
  await expect(page.getByLabel('full_name, on page 4')).toHaveValue('Ada Lovelace');
  await page.getByRole('button', { name: 'Apply' }).click();
  await expect(page.getByText('Changes (3)')).toBeVisible();
  const doc = await downloaded(page);
  expect(doc.getPageCount()).toBe(4);
  expect(doc.getForm().getTextField('full_name').getText()).toBe('Ada Lovelace');

  // Taking the page out takes its fields: an answer not applied yet is said to be missing.
  await page.getByLabel('full_name, on page 4').fill('Ada King');
  await toolButton(page, 'Organize').click();
  await page.getByRole('button', { name: 'Delete page 4' }).click();
  await page.getByRole('button', { name: 'Apply' }).click();
  await expect(page.getByText('Changes (4)')).toBeVisible();
  await toolButton(page, 'Fill form').click();
  await expect(panel(page).getByText('The answers you typed have no field to go in')).toBeVisible();
  const missing = page.getByText('Not in the download yet: form answers whose fields are gone.');
  await expect(missing).toBeVisible();
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(page.getByLabel('full_name, on page 4')).toHaveValue('Ada King');
  await page.getByRole('button', { name: 'Redo' }).click();
  await page.getByRole('button', { name: 'Forget the answers' }).click();
  await expect(missing).toHaveCount(0);
  expect((await downloaded(page)).getForm().getFields()).toHaveLength(0);
});

// ---------- The list of tools ----------

test('tools: grouped by what they are for, and a closed one says why', async ({ page }) => {
  await openSimple(page);
  const nav = page.getByRole('navigation', { name: 'Choose a tool' });
  const groups = {
    'Edit and sign': ['Edit', 'Fill form', 'Page numbers', 'Watermark', 'Make searchable', 'Sign'],
    Pages: ['Organize', 'Add PDFs', 'Add images'],
    Export: ['Compress', 'Add password', 'Split into files', 'Save as images'],
  };
  for (const [title, tools] of Object.entries(groups)) {
    await expect(nav.getByRole('heading', { name: title, exact: true })).toBeVisible();
    await expect(
      nav.getByRole('list', { name: title, exact: true }).getByRole('button'),
    ).toHaveText(tools);
  }
  // There is room for all of them, and choosing one leaves them where they are.
  await toolButton(page, 'Edit').click();
  await expect(nav.getByRole('button', { name: 'Change tool' })).toBeHidden();
  await expect(toolButton(page, 'Watermark')).toHaveAccessibleDescription('');

  await page.getByRole('button', { name: 'Today’s date' }).click();
  await expect(toolButton(page, 'Watermark')).toHaveAccessibleDescription(
    /^Apply your edits first\./,
  );
  await expect(toolButton(page, 'Edit')).toHaveAccessibleDescription('');
  await expect(toolButton(page, 'Split into files')).toHaveAccessibleDescription('');
  const axe = await new AxeBuilder({ page }).include('.ws-tools').analyze();
  expect(axe.violations).toEqual([]);
});

test('tools: on a phone the list closes once a tool is open', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await openSimple(page);
  const change = page.getByRole('button', { name: 'Change tool' });
  await expect(change).toHaveCount(0);
  await toolButton(page, 'Watermark').click();
  await expect(toolButton(page, 'Edit')).toBeHidden();
  await expect(panel(page)).toBeFocused();
  await expect(page.getByRole('heading', { name: 'Watermark', level: 2 })).toBeInViewport();

  await change.click();
  await expect(change).toHaveAttribute('aria-expanded', 'true');
  // The open tool chosen again stays open.
  await toolButton(page, 'Watermark').click();
  await expect(change).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByRole('heading', { name: 'Watermark', level: 2 })).toBeVisible();

  await change.click();
  await toolButton(page, 'Save as images').click();
  await expect(toolButton(page, 'Edit')).toBeHidden();
  await expect(page.getByRole('heading', { name: 'Save as images', level: 2 })).toBeInViewport();
});

for (const hasTouch of [false, true]) {
  test.describe(hasTouch ? 'with touch' : 'with a mouse', () => {
    test.use({ hasTouch });
    test('tools: Download stays on a short screen, with the list open or closed', async ({
      page,
    }) => {
      // About a tablet held sideways.
      await page.setViewportSize({ width: 1024, height: 672 });
      await openSimple(page);
      await toolButton(page, 'Edit').click();
      await page.getByRole('button', { name: 'Today’s date' }).click();
      await expect(page.getByText('Not in the download yet: the new edits.')).toBeVisible();
      const foot = async (selector: string) => {
        const box = (await page.locator(selector).boundingBox())!;
        return box.y + box.height;
      };
      const change = page.getByRole('button', { name: 'Change tool' });
      // The second is a large phone held sideways, shorter than the desk gets.
      for (const [width, height] of [
        [1024, 672],
        [932, 430],
        // No list to close here, but a bit less room than it wants.
        [1024, 712],
      ] as const) {
        await page.setViewportSize({ width, height });
        const at = `at ${width}x${height}`;
        for (const list of ['closed', 'open']) {
          await expect
            .poll(async () => (await foot('.ws-download')) - (await foot('.workspace')), {
              message: `${at}, list ${list}`,
            })
            .toBeLessThanOrEqual(1);
          if (height > 704) {
            await expect(change).toBeHidden();
            expect(await foot('.ws-download'), at).toBeLessThanOrEqual(height);
            break;
          }
          await change.click();
        }
      }
      // From the open list, another tool closes it again.
      await page.setViewportSize({ width: 1024, height: 672 });
      if ((await change.getAttribute('aria-expanded')) === 'false') await change.click();
      await toolButton(page, 'Split into files').click();
      await expect(toolButton(page, 'Edit')).toBeHidden();
      await expect(panel(page)).toBeFocused();
      expect(await foot('.ws-download')).toBeLessThanOrEqual(672);
    });
  });
}

test('tools: opening Changes leaves the tool list whole and the settings most of the room', async ({
  page,
}) => {
  await openSimple(page);
  const height = async (selector: string) => (await page.locator(selector).boundingBox())!.height;
  const list = await height('.ws-tools');
  for (const [i, tool] of ['Page numbers', 'Compress', 'Watermark'].entries()) {
    await toolButton(page, tool).click();
    await page.getByRole('button', { name: 'Apply', exact: true }).click();
    await expect(page.getByText(`Changes (${i + 1})`)).toBeVisible();
    await expect(page.getByText('Updating pages…')).toHaveCount(0);
  }
  await page.getByText('Changes (3)').click();
  await expect(page.getByRole('button', { name: 'Opened simple.pdf' })).toBeVisible();
  for (const [width, tall] of [
    [1440, 900],
    [1366, 768],
    [1280, 720],
  ] as const) {
    await page.setViewportSize({ width, height: tall });
    const at = `at ${width}x${tall}`;
    await expect.poll(() => height('.ws-tools'), { message: at }).toBeGreaterThan(list - 1);
    expect(await height('.ws-panel'), at).toBeGreaterThan((await height('.ws-changes')) * 1.5);
  }
});

test('tools: Sign chosen again from Change tool keeps the signature on its page', async ({
  page,
}) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await openSimple(page);
  await toolButton(page, 'Sign').click();
  await page.getByRole('radio', { name: 'Type' }).check();
  await page.getByLabel('Your name').fill('Ada Lovelace');
  const where = panel(page).locator('label').filter({ hasText: /^Page/ }).getByRole('combobox');
  await where.selectOption('2');
  await page.getByRole('button', { name: 'Change tool' }).click();
  await toolButton(page, 'Sign').click();
  await expect(toolButton(page, 'Edit')).toBeHidden();
  await expect(where).toHaveValue('2');
});

test('tools: the Changes heading stays whole, however little room there is', async ({ page }) => {
  await openSimple(page);
  await toolButton(page, 'Page numbers').click();
  await page.getByRole('button', { name: 'Apply', exact: true }).click();
  await expect(page.getByText('Changes (1)')).toBeVisible();
  await expect(page.getByText('Updating pages…')).toHaveCount(0);
  await toolButton(page, 'Edit').click();
  await page.getByRole('button', { name: 'Today’s date' }).click();
  await expect(page.getByText('Not in the download yet: the new edits.')).toBeVisible();
  const change = page.getByRole('button', { name: 'Change tool' });
  const fits = async (at: string) => {
    await expect
      .poll(
        () =>
          page.evaluate(() => {
            const box = (s: string) => document.querySelector(s)!.getBoundingClientRect();
            const [bar, heading] = [box('.ws-changes'), box('.ws-changes summary')];
            return {
              heading: heading.top >= bar.top && heading.bottom <= bar.bottom,
              download: box('.ws-download').bottom <= box('.workspace').bottom + 1,
            };
          }),
        { message: at },
      )
      .toEqual({ heading: true, download: true });
  };
  for (const [width, height] of [
    [1280, 720],
    [1024, 712],
    [1024, 672],
    [932, 430],
  ] as const) {
    await page.setViewportSize({ width, height });
    await fits(`at ${width}x${height}`);
    if (height > 704) continue;
    await change.click();
    await fits(`at ${width}x${height}, list open`);
    await change.click();
  }
});
