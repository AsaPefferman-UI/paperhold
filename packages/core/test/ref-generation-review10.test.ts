// Review 10 of PR #61 (8735e05). Part 1: false refusals on real files. Part 2: page-order caches.
//
// Part 1 sweeps real PDFs made on the reviewer's machine (LibreOffice, XeLaTeX, LuaLaTeX,
// pdfLaTeX, Chromium print, Paperhold's own Images to PDF / OCR / Merge, and PDFs already on
// disk). They are not committed: set REVIEW10_DIRS to a ';'-separated list of folders to run
// the sweep. The synthetic tests below it reproduce each finding without those files.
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

/**
 * Fonts A (Courier) and B (Helvetica), not embedded, sharing descriptor 12 with the same
 * encoding, range and widths: one `preEvaluateFont` hash, so pdf.js draws both with whichever
 * it loaded first (`descriptor.fontAliases`). B is reached only through an ExtGState's /Font,
 * which `orderProblem` doesn't collect (it reads /Font maps). Page 1 draws a line in B; page 2
 * draws "SECRET 4711" in A. `descendants` instead makes A and B Type 0 fonts whose
 * /DescendantFonts is a reference to the CID font itself rather than an array (pdf.js accepts
 * both; `orderProblem` skips the font), both in /Font maps.
 */
function aliased(how: 'gstate' | 'descendants'): Uint8Array {
  const widths = `[${Array(95).fill(600).join(' ')}]`;
  const simple = (base: string) =>
    `<< /Type /Font /Subtype /Type1 /BaseFont /${base} /FirstChar 32 /LastChar 126 /Widths 13 0 R /Encoding /WinAnsiEncoding /FontDescriptor 12 0 R >>`;
  const type0 = (base: string, cid: number) =>
    `<< /Type /Font /Subtype /Type0 /BaseFont /${base} /Encoding /Identity-H /DescendantFonts ${cid} 0 R >>`;
  const cid = (base: string) =>
    `<< /Type /Font /Subtype /CIDFontType2 /BaseFont /${base} /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /FontDescriptor 12 0 R /DW 600 /CIDToGIDMap /Identity >>`;
  const hex = (t: string) =>
    `<${[...t].map((c) => c.charCodeAt(0).toString(16).padStart(4, '0')).join('')}>`;
  const gstate = how === 'gstate';
  return classic([
    [1, '<< /Type /Catalog /Pages 2 0 R >>'],
    [2, '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>'],
    [
      3,
      gstate
        ? '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /ExtGState << /GB << /Font [11 0 R 24] >> >> >> /Contents 5 0 R >>'
        : '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F2 11 0 R >> >> /Contents 5 0 R >>',
    ],
    [
      4,
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 10 0 R >> >> /Contents 6 0 R >>',
    ],
    [
      5,
      [
        '<< >>',
        gstate
          ? '/GB gs BT 72 500 Td (Page one, kept) Tj ET'
          : `BT /F2 24 Tf 72 500 Td ${hex('Page one, kept')} Tj ET`,
      ],
    ],
    [6, ['<< >>', `BT /F1 24 Tf 72 700 Td ${gstate ? '(SECRET 4711)' : hex('SECRET 4711')} Tj ET`]],
    [10, gstate ? simple('Courier') : type0('Courier', 14)],
    [11, gstate ? simple('Helvetica') : type0('Helvetica', 15)],
    [
      12,
      '<< /Type /FontDescriptor /FontName /Foo /Flags 32 /FontBBox [-50 -250 650 800] /ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 700 /StemV 80 >>',
    ],
    [13, widths],
    ...(gstate
      ? []
      : ([
          [14, cid('Courier')],
          [15, cid('Helvetica')],
        ] as [number, string][])),
  ]);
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

describe('part 2: font aliases orderProblem did not see', () => {
  for (const how of ['gstate', 'descendants'] as const) {
    it(`premise (${how}): the original's page 1 is Helvetica alone, Courier after page 2; refused`, async () => {
      const bytes = aliased(how);
      const fresh = await renderAfter(bytes, 1);
      const after2 = await renderAfter(bytes, 1, [2]);
      expect(differing(fresh, after2, 612)).toBeGreaterThan(200);
      const doc = await PDFDocument.load(bytes);
      expect(orderProblem(doc.context, doc.context.trailerInfo.Root as PDFRef)).toMatch(
        /two different fonts share font descriptor 12 0/,
      );
      expect(await gate(bytes)).toMatch(/two different fonts share font descriptor 12 0/);
    });

    it(`FIXED (${how}): redacting page 2 as a picture is refused by the first gate`, async () => {
      await expect(pictured(aliased(how), 1)).rejects.toThrow(
        /parts can be read in more than one way/,
      );
    });
  }
});

/**
 * `globalColorSpaceCache`: pdf.js caches every colour space it parses through a reference,
 * nested ones included (`#subParse`: an Indexed base, a Separation alternate). Object 30 is the
 * name /CSX, which each page's resources resolve differently (RGB on page 1, CMYK on page 2).
 * Each page uses it as the base of an Indexed space written directly in its /ColorSpace map,
 * which `orderProblem` doesn't look into (it checks map entries that are references).
 */
function nestedColourSpace(): Uint8Array {
  return classic([
    [1, '<< /Type /Catalog /Pages 2 0 R >>'],
    [2, '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>'],
    [
      3,
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /ColorSpace << /A [/Indexed 30 0 R 0 <ff0000>] /CSX /DeviceRGB >> >> /Contents 5 0 R >>',
    ],
    [
      4,
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 10 0 R >> /ColorSpace << /B [/Indexed 30 0 R 0 <ff000000>] /CSX /DeviceCMYK >> >> /Contents 6 0 R >>',
    ],
    [5, ['<< >>', '/A cs 0 sc 72 400 300 200 re f']],
    [6, ['<< >>', 'BT /F1 24 Tf 72 700 Td (SECRET 4711) Tj ET /B cs 0 sc 72 400 300 200 re f']],
    [10, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'],
    [30, '/CSX'],
  ]);
}

describe('part 2: colour spaces orderProblem did not see', () => {
  it('premise: the original page 1 is red alone, another colour after page 2; refused', async () => {
    const bytes = nestedColourSpace();
    expect(
      differing(await renderAfter(bytes, 1), await renderAfter(bytes, 1, [2]), 612),
    ).toBeGreaterThan(10_000);
    expect(await gate(bytes)).toMatch(/a colour space cached by object names \/CSX/);
  });

  it('FIXED: redacting page 2 as a picture is refused by the first gate', async () => {
    await expect(pictured(nestedColourSpace(), 1)).rejects.toThrow(
      /parts can be read in more than one way/,
    );
  });
});

/**
 * `systemFontCache` (not in the PR's cache table): keyed by the font's name only, and the first
 * font's `Font` constructor appends its own generic fallback (serif, sans-serif, monospace) to
 * the cached object. Two non-embedded fonts named /Foo with their own descriptors (no alias):
 * page 1's is sans-serif, page 2's serif. The editor's pdf.js uses system fonts (the browser
 * default); the proof digests `systemFontInfo` as a render input.
 */
function systemFonts(): Uint8Array {
  const widths = `[${Array.from({ length: 95 }, (_, k) => 400 + (k % 5) * 60).join(' ')}]`;
  const font = (d: number) =>
    `<< /Type /Font /Subtype /TrueType /BaseFont /Foo /FirstChar 32 /LastChar 126 /Widths ${widths} /Encoding /WinAnsiEncoding /FontDescriptor ${d} 0 R >>`;
  const descriptor = (flags: number) =>
    `<< /Type /FontDescriptor /FontName /Foo /Flags ${flags} /FontBBox [-50 -250 650 800] /ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 700 /StemV 80 >>`;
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
    [10, font(12)],
    [11, font(13)],
    [12, descriptor(34)], // serif
    [13, descriptor(32)], // not serif
  ]);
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

describe('part 2: systemFontCache', () => {
  it('premise: page 1 is sans-serif alone, serif after page 2; refused', async () => {
    const bytes = systemFonts();
    expect(await systemCss(bytes, 1)).toEqual(['"Foo",ID,sans-serif']);
    expect(await systemCss(bytes, 1, [2])).toEqual(['"Foo",ID,serif']);
    expect(await gate(bytes)).toMatch(/two different fonts named Foo are not embedded/);
  });

  it('FIXED: redacting page 2 as a picture is refused by the first gate', async () => {
    await expect(pictured(systemFonts(), 1)).rejects.toThrow(
      /parts can be read in more than one way/,
    );
  });
});

/**
 * `orderProblem` marks a stream as page content only when it first meets it through a page's
 * /Contents (`seen` keeps the first visit). Page 1's content stream is also listed, unused, as a
 * form XObject in page 2's resources; the walk (a stack) visits page 2 first and meets the
 * stream as a form. pdf.js still merges the content stream's own /Resources into the page's, its own first
 * (`#getMergedResources`): page 1's /F1 is Courier to pdf.js and Helvetica to core.
 */
function contentAlsoForm(): Uint8Array {
  return classic([
    [1, '<< /Type /Catalog /Pages 2 0 R >>'],
    [2, '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>'],
    [
      3,
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 6 0 R /Resources << /Font << /F1 10 0 R >> >> >>',
    ],
    [
      4,
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 7 0 R /Resources << /XObject << /Unused 6 0 R >> >> >>',
    ],
    [7, ['<< >>', '0 0 m']],
    [
      6,
      [
        '<< /Resources << /Font << /F1 11 0 R >> >> >>',
        'BT /F1 24 Tf 72 700 Td (SECRET 4711) Tj ET BT /F1 24 Tf 72 500 Td (Keep this line) Tj ET',
      ],
    ],
    [10, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'],
    [11, '<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>'],
  ]);
}

describe('part 2: a content stream with /Resources met first as a form', () => {
  it('FIXED: refused (each page’s /Contents is checked directly)', async () => {
    const bytes = contentAlsoForm();
    const doc = await PDFDocument.load(bytes);
    expect(orderProblem(doc.context, doc.context.trailerInfo.Root as PDFRef)).toMatch(
      /a content stream has its own \/Resources/,
    );
    await expect(removeLine(bytes, 0, (b) => b.y < 0.2)).rejects.toThrow(
      /parts can be read in more than one way/,
    );
  });
});

describe('review 10: what the gate now reads exactly (no false refusals)', () => {
  const doc = (res: string, extra: [number, string | [string, string]][] = [], content = '0 0 m') =>
    classic([
      [1, '<< /Type /Catalog /Pages 2 0 R >>'],
      [2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>'],
      [
        3,
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << ${res} >> /Contents 4 0 R >>`,
      ],
      [4, ['<< >>', content]],
      ...extra,
    ]);
  const order = async (bytes: Uint8Array) => {
    const d = await PDFDocument.load(bytes);
    return orderProblem(d.context, d.context.trailerInfo.Root as PDFRef);
  };
  const type3 = (glyph: string): Uint8Array =>
    doc('/Font << /T3 10 0 R >>', [
      [
        10,
        '<< /Type /Font /Subtype /Type3 /FontBBox [0 0 1000 1000] /FontMatrix [0.001 0 0 0.001 0 0] /CharProcs << /a 11 0 R >> /Encoding << /Type /Encoding /Differences [97 /a] >> /FirstChar 97 /LastChar 97 /Widths [1000] >>',
      ],
      [11, ['<< >>', glyph]],
    ]);

  it('Type 3 glyphs without /Resources: device colours, an inline image and /DP as a key pass', async () => {
    expect(await order(type3('1000 0 d0 /DeviceRGB cs 1 0 0 sc 0 0 1000 1000 re f'))).toBe(null);
    expect(
      await order(
        type3('1000 0 d0 q BI /W 1 /H 1 /CS /DeviceRGB /BPC 8 /DP << >> ID \xff\x00\x00 EI Q'),
      ),
    ).toBe(null);
    expect(await order(type3('1000 0 d0 (/F1 Tf /X Do) Tj 0 0 m % /GS0 gs'))).toBe(null);
  });

  it('Type 3 glyphs without /Resources: a pattern, a named space, an inline image /CS0 are refused', async () => {
    const refused = /a Type 3 font without \/Resources names a resource/;
    expect(await order(type3('1000 0 d0 /Pattern cs /P0 scn 0 0 1000 1000 re f'))).toMatch(refused);
    expect(await order(type3('1000 0 d0 /CS0 cs 1 sc 0 0 1000 1000 re f'))).toMatch(refused);
    expect(await order(type3('1000 0 d0 BI /W 1 /H 1 /CS /CS0 /BPC 8 ID \x00 EI'))).toMatch(
      refused,
    );
  });

  it('colour spaces: ICC with a device /Alternate, and direct device bases, pass', async () => {
    expect(
      await order(
        doc(
          '/ColorSpace << /A [/ICCBased 10 0 R] /B [/Indexed /DeviceRGB 0 <ff0000>] /C [/Separation /Spot 11 0 R 12 0 R] >>',
          [
            [10, ['<< /N 3 /Alternate /DeviceRGB >>', 'icc']],
            [11, '/DeviceCMYK'],
            [12, '<< /FunctionType 2 /Domain [0 1] /C0 [0 0 0 0] /C1 [1 0 0 0] /N 1 >>'],
          ],
        ),
      ),
    ).toBe(null);
  });

  it('colour spaces: a Separation alternate, an image /ColorSpace, a group /CS naming a resource are refused', async () => {
    const refused = /a colour space cached by object names \/CSX/;
    expect(
      await order(
        doc('/ColorSpace << /S [/Separation /Spot 11 0 R 12 0 R] /CSX /DeviceRGB >>', [
          [11, '/CSX'],
          [12, '<< /FunctionType 2 /Domain [0 1] /C0 [0] /C1 [1] /N 1 >>'],
        ]),
      ),
    ).toMatch(refused);
    expect(
      await order(
        doc('/XObject << /Im 10 0 R >> /ColorSpace << /CSX /DeviceRGB >>', [
          [
            10,
            [
              '<< /Type /XObject /Subtype /Image /Width 1 /Height 1 /BitsPerComponent 8 /ColorSpace /CSX >>',
              '\xff\x00\x00',
            ],
          ],
        ]),
      ),
    ).toMatch(refused);
    expect(
      await order(
        doc('/XObject << /Fm 10 0 R >> /ColorSpace << /CSX /DeviceRGB >>', [
          [
            10,
            [
              '<< /Type /XObject /Subtype /Form /BBox [0 0 1 1] /Group << /S /Transparency /CS 11 0 R >> >>',
              '0 0 m',
            ],
          ],
          [11, '/CSX'],
        ]),
      ),
    ).toMatch(refused);
  });

  it('system fonts: one name and one class is refused too (review 11: the class is not modelled)', async () => {
    const font = (d: number) =>
      `<< /Type /Font /Subtype /TrueType /BaseFont /Foo /FirstChar 32 /LastChar 33 /Widths [500 500] /Encoding /WinAnsiEncoding /FontDescriptor ${d} 0 R >>`;
    const descriptor = (flags: number) =>
      `<< /Type /FontDescriptor /FontName /Foo /Flags ${flags} /FontBBox [0 0 1000 1000] /ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 700 /StemV 80 >>`;
    expect(
      await order(
        doc('/Font << /F1 10 0 R /F2 11 0 R >>', [
          [10, font(12)],
          [11, font(13)],
          [12, descriptor(34)],
          [13, descriptor(34 | 64)],
        ]),
      ),
    ).toMatch(/two different fonts named Foo are not embedded/);
  });
});
