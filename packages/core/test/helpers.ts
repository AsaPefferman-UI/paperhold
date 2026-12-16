// Independent verification of outputs: re-open with pdf.js (a different parser than pdf-lib) and qpdf.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { expect } from 'vitest';
import { qpdfCheck } from './qpdf.ts';
import type { OpContext } from '../src/protocol.ts';

export const noopCtx: OpContext = { progress: () => {} };

export function openWithPdfjs(bytes: Uint8Array, password?: string) {
  return getDocument({
    data: bytes.slice(),
    ...(password ? { password } : {}),
    useSystemFonts: false,
    disableFontFace: true,
    verbosity: 0,
  });
}

export async function pageTexts(bytes: Uint8Array, password?: string): Promise<string[]> {
  const task = openWithPdfjs(bytes, password);
  const doc = await task.promise;
  const texts: string[] = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const content = await (await doc.getPage(i)).getTextContent();
    texts.push(content.items.map((it) => ('str' in it ? it.str : '')).join(' '));
  }
  await task.destroy();
  return texts;
}

/** Asserts the output is a structurally valid PDF per qpdf and pdf.js, and returns its page count. */
export async function expectValidPdf(bytes: Uint8Array): Promise<number> {
  const check = await qpdfCheck(bytes);
  expect(check.code, `qpdf --check failed: ${check.stderr}`).toBe(0);
  const task = openWithPdfjs(bytes);
  const n = (await task.promise).numPages;
  await task.destroy();
  return n;
}

const pdfjsRoot = new URL('../node_modules/pdfjs-dist/', import.meta.url);

/**
 * pdf.js loads its qcms build with a synchronous XMLHttpRequest, which Node lacks. This stand-in
 * serves local files only, for tests.
 */
function installSyncFileXhr() {
  const g = globalThis as { XMLHttpRequest?: unknown };
  g.XMLHttpRequest ??= class {
    url = '';
    response: ArrayBuffer | null = null;
    responseType = '';
    open(_method: string, url: string) {
      this.url = url;
    }
    send() {
      const file = readFileSync(this.url);
      this.response = file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength);
    }
  };
}

/**
 * Render one page to RGBA pixels with pdf.js + @napi-rs/canvas (for golden tests).
 * `colourManaged` loads pdf.js's qcms build so /ICCBased images are converted to sRGB.
 */
export async function renderPage(
  bytes: Uint8Array,
  pageNumber = 1,
  scale = 0.5,
  colourManaged = false,
): Promise<{ width: number; height: number; data: Uint8ClampedArray; png: Uint8Array }> {
  const dir = (name: string) => fileURLToPath(new URL(name, pdfjsRoot)).replaceAll('\\', '/');
  if (colourManaged) installSyncFileXhr();
  const task = getDocument({
    data: bytes.slice(),
    standardFontDataUrl: dir('standard_fonts/'),
    ...(colourManaged ? { wasmUrl: dir('wasm/'), useWorkerFetch: true } : {}),
    verbosity: 0,
  });
  const doc = await task.promise;
  const page = await doc.getPage(pageNumber);
  const viewport = page.getViewport({ scale });
  const { createCanvas } = await import('@napi-rs/canvas');
  const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
  const context = canvas.getContext('2d');
  await page.render({
    canvas: canvas as unknown as HTMLCanvasElement,
    canvasContext: context as unknown as CanvasRenderingContext2D,
    viewport,
  }).promise;
  const image = context.getImageData(0, 0, canvas.width, canvas.height);
  const png = new Uint8Array(await canvas.encode('png'));
  await task.destroy();
  return { width: canvas.width, height: canvas.height, data: image.data, png };
}

/**
 * Compare a rendered page with a stored golden PNG. Set UPDATE_GOLDEN=1 to (re)write goldens.
 * Fails when more than `tolerance` of pixels differ by more than 32 on any channel.
 */
export async function expectMatchesGolden(
  rendered: { width: number; height: number; data: Uint8ClampedArray; png: Uint8Array },
  name: string,
  tolerance = 0.01,
): Promise<void> {
  const path = fileURLToPath(new URL(`./golden/${name}.png`, import.meta.url));
  if (process.env.UPDATE_GOLDEN || !existsSync(path)) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, rendered.png);
    if (!process.env.UPDATE_GOLDEN && process.env.CI) throw new Error(`Missing golden ${name}`);
    return;
  }
  const { loadImage, createCanvas } = await import('@napi-rs/canvas');
  const img = await loadImage(readFileSync(path));
  expect([img.width, img.height], `${name} size`).toEqual([rendered.width, rendered.height]);
  const c = createCanvas(img.width, img.height);
  const ctx = c.getContext('2d');
  ctx.drawImage(img, 0, 0);
  const golden = ctx.getImageData(0, 0, img.width, img.height).data;
  let diff = 0;
  for (let i = 0; i < golden.length; i += 4) {
    if (
      Math.abs(golden[i]! - rendered.data[i]!) > 32 ||
      Math.abs(golden[i + 1]! - rendered.data[i + 1]!) > 32 ||
      Math.abs(golden[i + 2]! - rendered.data[i + 2]!) > 32
    ) {
      diff++;
    }
  }
  expect(diff / (golden.length / 4), `${name} differing pixel ratio`).toBeLessThanOrEqual(
    tolerance,
  );
}

/** pdf.js's reading of every page (the removal proof's input), as the editor gathers it. */
export async function proofReadings(
  bytes: Uint8Array,
): Promise<import('../src/proof.ts').PageReading[]> {
  const { readPage } = await import('../src/proof.ts');
  const task = openWithPdfjs(bytes);
  const doc = await task.promise;
  const out = [];
  for (let i = 1; i <= doc.numPages; i++) out.push(await readPage(await doc.getPage(i)));
  await task.destroy();
  return out;
}

/**
 * The editor's proof (`proveRemoval`, apps/web/src/lib/proof.ts) without rendering: the page
 * count, every page's size and turn, then text and annotations on every page, with the runs
 * core reported removed (boxes from inspectText) allowed to be gone, then what every page
 * without removals or a picture draws (`readDrawing`), then, as the editor does, renders
 * every page with removals (not a picture) in both files and refuses more than `PROOF.pixels`
 * pixels differing outside the removed runs (`renderedDifference`, web `lib/proof.ts`).
 * `edited` is kept for callers written when only edited pages were compared. Null when it
 * passes.
 */
export async function proofOf(
  original: Uint8Array,
  saved: Uint8Array,
  removed: Map<number, import('../src/ops/inspect-text.ts').FractionBox[]> = new Map(),
  pictures: Set<number> = new Set(),
  edited: Set<number> = new Set(),
  covers: Map<number, import('../src/ops/inspect-text.ts').FractionBox[]> = new Map(),
): Promise<string | null> {
  const { proofDifference } = await import('../src/proof.ts');
  const [a, b] = await Promise.all([proofReadings(original), proofReadings(saved)]);
  if (a.length !== b.length) return 'the page count differs';
  const shape = (p: (typeof a)[number]) => `${p.width}x${p.height}@${p.rotate}`;
  for (let i = 0; i < a.length; i++) {
    if (shape(a[i]!) !== shape(b[i]!)) return `page ${i + 1} has another size or turn`;
  }
  void edited;
  for (let i = 0; i < a.length; i++) {
    const why = proofDifference(
      a[i]!,
      b[i]!,
      removed.get(i) ?? [],
      pictures.has(i),
      covers.get(i) ?? [],
    );
    if (why) return `page ${i + 1}: ${why}`;
  }
  // As the editor: pages with removals, pictures or covered annotations are rendered instead.
  const unedited = a
    .map((_, i) => i)
    .filter((i) => !removed.has(i) && !pictures.has(i) && !covers.has(i));
  if (unedited.length > 0) {
    // Every page, in order, in both files, as the editor's proof reads them (review 9).
    const all = a.map((_, i) => i);
    const [x, y] = await Promise.all([drawings(original, all), drawings(saved, all)]);
    const { drawingDifference } = await import('../src/proof.ts');
    for (const i of unedited) {
      const why = drawingDifference(x.get(i)!, y.get(i)!);
      if (why) return `page ${i + 1}: ${why}`;
    }
  }
  // Every page with removals or covered annotations is rendered, as the editor renders it.
  const { PROOF, renderChecks } = await import('../src/proof.ts');
  for (const i of new Set([...removed.keys(), ...covers.keys()])) {
    if (pictures.has(i)) continue;
    for (const check of renderChecks(a[i]!, b[i]!, removed.get(i) ?? [])) {
      const changed = await renderedDifference(original, saved, i, check.masks, check.annotations);
      if (changed > PROOF.pixels) return `page ${i + 1}: ${changed} pixels differ`;
    }
  }
  return null;
}

/**
 * The editor's pixel step (web `lib/proof.ts` renderedDifference): page `index` (0-based) of
 * both files rendered on white with annotations, at the editor's scale (2, or less within
 * its canvas limits), and the pixels differing outside `boxes` padded by `PROOF.maskPadPt`.
 */
export async function renderedDifference(
  a: Uint8Array,
  b: Uint8Array,
  index: number,
  boxes: import('../src/ops/inspect-text.ts').FractionBox[],
  annotations = true,
): Promise<number> {
  const { PROOF, pixelDifference } = await import('../src/proof.ts');
  const { AnnotationMode } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const { createCanvas } = await import('@napi-rs/canvas');
  const MAX_CANVAS_PIXELS = 16_000_000; // web lib/thumbnails.ts
  const MAX_CANVAS_SIDE = 16_000;
  let base: { width: number; height: number } | undefined;
  const draw = async (bytes: Uint8Array) => {
    const task = getDocument({
      data: bytes.slice(),
      standardFontDataUrl: fileURLToPath(new URL('standard_fonts/', pdfjsRoot)).replaceAll(
        '\\',
        '/',
      ),
      isOffscreenCanvasSupported: false,
      verbosity: 0,
    });
    const doc = await task.promise;
    try {
      const page = await doc.getPage(index + 1);
      base ??= page.getViewport({ scale: 1 });
      const scale = Math.min(
        2,
        Math.sqrt(MAX_CANVAS_PIXELS / (base.width * base.height)),
        MAX_CANVAS_SIDE / Math.max(base.width, base.height),
      );
      const viewport = page.getViewport({ scale });
      const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
      const g = canvas.getContext('2d');
      g.fillStyle = '#ffffff';
      g.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({
        canvas: canvas as unknown as HTMLCanvasElement,
        canvasContext: g as unknown as CanvasRenderingContext2D,
        viewport,
        background: '#ffffff',
        annotationMode: annotations ? AnnotationMode.ENABLE : AnnotationMode.DISABLE,
      }).promise;
      return {
        data: g.getImageData(0, 0, canvas.width, canvas.height).data,
        w: canvas.width,
        h: canvas.height,
      };
    } finally {
      await task.destroy();
    }
  };
  const x = await draw(a);
  const y = await draw(b);
  if (x.w !== y.w || x.h !== y.h) return x.w * x.h;
  const padX = (PROOF.maskPadPt / base!.width) * x.w;
  const padY = (PROOF.maskPadPt / base!.height) * x.h;
  const masks = boxes.map(
    (r) =>
      [
        r.x * x.w - padX,
        r.y * x.h - padY,
        (r.x + r.width) * x.w + padX,
        (r.y + r.height) * x.h + padY,
      ] as [number, number, number, number],
  );
  return pixelDifference(x.data as Uint8ClampedArray, y.data as Uint8ClampedArray, x.w, x.h, masks);
}

/** `readDrawing` of the given pages (0-based) of a file, with pdf.js. */
export async function drawings(bytes: Uint8Array, pages: number[]): Promise<Map<number, string[]>> {
  const { readDrawing } = await import('../src/proof.ts');
  const task = getDocument({
    data: bytes.slice(),
    standardFontDataUrl: fileURLToPath(new URL('standard_fonts/', pdfjsRoot)).replaceAll('\\', '/'),
    isOffscreenCanvasSupported: false,
    verbosity: 0,
  });
  const doc = await task.promise;
  const fonts = new Map<string, Promise<string>>();
  const out = new Map<number, string[]>();
  try {
    const oc = await doc.getOptionalContentConfig({ intent: 'display' });
    for (const i of pages) {
      const page = await doc.getPage(i + 1);
      out.set(i, await readDrawing(page as never, oc, fonts));
    }
  } finally {
    await task.destroy();
  }
  return out;
}
