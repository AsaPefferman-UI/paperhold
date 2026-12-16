// Large PDFs for the /edit timing check (plan item C1). Generated when the check runs and
// cached in this checkout's node_modules/.cache (gitignored), never committed: one is ~200 MB.
//   - text-heavy: 500 pages, 50 lines of Helvetica each, every line its own BT..ET.
//   - thousand-pages: the same, 1,000 pages.
//   - image-heavy: ~200 MB of full-page 300 dpi JPEG "scans" (noise on a gradient, so they
//     compress badly, like real scans do) with one caption line of real text per page.
// Run directly to (re)generate: node apps/web/e2e/perf/large-files.ts
import { existsSync, mkdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { chromium } from '@playwright/test';

/** Bump when a generator changes, so a stale cached file is not measured. */
const VERSION = 1;
// In this checkout, not the shared OS temp folder, where another user could plant the file.
const DIR = join(import.meta.dirname, '../../../../node_modules/.cache/paperhold-perf');
const MB = 1024 * 1024;

export const TEXT_PAGES = 500;
export const THOUSAND_PAGES = 1000;
export const TEXT_LINES = 50;
export const IMAGE_TARGET_BYTES = 200 * MB;

const WORDS =
  'invoice account balance payment schedule quarterly statement reference customer address total amount due within thirty days of receipt please remit'.split(
    ' ',
  );

/** Deterministic pseudo-random words, so every run measures the same bytes. */
function line(seed: number): string {
  let s = seed >>> 0 || 1;
  const out: string[] = [];
  while (out.join(' ').length < 85) {
    s = (s * 1103515245 + 12345) >>> 0;
    out.push(WORDS[s % WORDS.length]!);
  }
  return out.join(' ');
}

async function textHeavy(pages = TEXT_PAGES): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.setCreationDate(new Date('2024-01-01T00:00:00Z'));
  doc.setModificationDate(new Date('2024-01-01T00:00:00Z'));
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let p = 1; p <= pages; p++) {
    const page = doc.addPage([612, 792]);
    page.drawText(`Page ${p} heading`, { x: 54, y: 750, size: 16, font });
    for (let l = 0; l < TEXT_LINES; l++) {
      page.drawText(line(p * 1000 + l), { x: 54, y: 725 - l * 13.5, size: 10, font });
    }
  }
  return doc.save({ useObjectStreams: true });
}

/** Distinct 300 dpi letter-size JPEGs, drawn by a real browser. */
async function scans(count: number): Promise<Uint8Array[]> {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 2550, height: 3300 } });
    const out: Uint8Array[] = [];
    for (let i = 0; i < count; i++) {
      await page.setContent('<body style="margin:0"><canvas width="2550" height="3300"></canvas>');
      await page.evaluate((seed) => {
        const c = document.querySelector('canvas')!;
        const g = c.getContext('2d')!;
        const img = g.createImageData(c.width, c.height);
        let s = seed;
        for (let k = 0; k < img.data.length; k += 4) {
          s = (s * 1103515245 + 12345) >>> 0;
          const y = Math.floor(k / 4 / c.width);
          const base = 200 - (y / c.height) * 80;
          img.data[k] = base + (s & 31);
          img.data[k + 1] = base + ((s >> 5) & 31);
          img.data[k + 2] = base + ((s >> 10) & 31);
          img.data[k + 3] = 255;
        }
        g.putImageData(img, 0, 0);
      }, i + 1);
      out.push(await page.screenshot({ type: 'jpeg', quality: 85 }));
    }
    return out;
  } finally {
    await browser.close();
  }
}

async function imageHeavy(): Promise<Uint8Array> {
  const jpegs = await scans(6);
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  let total = 0;
  for (let p = 0; total < IMAGE_TARGET_BYTES; p++) {
    const bytes = jpegs[p % jpegs.length]!;
    const img = await doc.embedJpg(bytes);
    const page = doc.addPage([612, 792]);
    page.drawImage(img, { x: 0, y: 0, width: 612, height: 792 });
    page.drawText(`Scanned page ${p + 1}`, { x: 54, y: 760, size: 14, font });
    total += bytes.length;
  }
  return doc.save({ useObjectStreams: true });
}

const MAKERS = {
  'text-heavy': () => textHeavy(),
  'thousand-pages': () => textHeavy(THOUSAND_PAGES),
  'image-heavy': imageHeavy,
} as const;
export type LargeFile = keyof typeof MAKERS;

/** Path of the generated file, made on first use. */
export async function largeFile(name: LargeFile): Promise<string> {
  mkdirSync(DIR, { recursive: true });
  const path = join(DIR, `${name}-v${VERSION}.pdf`);
  if (!existsSync(path)) {
    const tmp = `${path}.${process.pid}.part`;
    writeFileSync(tmp, await MAKERS[name](), { flag: 'wx' });
    renameSync(tmp, path);
  }
  return path;
}

if (import.meta.main) {
  for (const name of Object.keys(MAKERS) as LargeFile[]) {
    const path = await largeFile(name);
    console.info(`${name}: ${path} (${(statSync(path).size / MB).toFixed(1)} MB)`);
  }
}
