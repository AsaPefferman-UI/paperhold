// Large PDFs for the /edit timing check (plan item C1). Generated when the check runs and
// cached in this checkout's node_modules/.cache (gitignored), never committed: one is ~200 MB.
//   - text-heavy: 500 pages, 50 lines of Helvetica each, every line its own BT..ET.
//   - thousand-pages: the same, 1,000 pages.
//   - image-heavy: ~200 MB of full-page 300 dpi JPEG "scans" (noise on a gradient, so they
//     compress badly, like real scans do) with one caption line of real text per page.
//   - shared-heavy: LibreOffice Impress's shape, large: 500 pages, one resources dictionary on
//     the page tree and every page, naming every page's font and picture; 50 lines of text and
//     a 256 x 256 picture of its own on each page. Turning one page into a picture changes that
//     dictionary, so the app compares every other page before and after.
// Run directly to (re)generate: node apps/web/e2e/perf/large-files.ts
import { existsSync, mkdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PDFDict, PDFDocument, PDFName, StandardFonts } from 'pdf-lib';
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

async function sharedHeavy(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.setCreationDate(new Date('2024-01-01T00:00:00Z'));
  doc.setModificationDate(new Date('2024-01-01T00:00:00Z'));
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const ctx = doc.context;
  const xobjects = ctx.register(ctx.obj({}));
  const shared = ctx.register(ctx.obj({ Font: { F1: font.ref }, XObject: xobjects }));
  const enc = new TextEncoder();
  for (let p = 1; p <= TEXT_PAGES; p++) {
    const px = new Uint8Array(256 * 256 * 3);
    for (let i = 0; i < px.length; i++) px[i] = (i * 7 + p * 31 + ((i / 768) | 0)) & 255;
    const img = ctx.register(
      ctx.flateStream(px, {
        Type: 'XObject',
        Subtype: 'Image',
        Width: 256,
        Height: 256,
        ColorSpace: 'DeviceRGB',
        BitsPerComponent: 8,
      }),
    );
    ctx.lookup(xobjects, PDFDict).set(PDFName.of(`Im${p}`), img);
    const ops = [`BT /F1 16 Tf 54 750 Td (Page ${p} heading) Tj ET`];
    for (let l = 0; l < TEXT_LINES; l++) {
      ops.push(`BT /F1 10 Tf 54 ${725 - l * 13.5} Td (${line(p * 1000 + l)}) Tj ET`);
    }
    ops.push(`q 120 0 0 120 440 40 cm /Im${p} Do Q`);
    const page = doc.addPage([612, 792]);
    page.node.set(
      PDFName.of('Contents'),
      ctx.register(ctx.flateStream(enc.encode(ops.join('\n')))),
    );
    page.node.set(PDFName.of('Resources'), shared);
  }
  ctx
    .lookup(doc.getPages()[0]!.node.get(PDFName.of('Parent')), PDFDict)
    .set(PDFName.of('Resources'), shared);
  return doc.save({ useObjectStreams: true });
}

const MAKERS = {
  'text-heavy': () => textHeavy(),
  'thousand-pages': () => textHeavy(THOUSAND_PAGES),
  'image-heavy': imageHeavy,
  'shared-heavy': sharedHeavy,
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
