import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { PDFDict, PDFDocument, PDFName, StandardFonts } from 'pdf-lib';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { Page } from '@playwright/test';
import AxeBuilder from './axe.ts';
import { expect, fixture, test } from './fixtures.ts';

const DONE = 'Done on this device. Nothing was uploaded.';
/** A save also checks the finished file, which can pass the default 5 s on a slow CI machine. */
const SAVED = { timeout: 20_000 };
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

/** Choose a tool, then click the page where it goes (fractions of the page). */
async function place(page: Page, name: string, at = { x: 0.5, y: 0.5 }) {
  await page
    .getByRole('group', { name: 'Add to this page' })
    .getByRole('button', { name, exact: true })
    .click();
  const stage = page.locator('.edit-stage');
  const b = (await stage.boundingBox())!;
  await stage.click({ position: { x: b.width * at.x, y: b.height * at.y } });
  // The new item takes focus on the next frame: wait for it, so a slow machine can't move focus
  // away from a field the test is typing into.
  await expect(stage.locator(':focus')).toHaveCount(1);
}

/** The page's box, scrolled into view first. */
async function stageBox(page: Page) {
  const stage = page.locator('.edit-stage');
  // Line its top up under the sticky bar (scroll-padding-top), so a raw mouse
  // press near the top lands on the page, not on the bar covering it.
  // After any pending focus (a new item is focused on the next frame, which scrolls too).
  await stage.evaluate(async (el) => {
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    el.scrollIntoView({ block: 'start' });
  });
  return (await stage.boundingBox())!;
}

test('edit: the notice gives the main caveats, and the full list one click away', async ({
  page,
}) => {
  await page.goto('/edit');
  const note = page.getByRole('note').first();
  // The visible line alone must be accurate: out of the page, not the rest of the file.
  await expect(note).toContainText(
    'Removing text takes it out of the page itself, not copies elsewhere in the file, form fields, comments, bookmarks, attachments or properties. A cover box only hides what is under it. Neither is certified redaction.',
  );
  const list = note.getByText(/It does not reach words in pictures \(such as scans\)/);
  await expect(list).toBeHidden();
  await note.getByText('What removal does and does not reach').click();
  await expect(list).toBeVisible();
  await expect(list).toContainText(
    'Text under a cover box can still be selected, copied or found by search',
  );
});

test('edit: choosing Existing text shows what removal does not reach, in the settings', async ({
  page,
}) => {
  await page.goto('/edit');
  await page.getByLabel(PICK).setInputFiles(fixture('simple.pdf'));
  await expect(page.getByRole('img', { name: 'Page 1 of 3' })).toBeVisible();
  const caveat = page
    .locator('#edit-properties')
    .getByText(/^Removing takes text out of this page only\./);
  await expect(caveat).toHaveCount(0);
  await page.getByRole('button', { name: 'Existing text', exact: true }).click();
  await expect(caveat).toBeVisible();
  for (const part of [
    'Copies of the same words elsewhere in the file',
    'words in pictures, embedded graphics, form fields, comments, bookmarks, attachments, the document’s properties or hidden application data',
    'the text of the first 2,000 pages is searched for other copies',
    'It is not certified redaction.',
  ]) {
    await expect(caveat).toContainText(part);
  }
  // Still there once a piece of text is picked.
  await page.getByRole('button', { name: /^Existing text “Hello from page 1”/ }).click();
  await expect(caveat).toBeVisible();
  await page.getByRole('button', { name: 'Existing text', exact: true }).click();
  await expect(caveat).toHaveCount(0);
});

test('edit: the tools are grouped, and every tool keeps its name', async ({ page }) => {
  await page.goto('/edit');
  await page.getByLabel(PICK).setInputFiles(fixture('simple.pdf'));
  await expect(page.getByRole('img', { name: 'Page 1 of 3' })).toBeVisible();
  const add = page.getByRole('group', { name: 'Add to this page' });
  const groups = {
    Add: ['Text', 'Image', 'Rectangle', 'Ellipse', 'Line', 'Highlight'],
    'Fill in': ['Tick', 'Cross', 'Today’s date', 'Signature'],
    'Hide or remove': ['Cover', 'Redact area', 'Existing text'],
  };
  for (const [group, names] of Object.entries(groups)) {
    for (const name of names) {
      await expect(
        add.getByRole('group', { name: group }).getByRole('button', { name, exact: true }),
      ).toBeVisible();
    }
  }
});

test('edit: add text, image, rectangle and highlight, then save', async ({ page }) => {
  await page.goto('/edit');
  await page.getByLabel(PICK).setInputFiles(fixture('simple.pdf'));
  await expect(page.getByRole('img', { name: 'Page 1 of 3' })).toBeVisible();

  await place(page, 'Text');
  const box = page.locator('#edit-text');
  await expect(box).toHaveValue('Your text');
  await box.fill(TYPED);

  await page
    .locator('input[type=file][accept="image/png,image/jpeg"]')
    .setInputFiles(fixture('graphic.png'));
  await place(page, 'Rectangle');
  await place(page, 'Highlight');
  await expect(items(page)).toHaveCount(4);
  await expect(page.locator('.edit-image img')).toBeVisible();

  await page.getByRole('button', { name: 'Save edited PDF' }).click();
  await expect(page.getByText(DONE)).toBeVisible(SAVED);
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
  await expect(page.getByText(DONE)).toBeVisible(SAVED);
  const bytes = await download(page, /Download simple-edited\.pdf/);
  expect(await pageText(bytes, 1)).toContain(TYPED);
});

test('edit: text outside the Latin range is flagged as it is typed', async ({ page }) => {
  await page.goto('/edit');
  await page.getByLabel(PICK).setInputFiles(fixture('simple.pdf'));
  await place(page, 'Text');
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
  await place(page, 'Rectangle');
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
  // Arrive from the home page through the header, so Back has somewhere to go.
  await page.goto('/');
  const nav = page.getByRole('navigation', { name: 'Main' });
  await nav.getByRole('button', { name: 'All tools' }).click();
  await nav.getByRole('link', { name: 'Edit PDF' }).click();
  await page.getByLabel(PICK).setInputFiles(fixture('simple.pdf'));
  await place(page, 'Ellipse');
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
  // The page's links and comments are read with its picture: wait for it on a slow machine.
  await expect(page.getByRole('img', { name: /^Page 1 of / })).toBeVisible();
  await place(page, 'Cover');
  const warning = page.getByText('This cover overlaps a form field, comment or link');
  await expect(warning).toHaveCount(0);
  await page.getByLabel('From top (%)').fill('9');
  await expect(warning).toBeVisible();
  await expect(warning).toContainText('use Redact area instead');
  await page.getByRole('button', { name: 'Save edited PDF' }).click();
  await expect(page.getByText(DONE)).toBeVisible(SAVED);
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
  await expect(page.getByLabel('Page', { exact: true })).toHaveValue('2');
  await expect(page.getByRole('img', { name: 'Page 2 of 3' })).toBeVisible();
});

test('no axe violations on edit with items placed', async ({ page }) => {
  await page.goto('/edit');
  await page.getByLabel(PICK).setInputFiles(fixture('simple.pdf'));
  await expect(page.getByRole('img', { name: 'Page 1 of 3' })).toBeVisible();
  for (const name of ['Text', 'Rectangle', 'Ellipse', 'Line', 'Highlight', 'Cover']) {
    await place(page, name);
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
  await place(page, 'Text');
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

/** What "Keep my edits on this device" holds (see drafts.ts): drafts, then images, as "d/i". */
const kept = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<string>((resolve) => {
        const req = indexedDB.open('paperhold-edit-drafts', 1);
        req.onupgradeneeded = () => {
          req.result.createObjectStore('drafts');
          req.result.createObjectStore('images');
        };
        req.onerror = () => resolve('unavailable');
        req.onsuccess = () => {
          const db = req.result;
          const t = db.transaction(['drafts', 'images']);
          const d = t.objectStore('drafts').count();
          const i = t.objectStore('images').count();
          t.oncomplete = () => {
            db.close();
            resolve(`${d.result}/${i.result}`);
          };
        };
      }),
  );

test('edit: kept edits come back after a reload, and are deleted when saved', async ({ page }) => {
  await page.goto('/edit');
  await page.getByLabel(PICK).setInputFiles(fixture('simple.pdf'));
  await expect(page.getByRole('img', { name: 'Page 1 of 3' })).toBeVisible();
  await place(page, 'Text');
  await page.locator('#edit-text').fill(TYPED);
  await page
    .locator('input[type=file][accept="image/png,image/jpeg"]')
    .setInputFiles(fixture('graphic.png'));
  await expect(items(page)).toHaveCount(2);

  await page.getByLabel('Keep my edits on this device until I save').check();
  await expect.poll(() => kept(page)).toBe('1/1');

  // Kept, so leaving doesn't ask (an unanswered prompt would stop the reload).
  await page.reload();
  await page.getByLabel(PICK).setInputFiles(fixture('simple.pdf'));
  await expect(page.getByText(/There are 2 edits to this file kept on this device/)).toBeVisible();
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .options({ resultTypes: ['violations'] })
    .analyze();
  expect(results.violations).toEqual([]);
  await page.getByRole('button', { name: 'Restore edits' }).click();
  await expect(items(page)).toHaveCount(2);
  await expect(page.locator('.edit-text')).toHaveText(TYPED);
  await expect(page.locator('.edit-image img')).toBeVisible();

  await page.getByRole('button', { name: 'Save edited PDF' }).click();
  await expect(page.getByText(DONE)).toBeVisible(SAVED);
  expect(await pageText(await download(page, /Download simple-edited\.pdf/), 1)).toContain(TYPED);
  await expect.poll(() => kept(page)).toBe('0/0');
  await expect(page.getByRole('button', { name: 'Forget kept edits' })).toBeDisabled();

  // Turned off: nothing is offered for the file, and the choice is not remembered.
  await page.getByLabel('Keep my edits on this device until I save').uncheck();
  await page.reload();
  await page.getByLabel(PICK).setInputFiles(fixture('simple.pdf'));
  await expect(page.getByLabel('Keep my edits on this device until I save')).not.toBeChecked();
  await expect(page.getByRole('button', { name: 'Restore edits' })).toHaveCount(0);
});

test('edit: kept edits restored after a save are not lost with it', async ({ page }) => {
  const dialogs: string[] = [];
  page.on('dialog', (d) => {
    dialogs.push(d.type());
    void d.accept();
  });
  await page.goto('/edit');
  await page.getByLabel(PICK).setInputFiles(fixture('simple.pdf'));
  await expect(page.getByRole('img', { name: 'Page 1 of 3' })).toBeVisible();
  await place(page, 'Text');
  await page.locator('#edit-text').fill(TYPED);
  await page.getByLabel('Keep my edits on this device until I save').check();
  await expect.poll(() => kept(page)).toBe('1/0');

  // Other edits are saved while the kept ones are still on offer.
  await page.reload();
  await page.getByLabel(PICK).setInputFiles(fixture('simple.pdf'));
  const restore = page.getByRole('button', { name: 'Restore edits' });
  const offer = page.getByRole('group', { name: /edit to this file kept on this device/ });
  await expect(restore).toBeVisible();
  await place(page, 'Text');
  await page.locator('#edit-text').fill('Something else');
  await expect(offer).toContainText('replaces the changes made since');
  await expect(offer).not.toContainText('Download');
  await page.getByRole('button', { name: 'Save edited PDF' }).click();
  await expect(page.getByText(DONE)).toBeVisible(SAVED);
  await expect(offer).toContainText('takes away the Download link below');

  await restore.click();
  await expect(page.locator('.edit-text')).toHaveText(TYPED);
  // Not in the saved file, so no longer shown as saved, and still kept.
  await expect(page.getByText(DONE)).toHaveCount(0);
  await page.waitForTimeout(1000); // longer than the draft's write delay
  expect(await kept(page)).toBe('1/0');
  await page.reload();
  await page.getByLabel(PICK).setInputFiles(fixture('simple.pdf'));
  await restore.click();
  await expect(page.locator('.edit-text')).toHaveText(TYPED);
  expect(dialogs).toEqual([]);

  // Saved, they are deleted as usual.
  await page.getByRole('button', { name: 'Save edited PDF' }).click();
  await expect(page.getByText(DONE)).toBeVisible(SAVED);
  await expect.poll(() => kept(page)).toBe('0/0');
});

test('edit: kept edits restored during a save are not lost to it', async ({ page }) => {
  // Saves wait where they read the picture, until let go one by one.
  await page.addInitScript(() => {
    const w = window as unknown as { hold: boolean; held: (() => void)[] };
    w.hold = false;
    w.held = [];
    const read = Blob.prototype.arrayBuffer;
    Blob.prototype.arrayBuffer = async function (this: Blob) {
      if (w.hold && this.type === 'image/png') await new Promise<void>((go) => w.held.push(go));
      return read.call(this);
    };
  });
  const held = () => page.evaluate(() => (window as unknown as { held: unknown[] }).held.length);
  const letGo = (i: number) =>
    page.evaluate((n) => (window as unknown as { held: (() => void)[] }).held[n]!(), i);

  await page.goto('/edit');
  await page.getByLabel(PICK).setInputFiles(fixture('simple.pdf'));
  await expect(page.getByRole('img', { name: 'Page 1 of 3' })).toBeVisible();
  await place(page, 'Text');
  await page.locator('#edit-text').fill(TYPED);
  await page.getByLabel('Keep my edits on this device until I save').check();
  await expect.poll(() => kept(page)).toBe('1/0');
  await page.reload();
  await page.getByLabel(PICK).setInputFiles(fixture('simple.pdf'));
  const restore = page.getByRole('button', { name: 'Restore edits' });
  await expect(restore).toBeVisible();

  await page
    .locator('input[type=file][accept="image/png,image/jpeg"]')
    .setInputFiles(fixture('graphic.png'));
  await expect(page.locator('.edit-image img')).toBeVisible();
  await page.evaluate(() => ((window as unknown as { hold: boolean }).hold = true));
  const save = page.getByRole('button', { name: 'Save edited PDF' });
  await save.click();
  await expect.poll(held).toBe(1);
  // An edit stops that save, and a second one starts before the first has noticed.
  await place(page, 'Text');
  await page.locator('#edit-text').fill('Something else');
  await save.click();
  await expect.poll(held).toBe(2);
  await letGo(0);
  await page.waitForTimeout(500);
  await expect(save).toHaveCount(0); // the second is still running, and says so

  await restore.click();
  await letGo(1);
  await page.waitForTimeout(1500); // longer than the save and the draft's write delay
  await expect(page.getByText(DONE)).toHaveCount(0);
  await expect(page.locator('.edit-text')).toHaveText(TYPED);
  expect(await kept(page)).toBe('1/0');
});

test('edit: nothing is kept unless asked, and Forget deletes what was', async ({ page }) => {
  await page.goto('/edit');
  await page.getByLabel(PICK).setInputFiles(fixture('simple.pdf'));
  await expect(page.getByRole('img', { name: 'Page 1 of 3' })).toBeVisible();
  await place(page, 'Text');
  await page.locator('#edit-text').fill(TYPED);
  await page.waitForTimeout(1000); // longer than the draft's write delay
  expect(await kept(page)).toBe('0/0');

  await page.getByLabel('Keep my edits on this device until I save').check();
  await expect.poll(() => kept(page)).toBe('1/0');
  await page.getByRole('button', { name: 'Forget kept edits' }).click();
  await expect.poll(() => kept(page)).toBe('0/0');
  await expect(page.getByRole('button', { name: 'Forget kept edits' })).toBeDisabled();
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
  await place(page, 'Rectangle');
  await page.getByRole('button', { name: 'Save edited PDF' }).click();
  await download(page, /Download simple-edited\.pdf/);
  await home.click();
  expect(new URL(page.url()).pathname).toBe('/');
  expect(dialogs).toEqual([]);
});

test('edit: closing the tab with unsaved edits asks first', async ({ page }) => {
  await page.goto('/edit');
  await page.getByLabel(PICK).setInputFiles(fixture('simple.pdf'));
  await expect(page.getByRole('img', { name: 'Page 1 of 3' })).toBeVisible();
  await place(page, 'Rectangle');
  await expect(items(page)).toHaveCount(1);
  // The unsaved-edits guard is set up after the edit shows; give it a frame on a slow machine.
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0))));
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
  await expect(page.getByText(DONE)).toBeVisible(SAVED);
  await expect(page.getByText('One piece of text was removed.')).toBeVisible();
  const bytes = await download(page, /Download simple-edited\.pdf/);
  expect(await pageText(bytes, 1)).not.toContain('Hello from page 1');
  expect(await pageText(bytes, 2)).toContain('Hello from page 2');
});

test('edit: edit text, with the keyboard only', async ({ page }) => {
  await page.goto('/edit');
  await page.getByLabel(PICK).setInputFiles(fixture('simple.pdf'));
  await expect(page.getByRole('img', { name: 'Page 1 of 3' })).toBeVisible();
  await existingText(page).focus();
  await page.keyboard.press('Enter');
  const run = page.locator('.edit-run').first();
  await expect(run).toHaveAccessibleName('Existing text “Hello from page 1”');
  await run.focus();
  await page.keyboard.press('Enter');
  const replace = page
    .locator('#edit-properties')
    .getByRole('button', { name: 'Edit text', exact: true });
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
  await expect(page.getByText(DONE)).toBeVisible(SAVED);
  const bytes = await download(page, /Download simple-edited\.pdf/);
  const text = await pageText(bytes, 1);
  expect(text).toContain(TYPED);
  expect(text).not.toContain('Hello from page 1');
});

test('no axe violations on edit with existing text shown', async ({ page }) => {
  await page.goto('/edit');
  await page.getByLabel(PICK).setInputFiles(fixture('simple.pdf'));
  await expect(page.getByRole('img', { name: 'Page 1 of 3' })).toBeVisible();
  await existingText(page).click();
  await page.locator('.edit-run').first().click();
  await page.locator('#edit-properties').getByRole('button', { name: 'Remove' }).click();
  await place(page, 'Rectangle');
  await page.evaluate(() =>
    Promise.all(document.getAnimations().map((a) => a.finished.catch(() => undefined))),
  );
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .options({ resultTypes: ['violations'] })
    .analyze();
  expect(results.violations).toEqual([]);
});

/** A PDF whose pages draw exactly the given content (/F1 = Helvetica, /X1 = a form with text). */
async function rawPdf(pages: (string | { shared: string; own: string })[]): Promise<Buffer> {
  const { PDFName, StandardFonts } = await import('pdf-lib');
  const doc = await PDFDocument.create();
  const ctx = doc.context;
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const stream = (s: string) => ctx.register(ctx.flateStream(new TextEncoder().encode(s)));
  const shared = new Map<string, ReturnType<typeof stream>>();
  const form = ctx.register(
    ctx.flateStream(new TextEncoder().encode('BT /F1 14 Tf 72 500 Td (Inside a graphic) Tj ET'), {
      Type: 'XObject',
      Subtype: 'Form',
      BBox: [0, 0, 612, 792],
      Resources: { Font: { F1: font.ref } },
    }),
  );
  for (const spec of pages) {
    const page = doc.addPage([612, 792]);
    const contents =
      typeof spec === 'string'
        ? stream(spec)
        : ctx.obj([
            shared.get(spec.shared) ??
              shared.set(spec.shared, stream(spec.shared)).get(spec.shared)!,
            stream(spec.own),
          ]);
    page.node.set(PDFName.of('Contents'), contents);
    page.node.set(
      PDFName.of('Resources'),
      ctx.obj({ Font: { F1: font.ref }, XObject: { X1: form } }),
    );
  }
  return Buffer.from(await doc.save());
}

const openRaw = async (page: Page, name: string, bytes: Buffer, pages = 1) => {
  await page.goto('/edit');
  await page.getByLabel(PICK).setInputFiles({ name, mimeType: 'application/pdf', buffer: bytes });
  await expect(page.getByRole('img', { name: `Page 1 of ${pages}` })).toBeVisible();
  await existingText(page).click();
};
const textList = (page: Page) => page.getByRole('list', { name: 'Text on this page' });
const removeButton = (page: Page) =>
  page.locator('#edit-properties').getByRole('button', { name: 'Remove' });

test('edit: the same word drawn twice (fake bold) is removed in one go', async ({ page }) => {
  const bytes = await rawPdf([
    'BT /F1 24 Tf 72 700 Td (BOLDWORD) Tj ET\nBT /F1 24 Tf 72.3 700 Td (BOLDWORD) Tj ET\n' +
      'BT /F1 12 Tf 72 600 Td (keep this line) Tj ET',
  ]);
  await openRaw(page, 'bold.pdf', bytes);
  // Both copies are listed, each under the word once.
  await expect(textList(page).getByRole('button', { name: 'BOLDWORD' })).toHaveCount(2);
  await textList(page).getByRole('button', { name: 'BOLDWORD' }).first().click();
  await removeButton(page).click();
  await page.getByRole('button', { name: 'Save edited PDF' }).click();
  await expect(page.getByText(DONE)).toBeVisible(SAVED);
  await expect(page.getByText('2 pieces of text were removed.')).toBeVisible();
  const text = await pageText(await download(page, /Download bold-edited\.pdf/), 1);
  expect(text).not.toContain('BOLDWORD');
  expect(text).toContain('keep this line');
});

test('edit: warns when the removed words can still be read elsewhere', async ({ page }) => {
  // A visible line, and a hidden (OCR-style) copy of it 10 pt lower, plus a copy on page 2.
  const copy = 'BT 3 Tr /F1 18 Tf 72 690 Td (VISIBLESECRET) Tj ET';
  const bytes = await rawPdf([
    `BT /F1 18 Tf 72 700 Td (VISIBLESECRET) Tj ET\n${copy}`,
    'BT /F1 12 Tf 72 300 Td (VISIBLESECRET) Tj ET',
  ]);
  await openRaw(page, 'ocr.pdf', bytes, 2);
  await textList(page).getByRole('button', { name: 'VISIBLESECRET' }).first().click();
  await removeButton(page).click();
  await page.getByRole('button', { name: 'Save edited PDF' }).click();
  await expect(page.getByText(DONE)).toBeVisible(SAVED);
  await expect(page.getByRole('alert')).toContainText(
    'The same words can still be read elsewhere in the saved file: page 1, page 2.',
  );
  // The warning comes before the download, so nobody downloads past it.
  const warning = (await page.getByRole('alert').boundingBox())!;
  const link = (await page.getByRole('link', { name: /Download ocr-edited\.pdf/ }).boundingBox())!;
  expect(warning.y).toBeLessThan(link.y);
  // A page in the notice goes back to editing there, with the copy picked.
  await page.getByRole('alert').getByRole('button', { name: 'page 2' }).click();
  await expect(page.getByLabel('Page', { exact: true })).toHaveValue('2');
  await expect(page.locator('#edit-properties h3')).toHaveText('Existing text “VISIBLESECRET”');
  await expect(page.getByRole('button', { name: 'Save edited PDF' })).toBeVisible();
});

test('edit: says when removed text may stay on a page sharing the content', async ({ page }) => {
  const head = 'BT /F1 12 Tf 72 750 Td (Shared heading) Tj ET';
  const bytes = await rawPdf([
    { shared: head, own: 'BT /F1 12 Tf 72 700 Td (Page one) Tj ET' },
    { shared: head, own: 'BT /F1 12 Tf 72 700 Td (Page two) Tj ET' },
    'q /X1 Do Q',
  ]);
  await openRaw(page, 'shared.pdf', bytes, 3);
  const note = page.getByText('Some of this page is drawn from content that page 2 also uses.');
  await expect(note).toHaveCount(0);
  await textList(page).getByRole('button', { name: 'Shared heading' }).click();
  await removeButton(page).click();
  await expect(note).toBeVisible();

  // A page whose only text is inside an embedded graphic says so.
  await page.getByLabel('Page', { exact: true }).fill('3');
  await expect(page.getByText('Its text may be inside embedded graphics')).toBeVisible();
});

// ---------- Placing with a pointer (v1.4) ----------

const field = (page: Page, label: string) => page.getByLabel(label, { exact: true });

test('edit: a click places a shape where it lands, a drag sets its size', async ({ page }) => {
  await page.goto('/edit');
  await page.getByLabel(PICK).setInputFiles(fixture('simple.pdf'));
  await expect(page.getByRole('img', { name: 'Page 1 of 3' })).toBeVisible();

  // A click centres the default 30% × 16% rectangle on the point.
  await place(page, 'Rectangle', { x: 0.4, y: 0.6 });
  await expect(items(page)).toHaveCount(1);
  expect(Number(await field(page, 'From left (%)').inputValue())).toBeCloseTo(25, 0);
  expect(Number(await field(page, 'From top (%)').inputValue())).toBeCloseTo(52, 0);

  // A drag draws the box from corner to corner.
  await page.getByRole('button', { name: 'Cover', exact: true }).click();
  const b = await stageBox(page);
  await page.mouse.move(b.x + b.width * 0.1, b.y + b.height * 0.1);
  await page.mouse.down();
  await page.mouse.move(b.x + b.width * 0.3, b.y + b.height * 0.2, { steps: 4 });
  await expect(page.locator('.edit-ghost')).toBeVisible();
  await page.mouse.move(b.x + b.width * 0.5, b.y + b.height * 0.3, { steps: 4 });
  await page.mouse.up();
  await expect(items(page)).toHaveCount(2);
  expect(Number(await field(page, 'From left (%)').inputValue())).toBeCloseTo(10, 0);
  expect(Number(await field(page, 'Width (%)').inputValue())).toBeCloseTo(40, 0);
  expect(Number(await field(page, 'Height (%)').inputValue())).toBeCloseTo(20, 0);
});

test('edit: Escape cancels a chosen tool', async ({ page }) => {
  await page.goto('/edit');
  await page.getByLabel(PICK).setInputFiles(fixture('simple.pdf'));
  await expect(page.getByRole('img', { name: 'Page 1 of 3' })).toBeVisible();
  const rect = page.getByRole('button', { name: 'Rectangle', exact: true });
  await rect.click();
  await expect(rect).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('Escape');
  await expect(rect).toHaveAttribute('aria-pressed', 'false');
  const b = await stageBox(page);
  await page.mouse.click(b.x + b.width / 2, b.y + b.height / 2);
  await expect(items(page)).toHaveCount(0);
});

test('edit: type text on the page, then save it', async ({ page }) => {
  await page.goto('/edit');
  await page.getByLabel(PICK).setInputFiles(fixture('simple.pdf'));
  await expect(page.getByRole('img', { name: 'Page 1 of 3' })).toBeVisible();
  await place(page, 'Text', { x: 0.2, y: 0.4 });
  const inline = page.locator('#edit-text-inline');
  await expect(inline).toBeFocused();
  await page.keyboard.type(TYPED);
  // The settings field shows the same text.
  await expect(page.locator('#edit-text')).toHaveValue(TYPED);
  await page.keyboard.press('Escape');
  await expect(inline).toHaveCount(0);
  await expect(page.locator('.edit-text')).toBeFocused();

  // Double-click types in place again.
  await page.locator('.edit-text').dblclick();
  await expect(inline).toBeFocused();
  await page.keyboard.press('End');
  await page.keyboard.type('!');
  await page.keyboard.press('Escape');

  await page.getByRole('button', { name: 'Save edited PDF' }).click();
  await expect(page.getByText(DONE)).toBeVisible(SAVED);
  const bytes = await download(page, /Download simple-edited\.pdf/);
  expect(await pageText(bytes, 1)).toContain(`${TYPED}!`);
});

test('edit: drag a side handle to resize from that side', async ({ page }) => {
  await page.goto('/edit');
  await page.getByLabel(PICK).setInputFiles(fixture('simple.pdf'));
  await expect(page.getByRole('img', { name: 'Page 1 of 3' })).toBeVisible();
  await place(page, 'Rectangle');
  const handle = page.locator('.edit-handle[data-handle="w"]');
  const b = await stageBox(page);
  const h = (await handle.boundingBox())!;
  await page.mouse.move(h.x + h.width / 2, h.y + h.height / 2);
  await page.mouse.down();
  await page.mouse.move(h.x + h.width / 2 - b.width * 0.1, h.y + h.height / 2, { steps: 5 });
  await page.mouse.up();
  // Left edge moved 10% left, right edge stayed: 30% wide becomes 40%.
  expect(Number(await field(page, 'From left (%)').inputValue())).toBeCloseTo(25, 0);
  expect(Number(await field(page, 'Width (%)').inputValue())).toBeCloseTo(40, 0);
  // One undo step for the whole drag.
  await page.locator('.edit-stage').focus();
  await page.keyboard.press('Control+z');
  expect(Number(await field(page, 'Width (%)').inputValue())).toBeCloseTo(30, 0);
});

test('no axe violations on edit while typing on the page', async ({ page }) => {
  await page.goto('/edit');
  await page.getByLabel(PICK).setInputFiles(fixture('simple.pdf'));
  await expect(page.getByRole('img', { name: 'Page 1 of 3' })).toBeVisible();
  await place(page, 'Rectangle', { x: 0.5, y: 0.7 });
  await place(page, 'Text', { x: 0.2, y: 0.3 });
  await expect(page.locator('#edit-text-inline')).toBeFocused();
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .options({ resultTypes: ['violations'] })
    .analyze();
  expect(results.violations).toEqual([]);
});

// ---------- The result (v1.4) ----------

test('edit: Result shows the page as it will be saved', async ({ page }) => {
  await page.goto('/edit');
  await page.getByLabel(PICK).setInputFiles(fixture('simple.pdf'));
  await expect(page.getByRole('img', { name: 'Page 1 of 3' })).toBeVisible();
  const result = page.getByRole('button', { name: 'Result', exact: true });
  await expect(result).toBeDisabled();

  await existingText(page).click();
  await textList(page).getByRole('button', { name: 'Hello from page 1' }).click();
  await page
    .locator('#edit-properties')
    .getByRole('button', { name: 'Edit text', exact: true })
    .click();
  await page.locator('#edit-text').fill(TYPED);
  await result.click();
  await expect(result).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('img', { name: 'Page 1 of 3, as it will be saved' })).toBeVisible();
  await expect(page.getByText('Removed text is gone, not covered.')).toBeVisible();
  // Nothing drawn over it: no items, no struck-through runs.
  await expect(items(page)).toHaveCount(0);
  await expect(page.locator('.edit-removed')).toHaveCount(0);

  // Adding something goes back to editing.
  await place(page, 'Rectangle');
  await expect(page.getByRole('button', { name: 'Edit', exact: true }).last()).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(items(page)).toHaveCount(2);
});

test('edit: after saving, keep editing or edit the saved file', async ({ page }) => {
  await page.goto('/edit');
  await page.getByLabel(PICK).setInputFiles(fixture('simple.pdf'));
  await expect(page.getByRole('img', { name: 'Page 1 of 3' })).toBeVisible();
  await existingText(page).click();
  await textList(page).getByRole('button', { name: 'Hello from page 1' }).click();
  await page
    .locator('#edit-properties')
    .getByRole('button', { name: 'Edit text', exact: true })
    .click();
  await page.locator('#edit-text').fill(TYPED);
  await page.getByRole('button', { name: 'Save edited PDF' }).click();
  await expect(page.getByText(DONE)).toBeVisible(SAVED);
  // The saved file is shown.
  await expect(page.getByRole('img', { name: 'Page 1 of 3, as it will be saved' })).toBeVisible();
  await expect(page.getByText('Page 1 of the saved file.')).toBeVisible();

  // Keep editing: back to the edits, still there.
  await page.getByRole('button', { name: 'Keep editing' }).click();
  await expect(page.getByRole('img', { name: 'Page 1 of 3' })).toBeVisible();
  await expect(items(page)).toHaveCount(1);
  await page.getByRole('button', { name: 'Save edited PDF' }).click();
  await expect(page.getByText(DONE)).toBeVisible(SAVED);

  // Edit the saved file: it becomes the file being edited, with no edits yet.
  await page.getByRole('button', { name: 'Edit the saved file' }).click();
  await expect(page.getByText('simple-edited.pdf')).toBeVisible();
  await expect(items(page)).toHaveCount(0);
  // Existing text stays on, now showing the saved file's text.
  await expect(existingText(page)).toHaveAttribute('aria-pressed', 'true');
  await expect(textList(page).getByRole('button', { name: TYPED })).toBeVisible();
  await expect(textList(page).getByRole('button', { name: 'Hello from page 1' })).toHaveCount(0);
});

// ---------- The workspace (v1.4) ----------

test('edit: move between pages with the buttons, the number and Page Down', async ({ page }) => {
  await page.goto('/edit');
  await page.getByLabel(PICK).setInputFiles(fixture('simple.pdf'));
  await expect(page.getByRole('img', { name: 'Page 1 of 3' })).toBeVisible();
  const previous = page.getByRole('button', { name: 'Previous page' });
  const next = page.getByRole('button', { name: 'Next page' });
  const number = page.getByLabel('Page', { exact: true });
  await expect(previous).toBeDisabled();
  await next.click();
  await expect(page.getByRole('img', { name: 'Page 2 of 3' })).toBeVisible();
  await expect(number).toHaveValue('2');
  await number.fill('3');
  await expect(page.getByRole('img', { name: 'Page 3 of 3' })).toBeVisible();
  await expect(next).toBeDisabled();
  // A number that is not a page is left as typed and changes nothing.
  await number.fill('9');
  await expect(page.getByRole('img', { name: 'Page 3 of 3' })).toBeVisible();
  await number.blur();
  await expect(number).toHaveValue('3');
  await page.locator('.edit-stage').focus();
  await page.keyboard.press('PageUp');
  await expect(page.getByRole('img', { name: 'Page 2 of 3' })).toBeVisible();
});

test('edit: zoom draws the page larger and keeps items in place', async ({ page }) => {
  await page.goto('/edit');
  await page.getByLabel(PICK).setInputFiles(fixture('simple.pdf'));
  const img = page.getByRole('img', { name: 'Page 1 of 3' });
  await expect(img).toBeVisible();
  await place(page, 'Rectangle', { x: 0.4, y: 0.6 });
  const stage = page.locator('.edit-stage');
  const before = (await stage.boundingBox())!.width;
  const natural = await img.evaluate((el) => (el as HTMLImageElement).naturalWidth);
  await page.getByLabel('Zoom').selectOption('2');
  await expect.poll(async () => (await stage.boundingBox())!.width).toBeCloseTo(before * 2, 0);
  await expect
    .poll(() => img.evaluate((el) => (el as HTMLImageElement).naturalWidth))
    .toBeGreaterThan(natural);
  // The rectangle keeps its place on the page.
  expect(Number(await page.getByLabel('From left (%)', { exact: true }).inputValue())).toBeCloseTo(
    25,
    0,
  );
  const rect = (await page.locator('.edit-rectangle').boundingBox())!;
  const s = (await stage.boundingBox())!;
  expect((rect.x - s.x) / s.width).toBeCloseTo(0.25, 2);
});

test('edit: small existing text has a target at least 24 px tall', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto('/edit');
  await page.getByLabel(PICK).setInputFiles(fixture('simple.pdf'));
  await expect(page.getByRole('img', { name: 'Page 1 of 3' })).toBeVisible();
  await existingText(page).click();
  const run = page.locator('.edit-run').first();
  const box = (await run.boundingBox())!;
  expect(box.height).toBeLessThan(24);
  const target = await run.evaluate((el) => {
    const b = getComputedStyle(el, '::before');
    return el.getBoundingClientRect().height - parseFloat(b.top) - parseFloat(b.bottom);
  });
  expect(target).toBeGreaterThanOrEqual(24);
  // No sideways scrolling at phone width.
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
});

test('no axe violations on edit zoomed in, with the result shown', async ({ page }) => {
  await page.goto('/edit');
  await page.getByLabel(PICK).setInputFiles(fixture('simple.pdf'));
  await expect(page.getByRole('img', { name: 'Page 1 of 3' })).toBeVisible();
  await place(page, 'Rectangle');
  await page.getByLabel('Zoom').selectOption('1.5');
  await page.getByRole('button', { name: 'Result', exact: true }).click();
  await expect(page.getByRole('img', { name: 'Page 1 of 3, as it will be saved' })).toBeVisible();
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .options({ resultTypes: ['violations'] })
    .analyze();
  expect(results.violations).toEqual([]);
});

// ---------- Review fixes (v1.4) ----------

test('edit: a very tall page zoomed in is drawn within the canvas limits', async ({ page }) => {
  // 612 × 14,400 pt, the largest page PDF allows: at 300% it would need a huge canvas.
  const doc = await PDFDocument.create();
  doc.addPage([612, 14400]).drawText('Top of a long strip', { x: 40, y: 14340, size: 24 });
  const bytes = Buffer.from(await doc.save());
  await page.goto('/edit');
  await page
    .getByLabel(PICK)
    .setInputFiles({ name: 'strip.pdf', mimeType: 'application/pdf', buffer: bytes });
  const img = page.getByRole('img', { name: 'Page 1 of 1' });
  await expect(img).toBeVisible();
  await page.getByLabel('Zoom').selectOption('3');
  const size = () =>
    img.evaluate((el) => {
      const i = el as HTMLImageElement;
      return { w: i.naturalWidth, h: i.naturalHeight, done: i.complete };
    });
  await expect.poll(async () => (await size()).w).toBeGreaterThan(0);
  await page.waitForTimeout(500);
  const s = await size();
  expect(s.h).toBeLessThanOrEqual(16000);
  expect(s.w * s.h).toBeLessThanOrEqual(16_000_000);
  await expect(page.getByText('This page could not be shown.')).toHaveCount(0);
});

test('edit: an empty text box stops Save and Result, and says why', async ({ page }) => {
  await page.goto('/edit');
  await page.getByLabel(PICK).setInputFiles(fixture('simple.pdf'));
  await expect(page.getByRole('img', { name: 'Page 1 of 3' })).toBeVisible();
  await place(page, 'Text', { x: 0.3, y: 0.3 });
  await expect(page.locator('#edit-text-inline')).toBeFocused();
  await page.keyboard.press('Backspace');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('button', { name: 'Save edited PDF' })).toBeDisabled();
  await expect(page.getByText('Type some text in the empty text box on page 1')).toBeVisible();
  await page.getByRole('button', { name: 'Result', exact: true }).click();
  await expect(page.getByText('Fix the text box on page 1 to see the result.')).toBeVisible();
});

test('edit: a field chosen right after Escape on page text keeps focus and what is typed', async ({
  page,
}) => {
  await page.goto('/edit');
  await page.getByLabel(PICK).setInputFiles(fixture('simple.pdf'));
  await expect(page.getByRole('img', { name: 'Page 1 of 3' })).toBeVisible();
  await place(page, 'Text', { x: 0.3, y: 0.3 });
  const inline = page.locator('#edit-text-inline');
  await expect(inline).toBeFocused();
  // Escape puts focus back on the text box a frame later; choosing the settings field in the
  // same moment (as a fast user or a busy machine can) must not lose that field's focus.
  const focused = await inline.evaluate(async (el) => {
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await Promise.resolve();
    document.getElementById('edit-text')?.focus();
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    return document.activeElement?.id;
  });
  expect(focused).toBe('edit-text');
  await page.keyboard.type('!');
  await expect(page.locator('#edit-text')).toHaveValue(/!/);
});

test('edit: Keep editing puts focus on the page and does not ask before leaving', async ({
  page,
}) => {
  const dialogs: string[] = [];
  page.on('dialog', (d) => {
    dialogs.push(d.type());
    void d.dismiss();
  });
  await page.goto('/edit');
  await page.getByLabel(PICK).setInputFiles(fixture('simple.pdf'));
  await expect(page.getByRole('img', { name: 'Page 1 of 3' })).toBeVisible();
  await place(page, 'Rectangle');
  await page.getByRole('button', { name: 'Save edited PDF' }).click();
  await expect(page.getByText(DONE)).toBeVisible(SAVED);
  await page.getByRole('button', { name: 'Keep editing' }).click();
  await expect(page.getByRole('region', { name: 'Page view' })).toBeFocused();
  // Nothing changed since the save: leaving does not ask.
  await page.locator('header a.wordmark').click();
  expect(new URL(page.url()).pathname).toBe('/');
  expect(dialogs).toEqual([]);
});

// ---------- Existing text at scale (v1.5) ----------

/** One line drawn as three pieces, a second column, and a line below. */
const LINE_PIECES =
  'BT /F1 12 Tf 72 700 Td (Account) Tj ET\n' +
  'BT /F1 12 Tf 136 700 Td (number:) Tj ET\n' +
  'BT /F1 12 Tf 198 700 Td (12345) Tj ET\n' +
  'BT /F1 12 Tf 400 700 Td (Column two) Tj ET\n' +
  'BT /F1 12 Tf 72 650 Td (Next line) Tj ET';

test('edit: Whole line picks the pieces of a line, and Remove all takes them out', async ({
  page,
}) => {
  await openRaw(page, 'line.pdf', await rawPdf([LINE_PIECES]));
  await textList(page).getByRole('button', { name: 'Account' }).click();
  await page.locator('#edit-properties').getByRole('button', { name: 'Whole line' }).click();
  await expect(page.locator('#edit-properties h3')).toHaveText('3 pieces of existing text');
  await expect(page.locator('.edit-run[data-selected]')).toHaveCount(3);
  await page.locator('#edit-properties').getByRole('button', { name: 'Remove all' }).click();
  await expect(page.locator('.edit-removed')).toHaveCount(3);
  await expect(
    page.getByRole('button', { name: 'Removed text “Account number: 12345”' }),
  ).toBeVisible();

  await page.getByRole('button', { name: 'Save edited PDF' }).click();
  await expect(page.getByText(DONE)).toBeVisible(SAVED);
  await expect(page.getByText('3 pieces of text were removed.')).toBeVisible();
  const text = await pageText(await download(page, /Download line-edited\.pdf/), 1);
  expect(text).not.toMatch(/Account|number:|12345/);
  expect(text).toContain('Column two');
  expect(text).toContain('Next line');
});

test('edit: a box dragged over existing text picks it; Shift-click adds more', async ({ page }) => {
  await openRaw(page, 'line.pdf', await rawPdf([LINE_PIECES]));
  const b = await stageBox(page);
  // Around the first line's three pieces, not the second column (x 400 pt) or the next line.
  await page.mouse.move(b.x + b.width * 0.1, b.y + b.height * 0.09);
  await page.mouse.down();
  await page.mouse.move(b.x + b.width * 0.4, b.y + b.height * 0.13, { steps: 5 });
  await expect(page.locator('.edit-ghost')).toBeVisible();
  await page.mouse.up();
  await expect(page.locator('#edit-properties h3')).toHaveText('3 pieces of existing text');
  await textList(page)
    .getByRole('button', { name: 'Next line' })
    .click({ modifiers: ['Shift'] });
  await expect(page.locator('#edit-properties h3')).toHaveText('4 pieces of existing text');
  await page.locator('#edit-properties').getByRole('button', { name: 'Clear' }).click();
  await expect(page.locator('.edit-run[data-selected]')).toHaveCount(0);
});

/** Hold back reading the existing text (as a busy machine can) until `releaseText`. */
async function holdText(page: Page) {
  await page.addInitScript(() => {
    const held: (() => void)[] = [];
    const w = window as unknown as { releaseText: () => void };
    w.releaseText = () => held.splice(0).forEach((f) => f());
    const post = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (this: Worker, ...args: unknown[]) {
      const send = () => (post as (...a: unknown[]) => void).apply(this, args);
      if ((args[0] as { op?: string }).op === 'inspectText') held.push(send);
      else send();
    };
  });
}
const releaseText = (page: Page) =>
  page.evaluate(() => (window as unknown as { releaseText: () => void }).releaseText());
/** A drag over line.pdf's first line, as in the test above. */
async function boxFirstLine(page: Page) {
  const b = await stageBox(page);
  await page.mouse.move(b.x + b.width * 0.1, b.y + b.height * 0.09);
  await page.mouse.down();
  await page.mouse.move(b.x + b.width * 0.4, b.y + b.height * 0.13, { steps: 5 });
  await page.mouse.up();
  await expect(page.getByText(/Still reading the text on this page/)).toBeAttached();
}
/** The text is shown, and stays unpicked once any picking from a waiting box would have run. */
async function nothingPickedOnceRead(page: Page) {
  await expect(textList(page).getByRole('button', { name: 'Account' })).toBeVisible();
  await page.evaluate(
    () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))),
  );
  await expect(page.locator('.edit-run[data-selected]')).toHaveCount(0);
  await expect(page.locator('#edit-properties h3')).not.toHaveText(/pieces of existing text/);
}

test('edit: a box dragged before the page’s text is read picks it once it is', async ({ page }) => {
  await holdText(page);
  await openRaw(page, 'line.pdf', await rawPdf([LINE_PIECES]));
  await expect(page.getByText('Reading the text on this page…')).toBeVisible();
  await boxFirstLine(page);
  await releaseText(page);
  await expect(page.locator('#edit-properties h3')).toHaveText('3 pieces of existing text');
});

test('edit: a box waiting for the page’s text is dropped when existing text is hidden', async ({
  page,
}) => {
  await holdText(page);
  await openRaw(page, 'line.pdf', await rawPdf([LINE_PIECES]));
  await boxFirstLine(page);
  await existingText(page).click();
  await existingText(page).click();
  await releaseText(page);
  await nothingPickedOnceRead(page);
});

test('edit: a box waiting for the page’s text is dropped when another file is opened', async ({
  page,
}) => {
  await holdText(page);
  const bytes = await rawPdf([LINE_PIECES]);
  await openRaw(page, 'line.pdf', bytes);
  await boxFirstLine(page);
  await page.getByRole('button', { name: 'Remove line.pdf' }).click();
  await page
    .getByLabel(PICK)
    .setInputFiles({ name: 'other.pdf', mimeType: 'application/pdf', buffer: bytes });
  await expect(page.getByRole('img', { name: 'Page 1 of 1' })).toBeVisible();
  await releaseText(page);
  await nothingPickedOnceRead(page);
});

test('edit: several pieces replaced with one text box, joined in reading order', async ({
  page,
}) => {
  await openRaw(page, 'line.pdf', await rawPdf([LINE_PIECES]));
  // Picked out of order; the replacement still reads left to right.
  await textList(page).getByRole('button', { name: '12345' }).click();
  await textList(page)
    .getByRole('button', { name: 'Account' })
    .click({ modifiers: ['Shift'] });
  await textList(page)
    .getByRole('button', { name: 'number:' })
    .click({ modifiers: ['Shift'] });
  await page
    .locator('#edit-properties')
    .getByRole('button', { name: 'Replace with one text box' })
    .click();
  const box = page.locator('#edit-text');
  await expect(box).toHaveValue('Account number: 12345');
  await expect(page.locator('.edit-removed')).toHaveCount(3);
  await box.fill(TYPED);
  await page.getByRole('button', { name: 'Save edited PDF' }).click();
  await expect(page.getByText(DONE)).toBeVisible(SAVED);
  const text = await pageText(await download(page, /Download line-edited\.pdf/), 1);
  expect(text).toContain(TYPED);
  expect(text).not.toMatch(/Account|12345/);
});

test('edit: says when replacement text is wider than what it replaces, and shrinks it', async ({
  page,
}) => {
  await openRaw(page, 'short.pdf', await rawPdf(['BT /F1 20 Tf 72 700 Td (Hi) Tj ET']));
  await textList(page).getByRole('button', { name: 'Hi' }).click();
  await page
    .locator('#edit-properties')
    .getByRole('button', { name: 'Edit text', exact: true })
    .click();
  const warning = page.getByText('This is wider than the text it replaces');
  await expect(warning).toHaveCount(0);
  // In a standard font (restyled, so not the line's own font), it can shrink.
  await page.getByLabel('Font').selectOption('serif');
  await page.locator('#edit-text').fill('Hi there');
  await expect(warning).toBeVisible();
  const shrink = page.getByRole('button', { name: /Shrink to fit/ });
  await shrink.click();
  const size = Number(await page.getByLabel('Size (pt)').inputValue());
  expect(size).toBeLessThan(20);
  expect(size).toBeGreaterThanOrEqual(4);
  // "Hi there" at that size fits where "Hi" was, or is at the smallest size.
  await expect(shrink).toHaveCount(0);
});

test('edit: Edit text keeps the line’s own font, says when it can’t, and squeezes when asked', async ({
  page,
}) => {
  await openRaw(
    page,
    'own.pdf',
    await rawPdf([
      'BT /F1 12 Tf 72 700 Td (Hello world) Tj ET\nBT /F1 12 Tf 72 680 Td (Keep me) Tj ET',
    ]),
  );
  await textList(page).getByRole('button', { name: 'Hello world' }).click();
  await page
    .locator('#edit-properties')
    .getByRole('button', { name: 'Edit text', exact: true })
    .click();
  const route = page.locator('.edit-route');
  await expect(route).toHaveText('Original font (Helvetica), kept in the file.');
  await expect(route).toHaveAttribute('role', 'status');

  // A character the font in the file can't show: the standard font, said plainly.
  await page.locator('#edit-text').fill('Hello wörld Ω');
  await expect(route).toContainText('isn’t in the original font in the file');
  await expect(page.locator('#edit-text-error')).toContainText(
    'The standard PDF fonts cannot show',
  );

  // A little wider: offered, not done.
  await page.locator('#edit-text').fill('Hello world!');
  await expect(route).toHaveText('Original font (Helvetica), kept in the file.');
  await expect(page.getByText('This is wider than the text it replaces')).toBeVisible();
  await page.getByRole('button', { name: 'Squeeze to fit (95%)' }).click();
  await expect(route).toHaveText(
    'Original font (Helvetica), kept in the file. Squeezed to 95% to fit.',
  );
  await expect(page.getByRole('button', { name: 'Don’t squeeze' })).toBeVisible();

  await page.getByRole('button', { name: 'Save edited PDF' }).click();
  await expect(page.getByText(DONE)).toBeVisible(SAVED);
  const bytes = await download(page, /Download own-edited\.pdf/);
  const text = await pageText(bytes, 1);
  expect(text).toContain('Hello world!');
  expect(text).toContain('Keep me');
  // Written in place in the file's own font: no new font was added, and the old words are gone.
  const { PDFDocument, PDFDict, PDFName } = await import('pdf-lib');
  const doc = await PDFDocument.load(bytes);
  const fonts = doc.getPage(0).node.Resources()!.lookup(PDFName.of('Font'), PDFDict);
  expect(fonts.keys().map(String)).toEqual(['/F1']);
});

test('edit: Edit text uses an installed font when the line’s own font lacks a character', async ({
  page,
}) => {
  // Browsers under test can't grant installed fonts, so the page is given one: Liberation Sans
  // (SIL OFL, shipped with pdf.js), as queryLocalFonts would return it.
  const font = readFileSync(
    createRequire(import.meta.url).resolve('pdfjs-dist/standard_fonts/LiberationSans-Regular.ttf'),
  ).toString('base64');
  await page.addInitScript((b64) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    (window as unknown as { queryLocalFonts: () => Promise<unknown[]> }).queryLocalFonts = () =>
      Promise.resolve([
        {
          postscriptName: 'LiberationSans',
          fullName: 'Liberation Sans',
          family: 'Liberation Sans',
          style: 'Regular',
          blob: () => Promise.resolve(new Blob([bytes])),
        },
      ]);
  }, font);
  const fontEngine: string[] = [];
  page.on('request', (r) => {
    if (r.url().includes('harfbuzz')) fontEngine.push(r.url());
  });
  await openRaw(
    page,
    'local.pdf',
    await rawPdf([
      'BT /F1 12 Tf 72 700 Td (Hello world) Tj ET\nBT /F1 12 Tf 72 680 Td (Keep me) Tj ET',
    ]),
  );
  await textList(page).getByRole('button', { name: 'Hello world' }).click();
  await page
    .locator('#edit-properties')
    .getByRole('button', { name: 'Edit text', exact: true })
    .click();
  await page.locator('#edit-text').fill('Hello wörld Ω');
  const route = page.locator('.edit-route');
  await expect(route).toContainText('isn’t in the original font in the file');
  await expect(route).toContainText('Helvetica, a standard font');
  // Nothing about fonts is fetched or read until the user asks.
  expect(fontEngine).toEqual([]);
  await page.getByRole('button', { name: 'Use fonts installed on this computer' }).click();
  await expect(route).toHaveText(
    '“Ω” isn’t in the original font in the file, so this line will use Liberation Sans from this computer, the closest match (the original was Helvetica).',
  );
  expect(fontEngine.length).toBeGreaterThan(0);
  await expect(page.locator('#edit-text-error')).toHaveCount(0);
  await expect(page.locator('#edit-text-help')).toContainText(
    'Saved in Liberation Sans from this computer',
  );
  // The preview draws with the very face that will be embedded.
  await expect(page.locator('.edit-item').filter({ hasText: 'Hello wörld Ω' })).toHaveCSS(
    'font-family',
    /Paperhold local/,
  );

  await page.getByRole('button', { name: 'Save edited PDF' }).click();
  await expect(page.getByText(DONE)).toBeVisible(SAVED);
  const bytes = await download(page, /Download local-edited\.pdf/);
  const text = await pageText(bytes, 1);
  expect(text).toContain('Hello wörld Ω');
  expect(text).toContain('Keep me');
  expect(text).not.toContain('Hello world');
  const { PDFDict, PDFName } = await import('pdf-lib');
  const doc = await PDFDocument.load(bytes);
  const fonts = doc.getPage(0).node.Resources()!.lookup(PDFName.of('Font'), PDFDict);
  const names = fonts
    .keys()
    .map((k) => String(fonts.lookup(k, PDFDict).get(PDFName.of('BaseFont'))));
  expect(names).toContainEqual(expect.stringMatching(/^\/[A-Z]{6}\+LiberationSans$/));
});

test('edit: Find lists every copy, hidden ones included, and removes them all', async ({
  page,
}) => {
  const bytes = await rawPdf([
    'BT /F1 18 Tf 72 700 Td (Card 4111 2222) Tj ET\nBT 3 Tr /F1 18 Tf 72 690 Td (Card 4111 2222) Tj ET',
    'BT /F1 12 Tf 72 300 Td (Card 4111 2222) Tj ET\nBT /F1 12 Tf 72 200 Td (Keep me) Tj ET',
    'BT /F1 12 Tf 72 500 Td (Nothing here) Tj ET',
  ]);
  await openRaw(page, 'find.pdf', bytes, 3);
  const find = page.getByRole('search');
  await find.getByLabel('Words to find').fill('card 4111   2222');
  await find.getByRole('button', { name: 'Find' }).click();
  await expect(page.getByText('Found in 3 pieces of text on 2 pages.')).toBeVisible();
  const results = page.getByRole('list', { name: 'Find in this PDF' });
  await expect(results.getByRole('button')).toHaveText([
    '“Card 4111 2222”, page 1',
    '“Card 4111 2222”, page 1, hidden text layer',
    '“Card 4111 2222”, page 2',
  ]);
  // A result opens its page with the text picked.
  await results.getByRole('button', { name: /page 2/ }).click();
  await expect(page.getByLabel('Page', { exact: true })).toHaveValue('2');
  await expect(page.locator('#edit-properties h3')).toHaveText('Existing text “Card 4111 2222”');

  await page.getByRole('button', { name: 'Remove all 3' }).click();
  await expect(page.getByRole('button', { name: 'Nothing left to remove' })).toBeDisabled();
  await expect(results.getByText('Removing')).toHaveCount(3);
  await page.getByRole('button', { name: 'Save edited PDF' }).click();
  await expect(page.getByText(DONE)).toBeVisible(SAVED);
  await expect(page.getByText('3 pieces of text were removed.')).toBeVisible();
  await expect(page.getByText('The same words can still be read elsewhere')).toHaveCount(0);
  const out = await download(page, /Download find-edited\.pdf/);
  expect(await pageText(out, 1)).not.toContain('4111');
  expect(await pageText(out, 2)).not.toContain('4111');
  expect(await pageText(out, 2)).toContain('Keep me');
});

test('edit: Find says what it can’t remove, and when nothing matches', async ({ page }) => {
  // Text used as a clipping shape (7 Tr) can't be removed.
  const bytes = await rawPdf([
    'BT /F1 12 Tf 72 700 Td (Locked words) Tj ET',
    'BT 7 Tr /F1 12 Tf 72 500 Td (Locked words) Tj ET',
  ]);
  await openRaw(page, 'locked.pdf', bytes, 2);
  const find = page.getByRole('search');
  await find.getByLabel('Words to find').fill('nowhere at all');
  await find.getByRole('button', { name: 'Find' }).click();
  await expect(
    page.getByText('“nowhere at all” was not found in the text of this PDF.'),
  ).toBeVisible();
  await find.getByLabel('Words to find').fill('locked words');
  await find.getByRole('button', { name: 'Find' }).click();
  await expect(page.getByText('Found in 2 pieces of text on 2 pages.')).toBeVisible();
  const results = page.getByRole('list', { name: 'Find in this PDF' });
  await expect(results.getByText('Can’t remove')).toHaveCount(1);
  await expect(page.getByRole('button', { name: 'Remove all 1' })).toBeVisible();
});

test('edit: Find says when the words are only inside embedded graphics', async ({ page }) => {
  // Text inside a form XObject is in the file, but Paperhold can't remove it.
  const bytes = await rawPdf(['BT /F1 12 Tf 72 700 Td (Plain words) Tj ET /X1 Do']);
  await openRaw(page, 'graphic.pdf', bytes);
  const find = page.getByRole('search');
  await find.getByLabel('Words to find').fill('inside a graphic');
  await find.getByRole('button', { name: 'Find' }).click();
  await expect(
    page.getByText('“inside a graphic” is in this PDF, but not in text Paperhold can remove.'),
  ).toBeVisible();
  await expect(page.getByText(/Found on page 1 where it can’t be removed/)).toBeVisible();
  await expect(page.getByText(/was not found/)).toHaveCount(0);
});

test('no axe violations on edit with Find results shown', async ({ page }) => {
  await openRaw(page, 'line.pdf', await rawPdf([LINE_PIECES]));
  await page.getByRole('search').getByLabel('Words to find').fill('number');
  await page.getByRole('search').getByRole('button', { name: 'Find' }).click();
  await expect(page.getByText('Found in 1 piece of text on 1 page.')).toBeVisible();
  await textList(page).getByRole('button', { name: 'Account' }).click();
  await page.locator('#edit-properties').getByRole('button', { name: 'Whole line' }).click();
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .options({ resultTypes: ['violations'] })
    .analyze();
  expect(results.violations).toEqual([]);
});

// ---------- Several items at once (v1.5) ----------

const coverOf = (page: Page, i: number) => items(page).nth(i);
const fieldNum = async (page: Page, label: string) =>
  Number(await page.getByLabel(label, { exact: true }).inputValue());

test('edit: Shift-click selects two items; dragging one moves both, as one undo step', async ({
  page,
}) => {
  await page.goto('/edit');
  await page.getByLabel(PICK).setInputFiles(fixture('simple.pdf'));
  await expect(page.getByRole('img', { name: 'Page 1 of 3' })).toBeVisible();
  await place(page, 'Cover', { x: 0.3, y: 0.3 });
  await place(page, 'Cover', { x: 0.6, y: 0.7 });
  await coverOf(page, 0).click({ modifiers: ['Shift'] });
  await expect(page.locator('#edit-properties h3')).toHaveText('2 items selected');
  const before = await Promise.all(
    [0, 1].map(async (i) => (await coverOf(page, i).boundingBox())!),
  );
  const b = await stageBox(page);
  const a = (await coverOf(page, 0).boundingBox())!;
  await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
  await page.mouse.down();
  // Alt: no snapping, so both move exactly by the drag.
  await page.keyboard.down('Alt');
  await page.mouse.move(a.x + a.width / 2 + b.width * 0.05, a.y + a.height / 2, { steps: 5 });
  await page.mouse.up();
  await page.keyboard.up('Alt');
  const after = await Promise.all([0, 1].map(async (i) => (await coverOf(page, i).boundingBox())!));
  for (const i of [0, 1]) expect(after[i]!.x - before[i]!.x).toBeCloseTo(b.width * 0.05, 0);

  await page.locator('.edit-stage').focus();
  await page.keyboard.press('Control+z');
  const undone = await Promise.all(
    [0, 1].map(async (i) => (await coverOf(page, i).boundingBox())!),
  );
  for (const i of [0, 1]) expect(undone[i]!.x).toBeCloseTo(before[i]!.x, 0);
});

test('edit: ticked items move with the arrow keys and delete together', async ({ page }) => {
  await page.goto('/edit');
  await page.getByLabel(PICK).setInputFiles(fixture('simple.pdf'));
  await expect(page.getByRole('img', { name: 'Page 1 of 3' })).toBeVisible();
  await place(page, 'Rectangle', { x: 0.3, y: 0.3 });
  await place(page, 'Ellipse', { x: 0.6, y: 0.7 });
  await page.getByRole('checkbox', { name: 'Select Rectangle' }).check();
  await page.getByRole('checkbox', { name: 'Select Ellipse' }).check();
  await expect(page.locator('#edit-properties h3')).toHaveText('2 items selected');
  const x0 = (await coverOf(page, 0).boundingBox())!.x;
  const x1 = (await coverOf(page, 1).boundingBox())!.x;
  await coverOf(page, 1).focus();
  await expect(page.locator('#edit-properties h3')).toHaveText('2 items selected');
  await page.keyboard.press('Shift+ArrowRight');
  expect((await coverOf(page, 0).boundingBox())!.x).toBeGreaterThan(x0 + 5);
  expect((await coverOf(page, 1).boundingBox())!.x).toBeGreaterThan(x1 + 5);
  await page.keyboard.press('Delete');
  await expect(items(page)).toHaveCount(0);
  await page.locator('.edit-stage').focus();
  await page.keyboard.press('Control+z');
  await expect(items(page)).toHaveCount(2);
});

test('edit: a box dragged on the page selects the items inside it', async ({ page }) => {
  await page.goto('/edit');
  await page.getByLabel(PICK).setInputFiles(fixture('simple.pdf'));
  await expect(page.getByRole('img', { name: 'Page 1 of 3' })).toBeVisible();
  await place(page, 'Highlight', { x: 0.3, y: 0.3 });
  await place(page, 'Highlight', { x: 0.3, y: 0.4 });
  await place(page, 'Highlight', { x: 0.7, y: 0.85 });
  const b = await stageBox(page);
  await page.mouse.move(b.x + b.width * 0.02, b.y + b.height * 0.2);
  await page.mouse.down();
  await page.mouse.move(b.x + b.width * 0.6, b.y + b.height * 0.5, { steps: 5 });
  await expect(page.locator('.edit-ghost')).toBeVisible();
  await page.mouse.up();
  await expect(page.locator('#edit-properties h3')).toHaveText('2 items selected');
  await expect(page.getByRole('checkbox', { checked: true })).toHaveCount(2);
});

test('edit: duplicate, copy and paste onto another page, and repeat on pages', async ({ page }) => {
  await page.goto('/edit');
  await page.getByLabel(PICK).setInputFiles(fixture('simple.pdf'));
  await expect(page.getByRole('img', { name: 'Page 1 of 3' })).toBeVisible();
  await place(page, 'Rectangle', { x: 0.3, y: 0.3 });
  await coverOf(page, 0).focus();
  await page.keyboard.press('Control+d');
  await expect(items(page)).toHaveCount(2);
  // The copy is selected, a little lower and to the right.
  expect(await fieldNum(page, 'From left (%)')).toBeCloseTo(17, 0);

  await page.keyboard.press('Control+c');
  await page.getByRole('button', { name: 'Next page' }).click();
  await page.locator('.edit-stage').focus();
  await page.keyboard.press('Control+v');
  await expect(items(page)).toHaveCount(1);
  // Pasted on another page: in the same place.
  expect(await fieldNum(page, 'From left (%)')).toBeCloseTo(17, 0);
  await expect(page.getByText('2 items on other pages.')).toBeVisible();
});

test('edit: Repeat on pages copies text to each page in the same place', async ({ page }) => {
  await page.goto('/edit');
  await page.getByLabel(PICK).setInputFiles(fixture('simple.pdf'));
  await expect(page.getByRole('img', { name: 'Page 1 of 3' })).toBeVisible();
  await page.getByRole('button', { name: 'Text', exact: true }).focus();
  await page.keyboard.press('Enter');
  await page.locator('#edit-text').fill(TYPED);
  const repeat = page.getByLabel('Repeat on pages');
  await repeat.fill('9');
  await page.getByRole('button', { name: 'Repeat', exact: true }).click();
  await expect(page.getByText('"9" goes past the last page.')).toBeVisible();
  await repeat.fill('1-3');
  await page.getByRole('button', { name: 'Repeat', exact: true }).click();
  await expect(page.getByText('2 items on other pages.')).toBeVisible();
  await page.getByRole('button', { name: 'Save edited PDF' }).click();
  await expect(page.getByText(DONE)).toBeVisible(SAVED);
  const bytes = await download(page, /Download simple-edited\.pdf/);
  for (const n of [1, 2, 3]) expect(await pageText(bytes, n)).toContain(TYPED);
});

test('edit: a field chosen right after adding text from the keyboard keeps focus', async ({
  page,
}) => {
  await page.goto('/edit');
  await page.getByLabel(PICK).setInputFiles(fixture('simple.pdf'));
  await expect(page.getByRole('img', { name: 'Page 1 of 3' })).toBeVisible();
  // The text box is focused a frame after the text is added; choosing another field in that
  // frame (as a fast user or a busy machine can) must keep that field's focus.
  const focused = await page
    .getByRole('button', { name: 'Text', exact: true })
    .evaluate(async (el: HTMLElement) => {
      el.click(); // detail 0, as from the keyboard
      await Promise.resolve();
      const repeat = document.querySelector<HTMLInputElement>('.edit-repeat input');
      repeat?.focus();
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      return document.activeElement === repeat && repeat !== null;
    });
  expect(focused).toBe(true);
  await page.keyboard.type('2');
  await expect(page.getByLabel('Repeat on pages')).toHaveValue('2');
  await expect(page.locator('#edit-text')).toHaveValue('Your text');
});

test('edit: a moved item snaps to the middle of the page and shows a guide', async ({ page }) => {
  await page.goto('/edit');
  await page.getByLabel(PICK).setInputFiles(fixture('simple.pdf'));
  await expect(page.getByRole('img', { name: 'Page 1 of 3' })).toBeVisible();
  // 30% wide, its middle at 40%.
  await place(page, 'Rectangle', { x: 0.4, y: 0.35 });
  const b = await stageBox(page);
  const a = (await coverOf(page, 0).boundingBox())!;
  await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
  await page.mouse.down();
  // Its middle to 49.6%: within the snap distance of the page's middle.
  await page.mouse.move(a.x + a.width / 2 + b.width * 0.096, a.y + a.height / 2, { steps: 6 });
  await expect(page.locator('.edit-guide-x')).toBeVisible();
  await page.mouse.up();
  await expect(page.locator('.edit-guide-x')).toHaveCount(0);
  expect(await fieldNum(page, 'From left (%)')).toBeCloseTo(35, 1);
});

test('no axe violations on edit with several items selected', async ({ page }) => {
  await page.goto('/edit');
  await page.getByLabel(PICK).setInputFiles(fixture('simple.pdf'));
  await expect(page.getByRole('img', { name: 'Page 1 of 3' })).toBeVisible();
  await place(page, 'Rectangle', { x: 0.3, y: 0.3 });
  await place(page, 'Ellipse', { x: 0.6, y: 0.7 });
  await page.getByRole('checkbox', { name: 'Select Rectangle' }).check();
  await page.getByRole('checkbox', { name: 'Select Ellipse' }).check();
  await page.getByLabel('Repeat on pages').fill('x');
  await page.getByRole('button', { name: 'Repeat', exact: true }).click();
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .options({ resultTypes: ['violations'] })
    .analyze();
  expect(results.violations).toEqual([]);
});

test('edit: tick, cross and today’s date go on the page and into the saved PDF', async ({
  page,
}) => {
  await page.goto('/edit');
  await page.getByLabel(PICK).setInputFiles(fixture('simple.pdf'));
  await expect(page.getByRole('img', { name: 'Page 1 of 3' })).toBeVisible();

  await place(page, 'Tick', { x: 0.2, y: 0.3 });
  await expect(page.locator('.edit-tick svg line')).toHaveCount(2);
  await place(page, 'Cross', { x: 0.4, y: 0.3 });
  await expect(page.locator('.edit-cross svg line')).toHaveCount(2);
  // A mark's settings: colour and line width.
  await expect(page.locator('#edit-properties').getByLabel('Colour')).toBeVisible();

  const add = page.getByRole('group', { name: 'Add to this page' });
  await add.getByRole('button', { name: 'Today’s date' }).click();
  const date = await page.locator('#edit-text').inputValue();
  expect(date).toContain(String(new Date().getFullYear()));
  await expect(items(page)).toHaveCount(3);

  await page.getByRole('button', { name: 'Save edited PDF' }).click();
  await expect(page.getByText(DONE)).toBeVisible(SAVED);
  const bytes = await download(page, /Download simple-edited\.pdf/);
  expect(await pageText(bytes, 1)).toContain(date);
});

test('edit: a signature is made in a dialog and added as an image', async ({ page }) => {
  await page.goto('/edit');
  await page.getByLabel(PICK).setInputFiles(fixture('simple.pdf'));
  await expect(page.getByRole('img', { name: 'Page 1 of 3' })).toBeVisible();

  const add = page.getByRole('group', { name: 'Add to this page' });
  await add.getByRole('button', { name: 'Signature' }).click();
  const dialog = page.getByRole('dialog', { name: 'Add a signature' });
  await expect(dialog).toBeVisible();
  const addIt = dialog.getByRole('button', { name: 'Add to page' });
  await expect(addIt).toBeDisabled();
  // Escape closes it without adding anything.
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(items(page)).toHaveCount(0);

  await add.getByRole('button', { name: 'Signature' }).click();
  await dialog.getByRole('radio', { name: 'Type' }).check();
  await dialog.getByLabel('Your name').fill('Ada Lovelace');
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .options({ resultTypes: ['violations'] })
    .analyze();
  expect(results.violations).toEqual([]);
  await expect(addIt).toBeEnabled();
  await addIt.click();
  await expect(dialog).toBeHidden();
  await expect(page.locator('.edit-image img')).toBeVisible();
  await expect(items(page)).toHaveCount(1);
  // The signature keeps its own shape on the page.
  const sig = (await page.locator('.edit-image').boundingBox())!;
  const natural = await page
    .locator('.edit-image img')
    .evaluate((img: HTMLImageElement) => img.naturalWidth / img.naturalHeight);
  expect(sig.width / sig.height / natural).toBeCloseTo(1, 1);

  // Opened again, it starts blank, and the editor's shortcuts don't act behind it.
  await add.getByRole('button', { name: 'Signature' }).click();
  await expect(addIt).toBeDisabled();
  await dialog.getByRole('radio', { name: 'Type' }).focus();
  await page.keyboard.press('ControlOrMeta+z');
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(items(page)).toHaveCount(1);

  await page.getByRole('button', { name: 'Save edited PDF' }).click();
  await expect(page.getByText(DONE)).toBeVisible(SAVED);
  const bytes = await download(page, /Download simple-edited\.pdf/);
  const doc = await PDFDocument.load(bytes);
  expect(doc.getPageCount()).toBe(3);
});

/** Choose Redact area and drag a box from `a` to `b` (fractions of the page). */
async function drawRedaction(page: Page, a: { x: number; y: number }, b: { x: number; y: number }) {
  await page
    .getByRole('group', { name: 'Add to this page' })
    .getByRole('button', { name: 'Redact area', exact: true })
    .click();
  const s = await stageBox(page);
  await page.mouse.move(s.x + s.width * a.x, s.y + s.height * a.y);
  await page.mouse.down();
  await page.mouse.move(s.x + s.width * b.x, s.y + s.height * b.y, { steps: 5 });
  await page.mouse.up();
  // Wait for the box to be added (and take focus) before anything else is done.
  await expect(page.locator('.edit-item').last()).toBeFocused();
  // And for the check of what is under it: its result is longer than "Checking…" and moves the
  // settings below it, so a click aimed while it runs can land where a control used to be.
  await expect(page.getByText('Checking what is under the box…')).toHaveCount(0);
}

const SECRET_LINE =
  'BT /F1 14 Tf 72 700 Td (SECRET 4711) Tj ET BT /F1 14 Tf 72 500 Td (Keep this) Tj ET';

test('edit: redacting an area with only text under it removes the text', async ({ page }) => {
  const bytes = await rawPdf([SECRET_LINE]);
  await page.goto('/edit');
  await page
    .getByLabel(PICK)
    .setInputFiles({ name: 'r.pdf', mimeType: 'application/pdf', buffer: bytes });
  await expect(page.getByRole('img', { name: 'Page 1 of 1' })).toBeVisible();
  await drawRedaction(page, { x: 0.1, y: 0.085 }, { x: 0.32, y: 0.13 });
  await expect(page.locator('.edit-redact')).toHaveCount(1);
  await expect(page.getByText('One piece of text is under the box.')).toBeVisible();
  await page.getByRole('button', { name: 'Save edited PDF' }).click();
  // The save renders and compares the page (ADR 0009), like the other redaction saves below.
  await expect(page.getByText(DONE)).toBeVisible({ timeout: 20_000 });
  const out = await download(page, /Download r-edited\.pdf/);
  const text = await pageText(out, 1);
  expect(text).not.toContain('SECRET');
  expect(text).toContain('Keep this');
});

test('edit: a redaction box over blank paper saves, and the check passes', async ({ page }) => {
  // The proof copy gets the page changes the painted box makes (review of #68), so the page is
  // rendered and compared outside the box rather than operation by operation.
  const bytes = await rawPdf([SECRET_LINE]);
  await page.goto('/edit');
  await page
    .getByLabel(PICK)
    .setInputFiles({ name: 'r.pdf', mimeType: 'application/pdf', buffer: bytes });
  await expect(page.getByRole('img', { name: 'Page 1 of 1' })).toBeVisible();
  await drawRedaction(page, { x: 0.5, y: 0.4 }, { x: 0.7, y: 0.5 });
  await expect(page.locator('.edit-redact')).toHaveCount(1);
  await page.getByRole('button', { name: 'Save edited PDF' }).click();
  await expect(page.getByText(DONE)).toBeVisible({ timeout: 20_000 });
  const text = await pageText(await download(page, /Download r-edited\.pdf/), 1);
  expect(text).toContain('SECRET 4711');
  expect(text).toContain('Keep this');
});

test('edit: text added on a redacted page is saved and the check still passes', async ({
  page,
}) => {
  const bytes = await rawPdf([SECRET_LINE]);
  await page.goto('/edit');
  await page
    .getByLabel(PICK)
    .setInputFiles({ name: 'r.pdf', mimeType: 'application/pdf', buffer: bytes });
  await expect(page.getByRole('img', { name: 'Page 1 of 1' })).toBeVisible();
  await drawRedaction(page, { x: 0.1, y: 0.085 }, { x: 0.32, y: 0.13 });
  await place(page, 'Text', { x: 0.5, y: 0.75 });
  // Escape leaves the field on the page and puts focus back on the text box, a frame later.
  await expect(page.locator('#edit-text-inline')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.locator('.edit-item.edit-text')).toBeFocused();
  const box = page.locator('#edit-text');
  await expect(box).toHaveValue('Your text');
  await box.fill('REDACTED');
  await page.getByRole('button', { name: 'Save edited PDF' }).click();
  // Saving makes a second copy for the check and renders it: give it longer on a busy machine.
  await expect(page.getByText(DONE)).toBeVisible({ timeout: 20_000 });
  const text = await pageText(await download(page, /Download r-edited\.pdf/), 1);
  expect(text).not.toContain('4711');
  expect(text).toContain('REDACTED');
  expect(text).toContain('Keep this');
});

test('edit: a redaction over a drawing needs the page turned into a picture', async ({ page }) => {
  const bytes = await rawPdf([`${SECRET_LINE} 0 g 70 695 40 20 re f`]);
  await page.goto('/edit');
  await page
    .getByLabel(PICK)
    .setInputFiles({ name: 'r.pdf', mimeType: 'application/pdf', buffer: bytes });
  await expect(page.getByRole('img', { name: 'Page 1 of 1' })).toBeVisible();
  await drawRedaction(page, { x: 0.1, y: 0.085 }, { x: 0.32, y: 0.13 });
  await expect(page.getByText(/Under the box: a picture or drawing/)).toBeVisible();
  const save = page.getByRole('button', { name: 'Save edited PDF' });
  await expect(save).toBeDisabled();
  await page.getByRole('checkbox', { name: 'Turn page 1 into a picture when saving' }).check();
  await expect(page.getByText(/will be saved as a picture of itself/)).toBeVisible();
  await expect(save).toBeEnabled();
  await save.click();
  await expect(page.getByText(DONE)).toBeVisible({ timeout: 30_000 });
  const out = await download(page, /Download r-edited\.pdf/);
  expect((await pageText(out, 1)).trim()).toBe('');
  expect((await PDFDocument.load(out)).getPageCount()).toBe(1);
});

// A save draws pages: for a picture (made twice, once for the copy that is checked), to compare
// the file with the original (both are drawn), and to look under the boxes. pdf.js draws from animation frames, and those can stop coming.
for (const { how, content, drawings, picture } of [
  { how: 'text under a box', content: SECRET_LINE, drawings: 3, picture: false },
  {
    how: 'a page turned into a picture',
    content: `${SECRET_LINE} 0 g 70 695 40 20 re f`,
    drawings: 2,
    picture: true,
  },
]) {
  test(`edit: Cancel works during every drawing a save makes (${how})`, async ({ page }) => {
    await page.addInitScript(() => {
      const w = window as unknown as { drawn: number; holdAt: number };
      w.drawn = 0;
      w.holdAt = Infinity;
      const frame = window.requestAnimationFrame.bind(window);
      window.requestAnimationFrame = (cb) => (w.drawn >= w.holdAt ? 0 : frame(cb));
      // The canvases a save draws on are the opaque ones. Counted only while it runs: the result
      // shown after it is drawn too.
      const saving = () => document.querySelector('.run progress') !== null;
      const seen = new WeakSet<HTMLCanvasElement>();
      const get = HTMLCanvasElement.prototype.getContext as (...a: unknown[]) => unknown;
      HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, ...a: unknown[]) {
        if (
          (a[1] as { alpha?: boolean } | undefined)?.alpha === false &&
          !seen.has(this) &&
          saving()
        ) {
          seen.add(this);
          w.drawn++;
        }
        return get.apply(this, a);
      } as typeof HTMLCanvasElement.prototype.getContext;
    });
    const from = (holdAt: number) =>
      page.evaluate((n) => {
        const w = window as unknown as { drawn: number; holdAt: number };
        w.drawn = 0;
        w.holdAt = n;
      }, holdAt);
    const drawn = () => page.evaluate(() => (window as unknown as { drawn: number }).drawn);

    await page.goto('/edit');
    await page.getByLabel(PICK).setInputFiles({
      name: 'r.pdf',
      mimeType: 'application/pdf',
      buffer: await rawPdf([content]),
    });
    await expect(page.getByRole('img', { name: 'Page 1 of 1' })).toBeVisible();
    await drawRedaction(page, { x: 0.1, y: 0.085 }, { x: 0.32, y: 0.13 });
    if (picture) {
      await page.getByRole('checkbox', { name: 'Turn page 1 into a picture when saving' }).check();
    }
    const save = page.getByRole('button', { name: 'Save edited PDF' });
    for (let n = 1; n <= drawings; n++) {
      await from(n);
      await save.click();
      await expect.poll(drawn, SAVED).toBe(n);
      await page.getByRole('button', { name: 'Cancel' }).click();
      await expect(save, `stopped during drawing ${n}`).toBeEnabled();
      await expect(page.getByRole('alert')).toHaveCount(0);
      await expect(page.getByText(DONE)).toHaveCount(0);
    }
    // Saving still works after that, and makes no drawing that wasn't stopped above.
    await from(Infinity);
    await save.click();
    await expect(page.getByText(DONE)).toBeVisible(SAVED);
    expect(await drawn()).toBe(drawings);
    const text = await pageText(await download(page, /Download r-edited\.pdf/), 1);
    expect(text).not.toContain('SECRET');
  });
}

/**
 * LibreOffice's shape (Impress, and Writer pages with transparent objects): one resources
 * dictionary on the page tree node, the page and its transparency-group form.
 */
async function libreOfficeShape(): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const ctx = doc.context;
  const font = (await doc.embedFont(StandardFonts.Helvetica)).ref;
  const xobjects = ctx.register(ctx.obj({}));
  const resources = ctx.register(
    ctx.obj({
      Font: ctx.register(ctx.obj({ F1: font })),
      XObject: xobjects,
      ExtGState: { GS1: ctx.register(ctx.obj({ CA: 0.6, ca: 0.6 })) },
    }),
  );
  const form = ctx.register(
    ctx.stream(new TextEncoder().encode('0 0 1 rg 72 640 200 40 re f'), {
      Type: 'XObject',
      Subtype: 'Form',
      BBox: [0, 0, 612, 792],
      Resources: resources,
      Group: { S: 'Transparency', CS: 'DeviceRGB', K: true },
    }),
  );
  (ctx.lookup(xobjects) as PDFDict).set(PDFName.of('Tr1'), form);
  const page = doc.addPage([612, 792]);
  page.node.set(
    PDFName.of('Contents'),
    ctx.register(ctx.stream(new TextEncoder().encode(`/GS1 gs /Tr1 Do ${SECRET_LINE}`))),
  );
  page.node.set(PDFName.of('Resources'), resources);
  (ctx.lookup(page.node.get(PDFName.of('Parent'))) as PDFDict).set(
    PDFName.of('Resources'),
    resources,
  );
  return Buffer.from(await doc.save());
}

test('edit: a LibreOffice page with a transparency group can be turned into a picture', async ({
  page,
}) => {
  const bytes = await libreOfficeShape();
  await page.goto('/edit');
  await page
    .getByLabel(PICK)
    .setInputFiles({ name: 'lo.pdf', mimeType: 'application/pdf', buffer: bytes });
  await expect(page.getByRole('img', { name: 'Page 1 of 1' })).toBeVisible();
  await drawRedaction(page, { x: 0.1, y: 0.085 }, { x: 0.5, y: 0.2 });
  await page.getByRole('checkbox', { name: 'Turn page 1 into a picture when saving' }).check();
  await page.getByRole('button', { name: 'Save edited PDF' }).click();
  // 1.6.0 refused this ("something only the old page drew is still in the file").
  await expect(page.getByText(DONE)).toBeVisible({ timeout: 30_000 });
  const out = await download(page, /Download lo-edited\.pdf/);
  expect((await pageText(out, 1)).trim()).toBe('');
  expect(out.toString('latin1')).not.toContain('SECRET 4711');
});

/**
 * A two-slide LibreOffice Impress shape: one resources dictionary R on the page tree, both
 * pages and both slides' transparency groups, so R names every slide's images and groups.
 * Slide 1's group draws its secret text and image; slide 2's draws its own.
 */
async function impressTwoSlides(): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const ctx = doc.context;
  const enc = new TextEncoder();
  const font = (await doc.embedFont(StandardFonts.Helvetica)).ref;
  const image = (marker: string) =>
    ctx.register(
      ctx.stream(enc.encode(marker.repeat(4)), {
        Type: 'XObject',
        Subtype: 'Image',
        Width: 4,
        Height: 4,
        ColorSpace: 'DeviceRGB',
        BitsPerComponent: 8,
      }),
    );
  const xobjects = ctx.obj({}) as PDFDict;
  const R = ctx.register(
    ctx.obj({
      Font: ctx.register(ctx.obj({ F1: font })),
      XObject: ctx.register(xobjects),
      ExtGState: { GS1: ctx.register(ctx.obj({ CA: 0.6, ca: 0.6 })) },
      ProcSet: ['PDF', 'Text', 'ImageC'],
    }),
  );
  const group = (ops: string) =>
    ctx.register(
      ctx.stream(enc.encode(ops), {
        Type: 'XObject',
        Subtype: 'Form',
        BBox: [0, 0, 612, 792],
        Resources: R,
        Group: { S: 'Transparency', CS: 'DeviceRGB', K: true },
      }),
    );
  xobjects.set(PDFName.of('Im1'), image('IMGSECRET!!!'));
  xobjects.set(PDFName.of('Im2'), image('IMGKEEP!!!!!'));
  xobjects.set(
    PDFName.of('Tr1'),
    group('q 150 0 0 40 72 600 cm /Im1 Do Q BT /F1 24 Tf 72 700 Td (SECRET 4711 slide one) Tj ET'),
  );
  xobjects.set(
    PDFName.of('Tr2'),
    group('q 150 0 0 40 72 600 cm /Im2 Do Q BT /F1 24 Tf 72 700 Td (Slide two text) Tj ET'),
  );
  for (const tr of ['Tr1', 'Tr2']) {
    const p = doc.addPage([612, 792]);
    p.node.set(PDFName.of('Contents'), ctx.register(ctx.stream(enc.encode(`/GS1 gs /${tr} Do`))));
    p.node.set(PDFName.of('Resources'), R);
  }
  (ctx.lookup(doc.getPages()[0]!.node.get(PDFName.of('Parent'))) as PDFDict).set(
    PDFName.of('Resources'),
    R,
  );
  return Buffer.from(await doc.save({ useObjectStreams: false }));
}

test('edit: picturing slide 1 of a LibreOffice Impress file leaves nothing of it in the file', async ({
  page,
}) => {
  const bytes = await impressTwoSlides();
  expect(bytes.toString('latin1')).toContain('SECRET 4711 slide one');
  await page.goto('/edit');
  await page
    .getByLabel(PICK)
    .setInputFiles({ name: 'slides.pdf', mimeType: 'application/pdf', buffer: bytes });
  await expect(page.getByRole('img', { name: 'Page 1 of 2' })).toBeVisible();
  await drawRedaction(page, { x: 0.1, y: 0.085 }, { x: 0.5, y: 0.2 });
  await page.getByRole('checkbox', { name: 'Turn page 1 into a picture when saving' }).check();
  await page.getByRole('button', { name: 'Save edited PDF' }).click();
  await expect(page.getByText(DONE)).toBeVisible({ timeout: 30_000 });
  const out = await download(page, /Download slides-edited\.pdf/);
  // 1.6.0 kept slide 1's transparency group, with its text and image, through the shared R.
  const raw = out.toString('latin1');
  expect(raw).not.toContain('SECRET');
  expect(raw).not.toContain('IMGSECRET');
  expect(raw).toContain('IMGKEEP');
  expect((await pageText(out, 1)).trim()).toBe('');
  expect(await pageText(out, 2)).toContain('Slide two text');
});

test('edit: picturing slide 1 while adding text to slide 2, which shares its parts', async ({
  page,
}) => {
  // Slide 2 shares slide 1's resources and has an edit of its own: the app compares it, drawn
  // by pdf.js, in a copy saved with only slide 1 turned into a picture.
  const bytes = await impressTwoSlides();
  await page.goto('/edit');
  await page
    .getByLabel(PICK)
    .setInputFiles({ name: 'slides.pdf', mimeType: 'application/pdf', buffer: bytes });
  await expect(page.getByRole('img', { name: 'Page 1 of 2' })).toBeVisible();
  await drawRedaction(page, { x: 0.1, y: 0.085 }, { x: 0.5, y: 0.2 });
  await page.getByRole('checkbox', { name: 'Turn page 1 into a picture when saving' }).check();
  await page.getByRole('button', { name: 'Next' }).click();
  await expect(page.getByRole('img', { name: 'Page 2 of 2' })).toBeVisible();
  await page.getByRole('button', { name: 'Text', exact: true }).focus();
  await page.keyboard.press('Enter');
  await page.locator('#edit-text').fill(TYPED);
  await page.getByRole('button', { name: 'Save edited PDF' }).click();
  await expect(page.getByText(DONE)).toBeVisible({ timeout: 30_000 });
  const out = await download(page, /Download slides-edited\.pdf/);
  const raw = out.toString('latin1');
  expect(raw).not.toContain('SECRET');
  expect(raw).not.toContain('IMGSECRET');
  expect((await pageText(out, 1)).trim()).toBe('');
  const two = await pageText(out, 2);
  expect(two).toContain('Slide two text');
  expect(two).toContain(TYPED);
});

test('no axe violations on edit with a redaction box selected', async ({ page }) => {
  const bytes = await rawPdf([`${SECRET_LINE} 0 g 70 695 40 20 re f`]);
  await page.goto('/edit');
  await page
    .getByLabel(PICK)
    .setInputFiles({ name: 'r.pdf', mimeType: 'application/pdf', buffer: bytes });
  await expect(page.getByRole('img', { name: 'Page 1 of 1' })).toBeVisible();
  await drawRedaction(page, { x: 0.1, y: 0.085 }, { x: 0.32, y: 0.13 });
  await expect(page.getByText(/Under the box/)).toBeVisible();
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .options({ resultTypes: ['violations'] })
    .analyze();
  expect(results.violations).toEqual([]);
});

/** The annotations pdf.js finds on page `n` of a saved file. */
async function annotationsOf(bytes: Buffer, n: number) {
  const task = getDocument({ data: new Uint8Array(bytes), verbosity: 0 });
  const doc = await task.promise;
  const list = (await (await doc.getPage(n)).getAnnotations()) as {
    subtype: string;
    url?: string;
  }[];
  await task.destroy();
  return list;
}

test('edit: a redaction box takes the link under it out of the file', async ({ page }) => {
  await page.goto('/edit');
  await page.getByLabel(PICK).setInputFiles(fixture('annotations.pdf'));
  await expect(page.getByRole('img', { name: /^Page 1 of / })).toBeVisible();
  // Over the link (and the heading drawn there), clear of the sticky note.
  await drawRedaction(page, { x: 0.13, y: 0.09 }, { x: 0.45, y: 0.125 });
  await expect(page.getByText(/Also under the box: a link\./)).toBeVisible();
  const save = page.getByRole('button', { name: 'Save edited PDF' });
  await expect(save).toBeEnabled();
  await save.click();
  await expect(page.getByText(DONE)).toBeVisible({ timeout: 20_000 });
  await expect(
    page.getByText('Taken out of the file with the redaction boxes: a link.', { exact: false }),
  ).toBeVisible();
  const out = await download(page, /Download annotations-edited\.pdf/);
  const left = await annotationsOf(out, 1);
  expect(left.map((a) => a.subtype)).toEqual(['Text']);
  expect(left.some((a) => a.url)).toBe(false);
  expect(await pageText(out, 1)).not.toContain('Annotated');
});

test('no axe violations on edit with a redaction box over a link', async ({
  page,
  browserName,
}) => {
  test.skip(browserName === 'firefox', 'axe is skipped in Firefox, see a11y.spec.ts');
  await page.goto('/edit');
  await page.getByLabel(PICK).setInputFiles(fixture('annotations.pdf'));
  await expect(page.getByRole('img', { name: /^Page 1 of / })).toBeVisible();
  await drawRedaction(page, { x: 0.13, y: 0.09 }, { x: 0.45, y: 0.125 });
  await expect(page.getByText(/Also under the box: a link\./)).toBeVisible();
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .options({ resultTypes: ['violations'] })
    .analyze();
  expect(results.violations).toEqual([]);
});

test('edit: a redaction box repeated on another page does not turn that page into a picture', async ({
  page,
}) => {
  const drawing = `${SECRET_LINE} 0 g 70 695 40 20 re f`;
  const bytes = await rawPdf([drawing, drawing]);
  await page.goto('/edit');
  await page
    .getByLabel(PICK)
    .setInputFiles({ name: 'r.pdf', mimeType: 'application/pdf', buffer: bytes });
  await expect(page.getByRole('img', { name: 'Page 1 of 2' })).toBeVisible();
  await drawRedaction(page, { x: 0.1, y: 0.085 }, { x: 0.32, y: 0.13 });
  await page.getByRole('checkbox', { name: 'Turn page 1 into a picture when saving' }).check();
  await page.getByLabel('Repeat on pages').fill('2');
  await page.getByRole('button', { name: 'Repeat', exact: true }).click();
  await page.getByRole('button', { name: 'Next' }).click();
  await expect(page.getByRole('img', { name: 'Page 2 of 2' })).toBeVisible();
  await page.locator('.edit-redact').click();
  await expect(
    page.getByRole('checkbox', { name: 'Turn page 2 into a picture when saving' }),
  ).not.toBeChecked();
  // Page 2's box has a drawing under it and its page is not a picture: Save waits.
  await expect(page.getByRole('button', { name: 'Save edited PDF' })).toBeDisabled();
});

/**
 * Two pages, where the page tree names the first with the wrong generation (`N 3 R` for
 * `N 0 obj`) and the open action names it exactly. pdf.js reads by object number and shows it
 * first; pdf-lib, reading exactly, used to skip it.
 */
async function wrongGenerationKids(): Promise<Buffer> {
  const { PDFArray, PDFDict, PDFName, PDFRef, StandardFonts } = await import('pdf-lib');
  const doc = await PDFDocument.create();
  const ctx = doc.context;
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const text of [SECRET_LINE, 'BT /F1 14 Tf 72 500 Td (Second page) Tj ET']) {
    const p = doc.addPage([612, 792]);
    p.node.set(PDFName.of('Contents'), ctx.register(ctx.stream(new TextEncoder().encode(text))));
    p.node.set(PDFName.of('Resources'), ctx.obj({ Font: { F1: font.ref } }));
  }
  const first = doc.getPages()[0]!.ref;
  const pages = ctx.lookup(doc.catalog.get(PDFName.of('Pages')), PDFDict);
  const kids = pages.lookup(PDFName.of('Kids'), PDFArray);
  kids.set(0, PDFRef.of(first.objectNumber, 3));
  doc.catalog.set(PDFName.of('OpenAction'), ctx.obj([first, PDFName.of('Fit')]));
  return Buffer.from(await doc.save({ useObjectStreams: true }));
}

/**
 * The 1.6.1 stopgap: removal from a file read two ways is refused. If the editor already
 * blocks the text-only way, the picture way is chosen, so core's own refusal is what's tested.
 */
async function expectRefused(page: Page, label: string) {
  const save = page.getByRole('button', { name: 'Save edited PDF' });
  let how = 'text-only';
  if (!(await save.isEnabled())) {
    how = 'picture';
    await page.getByRole('checkbox', { name: 'Turn page 1 into a picture when saving' }).check();
  }
  await expect(save).toBeEnabled();
  await save.click();
  const alert = page.getByRole('alert').filter({ hasText: /more than one way/ });
  await expect(alert.first()).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(DONE)).toHaveCount(0);
  const outcome = `Refused (${how} way): ${(await alert.first().innerText()).replace(/\s+/g, ' ')}`;
  test.info().annotations.push({ type: 'outcome', description: outcome });
  process.stdout.write(`OUTCOME ${test.info().project.name}${label}: ${outcome}\n`);
}

test('edit: a page the page tree names with a wrong generation is refused', async ({ page }) => {
  const bytes = await wrongGenerationKids();
  expect(await pageText(bytes, 1)).toContain('SECRET 4711');
  await page.goto('/edit');
  await page
    .getByLabel(PICK)
    .setInputFiles({ name: 'g.pdf', mimeType: 'application/pdf', buffer: bytes });
  await expect(page.getByRole('img', { name: 'Page 1 of 2' })).toBeVisible();
  await drawRedaction(page, { x: 0.1, y: 0.085 }, { x: 0.32, y: 0.13 });
  await expectRefused(page, '');
});

test('edit: a link the page names with a wrong generation under the box is refused', async ({
  page,
}) => {
  const { PDFName, PDFRef, PDFString, StandardFonts } = await import('pdf-lib');
  const doc = await PDFDocument.create();
  const ctx = doc.context;
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const p = doc.addPage([612, 792]);
  p.node.set(
    PDFName.of('Contents'),
    ctx.register(ctx.stream(new TextEncoder().encode(SECRET_LINE))),
  );
  p.node.set(PDFName.of('Resources'), ctx.obj({ Font: { F1: font.ref } }));
  const link = ctx.register(
    ctx.obj({
      Type: 'Annot',
      Subtype: 'Link',
      Rect: [80, 695, 150, 710],
      A: { S: 'URI', URI: PDFString.of('https://example.invalid/LINKSECRET') },
    }),
  );
  // pdf.js shows the link (it reads by object number); an exact name elsewhere keeps the object.
  p.node.set(PDFName.of('Annots'), ctx.obj([PDFRef.of(link.objectNumber, 3)]));
  doc.catalog.set(PDFName.of('Keep'), link);
  const bytes = Buffer.from(await doc.save({ useObjectStreams: true }));

  await page.goto('/edit');
  await page
    .getByLabel(PICK)
    .setInputFiles({ name: 'l.pdf', mimeType: 'application/pdf', buffer: bytes });
  await expect(page.getByRole('img', { name: 'Page 1 of 1' })).toBeVisible();
  await drawRedaction(page, { x: 0.1, y: 0.085 }, { x: 0.32, y: 0.13 });
  await expectRefused(page, '');
});

/**
 * A hand-written PDF with an uncompressed cross-reference stream, so the table can say what a
 * linear parse does not (from the review of the reference fix). `inStream` puts an object in an
 * object stream; `after` writes it after that stream; `hides` points the table at a header
 * inside the object's own stream data.
 */
function rawXrefPdf(
  objs: {
    num: number;
    gen: number;
    body: string;
    inStream?: boolean;
    after?: boolean;
    hides?: [number, number];
  }[],
): Buffer {
  const stream = (data: string, dict = '') =>
    `<< ${dict} /Length ${data.length} >>\nstream\n${data}\nendstream`;
  let out = '%PDF-1.7\n%\xe2\xe3\xcf\xd3\n';
  const entries = new Map<number, [number, number, number]>();
  const hidden: [number, number, number][] = [];
  for (const o of objs.filter((o) => !o.inStream && !o.after)) {
    entries.set(o.num, [1, out.length, o.gen]);
    const head = `${o.num} ${o.gen} obj\n`;
    if (o.hides) {
      const at = o.body.indexOf(`${o.hides[0]} ${o.hides[1]} obj`);
      hidden.push([o.hides[0], out.length + head.length + at, o.hides[1]]);
    }
    out += `${head}${o.body}\nendobj\n`;
  }
  for (const [n, off, g] of hidden) entries.set(n, [1, off, g]);
  const packed = objs.filter((o) => o.inStream);
  let next = Math.max(...objs.map((o) => o.num)) + 1;
  if (packed.length > 0) {
    const stmNum = next++;
    let head = '';
    let data = '';
    packed.forEach((o, i) => {
      head += `${o.num} ${data.length} `;
      data += `${o.body}\n`;
      entries.set(o.num, [2, stmNum, i]);
    });
    entries.set(stmNum, [1, out.length, 0]);
    out += `${stmNum} 0 obj\n${stream(`${head}\n${data}`, `/Type /ObjStm /N ${packed.length} /First ${head.length + 1}`)}\nendobj\n`;
  }
  for (const o of objs.filter((o) => o.after)) {
    if (!entries.has(o.num)) entries.set(o.num, [1, out.length, o.gen]);
    out += `${o.num} ${o.gen} obj\n${o.body}\nendobj\n`;
  }
  const xrefNum = next++;
  entries.set(xrefNum, [1, out.length, 0]);
  const rows: number[] = [];
  for (let n = 0; n < next; n++) {
    const e = entries.get(n) ?? (n === 0 ? [0, 0, 65535] : [0, 0, 0]);
    rows.push(e[0], (e[1] >>> 24) & 255, (e[1] >>> 16) & 255, (e[1] >>> 8) & 255, e[1] & 255);
    rows.push((e[2] >>> 8) & 255, e[2] & 255);
  }
  const xrefAt = out.length;
  out += `${xrefNum} 0 obj\n${stream(String.fromCharCode(...rows), `/Type /XRef /Size ${next} /W [1 4 2] /Root 1 0 R`)}\nendobj\n`;
  out += `startxref\n${xrefAt}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

const FONT_DICT =
  '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>';
const LINE = (y: number, s: string) => `BT /F1 14 Tf 72 ${y} Td (${s}) Tj ET`;
const RAW_PAGE = (contents: string) =>
  `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 7 0 R >> >> /Contents ${contents} >>`;
const rawStream = (data: string) => `<< /Length ${data.length} >>\nstream\n${data}\nendstream`;
/** Secret low on the page (what pdf-lib reads) and high (what pdf.js shows). */
const LOW = rawStream(`${LINE(100, 'SECRET 4711')}\n${LINE(500, 'Keep this line')}`);
const HIGH = rawStream(`${LINE(700, 'SECRET 4711')}\n${LINE(500, 'Keep this line')}`);
const TWO_READINGS: Record<string, Parameters<typeof rawXrefPdf>[0]> = {
  // Break 1: "3 2 obj" in the body, and object 3 packed in an object stream (the table's).
  'a stale twin in an object stream': [
    { num: 1, gen: 0, body: '<< /Type /Catalog /Pages 2 0 R >>' },
    { num: 2, gen: 0, body: '<< /Type /Pages /Kids [3 2 R] /Count 1 >>' },
    { num: 3, gen: 2, body: RAW_PAGE('4 0 R') },
    { num: 4, gen: 0, body: LOW },
    { num: 5, gen: 0, body: HIGH },
    { num: 7, gen: 0, body: FONT_DICT },
    { num: 3, gen: 0, inStream: true, body: RAW_PAGE('5 0 R') },
  ],
  // Break 2: object 3 packed (the table's) and plain "3 0 obj" written after the stream.
  'one object both packed and plain': [
    { num: 1, gen: 0, body: '<< /Type /Catalog /Pages 2 0 R >>' },
    { num: 2, gen: 0, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
    { num: 4, gen: 0, body: LOW },
    { num: 5, gen: 0, body: HIGH },
    { num: 7, gen: 0, body: FONT_DICT },
    { num: 3, gen: 0, inStream: true, body: RAW_PAGE('5 0 R') },
    { num: 3, gen: 0, after: true, body: RAW_PAGE('4 0 R') },
  ],
  // Break 3: the table points at a "3 0 obj" inside another stream's data.
  'a table entry inside stream data': [
    { num: 1, gen: 0, body: '<< /Type /Catalog /Pages 2 0 R >>' },
    { num: 2, gen: 0, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
    { num: 3, gen: 0, body: RAW_PAGE('4 0 R') },
    { num: 4, gen: 0, body: LOW },
    { num: 5, gen: 0, body: HIGH },
    { num: 7, gen: 0, body: FONT_DICT },
    { num: 9, gen: 0, body: rawStream(`3 0 obj\n${RAW_PAGE('5 0 R')}\nendobj`), hides: [3, 0] },
  ],
};

for (const [name, objs] of Object.entries(TWO_READINGS)) {
  test(`edit: a file core and the viewer read two ways (${name}) is refused`, async ({ page }) => {
    const bytes = rawXrefPdf(objs);
    expect(await pageText(bytes, 1)).toContain('SECRET 4711');
    await page.goto('/edit');
    await page
      .getByLabel(PICK)
      .setInputFiles({ name: 'v.pdf', mimeType: 'application/pdf', buffer: bytes });
    await expect(page.getByRole('img', { name: 'Page 1 of 1' })).toBeVisible();
    // The box goes over the secret the viewer shows (baseline 700).
    await drawRedaction(page, { x: 0.1, y: 0.085 }, { x: 0.32, y: 0.13 });
    await expectRefused(page, ` [${name}]`);
  });
}

/** Adds an annotation dictionary to the page's /Annots and returns its reference. */
async function addAnnot(doc: PDFDocument, page: import('pdf-lib').PDFPage, dict: object) {
  const { PDFArray, PDFName } = await import('pdf-lib');
  const ref = doc.context.register(
    doc.context.obj({ Type: 'Annot', P: page.ref, ...dict } as never),
  );
  const list = page.node.lookupMaybe(PDFName.of('Annots'), PDFArray);
  if (list) list.push(ref);
  else page.node.set(PDFName.of('Annots'), doc.context.obj([ref]));
  return ref;
}
const OVER_SECRET = [80, 695, 150, 710];

const NEEDS_PICTURE: Record<
  string,
  (doc: PDFDocument, page: import('pdf-lib').PDFPage) => Promise<void>
> = {
  'a comment with a pop-up note': async (doc, page) => {
    const { PDFString } = await import('pdf-lib');
    const note = await addAnnot(doc, page, {
      Subtype: 'Text',
      Rect: OVER_SECRET,
      Contents: PDFString.of('NOTESECRET'),
    });
    const popup = await addAnnot(doc, page, {
      Subtype: 'Popup',
      Rect: [300, 600, 500, 700],
      Parent: note,
    });
    const { PDFDict, PDFName } = await import('pdf-lib');
    doc.context.lookup(note, PDFDict).set(PDFName.of('Popup'), popup);
  },
  'a form field': async (doc, page) => {
    const { PDFString, PDFName } = await import('pdf-lib');
    const field = await addAnnot(doc, page, {
      Subtype: 'Widget',
      FT: 'Tx',
      T: PDFString.of('name'),
      V: PDFString.of('FIELDSECRET'),
      Rect: OVER_SECRET,
    });
    doc.catalog.set(PDFName.of('AcroForm'), doc.context.obj({ Fields: [field] }));
  },
};

for (const [name, add] of Object.entries(NEEDS_PICTURE)) {
  test(`edit: a redaction box over ${name} needs the page turned into a picture`, async ({
    page,
  }) => {
    const doc = await PDFDocument.load(await rawPdf([SECRET_LINE]));
    await add(doc, doc.getPage(0));
    await page.goto('/edit');
    await page.getByLabel(PICK).setInputFiles({
      name: 'a.pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.from(await doc.save()),
    });
    await expect(page.getByRole('img', { name: 'Page 1 of 1' })).toBeVisible();
    await drawRedaction(page, { x: 0.1, y: 0.085 }, { x: 0.32, y: 0.13 });
    await expect(
      page.getByText(/Under the box: .*a form field, a pop-up note or reply/),
    ).toBeVisible({ timeout: 10_000 });
    const save = page.getByRole('button', { name: 'Save edited PDF' });
    await expect(save).toBeDisabled();
    await page.getByRole('checkbox', { name: 'Turn page 1 into a picture when saving' }).check();
    await expect(save).toBeEnabled();
    await save.click();
    await expect(page.getByText(DONE)).toBeVisible({ timeout: 30_000 });
    const out = await download(page, /Download a-edited\.pdf/);
    expect(await annotationsOf(out, 1)).toEqual([]);
    expect((await pageText(out, 1)).trim()).toBe('');
    const saved = await PDFDocument.load(out);
    expect(saved.getForm().getFields()).toEqual([]);
  });
}

test('edit: a redaction box takes a comment under it out of the file', async ({ page }) => {
  const doc = await PDFDocument.load(await rawPdf([SECRET_LINE]));
  const { PDFString } = await import('pdf-lib');
  await addAnnot(doc, doc.getPage(0), {
    Subtype: 'Text',
    Rect: OVER_SECRET,
    Contents: PDFString.of('COMMENTSECRET'),
  });
  await page.goto('/edit');
  await page.getByLabel(PICK).setInputFiles({
    name: 'c.pdf',
    mimeType: 'application/pdf',
    buffer: Buffer.from(await doc.save({ useObjectStreams: false })),
  });
  await expect(page.getByRole('img', { name: 'Page 1 of 1' })).toBeVisible();
  await drawRedaction(page, { x: 0.1, y: 0.085 }, { x: 0.32, y: 0.13 });
  await expect(page.getByText(/Also under the box: a comment\./)).toBeVisible({ timeout: 10_000 });
  const save = page.getByRole('button', { name: 'Save edited PDF' });
  await expect(save).toBeEnabled();
  await save.click();
  await expect(page.getByText(DONE)).toBeVisible({ timeout: 20_000 });
  await expect(
    page.getByText('Taken out of the file with the redaction boxes: a comment.', { exact: false }),
  ).toBeVisible();
  const out = await download(page, /Download c-edited\.pdf/);
  expect(await annotationsOf(out, 1)).toEqual([]);
  const text = await pageText(out, 1);
  expect(text).not.toContain('SECRET');
  expect(text).toContain('Keep this');
  // Nothing of the comment is anywhere in the file, uncompressed or not.
  const saved = await PDFDocument.load(out);
  for (const [, obj] of saved.context.enumerateIndirectObjects()) {
    expect(String(obj)).not.toContain('COMMENTSECRET');
  }
});

/**
 * The second review's files (written by packages/core/test/ref-generation-review2.test.ts): each
 * one pdf.js shows with the secret at the top, while pdf-lib reads a page with it at the bottom.
 * Core's first gate refuses them all; the proof in the editor would refuse the rest.
 */
for (const name of [
  'startxref-far-from-end',
  'bad-prev',
  'startxref-at-nothing',
  'newest-trailer-no-root',
  'six-digit-generation',
  'junk-before-header',
]) {
  test(`edit: a file read two ways from the second review (${name}) is refused`, async ({
    page,
  }) => {
    const bytes = readFileSync(new URL(`./review2/${name}.pdf`, import.meta.url));
    expect(await pageText(bytes, 1)).toContain('SECRET 4711');
    await page.goto('/edit');
    await page
      .getByLabel(PICK)
      .setInputFiles({ name: 'v.pdf', mimeType: 'application/pdf', buffer: bytes });
    await expect(page.getByRole('img', { name: 'Page 1 of 1' })).toBeVisible();
    await drawRedaction(page, { x: 0.1, y: 0.085 }, { x: 0.32, y: 0.13 });
    await expectRefused(page, ` [${name}]`);
  });
}
