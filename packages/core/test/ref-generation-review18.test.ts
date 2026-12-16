// Review 18 of PR #61 (f0384b2). Review 17's finding flipped, the real-file sweep again
// (REVIEW10_DIRS), and Flate blocks fflate reads past where pdf.js's FlateStream stops.
import { appendFileSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { deflateRawSync, deflateSync, inflateSync } from 'node:zlib';
import { join } from 'node:path';
import { PDFDocument, PDFName } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { loadPdf } from '../src/pdf.ts';
import { runOp } from './run-op.ts';
import { type EditItem, type EditResult, PICTURE_FONTS } from '../src/ops/edit.ts';
import type { FractionBox, InspectTextResult } from '../src/ops/inspect-text.ts';
import { READ_TWO_WAYS } from '../src/proof.ts';
import { noopCtx, openWithPdfjs, proofOf, renderPage } from './helpers.ts';

const buf = (b: Uint8Array) => b.slice().buffer as ArrayBuffer;

/** What the first gate says about a file (null: passes). */
async function gate(bytes: Uint8Array): Promise<string | null> {
  let why: string | null = null;
  await loadPdf(bytes.slice(), { onReaders: (w) => (why = w) });
  return why;
}

/** The proof of an edit result against the original, as ordinary-files.test.ts runs it. */
async function proofFor(
  original: Uint8Array,
  info: InspectTextResult['pages'],
  out: Awaited<ReturnType<typeof runOp>>,
): Promise<string | null> {
  const proof = (out.data as EditResult).proof!;
  const removed = new Map<number, FractionBox[]>();
  for (const { page, ids } of proof.removedRuns) {
    removed.set(
      page,
      ids.map((id) => info[page]!.runs.find((r) => r.id === id)!.box),
    );
  }
  return proofOf(original, out.files[0]!.bytes, removed);
}

type Outcome = { gate: string | null; removeText: string; redact: string; redactPage: string };

/** A PNG of a page as displayed, black under the boxes (as redact-review.test.ts makes it). */
async function picture(bytes: Uint8Array, boxes: FractionBox[], page = 1): Promise<ArrayBuffer> {
  const r = await renderPage(bytes, page, 100 / 72);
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

/** The picture way on page 1 (redactPage), and the proof with page 1 as a picture. */
async function pictureWay(bytes: Uint8Array, info: InspectTextResult['pages']): Promise<string> {
  const file = { name: 'in.pdf', bytes: buf(bytes) };
  const B = { x: 0.1, y: 0.1, width: 0.3, height: 0.05 };
  try {
    const images = [await picture(bytes, [B])];
    const edits: EditItem[] = [
      { kind: 'redactPage', page: 0, hash: info[0]!.hash, image: 0, boxes: [B] },
    ];
    const out = await runOp('edit', { file, images, edits }, noopCtx);
    const p = await proofOf(bytes, out.files[0]!.bytes, new Map(), new Set([0]));
    return p === null ? 'ok, proof passes' : `ok, PROOF REFUSES: ${p}`;
  } catch (e) {
    return `refused: ${(e as Error).message.slice(0, 90)}`;
  }
}

/** removeText of one line on the first page with removable text, then a redact box on it. */
async function typicalRemoval(bytes: Uint8Array): Promise<Outcome> {
  let g: string | null;
  try {
    g = await gate(bytes);
  } catch (e) {
    const m = `load: ${(e as Error).message}`;
    return { gate: m, removeText: m, redact: m, redactPage: m };
  }
  const file = { name: 'in.pdf', bytes: buf(bytes) };
  let info: InspectTextResult['pages'];
  try {
    info = ((await runOp('inspectText', { file }, noopCtx)).data as InspectTextResult).pages;
  } catch (e) {
    const m = `inspect: ${(e as Error).message}`;
    return { gate: g, removeText: m, redact: m, redactPage: m };
  }
  // A shown line if any, else hidden text (an OCR layer).
  const usable = (r: (typeof info)[number]['runs'][number], hidden: boolean) =>
    r.editable === true && r.hidden === hidden && r.box.width > 0.01;
  const hidden = !info.some((p) => p.runs.some((r) => usable(r, false)));
  const page = info.find((p) => p.runs.some((r) => usable(r, hidden)));
  const pw = info.length > 0 ? await pictureWay(bytes, info) : 'no pages';
  if (!page)
    return {
      gate: g,
      removeText: 'no removable text',
      redact: 'no removable text',
      redactPage: pw,
    };
  const run = page.runs.find((r) => usable(r, hidden))!;
  const attempt = async (edits: EditItem[], copyEdits: EditItem[]) => {
    try {
      await runOp('edit', { file, images: [], edits, unpainted: false }, noopCtx);
      const copy = await runOp(
        'edit',
        { file, images: [], edits: copyEdits, unpainted: true },
        noopCtx,
      );
      const p = await proofFor(bytes, info, copy);
      return p === null ? 'ok, proof passes' : `ok, PROOF REFUSES: ${p}`;
    } catch (e) {
      return `refused: ${(e as Error).message.slice(0, 90)}`;
    }
  };
  const rt: EditItem[] = [
    { kind: 'removeText', page: page.index, hash: page.hash, runs: [run.id] },
  ];
  const b = run.box;
  const box: EditItem[] = [
    {
      kind: 'redact',
      page: page.index,
      hash: page.hash,
      x: Math.max(0, b.x - 0.002),
      y: Math.max(0, b.y - 0.002),
      width: Math.min(b.width + 0.004, 1),
      height: Math.min(b.height + 0.004, 1),
    },
  ];
  return {
    gate: g,
    removeText: await attempt(rt, rt),
    redact: await attempt(box, box),
    redactPage: pw,
  };
}

const dirs = (process.env.REVIEW10_DIRS ?? '').split(';').filter(Boolean);

describe.skipIf(dirs.length === 0)('part 1: real files (REVIEW10_DIRS)', () => {
  const files = dirs.flatMap((d) =>
    readdirSync(d)
      .filter((f) => f.toLowerCase().endsWith('.pdf') && statSync(join(d, f)).size < 30e6)
      .map((f) => join(d, f)),
  );
  for (const [i, path] of files.entries()) {
    it(`file ${i + 1}`, async () => {
      const bytes = new Uint8Array(readFileSync(path));
      let producer = '?';
      try {
        const task = openWithPdfjs(bytes);
        const meta = await (await task.promise).getMetadata();
        const info = meta.info as { Producer?: string; Creator?: string };
        producer = `${info.Producer ?? '?'} / ${info.Creator ?? '?'}`.slice(0, 80);
        await task.destroy();
      } catch {
        // unreadable to pdf.js
      }
      const o = await typicalRemoval(bytes);
      appendFileSync(
        process.env.REVIEW10_OUT ?? 'review10-rows.tsv',
        `ROW\t${path}\t${producer}\t${o.gate ?? 'pass'}\t${o.removeText}\t${o.redact}\t${o.redactPage}\n`,
      );
    }, 300_000);
  }
});

// ---------------------------------------------------------------------------------------------
// Part 2: page-order caches in pdf.js 6.5.
// ---------------------------------------------------------------------------------------------

const latin = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));

/** Classic xref, one revision, objects in the order given; streams as [dict, data]. */
function classic(objects: [num: number, body: string | [string, string]][]): Uint8Array {
  let out = '%PDF-1.7\n%\xe2\xe3\xcf\xd3\n';
  const at = new Map<number, number>();
  for (const [num, body] of objects) {
    at.set(num, out.length);
    const text =
      typeof body === 'string'
        ? body
        : `${body[0].replace(/>>\s*$/, '')} /Length ${body[1].length} >>\nstream\n${body[1]}\nendstream`;
    out += `${num} 0 obj\n${text}\nendobj\n`;
  }
  const size = Math.max(...at.keys()) + 1;
  const xref = out.length;
  out += `xref\n0 ${size}\n0000000000 65535 f \n`;
  for (let n = 1; n < size; n++) {
    const o = at.get(n);
    out += o === undefined ? '0000000000 00001 f \n' : `${String(o).padStart(10, '0')} 00000 n \n`;
  }
  out += `trailer\n<< /Size ${size} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return latin(out);
}

const standardFonts = new URL('../node_modules/pdfjs-dist/standard_fonts/', import.meta.url);

/**
 * Renders page `target` (1-based) of a fresh pdf.js document, after first rendering the pages
 * in `before` in that document (a viewer's history). RGBA pixels at 1 px/pt.
 */
async function renderAfter(
  bytes: Uint8Array,
  target: number,
  before: number[] = [],
  annotationMode?: number,
) {
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const { fileURLToPath } = await import('node:url');
  const { createCanvas } = await import('@napi-rs/canvas');
  const task = getDocument({
    data: bytes.slice(),
    standardFontDataUrl: fileURLToPath(standardFonts).replaceAll('\\', '/'),
    verbosity: 0,
  });
  const doc = await task.promise;
  try {
    let last: Uint8ClampedArray | null = null;
    for (const n of [...before, target]) {
      const page = await doc.getPage(n);
      const viewport = page.getViewport({ scale: 1 });
      const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
      const context = canvas.getContext('2d');
      context.fillStyle = '#fff';
      context.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({
        canvas: canvas as unknown as HTMLCanvasElement,
        canvasContext: context as unknown as CanvasRenderingContext2D,
        viewport,
        ...(annotationMode === undefined ? {} : { annotationMode }),
      }).promise;
      last = context.getImageData(0, 0, canvas.width, canvas.height).data;
    }
    return last!;
  } finally {
    await task.destroy();
  }
}

/** Pixels differing by more than 48 on a channel, outside the band y in [y0, y1) (pixels). */
function differing(
  a: Uint8ClampedArray,
  b: Uint8ClampedArray,
  width: number,
  skip?: [number, number],
) {
  let n = 0;
  for (let i = 0; i < a.length; i += 4) {
    const y = Math.floor(i / 4 / width);
    if (skip && y >= skip[0] && y < skip[1]) continue;
    if (
      Math.abs(a[i]! - b[i]!) > 48 ||
      Math.abs(a[i + 1]! - b[i + 1]!) > 48 ||
      Math.abs(a[i + 2]! - b[i + 2]!) > 48
    )
      n++;
  }
  return n;
}

/** removeText of the run whose text starts with `prefix` on page `page` (0-based). */
async function removeLine(bytes: Uint8Array, page: number, box: (b: FractionBox) => boolean) {
  const file = { name: 'in.pdf', bytes: buf(bytes) };
  const info = ((await runOp('inspectText', { file }, noopCtx)).data as InspectTextResult).pages;
  const run = info[page]!.runs.find((r) => box(r.box));
  expect(
    run,
    `the line to remove in ${JSON.stringify(info[page]!.runs.map((r) => r.box))} ${info[page]!.refuse}`,
  ).toBeDefined();
  expect(run!.editable).toBe(true);
  const edits: EditItem[] = [{ kind: 'removeText', page, hash: info[page]!.hash, runs: [run!.id] }];
  const out = await runOp('edit', { file, images: [], edits }, noopCtx);
  const proof = await proofFor(bytes, info, out);
  return { saved: out.files[0]!.bytes, proof, box: run!.box };
}
/** The picture way on page `page` (0-based), box over its top line. */
async function pictured(bytes: Uint8Array, page: number) {
  const file = { name: 'in.pdf', bytes: buf(bytes) };
  const info = ((await runOp('inspectText', { file }, noopCtx)).data as InspectTextResult).pages;
  const B = { x: 0.1, y: 0.08, width: 0.5, height: 0.06 };
  const images = [await picture(bytes, [B], page + 1)];
  const edits: EditItem[] = [
    { kind: 'redactPage', page, hash: info[page]!.hash, image: 0, boxes: [B] },
  ];
  const out = await runOp('edit', { file, images, edits }, noopCtx);
  const saved = out.files[0]!.bytes;
  return { saved, proof: await proofOf(bytes, saved, new Map(), new Set([page])) };
}

/** The `systemFontInfo.css` of the fonts page `target` draws, after reading `before` first. */
async function systemCss(bytes: Uint8Array, target: number, before: number[] = []) {
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const { fileURLToPath } = await import('node:url');
  const task = getDocument({
    data: bytes.slice(),
    standardFontDataUrl: fileURLToPath(standardFonts).replaceAll('\\', '/'),
    useSystemFonts: true,
    verbosity: 0,
  });
  const doc = await task.promise;
  try {
    for (const n of before) await (await doc.getPage(n)).getOperatorList();
    const page = await doc.getPage(target);
    const list = await page.getOperatorList();
    const ids = list.argsArray.filter((a, i) => list.fnArray[i] === 37).map((a) => a[0] as string);
    return ids.map((id) => {
      const f = page.commonObjs.get(id) as { systemFontInfo?: { css: string } };
      return f.systemFontInfo?.css.replace(/g_d\d+_s?f\d+/g, 'ID') ?? 'none';
    });
  } finally {
    await task.destroy();
  }
}

// ---------------------------------------------------------------------------------------------
// Review 10's three blockers, re-run on c96c0f7 (fixtures as in review 10): each now refused.
// ---------------------------------------------------------------------------------------------

const WIDTHS = `[${Array(95).fill(600).join(' ')}]`;
const DESCRIPTOR =
  '<< /Type /FontDescriptor /FontName /Foo /Flags 32 /FontBBox [-50 -250 650 800] /ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 700 /StemV 80 >>';

/**
 * Two pages. Page 1 draws a kept line in font 11 (/F2), page 2 "SECRET 4711" in font 10
 * (/F1). `extra` objects are added as given.
 */
function twoFonts(
  a: string,
  b: string,
  extra: [number, string | [string, string]][] = [],
): Uint8Array {
  return classic([
    [1, '<< /Type /Catalog /Pages 2 0 R >>'],
    [2, '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>'],
    [
      3,
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F2 11 0 R >> >> /Contents 5 0 R >>',
    ],
    [
      4,
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 10 0 R >> >> /Contents 6 0 R >>',
    ],
    [5, ['<< >>', 'BT /F2 24 Tf 72 500 Td (Page one, kept) Tj ET']],
    [6, ['<< >>', 'BT /F1 24 Tf 72 700 Td (SECRET 4711) Tj ET']],
    [10, a],
    [11, b],
    ...extra,
  ]);
}

/** Not embedded, sharing descriptor 12 and widths 13: Courier (A) and Helvetica (B). */
const simple = (base: string, rest: string) =>
  `<< /Type /Font /Subtype /Type1 /BaseFont /${base} /FirstChar 32 /LastChar 126 /Widths 13 0 R /FontDescriptor 12 0 R ${rest} >>`;
const shared: [number, string][] = [
  [12, DESCRIPTOR],
  [13, WIDTHS],
];

const variants: [string, () => Uint8Array][] = [
  [
    'a name and a dictionary holding only that base encoding',
    () =>
      twoFonts(
        simple('Courier', '/Encoding /WinAnsiEncoding'),
        simple('Helvetica', '/Encoding << /BaseEncoding /WinAnsiEncoding >>'),
        shared,
      ),
  ],
  [
    'no /Encoding and a number',
    () => twoFonts(simple('Courier', ''), simple('Helvetica', '/Encoding 0'), shared),
  ],
  [
    'the name /20R and the reference 20 0 R',
    () =>
      twoFonts(simple('Courier', '/Encoding /20R'), simple('Helvetica', '/Encoding 20 0 R'), [
        ...shared,
        [20, '<< /Type /Encoding /BaseEncoding /WinAnsiEncoding >>'],
      ]),
  ],
  [
    // orderProblem takes a dict for a font only with /Type /Font, or no /Type and a /BaseFont;
    // pdf.js loads whatever a /Font map names, /Type unread.
    'one key, but font B says /Type /Fnt',
    () =>
      twoFonts(
        simple('Courier', '/Encoding /WinAnsiEncoding'),
        simple('Helvetica', '/Encoding /WinAnsiEncoding').replace('/Type /Font', '/Type /Fnt'),
        shared,
      ),
  ],
];

const varied = `[${Array.from({ length: 95 }, (_, k) => 400 + (k % 5) * 60).join(' ')}]`;
const tt = (fontName: string, base: string, widths: string, d: number) =>
  `<< /Type /Font /Subtype /TrueType /BaseFont /${base} /FirstChar 32 /LastChar 126 /Widths ${widths} /Encoding /WinAnsiEncoding /FontDescriptor ${d} 0 R >>`;
const desc = (fontName: string, flags: number) =>
  `<< /Type /FontDescriptor /FontName /${fontName} /Flags ${flags} /FontBBox [-50 -250 650 800] /ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 700 /StemV 80 >>`;

const systemVariants: [string, () => Uint8Array, string, string][] = [
  [
    'equal widths make page 2’s Foo monospace; both say /Flags 32',
    () =>
      twoFonts(tt('Foo', 'Foo', WIDTHS, 12), tt('Foo', 'Foo', varied, 14), [
        [12, desc('Foo', 32)],
        [14, desc('Foo', 32)],
      ]),
    '"Foo",ID,sans-serif',
    '"Foo",ID,monospace',
  ],
  [
    'page 2’s font says /FontName /Foo, /BaseFont /FooBar: pdf.js keys it FooBar',
    () =>
      twoFonts(tt('Foo', 'FooBar', varied, 12), tt('FooBar', 'FooBar', varied, 14), [
        [12, desc('Foo', 34)],
        [14, desc('FooBar', 32)],
      ]),
    '"FooBar",ID,sans-serif',
    '"FooBar",ID,serif',
  ],
];

// Part 2: a Type 3 font's glyphs are built once per document (`loadType3Data`, kept in
// `fontCache` by reference), with the circular-reference set (`seenRefs`) of wherever the font
// was first loaded. A glyph that draws form X is empty when the font was first met inside X
// ("ignoring circular reference"), and draws X when first met anywhere else. orderProblem
// checks only Type 3 fonts without /Resources.
// ---------------------------------------------------------------------------------------------

function type3InsideForm(): Uint8Array {
  return classic([
    [1, '<< /Type /Catalog /Pages 2 0 R >>'],
    [2, '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>'],
    [
      3,
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /T 20 0 R >> >> /Contents 5 0 R >>',
    ],
    [
      4,
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 10 0 R >> /XObject << /X 30 0 R >> >> /Contents 6 0 R >>',
    ],
    [5, ['<< >>', 'BT /T 200 Tf 72 300 Td (a) Tj ET']],
    [6, ['<< >>', 'BT /F1 24 Tf 72 700 Td (SECRET 4711) Tj ET q 100 0 0 100 72 400 cm /X Do Q']],
    [10, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'],
    [
      20,
      '<< /Type /Font /Subtype /Type3 /FontBBox [0 0 1000 1000] /FontMatrix [0.001 0 0 0.001 0 0] /CharProcs << /a 21 0 R >> /Encoding << /Type /Encoding /Differences [97 /a] >> /FirstChar 97 /LastChar 97 /Widths [1000] /Resources << /XObject << /X 30 0 R >> >> >>',
    ],
    [21, ['<< >>', '1000 0 d0 q 1000 0 0 1000 0 0 cm /X Do Q']],
    [
      30,
      [
        '<< /Type /XObject /Subtype /Form /BBox [0 0 1 1] /Resources << /Font << /T 20 0 R >> >> >>',
        '0 0 1 rg 0 0 1 1 re f BT /T 1 Tf 0 0 Td (a) Tj ET',
      ],
    ],
  ]);
}

// ---------------------------------------------------------------------------------------------
// Part 2: a font first loaded inside a Type 3 glyph is translated with `ignoreErrors: false`
// (`loadType3Data` clones the evaluator so), anywhere else with the viewer's default (true).
// A font whose /FontFile2 is empty then becomes an ErrorFont (nothing drawn) or falls back to
// Helvetica, and `fontCache` keeps the first result for the document.
// ---------------------------------------------------------------------------------------------

function fontInsideType3(): Uint8Array {
  return classic([
    [1, '<< /Type /Catalog /Pages 2 0 R >>'],
    [2, '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>'],
    [
      3,
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F 40 0 R >> >> /Contents 5 0 R >>',
    ],
    [
      4,
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 10 0 R /T 20 0 R >> >> /Contents 6 0 R >>',
    ],
    [5, ['<< >>', 'BT /F 48 Tf 72 300 Td (Visible line) Tj ET']],
    [6, ['<< >>', 'BT /F1 24 Tf 72 700 Td (SECRET 4711) Tj ET BT /T 100 Tf 72 400 Td (a) Tj ET']],
    [10, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'],
    [
      20,
      '<< /Type /Font /Subtype /Type3 /FontBBox [0 0 1000 1000] /FontMatrix [0.001 0 0 0.001 0 0] /CharProcs << /a 21 0 R >> /Encoding << /Type /Encoding /Differences [97 /a] >> /FirstChar 97 /LastChar 97 /Widths [1000] /Resources << /Font << /F 40 0 R >> >> >>',
    ],
    [21, ['<< >>', '1000 0 d0 BT /F 500 Tf 0 0 Td (A) Tj ET']],
    [
      40,
      `<< /Type /Font /Subtype /TrueType /BaseFont /Helvetica /FirstChar 32 /LastChar 126 /Widths ${varied} /Encoding /WinAnsiEncoding /FontDescriptor 41 0 R >>`,
    ],
    [
      41,
      '<< /Type /FontDescriptor /FontName /Helvetica /Flags 32 /FontBBox [-50 -250 650 800] /ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 700 /StemV 80 /FontFile2 42 0 R >>',
    ],
    [42, ['<< >>', '']],
  ]);
}

// ---------------------------------------------------------------------------------------------
// (1) Review 11's findings, flipped: each is now refused by the first gate (the premise, that
// the original is order-dependent in pdf.js, still holds), and the OCR removal passes.
// ---------------------------------------------------------------------------------------------

describe('review 11: closed', () => {
  for (const [name, make] of variants) {
    it(`FIXED (alias: ${name})`, async () => {
      const bytes = make();
      expect(
        differing(await renderAfter(bytes, 1), await renderAfter(bytes, 1, [2]), 612),
      ).toBeGreaterThan(200);
      expect(await gate(bytes)).toMatch(/share font descriptor/);
    });
  }
  for (const [name, make, alone, after] of systemVariants) {
    it(`FIXED (system font: ${name})`, async () => {
      const bytes = make();
      expect(await systemCss(bytes, 1)).toEqual([alone]);
      expect(await systemCss(bytes, 1, [2])).toEqual([after]);
      expect(await gate(bytes)).toMatch(/not embedded/);
    });
  }
  it('FIXED (Type 3 glyph drawing a form that uses the font)', async () => {
    const bytes = type3InsideForm();
    expect(
      differing(await renderAfter(bytes, 1), await renderAfter(bytes, 1, [2]), 612),
    ).toBeGreaterThan(10_000);
    expect(await gate(bytes)).toMatch(/Type 3/);
  });
  it('FIXED (a font first loaded inside a Type 3 glyph)', async () => {
    const bytes = fontInsideType3();
    expect(
      differing(await renderAfter(bytes, 1), await renderAfter(bytes, 1, [2]), 612),
    ).toBeGreaterThan(200);
    expect(await gate(bytes)).toMatch(/Type 3/);
  });
  it('FIXED (removing one OCR word from a line passes the proof)', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([612, 792]);
    const blank = await doc.save();
    const words = [
      { text: 'INVOICE', left: 72, top: 100, width: 120, height: 18, confidence: 95 },
      { text: '2026-117', left: 200, top: 100, width: 130, height: 18, confidence: 95 },
      { text: 'Customer', left: 72, top: 140, width: 110, height: 18, confidence: 95 },
    ];
    const layered = await runOp(
      'addTextLayer',
      {
        file: { name: 'scan.pdf', bytes: buf(blank) },
        pages: [{ index: 0, imageWidth: 612, imageHeight: 792, words }],
      },
      noopCtx,
    );
    const { proof } = await removeLine(layered.files[0]!.bytes, 0, (b) => b.x < 0.15 && b.y < 0.15);
    expect(proof).toBe(null);
  });
});

// ---------------------------------------------------------------------------------------------
// (2a) The alias key is descriptor + FirstChar-LastChar, on the reasoning that fonts whose
// ranges differ "hash differently". pdf.js's MurmurHash3_64 is not collision resistant, and
// here trivially so: each `update` restarts its block count, even blocks go to h2 and odd ones
// to h1, the two lanes never mix until `hexdigest`, no length is folded in, and each block step
// (h ^= mix(k); h = rotl(h, 13) * 5 + c) can be steered by one chosen block. The hash takes the
// /ToUnicode stream's raw bytes right after the range: one 4-byte block in it cancels any
// difference the encoding and range left in h2.
//
// Font A (page 2): FirstChar 32, /Encoding /WinAnsiEncoding, /ToUnicode <00000000>.
// Font B (page 1): FirstChar 33, /Encoding << /BaseEncoding /WinAnsiEncoding /Differences
// [80 /X] >>, /ToUnicode <9c650cf9>. Same descriptor (Helvetica, not embedded: a standard name,
// so the system-font rule doesn't apply), same /LastChar and /Widths. Gate keys "12 0 R 32-126"
// and "12 0 R 33-126" differ; pdf.js's hashes are equal, so B is drawn with A's encoding when A
// was loaded first: page 1's "PPPP" shows as "XXXX" alone and as "PPPP" after page 2.
// ---------------------------------------------------------------------------------------------

/** pdf.js 6.5's MurmurHash3_64.update and hexdigest, line for line (to show the collision). */
function murmur(inputs: (string | Uint8Array)[]): string {
  const MASK_HIGH = 0xffff0000;
  const MASK_LOW = 0xffff;
  const C1 = 0xcc9e2d51;
  const C2 = 0x1b873593;
  const C1_LOW = C1 & MASK_LOW;
  const C2_LOW = C2 & MASK_LOW;
  const mix = (k: number) => {
    k = ((k * C1) & MASK_HIGH) | ((k * C1_LOW) & MASK_LOW);
    k = (k << 15) | (k >>> 17);
    return ((k * C2) & MASK_HIGH) | ((k * C2_LOW) & MASK_LOW);
  };
  let h1 = 0xc3d2e1f0;
  let h2 = 0xc3d2e1f0;
  for (const input of inputs) {
    const data =
      typeof input === 'string' ? Uint8Array.from(input, (c) => c.charCodeAt(0)) : input.slice();
    const blocks = data.length >> 2;
    const tail = data.length - blocks * 4;
    const u = new Uint32Array(data.buffer, 0, blocks);
    for (let i = 0; i < blocks; i++) {
      const k = mix(u[i]!);
      if (i & 1) {
        h1 ^= k;
        h1 = (h1 << 13) | (h1 >>> 19);
        h1 = h1 * 5 + 0xe6546b64;
      } else {
        h2 ^= k;
        h2 = (h2 << 13) | (h2 >>> 19);
        h2 = h2 * 5 + 0xe6546b64;
      }
    }
    let k1 = 0;
    if (tail >= 3) k1 ^= data[blocks * 4 + 2]! << 16;
    if (tail >= 2) k1 ^= data[blocks * 4 + 1]! << 8;
    if (tail >= 1) {
      k1 ^= data[blocks * 4]!;
      k1 = mix(k1);
      if (blocks & 1) h1 ^= k1;
      else h2 ^= k1;
    }
  }
  return `${(h1 | 0) >>> 0}:${(h2 | 0) >>> 0}`;
}

const COLLIDING = new Uint8Array([0x9c, 0x65, 0x0c, 0xf9]);
const hexOf = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');

function collidingFonts(): Uint8Array {
  const font = (first: number, encoding: string, toUnicode: number) =>
    `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /FirstChar ${first} /LastChar 126 /Widths 13 0 R /Encoding ${encoding} /ToUnicode ${toUnicode} 0 R /FontDescriptor 12 0 R >>`;
  return classic([
    [1, '<< /Type /Catalog /Pages 2 0 R >>'],
    [2, '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>'],
    [
      3,
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F2 11 0 R >> >> /Contents 5 0 R >>',
    ],
    [
      4,
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 10 0 R >> >> /Contents 6 0 R >>',
    ],
    [5, ['<< >>', 'BT /F2 48 Tf 72 500 Td (PPPPPPPP) Tj ET']],
    [6, ['<< >>', 'BT /F1 24 Tf 72 700 Td (SECRET 4711) Tj ET']],
    [10, font(32, '/WinAnsiEncoding', 50)],
    [11, font(33, '<< /BaseEncoding /WinAnsiEncoding /Differences [80 /X] >>', 51)],
    [
      12,
      '<< /Type /FontDescriptor /FontName /Helvetica /Flags 32 /FontBBox [-166 -225 1000 931] /ItalicAngle 0 /Ascent 718 /Descent -207 /CapHeight 718 /StemV 88 >>',
    ],
    [13, WIDTHS],
    [50, ['<< >>', '\0\0\0\0']],
    [51, ['<< >>', String.fromCharCode(...COLLIDING)]],
  ]);
}

describe('review 12 (2a) font aliases across different FirstChar-LastChar', () => {
  it('the two fonts hash alike in pdf.js (its MurmurHash3_64, inputs in preEvaluateFont order)', () => {
    const widths = Array(95).fill(600).join();
    const a = murmur(['WinAnsiEncoding', '32-126', new Uint8Array(4), widths]);
    const b = murmur(['WinAnsiEncoding', '80,X', '33-126', COLLIDING, widths]);
    expect(a).toBe(b);
    expect(hexOf(COLLIDING)).toBe('9c650cf9');
  });

  it('FIXED: still order-dependent, the gate passes, the picture way is refused (rule 1)', async () => {
    const bytes = collidingFonts();
    const fresh = await renderAfter(bytes, 1);
    expect(differing(fresh, await renderAfter(bytes, 1, [2]), 612)).toBeGreaterThan(200);
    expect(await gate(bytes)).toBe(null);
    await expect(pictured(bytes, 1)).rejects.toThrow(PICTURE_FONTS);
  });
});

// ---------------------------------------------------------------------------------------------
// (2b) systemFontCache through a font file pdf.js can't read. The gate counts a font as
// embedded (never reaching the cache) when its /FontFile* is a non-empty stream. pdf.js's Font
// constructor falls back to a system font when the file doesn't parse (`fallbackToSystemFont`,
// missingFile), and translateFont then asks getFontSubstitution: the same cache, the same
// first-font-wins fallback. Two /Foo fonts with junk FontFile2 streams, own descriptors, page
// 2's serif and page 1's sans.
// ---------------------------------------------------------------------------------------------

function junkFiles(): Uint8Array {
  return twoFonts(tt('Foo', 'Foo', varied, 12), tt('Foo', 'Foo', varied, 14), [
    [12, desc('Foo', 34).replace('>>', '/FontFile2 16 0 R >>')],
    [14, desc('Foo', 32).replace('>>', '/FontFile2 17 0 R >>')],
    [16, ['<< >>', 'not a font program']],
    [17, ['<< >>', 'not a font program either']],
  ]);
}

describe('review 12 (2b) system fonts with an unreadable file', () => {
  it('FIXED: the gate refuses (no readable header counts as not embedded)', async () => {
    const bytes = junkFiles();
    expect(await systemCss(bytes, 1)).toEqual(['"Foo",ID,sans-serif']);
    expect(await systemCss(bytes, 1, [2])).toEqual(['"Foo",ID,serif']);
    expect(await gate(bytes)).toMatch(/not embedded/);
  });
});

// ---------------------------------------------------------------------------------------------
// (2c) Type 3 "reaches a font" follows the object graph only. A form without /Resources is
// drawn with its caller's resources (`buildFormXObject`: `localResources instanceof Dict ?
// localResources : resources`), so form Y (no /Resources, content `/Z Do`) reaches no font as
// objects, yet draws Z, which loads the Type 3 font T. On page 2, Y is drawn from the page's
// resources, so T is first loaded with {Y, Z} as its circular-reference set, and T's glyph
// (`/Y Do`, Z also in T's own resources) is empty ("ignoring circular reference"). Met first
// on page 1, the glyph draws Y, then Z's blue square.
// ---------------------------------------------------------------------------------------------

function type3InheritedResources(): Uint8Array {
  return classic([
    [1, '<< /Type /Catalog /Pages 2 0 R >>'],
    [2, '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>'],
    [
      3,
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /T 20 0 R >> >> /Contents 5 0 R >>',
    ],
    [
      4,
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 10 0 R >> /XObject << /Y 30 0 R /Z 31 0 R >> >> /Contents 6 0 R >>',
    ],
    [5, ['<< >>', 'BT /T 200 Tf 72 300 Td (a) Tj ET']],
    [6, ['<< >>', 'BT /F1 24 Tf 72 700 Td (SECRET 4711) Tj ET q 100 0 0 100 72 400 cm /Y Do Q']],
    [10, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'],
    [
      20,
      '<< /Type /Font /Subtype /Type3 /FontBBox [0 0 1000 1000] /FontMatrix [0.001 0 0 0.001 0 0] /CharProcs << /a 21 0 R >> /Encoding << /Type /Encoding /Differences [97 /a] >> /FirstChar 97 /LastChar 97 /Widths [1000] /Resources << /XObject << /Y 30 0 R /Z 31 0 R >> >> >>',
    ],
    [21, ['<< >>', '1000 0 d0 q 1000 0 0 1000 0 0 cm /Y Do Q']],
    [30, ['<< /Type /XObject /Subtype /Form /BBox [0 0 1 1] >>', '/Z Do']],
    [
      31,
      [
        '<< /Type /XObject /Subtype /Form /BBox [0 0 1 1] /Resources << /Font << /T 20 0 R >> /XObject << /Z 31 0 R >> >> >>',
        '0 0 1 rg 0 0 1 1 re f BT /T 1 Tf 0 0 Td (a) Tj ET',
      ],
    ],
  ]);
}

describe('review 12 (2c) Type 3 glyph drawing a form that inherits resources', () => {
  it('FIXED: still order-dependent, the gate passes, the picture way is refused (rule 3)', async () => {
    const bytes = type3InheritedResources();
    const fresh = await renderAfter(bytes, 1);
    expect(differing(fresh, await renderAfter(bytes, 1, [2]), 612)).toBeGreaterThan(10_000);
    expect(await gate(bytes)).toBe(null);
    await expect(pictured(bytes, 1)).rejects.toThrow(PICTURE_FONTS);
  });
});

// ---------------------------------------------------------------------------------------------
// Review 13 attacks.
// ---------------------------------------------------------------------------------------------

/** A TrueType file pdf.js's getFontFileType takes for TrueType (sfnt 1.0), then nothing valid. */
const HEADER_JUNK = '\x00\x01\x00\x00 this is not the rest of a font program';

// (A) pdf.js accepts /FontName and /BaseFont as strings (translateFont: `typeof fontName ===
// "string"` becomes `Name.get(fontName)`), and keys systemFontCache by that name. Both rules
// read names only as PDFName, so string-named fonts have no name to them.
function stringNames(): Uint8Array {
  const font = (d: number) =>
    `<< /Type /Font /Subtype /TrueType /BaseFont (Foo) /FirstChar 32 /LastChar 126 /Widths ${varied} /Encoding /WinAnsiEncoding /FontDescriptor ${d} 0 R >>`;
  return twoFonts(font(12), font(14), [
    [12, desc('Foo', 34).replace('/FontName /Foo', '/FontName (Foo)')],
    [14, desc('Foo', 32).replace('/FontName /Foo', '/FontName (Foo)')],
  ]);
}

describe('review 13 (A) font names written as strings', () => {
  it('FIXED: still order-dependent; the gate refuses, and so does the picture way', async () => {
    const bytes = stringNames();
    expect(await systemCss(bytes, 1)).toEqual(['"Foo",ID,sans-serif']);
    expect(await systemCss(bytes, 1, [2])).toEqual(['"Foo",ID,serif']);
    expect(await gate(bytes)).toMatch(/not embedded/);
    await expect(pictured(bytes, 1)).rejects.toThrow(READ_TWO_WAYS);
  });
});

// (B) Rule 4 checks only the first four bytes; pdf.js falls back to a system font when the
// file then fails to parse (Font constructor: catch, fallbackToSystemFont, missingFile; then
// translateFont asks getFontSubstitution, the shared cache). The gate's system-font rule now
// counts these as embedded.
function headerJunk(): Uint8Array {
  return twoFonts(tt('Foo', 'Foo', varied, 12), tt('Foo', 'Foo', varied, 14), [
    [12, desc('Foo', 34).replace('>>', '/FontFile2 16 0 R >>')],
    [14, desc('Foo', 32).replace('>>', '/FontFile2 17 0 R >>')],
    [16, ['<< >>', HEADER_JUNK]],
    [17, ['<< >>', HEADER_JUNK + ' either']],
  ]);
}

describe('review 13 (B) a font file with a valid header that does not parse', () => {
  it('the original is order-dependent and the gate passes it', async () => {
    const bytes = headerJunk();
    expect(await systemCss(bytes, 1)).toEqual(['"Foo",ID,sans-serif']);
    expect(await systemCss(bytes, 1, [2])).toEqual(['"Foo",ID,serif']);
    expect(await gate(bytes)).toBe(null);
  });
  it('the picture way: refused by rule 2 (same name, not standard)', async () => {
    await expect(pictured(headerJunk(), 1)).rejects.toThrow(PICTURE_FONTS);
  });
  it('without the picture way: removing page 2’s line keeps its Tf, so nothing changes', async () => {
    const bytes = headerJunk();
    const { saved, proof } = await removeLine(bytes, 1, (b) => b.y < 0.2);
    expect(proof).toBe(null);
    expect(await systemCss(saved, 1, [2])).toEqual(await systemCss(bytes, 1, [2]));
  });
});

// (C) A widget on the pictured page with no appearance stream: pdf.js builds one from /DA and
// loads the font from the field's resources (local /DR, inherited through the field's /Parent,
// then the AcroForm's /DR). `fontsOf` from the page skips /Parent and never reaches the
// catalog, so that font is not the page's, and rule 1 and 2 only compare the page's fonts with
// the rest's. The picture way drops the widget, and the font is no longer loaded first.
function widgetFromDR(file: boolean): Uint8Array {
  const f = (d: number, flags: number, s: number) => {
    const out: [number, string | [string, string]][] = [
      [d, desc('Foo', flags).replace('>>', file ? `/FontFile2 ${s} 0 R >>` : '>>')],
    ];
    if (file) out.push([s, ['<< >>', HEADER_JUNK + String(s)]]);
    return out;
  };
  return classic([
    [
      1,
      '<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [7 0 R] /DR << /Font << /Foo 10 0 R >> >> /DA (/Foo 12 Tf 0 g) /NeedAppearances true >> >>',
    ],
    [2, '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>'],
    [
      3,
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F2 11 0 R >> >> /Contents 5 0 R >>',
    ],
    [
      4,
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 15 0 R >> >> /Contents 6 0 R /Annots [7 0 R] >>',
    ],
    [5, ['<< >>', 'BT /F2 24 Tf 72 500 Td (Page one, kept) Tj ET']],
    [6, ['<< >>', 'BT /F1 24 Tf 72 700 Td (SECRET 4711) Tj ET']],
    [
      7,
      '<< /Type /Annot /Subtype /Widget /FT /Tx /T (name) /V (Hello world) /DA (/Foo 24 Tf 0 g) /Rect [72 300 400 340] /P 4 0 R /F 4 >>',
    ],
    [10, tt('Foo', 'Foo', varied, 12)],
    [11, tt('Foo', 'Foo', varied, 14)],
    [15, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'],
    ...f(12, 34, 16),
    ...f(14, 32, 17),
  ]);
}

describe('review 13 (C) a widget’s font from the AcroForm /DR', () => {
  it('no font files: the gate refuses (two /Foo not embedded)', async () => {
    expect(await gate(widgetFromDR(false))).toMatch(/not embedded/);
  });
  it('FIXED (with B): still order-dependent, the gate passes, the picture way is refused', async () => {
    const bytes = widgetFromDR(true);
    expect(await systemCss(bytes, 1)).toEqual(['"Foo",ID,sans-serif']);
    expect(await systemCss(bytes, 1, [2])).toEqual(['"Foo",ID,serif']);
    expect(await gate(bytes)).toBe(null);
    await expect(pictured(bytes, 1)).rejects.toThrow(PICTURE_FONTS);
  });
});

// (C2) The same widget route without (A) or (B): review 12's colliding Helvetica fonts (one
// descriptor, standard name, so the gate passes them), font A now reached only through the
// AcroForm /DR and drawn by page 2's widget. Rule 1 compares the pictured page's fonts with the
// rest's, and both fonts are the rest's. Rendered as the app renders (AnnotationMode.ENABLE).
const ENABLE = 1;

function widgetCollision(): Uint8Array {
  const font = (first: number, encoding: string, toUnicode: number) =>
    `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /FirstChar ${first} /LastChar 126 /Widths 13 0 R /Encoding ${encoding} /ToUnicode ${toUnicode} 0 R /FontDescriptor 12 0 R >>`;
  return classic([
    [
      1,
      '<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [7 0 R] /DR << /Font << /Hv 10 0 R >> >> /DA (/Hv 12 Tf 0 g) /NeedAppearances true >> >>',
    ],
    [2, '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>'],
    [
      3,
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F2 11 0 R >> >> /Contents 5 0 R >>',
    ],
    [
      4,
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 15 0 R >> >> /Contents 6 0 R /Annots [7 0 R] >>',
    ],
    [5, ['<< >>', 'BT /F2 48 Tf 72 500 Td (PPPPPPPP) Tj ET']],
    [6, ['<< >>', 'BT /F1 24 Tf 72 700 Td (SECRET 4711) Tj ET']],
    [
      7,
      '<< /Type /Annot /Subtype /Widget /FT /Tx /T (name) /V (Hello world) /DA (/Hv 24 Tf 0 g) /Rect [72 300 400 340] /P 4 0 R /F 4 >>',
    ],
    [10, font(32, '/WinAnsiEncoding', 50)],
    [11, font(33, '<< /BaseEncoding /WinAnsiEncoding /Differences [80 /X] >>', 51)],
    [
      12,
      '<< /Type /FontDescriptor /FontName /Helvetica /Flags 32 /FontBBox [-166 -225 1000 931] /ItalicAngle 0 /Ascent 718 /Descent -207 /CapHeight 718 /StemV 88 >>',
    ],
    [13, WIDTHS],
    [15, '<< /Type /Font /Subtype /Type1 /BaseFont /Times-Roman >>'],
    [50, ['<< >>', '\0\0\0\0']],
    [51, ['<< >>', String.fromCharCode(...COLLIDING)]],
  ]);
}

describe('review 13 (C2) a widget’s /DR font aliasing a font on another page', () => {
  it('FIXED: still order-dependent, the gate passes, the picture way is refused (rule 1)', async () => {
    const bytes = widgetCollision();
    const fresh = await renderAfter(bytes, 1, [], ENABLE);
    expect(differing(fresh, await renderAfter(bytes, 1, [2], ENABLE), 612)).toBeGreaterThan(200);
    expect(await gate(bytes)).toBe(null);
    await expect(pictured(bytes, 1)).rejects.toThrow(PICTURE_FONTS);
  });
});

// ---------------------------------------------------------------------------------------------
// Review 14 attacks.
// ---------------------------------------------------------------------------------------------

// (D) `fontName` decodes a string as text (pdf-lib's decodeText: PDFDocEncoding, or UTF-16
// with a BOM); pdf.js keeps its bytes (`Name.get(fontName)`, one char per byte), then
// getFontSubstitution normalizes with /\s/g, which in JavaScript matches U+00A0. A string
// (Foo\240) is "Foo\xA0" to pdf.js, keyed "Foo" like the name /Foo; pdf-lib decodes byte 0xA0
// as U+20AC (the euro sign in PDFDocEncoding), so the two fonts have different names to
// orderProblem and pictureProblem.
function nbspName(): Uint8Array {
  const font = (base: string, d: number) =>
    `<< /Type /Font /Subtype /TrueType /BaseFont ${base} /FirstChar 32 /LastChar 126 /Widths ${varied} /Encoding /WinAnsiEncoding /FontDescriptor ${d} 0 R >>`;
  return twoFonts(font('(Foo\\240)', 12), font('/Foo', 14), [
    [12, desc('Foo', 34).replace('/FontName /Foo', '/FontName (Foo\\240)')],
    [14, desc('Foo', 32)],
  ]);
}

describe('review 14 (D) a string font name with a byte PDFDocEncoding reads otherwise', () => {
  it('FIXED: still order-dependent; the gate refuses (two /Foo not embedded)', async () => {
    const bytes = nbspName();
    expect(await systemCss(bytes, 1)).toEqual(['"Foo",ID,sans-serif']);
    expect(await systemCss(bytes, 1, [2])).toEqual(['"Foo",ID,serif']);
    expect(await gate(bytes)).toMatch(/not embedded/);
  });
});

// (E) Where stream data starts. pdf-lib takes "stream" then CR LF, CR or LF if there, else
// nothing, and the data starts right after; pdf.js's makeStream calls skipToNextLine, which
// skips everything up to and including the first line end. After "stream(" (a delimiter, so
// pdf.js still lexes the keyword `stream`), pdf-lib's data starts at "(" and pdf.js's after
// the first LF in the data. 0x28 0x15 is a valid zlib header (CINFO 2), so pdf-lib's data
// (zlib A, no CR or LF in it, then LF, then zlib B) inflates to A, trailing bytes ignored. With
// an indirect /Length, pdf-lib scans to "\nendstream"; pdf.js reads /Length bytes from its own
// start, finds no endstream there, scans for it, and inflates B. lengthProblem compares only
// lengths, and is satisfied by a /Length equal to pdf-lib's (extra 0) or, through
// `oneByteShort`, one more (extra 1): the merge's exemption is not the cause, this predates it.
// syntaxProblem compares dictionaries, not where data starts.
//
// Core reads A (one line of text); pdf.js draws B (the same line, and a red shape). Removing
// the line passes the gate and the proof (an edited page's proof compares text and
// annotations, not drawings); the saved page is A without the line, so the red shape is gone.
function noLineEnds(text: string): Uint8Array {
  for (let pad = 0; pad < 400; pad++) {
    const body = deflateRawSync(
      Buffer.from(`${'%'.repeat(pad % 20)}\n${' '.repeat(pad / 20)}${text}`),
    );
    const z = Buffer.concat([Buffer.from([0x28, 0x15]), body, Buffer.from([1, 2, 3, 4])]);
    if (!z.includes(10) && !z.includes(13)) return new Uint8Array(z);
  }
  throw new Error('no padding gives data without line ends');
}

const LINE = 'BT /F1 24 Tf 72 700 Td (Visible line) Tj ET';
const SHAPE = '0.8 0 0 rg 90 610 m 110 640 l 130 610 l f 150 610 20 30 re f';

/** Object 5 as pdf-lib reads `a` and pdf.js `b`; `more`, a second plain content stream (7). */
function twoStarts(
  extra: number,
  a0 = LINE,
  b0 = `${LINE} ${SHAPE}`,
  more?: string,
  catalog = '<< /Type /Catalog /Pages 2 0 R >>',
): Uint8Array {
  const str = (b: Uint8Array) => String.fromCharCode(...b);
  const a = noLineEnds(a0);
  const b = new Uint8Array(deflateSync(Buffer.from(b0)));
  const data = `${str(a)}\n${str(b)}`;
  let out = '%PDF-1.7\n%\xe2\xe3\xcf\xd3\n';
  const at: number[] = [];
  for (const [n, body] of [
    [1, catalog],
    [2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>'],
    [
      3,
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents ${more ? '[5 0 R 7 0 R]' : '5 0 R'} >>`,
    ],
    [4, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>'],
    [5, `<< /Length 6 0 R /Filter /FlateDecode >>\nstream${data}\nendstream`],
    [6, String(data.length + extra)],
    ...(more ? [[7, `<< /Length ${more.length} >>\nstream\n${more}\nendstream`]] : []),
  ] as [number, string][]) {
    at[n] = out.length;
    out += `${n} 0 obj\n${body}\nendobj\n`;
  }
  const xref = out.length;
  out += `xref\n0 ${at.length}\n0000000000 65535 f \n${at
    .slice(1)
    .map((o) => `${String(o).padStart(10, '0')} 00000 n \n`)
    .join('')}trailer\n<< /Size ${at.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return latin(out);
}

describe('review 14 (E) stream data pdf-lib and pdf.js start in different places', () => {
  it('the two zlib streams are what each reader decodes', () => {
    const bytes = twoStarts(0);
    const text = String.fromCharCode(...bytes);
    const start = text.indexOf('stream(') + 'stream'.length;
    const lf = text.indexOf('\n', start);
    const end = text.indexOf('\nendstream', start);
    expect(inflateSync(bytes.slice(lf + 1, end)).toString('latin1')).toBe(`${LINE} ${SHAPE}`);
  });
  for (const extra of [0, 1]) {
    it(`FIXED (/Length + ${extra}): the gate refuses`, async () => {
      expect(await gate(twoStarts(extra))).toMatch(/starts at another byte/);
    });
  }
  it('a /Length 2 more is refused', async () => {
    expect(await gate(twoStarts(2))).not.toBe(null);
  });
});

// (F) The other way round, inside the removed run: core reads the line and a red bar inside the
// line's box; pdf.js reads only the line. Removing the line rewrites the page from core's
// reading, so the saved page draws the red bar: something the preview never showed. Every proof
// step passes: the text check, and the app's pixel check (renderedDifference) masks the
// removed run's box padded by PROOF.maskPadPt, which holds the bar; the edited page's drawing is
// not compared. (A redact box would paint over it; removeText paints nothing.)
const BAR = '1 0 0 rg 80 704 90 12 re f';

const red = (p: Uint8ClampedArray) => {
  let n = 0;
  for (let i = 0; i < p.length; i += 4) if (p[i]! > 200 && p[i + 1]! < 60 && p[i + 2]! < 60) n++;
  return n;
};

describe('review 14 (F) removing a line shows what only core read inside its box', () => {
  for (const extra of [0, 1]) {
    it(`FIXED (/Length + ${extra}): the gate refuses`, async () => {
      const bytes = twoStarts(extra, `${LINE} ${BAR}`, LINE);
      expect(await gate(bytes)).toMatch(/starts at another byte/);
    });
  }
});

// ---------------------------------------------------------------------------------------------
// Review 15 attacks.
// ---------------------------------------------------------------------------------------------

// (G) A hex string with white space in it. pdf.js's lexer skips white space in a hex string
// (<46 6F 6F> is "Foo"); pdf-lib keeps the text between < and > and its asBytes() pairs the
// characters as they come ("46", " 6", "F ", "6F"), so `fontName` reads "F\x06\x0Fo". pdf.js
// keys both fonts "Foo"; the rules see two names.
function hexSpaced(): Uint8Array {
  const font = (base: string, d: number) =>
    `<< /Type /Font /Subtype /TrueType /BaseFont ${base} /FirstChar 32 /LastChar 126 /Widths ${varied} /Encoding /WinAnsiEncoding /FontDescriptor ${d} 0 R >>`;
  return twoFonts(font('<46 6F 6F>', 12), font('/Foo', 14), [
    [12, desc('Foo', 34).replace('/FontName /Foo', '/FontName <46 6F 6F>')],
    [14, desc('Foo', 32)],
  ]);
}

describe('review 15 (G) a hex-string font name with white space', () => {
  it('FIXED: still order-dependent; the gate refuses (two /Foo not embedded)', async () => {
    const bytes = hexSpaced();
    expect(await systemCss(bytes, 1)).toEqual(['"Foo",ID,sans-serif']);
    expect(await systemCss(bytes, 1, [2])).toEqual(['"Foo",ID,serif']);
    expect(await gate(bytes)).toMatch(/not embedded/);
  });
});

// (H) The start check is in syntaxProblem, which readersDisagree runs only on objects it reaches
// by reference from the catalog. An object stream is reached through the cross-reference
// stream, not by reference: readPack decodes it as pdf-lib does (plainAt, decodePDFRawStream)
// and checks where pdf.js starts its data only when it has no filter. With /FlateDecode and
// "stream(" (review 14's trick), pdf-lib's members come from zlib A, pdf.js's from zlib B, and
// the member comparison reads A both times. Here page 3 lives in the object stream: to pdf-lib
// (and core) its /Contents is 5 (the line and a red bar inside its box), to pdf.js 6 (the line).
// Object 6 is in the file and the table but reached by nothing pdf-lib reads, so nothing checks
// it. Removing the line: core rewrites page 3 from its own reading and pdf-lib writes the page
// dictionary plainly, so pdf.js now draws the red bar. Every proof step passes, as in review 14
// (F).
function packedPage(glued: false | 'endobj' | 'obj' = false): Uint8Array {
  const str = (b: Uint8Array) => String.fromCharCode(...b);
  const page = (contents: number) =>
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents ${contents} 0 R >>`;
  // zlib A with header 28 15 and no CR or LF in it: vary the spacing inside the dictionary.
  let za: Uint8Array | undefined;
  for (let k = 0; k < 400 && !za; k++) {
    const text = `3 0 ${page(5).replace('<<', `<<${' '.repeat(k % 40)}`)}${' '.repeat(k / 40)}`;
    const z = Buffer.concat([
      Buffer.from([0x28, 0x15]),
      deflateRawSync(Buffer.from(text)),
      Buffer.from([1, 2, 3, 4]),
    ]);
    if (!z.includes(10) && !z.includes(13)) za = new Uint8Array(z);
  }
  if (!za) throw new Error('no spacing gives data without line ends');
  const zb = new Uint8Array(deflateSync(Buffer.from(`3 0 ${page(6)}`)));
  const data = `${str(za)}\n${str(zb)}`;
  const firstA = '3 0 '.length;
  let out = '%PDF-1.7\n%\xe2\xe3\xcf\xd3\n';
  const at = new Map<number, number>();
  const add = (n: number, body: string) => {
    at.set(n, out.length);
    out += `${n} 0 obj\n${body}\nendobj\n`;
  };
  add(1, '<< /Type /Catalog /Pages 2 0 R >>');
  add(2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>');
  add(4, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const plain = (n: number, text: string) =>
    add(n, `<< /Length ${text.length} >>\nstream\n${text}\nendstream`);
  plain(5, `${LINE} ${BAR}`);
  plain(6, LINE);
  // glued: object 10's header right after the previous "endobj", no space between.
  if (glued === 'endobj') out = out.slice(0, -1);
  const objStm = `<< /Type /ObjStm /N 1 /First ${firstA} /Filter /FlateDecode /Length 12 0 R >>\nstream${data}\nendstream`;
  if (glued === 'obj') {
    // "10 0obj": the generation right against the keyword.
    at.set(10, out.length);
    out += `10 0obj\n${objStm}\nendobj\n`;
  } else add(10, objStm);
  add(12, String(data.length));
  // The cross-reference stream: W [1 4 2], entries 0..13, unfiltered.
  const xrefAt = out.length;
  const row = (t: number, a: number, b: number) =>
    String.fromCharCode(
      t,
      (a >>> 24) & 255,
      (a >>> 16) & 255,
      (a >>> 8) & 255,
      a & 255,
      (b >>> 8) & 255,
      b & 255,
    );
  let rows = '';
  for (let n = 0; n < 14; n++) {
    if (n === 3) rows += row(2, 10, 0);
    else if (n === 13) rows += row(1, xrefAt, 0);
    else if (at.has(n)) rows += row(1, at.get(n)!, 0);
    else rows += row(0, 0, n === 0 ? 65535 : 0);
  }
  out += `13 0 obj\n<< /Type /XRef /Size 14 /W [1 4 2] /Root 1 0 R /Length ${rows.length} >>\nstream\n${rows}\nendstream\nendobj\nstartxref\n${xrefAt}\n%%EOF\n`;
  return latin(out);
}

describe('review 15 (H) an object stream whose data the two readers start in different places', () => {
  it('core reads page 3 with contents 5, pdf.js with contents 6', async () => {
    const bytes = packedPage();
    const doc = await PDFDocument.load(bytes, { updateMetadata: false });
    expect(String(doc.getPage(0).node.get(PDFName.of('Contents')))).toBe('5 0 R');
    const task = openWithPdfjs(bytes);
    const pdf = await task.promise;
    const ops = await (await pdf.getPage(1)).getOperatorList();
    await task.destroy();
    // pdf.js draws no fill (the bar): constructPath with a fill is absent.
    expect(red(await renderAfter(bytes, 1))).toBe(0);
    expect(ops.fnArray.length).toBeGreaterThan(0);
  });
  it('FIXED: the gate refuses (streamProblem on every object header)', async () => {
    expect(await gate(packedPage())).toMatch(/starts at another byte/);
  });
});

// (I) `definitions()` counts "N G obj" only with white space before "obj" and no word
// character before N; `strayHeader` reports the other "obj" keywords that follow digits, but
// skips any "obj" right after a word character, digits included. "10 0obj" is therefore neither
// counted nor stray. pdf-lib reads the file in order and its header parser (parseRawInt,
// skipWhitespaceAndComments, matchKeyword obj) takes "10 0obj"; pdf.js lexes 10, 0, obj and
// finds the object through the cross-reference stream. readersDisagree checks a stream's
// source otherwise only for objects it reaches by reference (an object stream is not), so (H)
// comes back. ("endobj10 0 obj" is caught: strayHeader sees digits before " obj".)
describe('review 16 (I) an object stream whose header is "10 0obj"', () => {
  it('"endobj10 0 obj" is refused (strayHeader)', async () => {
    expect(await gate(packedPage('endobj'))).toMatch(/object header/);
  });
  it('FIXED: definitions() finds object 10 now, and the gate refuses', async () => {
    const { definitions } = await import('../src/content/versions.ts');
    const bytes = packedPage('obj');
    expect(definitions(bytes).has(10)).toBe(true);
    expect(await gate(bytes)).toMatch(/starts at another byte/);
  });
});

// (J) Type 3 glyphs are read for both checks through pdf-lib (`decodePDFRawStream`), which
// applies no predictor; pdf.js does. `decodeMismatch` now runs only for object streams. A glyph
// stream /FlateDecode with /DecodeParms << /Predictor 10 /Columns C >>, every row of filter type
// 0 (None): pdf.js drops each row's type byte, pdf-lib keeps it, a NUL (white space). With C
// chosen so a row ends between the T and the f of "Tf", pdf-lib's glyph reads `T` and `f` (no
// font loaded), pdf.js's `/F 500 Tf`. Review 11's "font first loaded inside a Type 3 glyph"
// then passes orderProblem and pictureProblem's rule 3: page 1's Helvetica with an empty
// /FontFile2 falls back to a standard font when page 1 loads it first, and is an ErrorFont
// (nothing drawn) when the glyph on page 2 loads it first (ignoreErrors false). Turning page 2
// into a picture: the original's page 1 after page 2 is blank where the download's shows the
// line.
function hiddenTf(): Uint8Array {
  const glyph = '1000 0 d0 BT /F 500 Tf 0 0 Td (A) Tj ET';
  const columns = glyph.indexOf('Tf') + 1;
  const padded = glyph.padEnd(Math.ceil(glyph.length / columns) * columns, ' ');
  let rows = '';
  for (let k = 0; k < padded.length; k += columns) rows += `\0${padded.slice(k, k + columns)}`;
  const z = String.fromCharCode(...deflateSync(Buffer.from(rows, 'latin1')));
  return classic([
    [1, '<< /Type /Catalog /Pages 2 0 R >>'],
    [2, '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>'],
    [
      3,
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F 40 0 R >> >> /Contents 5 0 R >>',
    ],
    [
      4,
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 10 0 R /T 20 0 R >> >> /Contents 6 0 R >>',
    ],
    [5, ['<< >>', 'BT /F 48 Tf 72 300 Td (Visible line) Tj ET']],
    [6, ['<< >>', 'BT /F1 24 Tf 72 700 Td (SECRET 4711) Tj ET BT /T 100 Tf 72 400 Td (a) Tj ET']],
    [10, '<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>'],
    [
      20,
      '<< /Type /Font /Subtype /Type3 /FontBBox [0 0 1000 1000] /FontMatrix [0.001 0 0 0.001 0 0] /CharProcs << /a 21 0 R >> /Encoding << /Type /Encoding /Differences [97 /a] >> /FirstChar 97 /LastChar 97 /Widths [1000] /Resources << /Font << /F 40 0 R >> >> >>',
    ],
    [21, [`<< /Filter /FlateDecode /DecodeParms << /Predictor 10 /Columns ${columns} >> >>`, z]],
    [
      40,
      `<< /Type /Font /Subtype /TrueType /BaseFont /Helvetica /FirstChar 32 /LastChar 126 /Widths ${varied} /Encoding /WinAnsiEncoding /FontDescriptor 41 0 R >>`,
    ],
    [
      41,
      '<< /Type /FontDescriptor /FontName /Helvetica /Flags 32 /FontBBox [-50 -250 650 800] /ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 700 /StemV 80 /FontFile2 42 0 R >>',
    ],
    [42, ['<< >>', '']],
  ]);
}

describe('review 16 (J) a Type 3 glyph whose predictor hides its Tf from the checks', () => {
  it('the unhidden glyph is refused by the gate (control)', async () => {
    expect(await gate(fontInsideType3())).toMatch(/Type 3/);
  });
  it('FIXED: still order-dependent; the gate refuses (the glyph is unreadable to the checks)', async () => {
    const bytes = hiddenTf();
    const fresh = await renderAfter(bytes, 1);
    expect(differing(fresh, await renderAfter(bytes, 1, [2]), 612)).toBeGreaterThan(200);
    expect(await gate(bytes)).toMatch(/Type 3/);
  });
});

// (K) Flate data without a zlib header. pdf.js's FlateStream checks the two header bytes and
// throws on any other method, a bad FCHECK or FDICT: the stream reads as empty (makeFilter's
// "Invalid stream", NullStream). core's inflateCapped, after Unzlib fails, inflates the whole
// data as raw deflate when the header isn't one pdf.js accepts (`run(true)`), and pdf-lib keeps
// the bytes. A content stream that is raw deflate of a line and a red bar inside its box is a
// blank page to pdf.js and the preview, and that line (an editable run) and the bar to core.
// Removing the line: core rewrites the page with a proper zlib stream, and pdf.js draws the bar.
// Text is compared (none before, none after), the pixel step masks the removed run's box, which
// holds the bar.
function rawDeflate(): Uint8Array {
  const data = String.fromCharCode(...deflateRawSync(Buffer.from(`${LINE} ${BAR}`)));
  return classic([
    [1, '<< /Type /Catalog /Pages 2 0 R >>'],
    [2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>'],
    [
      3,
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    ],
    [4, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>'],
    [5, ['<< /Filter /FlateDecode >>', data]],
  ]);
}

describe('review 17 (K) Flate data without a zlib header', () => {
  it('pdf.js draws nothing', async () => {
    const bytes = rawDeflate();
    const task = openWithPdfjs(bytes);
    const text = await (await (await task.promise).getPage(1)).getTextContent();
    await task.destroy();
    expect(text.items).toHaveLength(0);
    expect(red(await renderAfter(bytes, 1))).toBe(0);
  });
  it('FIXED: the gate passes, but the page is unreadable to core (no removable run)', async () => {
    const bytes = rawDeflate();
    const file = { name: 'in.pdf', bytes: buf(bytes) };
    const info = ((await runOp('inspectText', { file }, noopCtx)).data as InspectTextResult).pages;
    expect(info[0]!.runs).toHaveLength(0);
  });
});

// (L) A stored block whose NLEN is not LEN's complement. pdf.js 6.5's FlateStream throws "Bad
// uncompressed block length", and readBlock catches its own FormatErrors and ends the stream
// there (`eof`): what came before is kept, the rest is gone. fflate does not check NLEN and
// reads the block. The zlib stream here: a header, the line as a non-final block (Z_SYNC_FLUSH,
// so it ends on a byte), then a final stored block (LEN 28, NLEN 0) holding a red bar inside
// the line's box, and a correct Adler-32 of both. pdf.js and the preview: the line. core: the
// line and the bar. Removing the line: core rewrites the page from its reading, and pdf.js draws
// the bar; the text check and the pixel step (the bar is inside the removed run's box) pass.
function badStoredLength(): Uint8Array {
  const line = Buffer.from(`${LINE}\n`);
  const bar = Buffer.from(` ${BAR}\n`);
  const first = deflateRawSync(line, { finishFlush: 2 /* Z_SYNC_FLUSH */ });
  const stored = Buffer.concat([Buffer.from([0x01, bar.length & 255, bar.length >> 8, 0, 0]), bar]);
  const all = Buffer.concat([line, bar]);
  let s1 = 1;
  let s2 = 0;
  for (const x of all) {
    s1 = (s1 + x) % 65521;
    s2 = (s2 + s1) % 65521;
  }
  const adler = Buffer.from([s2 >> 8, s2 & 255, s1 >> 8, s1 & 255]);
  const data = String.fromCharCode(
    ...Buffer.concat([Buffer.from([0x78, 0x9c]), first, stored, adler]),
  );
  return classic([
    [1, '<< /Type /Catalog /Pages 2 0 R >>'],
    [2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>'],
    [
      3,
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    ],
    [4, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>'],
    [5, ['<< /Filter /FlateDecode >>', data]],
  ]);
}

describe('(L) a stored block with a wrong NLEN', () => {
  it('pdf.js shows the line and no bar; core now refuses the data (the page is unreadable)', async () => {
    const bytes = badStoredLength();
    const task = openWithPdfjs(bytes);
    const text = await (await (await task.promise).getPage(1)).getTextContent();
    await task.destroy();
    expect(text.items.map((i) => ('str' in i ? i.str : ''))).toEqual(['Visible line']);
    expect(red(await renderAfter(bytes, 1))).toBe(0);
    const { inflateCapped } = await import('../src/content/page.ts');
    const { FlateFormatError } = await import('../src/content/flate.ts');
    const at = String.fromCharCode(...bytes).indexOf('stream\n') + 7;
    const raw = bytes.slice(at, String.fromCharCode(...bytes).indexOf('\nendstream'));
    expect(() => inflateCapped(raw, 1e6)).toThrow(FlateFormatError);
    const file = { name: 'in.pdf', bytes: bytes.slice().buffer };
    const info = ((await runOp('inspectText', { file }, noopCtx)).data as InspectTextResult).pages;
    expect(info[0]!.runs).toHaveLength(0);
    expect(info[0]!.refuse).toBe('malformed');
  });
  it('FIXED: nothing on the page can be removed, so no red bar can reach a download', async () => {
    const bytes = badStoredLength();
    const file = { name: 'in.pdf', bytes: bytes.slice().buffer };
    const info = ((await runOp('inspectText', { file }, noopCtx)).data as InspectTextResult).pages;
    const edits: EditItem[] = [{ kind: 'removeText', page: 0, hash: info[0]!.hash, runs: [0] }];
    await expect(runOp('edit', { file, images: [], edits }, noopCtx)).rejects.toThrow(
      /text can’t be edited/,
    );
  });
});
