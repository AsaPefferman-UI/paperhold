import { unzipSync } from 'fflate';
import { PDFDocument } from 'pdf-lib';
import { readFileSync, statSync } from 'node:fs';
import type { Page } from '@playwright/test';
import { expect, fixture, photo, test } from './fixtures.ts';

const DONE = 'Done on this device. Nothing was uploaded.';

async function download(page: Page, name: RegExp): Promise<Buffer> {
  const pending = page.waitForEvent('download');
  await page.getByRole('link', { name }).click();
  return readFileSync(await (await pending).path());
}

test('images to PDF: JPG, PNG and browser-decoded BMP and GIF, EXIF-rotated photo upright', async ({
  page,
}) => {
  await page.goto('/images-to-pdf');
  await page
    .getByLabel('Choose images or drop them here')
    .setInputFiles([
      fixture('photo.jpg'),
      fixture('graphic.png'),
      fixture('gradient.bmp'),
      fixture('pixel.gif'),
      fixture('photo-exif-rotated.jpg'),
    ]);
  await expect(
    page.getByRole('list', { name: 'Images, in page order' }).getByRole('listitem'),
  ).toHaveCount(5);
  await page.getByLabel('Page size').selectOption('a4');
  await page.getByRole('button', { name: 'Convert 5 images to PDF' }).click();
  await expect(page.getByText(DONE)).toBeVisible();
  const pdf = await PDFDocument.load(await download(page, /Download images\.pdf/));
  expect(pdf.getPageCount()).toBe(5);
  const first = pdf.getPage(0);
  const last = pdf.getPage(4);
  expect(first.getWidth()).toBeGreaterThan(first.getHeight()); // landscape photo
  expect(last.getWidth()).toBeLessThan(last.getHeight()); // EXIF orientation 6 -> portrait
});

/** Colours at the middle of the four quarters of a one-page PDF, as this browser draws it. */
async function quarters(page: Page, pdf: Buffer): Promise<number[][]> {
  await page.goto('/pdf-to-images');
  await page
    .getByLabel('Choose a PDF or drop it here')
    .setInputFiles({ name: 'photo.pdf', mimeType: 'application/pdf', buffer: pdf });
  await page.getByLabel('Resolution').selectOption('72');
  await page.getByRole('button', { name: 'Convert to images' }).click();
  await expect(page.getByText(DONE)).toBeVisible();
  const png = await download(page, /^Download/);
  return page.evaluate(
    async (bytes) => {
      const bitmap = await createImageBitmap(new Blob([new Uint8Array(bytes)]));
      const canvas = document.createElement('canvas'); // the WebKit under test has no OffscreenCanvas
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      const ctx = canvas.getContext('2d')!;
      ctx.drawImage(bitmap, 0, 0);
      return [
        [1, 1],
        [3, 1],
        [1, 3],
        [3, 3],
      ].map(([x, y]) => [
        ...ctx
          .getImageData((bitmap.width * x!) / 4, (bitmap.height * y!) / 4, 1, 1)
          .data.slice(0, 3),
      ]);
    },
    [...png],
  );
}

function expectColours(found: number[][], wanted: number[][], within: number) {
  const off = found.flatMap((c, i) => c.map((v, k) => Math.abs(v - wanted[i]![k]!)));
  expect(Math.max(...off), JSON.stringify(found)).toBeLessThanOrEqual(within);
}

async function convertPhoto(page: Page, file: string) {
  await page.goto('/images-to-pdf');
  await page.getByLabel('Choose images or drop them here').setInputFiles(file);
  await page.getByRole('button', { name: 'Convert 1 image to PDF' }).click();
}

test('images to PDF: a HEIC photo, decoded by our own decoder', async ({ page }) => {
  await convertPhoto(page, photo('four-colours.heic'));
  await expect(page.getByText(DONE)).toBeVisible();
  const pdf = await download(page, /Download images\.pdf/);
  expect((await PDFDocument.load(pdf)).getPage(0).getSize()).toEqual({ width: 480, height: 360 });
  // The file doesn't say how its colours were stored, so decoders differ a little.
  const colours = [
    [220, 0, 0],
    [0, 200, 0],
    [0, 0, 230],
    [240, 240, 240],
  ];
  expectColours(await quarters(page, pdf), colours, 40);
});

test('Firefox runs with its colour management on, as people have it', async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== 'firefox', 'A setting of the Firefox project');
  await page.goto('/images-to-pdf');
  const green = await page.evaluate(
    async (bytes) => {
      const bitmap = await createImageBitmap(
        new Blob([new Uint8Array(bytes)], { type: 'image/avif' }),
      );
      const canvas = document.createElement('canvas');
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      const ctx = canvas.getContext('2d')!;
      ctx.drawImage(bitmap, 0, 0);
      return [...ctx.getImageData((bitmap.width * 3) / 4, (bitmap.height * 3) / 4, 1, 1).data];
    },
    [...readFileSync(photo('p3-turned.avif'))],
  );
  // The square's blue is 23 once its colour profile is applied, and 60 if that is left out.
  expect(green[2], JSON.stringify(green)).toBeLessThan(42);
});

const AVIFS: Record<string, number[][]> = {
  'p3-turned.avif': [
    [6, 58, 209],
    [220, 0, 0],
    [236, 236, 236],
    [0, 185, 23],
  ],
  'turned-mirrored.avif': [
    [235, 235, 235],
    [40, 180, 60],
    [30, 60, 200],
    [200, 40, 30],
  ],
};
for (const [name, colours] of Object.entries(AVIFS)) {
  test(`images to PDF: ${name}, upright and in its own colours`, async ({ page, browserName }) => {
    await convertPhoto(page, photo(name));
    const reads = await page.evaluate(
      (bytes) =>
        createImageBitmap(new Blob([new Uint8Array(bytes)], { type: 'image/avif' })).then(
          () => true,
          () => false,
        ),
      [...readFileSync(photo(name))],
    );
    // Safari reads AVIF, but Playwright's WebKit may be built without it.
    if (browserName !== 'webkit') expect(reads).toBe(true);
    if (!reads) {
      await expect(page.getByRole('alert')).toContainText(
        `${name}: This browser cannot read AVIF images.`,
      );
      return;
    }
    await expect(page.getByText(DONE)).toBeVisible();
    const pdf = await download(page, /Download images\.pdf/);
    expect((await PDFDocument.load(pdf)).getPage(0).getSize()).toEqual({ width: 90, height: 120 });
    // Close enough to tell the profile was applied exactly once.
    expectColours(await quarters(page, pdf), colours, 12);
  });
}

test('images to PDF: a fake image gets a friendly error', async ({ page }) => {
  await page.goto('/images-to-pdf');
  await page.getByLabel('Choose images or drop them here').setInputFiles({
    name: 'holiday.heic',
    mimeType: 'image/heic',
    buffer: Buffer.from('not really an image'),
  });
  await page.getByRole('button', { name: 'Convert 1 image to PDF' }).click();
  await expect(page.getByRole('alert')).toContainText('holiday.heic');
});

test('PDF to images: pages as a zip of PNGs', async ({ page }) => {
  await page.goto('/pdf-to-images');
  await page.getByLabel('Choose a PDF or drop it here').setInputFiles(fixture('simple.pdf'));
  await page.getByLabel('Resolution').selectOption('72');
  await page.getByRole('button', { name: 'Convert to images' }).click();
  await expect(page.getByText(DONE)).toBeVisible();
  const zip = unzipSync(new Uint8Array(await download(page, /Download simple-images\.zip/)));
  expect(Object.keys(zip)).toEqual(['simple-page-1.png', 'simple-page-2.png', 'simple-page-3.png']);
  expect([...zip['simple-page-1.png']!.subarray(1, 4)]).toEqual([0x50, 0x4e, 0x47]);
});

test('PDF to images: one page as JPG', async ({ page }) => {
  await page.goto('/pdf-to-images');
  await page.getByLabel('Choose a PDF or drop it here').setInputFiles(fixture('simple.pdf'));
  await page.getByLabel('Format').selectOption('jpeg');
  await page.getByLabel('Only these pages (optional)').fill('2');
  await page.getByRole('button', { name: 'Convert to images' }).click();
  const jpg = await download(page, /Download simple-page-2\.jpg/);
  expect([...jpg.subarray(0, 3)]).toEqual([0xff, 0xd8, 0xff]);
});

test('compress: image-heavy PDF gets much smaller and stays valid', async ({ page }) => {
  await page.goto('/compress');
  await page.getByLabel('Choose a PDF or drop it here').setInputFiles(fixture('images.pdf'));
  await page.getByLabel(/Balanced/).check();
  await page.getByRole('button', { name: 'Compress PDF' }).click();
  await expect(page.getByText(DONE)).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole('status').filter({ hasText: '% smaller' })).toBeVisible();
  const out = await download(page, /Download images-compressed\.pdf/);
  expect(out.length).toBeLessThan(statSync(fixture('images.pdf')).size * 0.3);
  expect((await PDFDocument.load(out)).getPageCount()).toBe(2);
});

test('compress: an encrypted PDF explains what to do', async ({ page }) => {
  await page.goto('/compress');
  await page.getByLabel('Choose a PDF or drop it here').setInputFiles(fixture('encrypted.pdf'));
  await page.getByRole('button', { name: 'Compress PDF' }).click();
  await expect(page.getByRole('alert')).toContainText('password-protected');
});
