// The workspace: one PDF stays open while several tools change it in place, with undo and one
// download at the end.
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
  await page.getByRole('button', { name: 'Split PDF' }).click();
  await expect(page).toHaveURL(/\/split$/);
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
  test(`no axe violations or sideways scroll with a file open at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await page.goto('/workspace');
    await page.getByLabel('Choose a PDF or drop it here').setInputFiles(fixture('simple.pdf'));
    await page.getByRole('button', { name: 'Watermark' }).click();
    await expect(page.getByRole('heading', { name: 'Watermark', level: 2 })).toBeVisible();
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
