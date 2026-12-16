// Review 9 (PR #61 at 6770e40): render inputs outside the operator list, and the review 8 fixes.
//
// Each case builds a two-page file, runs the PR's edit on page 1, runs core's model of the
// editor's proof (`proofOf`), and renders page 2 of the input and the output with pdf.js, as
// the editor's preview does (`AnnotationMode.ENABLE`). Page 2 is rendered both on its own and
// after page 1 in the same document (as a viewer does when the user scrolls from page 1).
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { readersDisagree } from '../src/content/versions.ts';
import { runOp, pagesOf } from './run-op.ts';
import type { EditItem } from '../src/ops/edit.ts';
import type { InspectTextResult } from '../src/ops/inspect-text.ts';
import { noopCtx, proofOf, renderPage } from './helpers.ts';

const buf = (b: Uint8Array) => b.slice().buffer as ArrayBuffer;
const ascii = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));
const stream = (d: string, extra = '') =>
  `<< ${extra} /Length ${d.length} >>\nstream\n${d}\nendstream`;
const line = (y: number, s: string) => `BT /F1 14 Tf 72 ${y} Td (${s}) Tj ET`;
const pdfjsRoot = new URL('../node_modules/pdfjs-dist/', import.meta.url);

/** A classic-xref file from object bodies numbered from 1. */
function build(objs: string[]): Uint8Array {
  let out = '%PDF-1.7\n%\xe2\xe3\xcf\xd3\n';
  const offsets: number[] = [];
  objs.forEach((body, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (const o of offsets) out += `${String(o).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return ascii(out);
}

/** Render `pages` in order on one document; the pixels of the last one. */
async function renderInOrder(bytes: Uint8Array, pages: number[], scale = 0.5) {
  const task = getDocument({
    data: bytes.slice(),
    standardFontDataUrl: fileURLToPath(new URL('standard_fonts/', pdfjsRoot)).replaceAll('\\', '/'),
    verbosity: 0,
  });
  const doc = await task.promise;
  const { createCanvas } = await import('@napi-rs/canvas');
  let last: { width: number; data: Uint8ClampedArray } | null = null;
  for (const n of pages) {
    const page = await doc.getPage(n);
    const viewport = page.getViewport({ scale });
    const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
    const context = canvas.getContext('2d');
    await page.render({
      canvas: canvas as unknown as HTMLCanvasElement,
      canvasContext: context as unknown as CanvasRenderingContext2D,
      viewport,
      annotationMode: 1, // AnnotationMode.ENABLE
    }).promise;
    last = {
      width: canvas.width,
      data: context.getImageData(0, 0, canvas.width, canvas.height).data,
    };
  }
  await task.destroy();
  return last!;
}

/** pdf.js's transparency flag for each page, read in `order` on one document. */
async function flags(bytes: Uint8Array, order: number[]): Promise<Record<number, boolean>> {
  const task = getDocument({ data: bytes.slice(), verbosity: 0 });
  const doc = await task.promise;
  const out: Record<number, boolean> = {};
  for (const n of order) {
    const page = (await doc.getPage(n)) as unknown as {
      _startRenderPage: (t: boolean, k: unknown) => void;
      getOperatorList: () => Promise<unknown>;
    };
    const start = page._startRenderPage;
    page._startRenderPage = function (t: boolean, k: unknown) {
      out[n] = t;
      start.call(this, t, k);
    };
    await page.getOperatorList();
  }
  await task.destroy();
  return out;
}

function differing(a: Uint8ClampedArray, b: Uint8ClampedArray): number {
  if (a.length !== b.length) return Infinity;
  let n = 0;
  for (let i = 0; i < a.length; i += 4) {
    if (
      Math.abs(a[i]! - b[i]!) > 48 ||
      Math.abs(a[i + 1]! - b[i + 1]!) > 48 ||
      Math.abs(a[i + 2]! - b[i + 2]!) > 48
    ) {
      n++;
    }
  }
  return n;
}

/** Pixel at user-space point (x, y) of a 612x792 page rendered at 0.5. */
const at = (r: { width: number; data: Uint8ClampedArray }, x: number, y: number) => {
  const i = ((Math.round((792 - y) / 2) * r.width + Math.round(x / 2)) * 4) | 0;
  return [r.data[i], r.data[i + 1], r.data[i + 2]];
};

/** A picture of page 1 with black boxes, as the editor sends for redactPage. */
async function picture(bytes: Uint8Array, boxes: Box[], dpi = 100): Promise<ArrayBuffer> {
  const r = await renderPage(bytes, 1, dpi / 72);
  const data = new Uint8ClampedArray(r.data);
  for (let i = 0; i < data.length; i += 4) {
    const a = data[i + 3]! / 255;
    for (let c = 0; c < 3; c++) data[i + c] = Math.round(data[i + c]! * a + 255 * (1 - a));
    data[i + 3] = 255;
  }
  const { createCanvas } = await import('@napi-rs/canvas');
  const canvas = createCanvas(r.width, r.height);
  const g = canvas.getContext('2d');
  const img = g.createImageData(r.width, r.height);
  img.data.set(data);
  g.putImageData(img, 0, 0);
  g.fillStyle = '#000000';
  for (const b of boxes) {
    const x1 = Math.floor(b.x * r.width);
    const y1 = Math.floor(b.y * r.height);
    g.fillRect(
      x1,
      y1,
      Math.ceil((b.x + b.width) * r.width) - x1,
      Math.ceil((b.y + b.height) * r.height) - y1,
    );
  }
  return new Uint8Array(await canvas.encode('png')).buffer as ArrayBuffer;
}

type Box = { x: number; y: number; width: number; height: number };
type Kind = 'removeText' | 'redact' | 'redactPage';
type Outcome =
  | { refused: string }
  | {
      out: Uint8Array;
      proof: string | null;
      /** Page 2 rendered on its own. */
      alone: number;
      /** Page 2 rendered after page 1, in one document. */
      afterPage1: number;
      before: { width: number; data: Uint8ClampedArray };
      after: { width: number; data: Uint8ClampedArray };
    };

/** Run the PR's edit of `kind` on page 1's top line, then compare page 2. */
async function editPage1(file: Uint8Array, kind: Kind): Promise<Outcome> {
  const info = (
    (await runOp('inspectText', { file: { name: 'in.pdf', bytes: buf(file) } }, noopCtx))
      .data as InspectTextResult
  ).pages;
  const p = info[0]!;
  const run = p.runs.find((r) => r.box.y < 0.2) ?? p.runs[0]!;
  const box: Box = {
    x: run.box.x - 0.005,
    y: run.box.y - 0.005,
    width: run.box.width + 0.01,
    height: run.box.height + 0.01,
  };
  const images: ArrayBuffer[] = [];
  let edits: EditItem[];
  if (kind === 'removeText') edits = [{ kind, page: 0, hash: p.hash, runs: [run.id] }];
  else if (kind === 'redact') edits = [{ kind, page: 0, hash: p.hash, ...box } as EditItem];
  else {
    images.push(await picture(file, [box]));
    edits = [{ kind, page: 0, hash: p.hash, image: 0, boxes: [box] } as EditItem];
  }
  let out: Uint8Array;
  try {
    const result = await runOp(
      'edit',
      { file: { name: 'in.pdf', bytes: buf(file) }, images, edits, pages: await pagesOf(file) },
      noopCtx,
    );
    out = new Uint8Array(result.files[0]!.bytes);
  } catch (e) {
    return { refused: `${(e as { code?: string }).code}: ${(e as Error).message}` };
  }
  // proofOf: the removed run (or the picture page) is the only allowed change on page 1.
  const proof =
    kind === 'redactPage'
      ? await proofOf(file, out, new Map(), new Set([0]))
      : await proofOf(file, out, new Map([[0, [run.box]]]));
  const alone = differing(
    (await renderInOrder(file, [2])).data,
    (await renderInOrder(out, [2])).data,
  );
  const before = await renderInOrder(file, [1, 2]);
  const after = await renderInOrder(out, [1, 2]);
  return { out, proof, alone, afterPage1: differing(before.data, after.data), before, after };
}

const gate = async (bytes: Uint8Array) =>
  readersDisagree(bytes, (await PDFDocument.load(bytes, { updateMetadata: false })).context);

// pdf.js 6.5 `hasBlendModes(resources, nonBlendModesSet)`: `nonBlendModesSet` is the catalog's,
// shared by every page of the document. When a page's walk finds no blend mode, every ref it
// touched is added, and a later page's walk skips those refs: an ExtGState dictionary, a form's
// resources dictionary, or a page's resources dictionary. The cache is keyed by ref, not by
// the role the ref was walked in. An ExtGState dictionary R walked on page 1 (its own /BM is
// /Normal) is cached as "no blend modes"; page 2's form uses R as its /Resources, where R's
// own /ExtGState names /Difference, and that is skipped. So page 2's flag is TRUE when page 2
// is read first, and FALSE once page 1 has been read in the same document.
//
// The proof never asks pdf.js for an edited page's operator list (edited pages only give text,
// then are rendered after every other page is compared), so in the proof page 2's flag is
// always computed fresh, in both files. A viewer that showed page 1 first computes it with
// page 1's refs cached. If the edit changes what page 1's resources reach, the saved file's
// page 2 flag differs from the original's in that viewer.
//
// R: an ExtGState with /BM /Normal that also carries an /ExtGState of its own with /Difference.
// Page 2 draws form 9, whose resources are R, filling a square black with /X (Difference).
// On an opaque white canvas (flag false) black Difference white is white: no square.
// On pdf.js's transparent canvas (flag true) it is black, composited on white: a black square.
const R = '<< /Type /ExtGState /BM /Normal /ExtGState << /X << /BM /Difference >> >> >>';
const FORM = stream(
  '/X gs 0 0 0 rg 150 150 300 300 re f',
  '/Type /XObject /Subtype /Form /BBox [0 0 612 792] /Resources 8 0 R',
);
const PAGE1_TEXT = `${line(700, 'Remove this line')}\n${line(500, 'Keep this line')}`;

/** R reached from page 1's own /Resources (`where: 'page'`) or its content stream's. */
function cacheFile(where: 'page' | 'content'): Uint8Array {
  return build([
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [4 0 R 5 0 R] /Count 2 >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> ${where === 'page' ? '/ExtGState << /GS0 8 0 R >>' : ''} >> /Contents 6 0 R >>`,
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /XObject << /Fm 9 0 R >> >> /Contents 7 0 R >>',
    stream(PAGE1_TEXT, where === 'content' ? '/Resources << /ExtGState << /GS0 8 0 R >> >>' : ''),
    stream('/Fm Do'),
    R,
    FORM,
  ]);
}

const REFUSED = /parts can be read in more than one way/;

/** The file an edit that stopped page 1 reaching R would make: page 1 lists nothing. */
const withoutR = () =>
  build([
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [4 0 R 5 0 R] /Count 2 >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 6 0 R >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /XObject << /Fm 9 0 R >> >> /Contents 7 0 R >>',
    stream(PAGE1_TEXT),
    stream('/Fm Do'),
    R,
    FORM,
  ]);

describe("review 9: pdf.js's per-document blend-mode cache makes page 2's flag depend on page 1", () => {
  it("pdf.js's flag for page 2 depends on whether page 1 was read first (the premise)", async () => {
    const file = cacheFile('page');
    expect(await flags(file, [2])).toEqual({ 2: true });
    expect(await flags(file, [1, 2])).toEqual({ 1: false, 2: false });
    // And it shows: the square is black when page 2 is drawn alone, absent after page 1.
    expect(at(await renderInOrder(file, [2]), 300, 300)).toEqual([0, 0, 0]);
    expect(at(await renderInOrder(file, [1, 2]), 300, 300)).toEqual([255, 255, 255]);
    // The first gate refuses an object the blend check meets in two roles.
    expect(await gate(file)).toMatch(
      /object 8 is both a graphics state and a resources dictionary/,
    );
  });

  it('FIXED: redactPage on page 1 is refused by the first gate (R has two roles)', async () => {
    const r = await editPage1(cacheFile('page'), 'redactPage');
    expect('refused' in r && r.refused).toMatch(REFUSED);
  });

  for (const kind of ['removeText', 'redact'] as const) {
    it(`FIXED: ${kind} with R in page 1's content-stream /Resources is refused by the first gate`, async () => {
      const file = cacheFile('content');
      // pdf.js merges a content stream's own /Resources into the page's (#getMergedResources),
      // so page 1's walk caches R. pdf-lib reads no such key; the rewritten stream drops it.
      expect(await flags(file, [1, 2])).toEqual({ 1: false, 2: false });
      expect(await gate(file)).toMatch(/a content stream has its own \/Resources/);
      const r = await editPage1(file, kind);
      expect('refused' in r && r.refused).toMatch(REFUSED);
    });

    it(`${kind} with R in page 1's /Resources is refused too (R has two roles)`, async () => {
      const r = await editPage1(cacheFile('page'), kind);
      expect('refused' in r && r.refused).toMatch(REFUSED);
    });
  }

  it('a content stream with its own /Resources and no second role is still refused', async () => {
    const file = build([
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [4 0 R] /Count 1 >>',
      '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << >> /Contents 5 0 R >>',
      stream(PAGE1_TEXT, '/Resources << /Font << /F1 3 0 R >> >>'),
    ]);
    expect(await gate(file)).toMatch(/a content stream has its own \/Resources/);
  });

  it('the proof reads every page in order in both files: it catches the flip on its own', async () => {
    // As if an edit had passed the first gate: the saved page 1 no longer reaches R. Page 1 is
    // the same drawing; page 2, read after page 1, now gets pdf.js's transparency flag.
    const saved = withoutR();
    expect(await flags(saved, [1, 2])).toEqual({ 1: false, 2: true });
    expect(await proofOf(cacheFile('page'), saved)).toMatch(
      /page 2: pdf.js's transparency flag is on in the saved file/,
    );
    // Also when page 1 is an edited page (its drawing is not compared, but it is still read).
    expect(await proofOf(cacheFile('page'), saved, new Map([[0, []]]))).toMatch(
      /page 2: pdf.js's transparency flag is on in the saved file/,
    );
  });

  it("inOrder: a page's drawing waits for the page before it, whichever is asked for first", async () => {
    const { readDrawing, inOrder } = await import('../src/proof.ts');
    const task = getDocument({ data: cacheFile('page').slice(), verbosity: 0 });
    const doc = await task.promise;
    const oc = await doc.getOptionalContentConfig({ intent: 'display' });
    const next = inOrder();
    const [t1, t2] = [next(), next()];
    const [p1, p2] = await Promise.all([doc.getPage(1), doc.getPage(2)]);
    // Page 2 is asked for first; it still reads its flag after page 1, as a viewer would.
    const second = readDrawing(p2, oc, new Map(), t2);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const first = readDrawing(p1, oc, new Map(), t1);
    expect((await second)[1]).toBe('transparency false');
    expect((await first)[1]).toBe('transparency false');
    await task.destroy();
  });
});

describe('review 9: other per-document caches whose result depends on page order', () => {
  const page = (res: string, content: string) =>
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << ${res} >> /Contents ${content} >>`;
  const desc =
    '<< /Type /FontDescriptor /FontName /Helvetica /Flags 32 /FontBBox [0 0 1000 1000] /ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 700 /StemV 80 >>';

  it('font aliasing: two fonts sharing a /FontDescriptor are refused', async () => {
    // pdf.js aliases fonts by descriptor and a hash that leaves out /BaseFont and /Subtype:
    // whichever font is loaded first is drawn for both.
    const file = build([
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [4 0 R] /Count 1 >>',
      '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /FirstChar 32 /LastChar 32 /Widths [250] /FontDescriptor 7 0 R >>',
      page('/Font << /F1 3 0 R /F2 6 0 R >>', '5 0 R'),
      stream(line(700, 'x')),
      '<< /Type /Font /Subtype /TrueType /BaseFont /Courier /FirstChar 32 /LastChar 32 /Widths [250] /FontDescriptor 7 0 R >>',
      desc,
    ]);
    expect(await gate(file)).toMatch(/two different fonts share font descriptor 7 0/);
  });

  it('fonts sharing a descriptor with different character ranges are not refused', async () => {
    // Their `preEvaluateFont` hashes differ (FirstChar-LastChar), so pdf.js never aliases them;
    // pdfLaTeX and Chromium write such fonts (review 10's sweep).
    const file = build([
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [4 0 R] /Count 1 >>',
      '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /FirstChar 32 /LastChar 32 /Widths [250] /FontDescriptor 7 0 R >>',
      page('/Font << /F1 3 0 R /F2 6 0 R >>', '5 0 R'),
      stream(line(700, 'x')),
      '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /FirstChar 33 /LastChar 33 /Widths [250] /FontDescriptor 7 0 R >>',
      desc,
    ]);
    expect(await gate(file)).toBeNull();
  });

  it('one font listed twice under two names is not refused', async () => {
    const file = build([
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [4 0 R] /Count 1 >>',
      '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /FirstChar 32 /LastChar 32 /Widths [250] /FontDescriptor 6 0 R >>',
      page('/Font << /F1 3 0 R /F2 3 0 R >>', '5 0 R'),
      stream(line(700, 'x')),
      desc,
    ]);
    expect(await gate(file)).toBeNull();
  });

  it('a Type 3 font without /Resources whose glyph names a resource is refused', async () => {
    // pdf.js draws its glyphs with the resources of the page that loaded it first.
    const file = build([
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [4 0 R] /Count 1 >>',
      '<< /Type /Font /Subtype /Type3 /FontBBox [0 0 1000 1000] /FontMatrix [0.001 0 0 0.001 0 0] /CharProcs << /a 6 0 R >> /Encoding << /Type /Encoding /Differences [97 /a] >> /FirstChar 97 /LastChar 97 /Widths [1000] >>',
      page('/Font << /T3 3 0 R >> /ExtGState << /D << /BM /Difference >> >>', '5 0 R'),
      stream('BT /T3 200 Tf 150 300 Td (a) Tj ET'),
      stream('1000 0 d0 /D gs 0 0 1000 1000 re f'),
    ]);
    expect(await gate(file)).toMatch(/a Type 3 font without \/Resources names a resource/);
  });

  it('a colour space object that names one from the resources is refused', async () => {
    // pdf.js caches a colour space by object, resolved with the first page's resources.
    const file = build([
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [4 0 R] /Count 1 >>',
      '[/Indexed /CS0 1 <000000ffffff>]',
      page('/ColorSpace << /CS1 3 0 R /CS0 /DeviceRGB >>', '5 0 R'),
      stream('/CS1 cs 1 sc 0 0 10 10 re f'),
    ]);
    expect(await gate(file)).toMatch(/a colour space cached by object names \/CS0/);
  });

  it('device colour spaces by object are not refused', async () => {
    const file = build([
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [4 0 R] /Count 1 >>',
      '[/Indexed /DeviceRGB 1 <000000ffffff>]',
      page('/ColorSpace << /CS1 3 0 R >>', '5 0 R'),
      stream('/CS1 cs 1 sc 0 0 10 10 re f'),
    ]);
    expect(await gate(file)).toBeNull();
  });
});

// ---------------------------------------------------------------------------------------------
// Review 8's fixes, attacked. Page 2 lists an unused ExtGState whose /BM is object 20, and
// draws review 8's Type 3 glyph (filled white with /Difference from the font's own resources):
// black when pdf.js's transparency flag is off, white (invisible) when it is on.
const type3 = [
  // 8: the font
  '<< /Type /Font /Subtype /Type3 /FontBBox [0 0 1000 1000] /FontMatrix [0.001 0 0 0.001 0 0] /CharProcs << /a 9 0 R >> /Encoding << /Type /Encoding /Differences [97 /a] >> /FirstChar 97 /LastChar 97 /Widths [1000] /Resources << /ExtGState << /D << /BM /Difference >> >> >> >>',
  // 9: the glyph
  stream('1000 0 d0 /D gs 1 1 1 rg 0 0 1000 1000 re f'),
];
const glyph = 'BT /T3 200 Tf 150 300 Td (a) Tj ET';
const base = (): string[] => [
  '<< /Type /Catalog /Pages 2 0 R >>',
  '<< /Type /Pages /Kids [4 0 R 5 0 R] /Count 2 >>',
  '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
  '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 6 0 R >>',
  '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /T3 8 0 R >> /ExtGState << /GS9 << /BM 20 0 R >> >> >> /Contents 7 0 R >>',
  stream(PAGE1_TEXT),
  stream(glyph),
  ...type3,
];

/** An xref stream object `num` (W [1 4 2]) with `rows` per /Index, plus extra dictionary text. */
function xrefStream(num: number, index: number[], rows: number[][], extra: string): string {
  const bytes: number[] = [];
  for (const [t, f2, f3] of rows) {
    bytes.push(t!, (f2! >>> 24) & 255, (f2! >>> 16) & 255, (f2! >>> 8) & 255, f2! & 255);
    bytes.push((f3! >>> 8) & 255, f3! & 255);
  }
  const bin = String.fromCharCode(...bytes);
  return `${num} 0 obj\n<< /Type /XRef /W [1 4 2] /Index [${index.join(' ')}] /Size 40 ${extra} /Length ${bin.length} >>\nstream\n${bin}\nendstream\nendobj\n`;
}

describe('review 9: the section order of a hybrid file with /XRefStm and an older /Prev', () => {
  // pdf.js (XRef.readXRef) pushes a classic trailer's /XRefStm, then its /Prev, to the END of
  // its queue. The first gate (`trailerLinks`) puts /XRefStm at the FRONT. Both keep the first
  // entry read for a number. Newest classic table A: /XRefStm SA, /Prev PA. SA: /Prev X.
  // PA: /XRefStm SB. pdf.js reads A, SA, PA, X, SB; the gate reads A, SA, PA, SB, X.
  // X lists object 20 as free; SB lists it in use (/Multiply).
  function file(): Uint8Array {
    const objs = base();
    let out = '%PDF-1.7\n%\xe2\xe3\xcf\xd3\n';
    const off: number[] = [];
    objs.forEach((body, i) => {
      off.push(out.length);
      out += `${i + 1} 0 obj\n${body}\nendobj\n`;
    });
    const at20 = out.length;
    out += '20 0 obj\n/Multiply\nendobj\n';
    const atX = out.length;
    out += xrefStream(30, [20, 1], [[0, 0, 0]], '');
    const atSA = out.length;
    out += xrefStream(31, [31, 1], [[1, atSA, 0]], `/Prev ${atX}`);
    const atSB = out.length;
    out += xrefStream(32, [20, 1], [[1, at20, 0]], '');
    const atPA = out.length;
    out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
    for (const o of off) out += `${String(o).padStart(10, '0')} 00000 n \n`;
    out += `trailer\n<< /Size 40 /Root 1 0 R /XRefStm ${atSB} >>\n`;
    const atA = out.length;
    out += `xref\n0 1\n0000000000 65535 f \ntrailer\n<< /Size 40 /Root 1 0 R /XRefStm ${atSA} /Prev ${atPA} >>\nstartxref\n${atA}\n%%EOF\n`;
    return ascii(out);
  }

  it('FIXED: pdf.js reads object 20 as free; the gate now reads the sections in its order', async () => {
    const f = file();
    expect(await flags(f, [2])).toEqual({ 2: false });
    expect(await gate(f)).toMatch(/object 20 is not where the cross-reference table says/);
    const r = await editPage1(f, 'removeText');
    expect('refused' in r && r.refused).toMatch(REFUSED);
  });

  it('the proof still catches the flag (backstop): pdf-lib saves object 20 in use', async () => {
    const f = file();
    const saved = await (await PDFDocument.load(f, { updateMetadata: false })).save();
    expect(await proofOf(f, saved)).toMatch(/transparency flag is on in the saved file/);
  });
});

describe('review 9: an object stream whose own generation is not 0', () => {
  // pdf.js (XRef.fetchCompressed) fetches the object stream as Ref(num, 0) whatever the table
  // says, so a table entry "10 1" for it throws "Inconsistent generation" for every member, and
  // hasBlendModes skips the ExtGState. The first gate (`readPack`: plainAt with the table's
  // generation) reads the members.
  function file(): Uint8Array {
    const objs = base();
    let out = '%PDF-1.7\n%\xe2\xe3\xcf\xd3\n';
    const off: number[] = [];
    objs.forEach((body, i) => {
      off.push(out.length);
      out += `${i + 1} 0 obj\n${body}\nendobj\n`;
    });
    const head = '20 0 ';
    const data = `${head}/Multiply `;
    const atPack = out.length;
    out += `10 1 obj\n<< /Type /ObjStm /N 1 /First ${head.length} /Length ${data.length} >>\nstream\n${data}\nendstream\nendobj\n`;
    const atX = out.length;
    const rows: number[][] = [
      [0, 0, 65535],
      ...off.map((o) => [1, o, 0]),
      [1, atPack, 1],
      [1, atX, 0],
    ];
    out += xrefStream(11, [0, 12, 20, 1], [...rows, [2, 10, 0]], '/Root 1 0 R');
    out += `startxref\n${atX}\n%%EOF\n`;
    return ascii(out);
  }

  it("FIXED: pdf.js can't give page 2's operator list; the gate refuses the generation", async () => {
    const f = file();
    // The member fetch throws while pdf.js loads page 2's resources, before StartRenderPage.
    expect(await flags(f, [2]).catch(() => ({}))).toEqual({});
    expect(await gate(f)).toMatch(/its object stream 10 has generation 1, not 0/);
    const r = await editPage1(f, 'removeText');
    expect('refused' in r && r.refused).toMatch(REFUSED);
  });

  it('the proof still refuses (no flag) on its own (backstop)', async () => {
    const f = file();
    const saved = await (await PDFDocument.load(f, { updateMetadata: false })).save();
    await expect(proofOf(f, saved)).rejects.toThrow(/pdf.js sent no transparency flag/);
  });
});

describe('review 9: an object stream whose first object starts before its data', () => {
  it('/First plus the first offset below 0 is refused', async () => {
    const objs = base();
    let out = '%PDF-1.7\n%\xe2\xe3\xcf\xd3\n';
    const off: number[] = [];
    objs.forEach((body, i) => {
      off.push(out.length);
      out += `${i + 1} 0 obj\n${body}\nendobj\n`;
    });
    const head = '20 -3 ';
    const data = `${head}/Multiply `;
    const atPack = out.length;
    out += `10 0 obj\n<< /Type /ObjStm /N 1 /First ${head.length - 4} /Length ${data.length} >>\nstream\n${data}\nendstream\nendobj\n`;
    const atX = out.length;
    const rows: number[][] = [
      [0, 0, 65535],
      ...off.map((o) => [1, o, 0]),
      [1, atPack, 0],
      [1, atX, 0],
    ];
    out += xrefStream(11, [0, 12, 20, 1], [...rows, [2, 10, 0]], '/Root 1 0 R');
    out += `startxref\n${atX}\n%%EOF\n`;
    // pdf-lib can't read a member before the data either, so the gate already refuses it as
    // unread; readPack's own check (first plus offset at least 0) is the second layer.
    expect(await gate(ascii(out))).toMatch(
      /object 20 is listed but not read|its object stream 10 puts its first object before its data/,
    );
  });
});
