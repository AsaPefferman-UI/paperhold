// Review 11 of PR #61 (c96c0f7). Part 1: the real-file sweep again (REVIEW10_DIRS, as in
// review 10). Part 2: what orderProblem still lets through: font alias keys that pdf.js hashes
// alike, fonts it does not treat as fonts, and system-font fallback classes it reads wrongly.
import { appendFileSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { PDFDocument, PDFRef } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { loadPdf } from '../src/pdf.ts';
import { orderProblem } from '../src/content/versions.ts';
import { runOp } from './run-op.ts';
import type { EditItem, EditResult } from '../src/ops/edit.ts';
import type { FractionBox, InspectTextResult } from '../src/ops/inspect-text.ts';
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
async function renderAfter(bytes: Uint8Array, target: number, before: number[] = []) {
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
function twoFonts(a: string, b: string, extra: [number, string][] = []): Uint8Array {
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

describe('review 10 blockers: closed', () => {
  it('B1 shape (fonts sharing a descriptor, one key) is refused, page 1 still differs after page 2', async () => {
    const bytes = twoFonts(
      simple('Courier', '/Encoding /WinAnsiEncoding'),
      simple('Helvetica', '/Encoding /WinAnsiEncoding'),
      shared,
    );
    expect(
      differing(await renderAfter(bytes, 1), await renderAfter(bytes, 1, [2]), 612),
    ).toBeGreaterThan(200);
    expect(await gate(bytes)).toMatch(/share font descriptor/);
  });
});

// ---------------------------------------------------------------------------------------------
// Part 2: font aliases. pdf.js's key is the descriptor object plus `preEvaluateFont`'s hash,
// which takes the /Encoding as: a name's text, a reference's `toString()` ("20R"), a
// dictionary's raw values (names' text, references, /Differences joined), or nothing. The
// gate spells a name "/WinAnsiEncoding", a reference "20 0 R", any dictionary "other", and a
// missing one "none": so equal hashes get different gate keys.
// ---------------------------------------------------------------------------------------------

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

describe('part 2: font aliases the gate keys apart', () => {
  for (const [name, make] of variants) {
    it(`FIXED (${name}): page 1 after page 2 differs; the first gate refuses`, async () => {
      const bytes = make();
      // pdf.js aliases them: the original's page 1 is Helvetica alone, Courier after page 2.
      const fresh = await renderAfter(bytes, 1);
      expect(differing(fresh, await renderAfter(bytes, 1, [2]), 612)).toBeGreaterThan(200);
      expect(await gate(bytes)).toMatch(/two different fonts share font descriptor/);
      const doc = await PDFDocument.load(bytes);
      expect(orderProblem(doc.context, doc.context.trailerInfo.Root as PDFRef)).toMatch(
        /two different fonts share font descriptor/,
      );
      await expect(pictured(bytes, 1)).rejects.toThrow(/parts can be read in more than one way/);
    });
  }
});

// ---------------------------------------------------------------------------------------------
// Part 2: systemFontCache. pdf.js decides a font's fallback class in the `Font` constructor:
// monospace when every non-zero width is equal (`extractWidths` sets or clears FixedPitch
// whatever /Flags says), else serif by the Serif flag or the name, else sans-serif. The gate
// reads the class from /Flags bits only, and the name from /FontName before /BaseFont, while
// pdf.js keys the cache by the name it settled on (/BaseFont when it starts with /FontName).
// ---------------------------------------------------------------------------------------------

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

describe('part 2: system fonts the gate classes wrongly', () => {
  for (const [name, make, alone, after] of systemVariants) {
    it(`FIXED (${name}): the CSS depends on order; the first gate refuses`, async () => {
      const bytes = make();
      expect(await systemCss(bytes, 1)).toEqual([alone]);
      expect(await systemCss(bytes, 1, [2])).toEqual([after]);
      expect(await gate(bytes)).toMatch(/two different fonts named Foo(Bar)? are not embedded/);
      await expect(pictured(bytes, 1)).rejects.toThrow(/parts can be read in more than one way/);
    });
  }
});

// ---------------------------------------------------------------------------------------------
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

describe('part 2: Type 3 glyphs built with the first loader’s circular-reference set', () => {
  it('FIXED: page 1 after page 2 differs; the first gate refuses', async () => {
    const bytes = type3InsideForm();
    const fresh = await renderAfter(bytes, 1);
    // Premise: the original's page 1 draws the glyph's blue square alone, nothing after page 2.
    expect(differing(fresh, await renderAfter(bytes, 1, [2]), 612)).toBeGreaterThan(10_000);
    expect(await gate(bytes)).toMatch(/a Type 3 font’s glyph draws something that loads a font/);
    await expect(pictured(bytes, 1)).rejects.toThrow(/parts can be read in more than one way/);
  });
});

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

describe('part 2: a font first loaded inside a Type 3 glyph', () => {
  it('FIXED: page 1 after page 2 differs; the first gate refuses', async () => {
    const bytes = fontInsideType3();
    const fresh = await renderAfter(bytes, 1);
    expect(differing(fresh, await renderAfter(bytes, 1, [2]), 612)).toBeGreaterThan(200);
    expect(await gate(bytes)).toMatch(/a Type 3 font’s glyph loads a font/);
    await expect(pictured(bytes, 1)).rejects.toThrow(/parts can be read in more than one way/);
  });
});

// ---------------------------------------------------------------------------------------------
// Part 1 regression: c96c0f7's watermark fix (`sameMatrix` in proofDifference) refuses ordinary
// removals from Paperhold's own OCR text layer. Each OCR word is drawn with its own horizontal
// scale to fit the word's box; pdf.js joins words on one line into one item with the first
// word's matrix, and once the first word is removed the rest has another a (26.62 vs 26.39 in
// the sweep's scan). Real file: paperhold-ocr-scan-*.pdf, "INVOICE 2026-117".
// ---------------------------------------------------------------------------------------------

describe('part 1: OCR text layer (Paperhold addTextLayer)', () => {
  it('FIXED: removing one OCR word from a line passes the proof', async () => {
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
    const bytes = layered.files[0]!.bytes;
    const { proof } = await removeLine(bytes, 0, (b) => b.x < 0.15 && b.y < 0.15);
    expect(proof).toBe(null);
  });
});
