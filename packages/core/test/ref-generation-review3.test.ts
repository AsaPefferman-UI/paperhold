// Third independent review of PR #61 (1.6.1). Its BREAK tests are now refusals: the first
// gate checks the page tree (pageTreeProblem), and the editor sends its full page list with
// every removal (checkPages). Models the editor's gate faithfully: core's
// edit op (with its readersDisagree / checkRefs gate), then proveRemoval as apps/web/src/lib/proof.ts
// runs it: page count, every page's size and turn, and text/annotations only on the pages
// with removals (PROOF_ALL_PAGES = false). Rendering is not modelled; the noted pages render
// identically anyway (they are untouched in the proof copy).
import { describe, expect, it } from 'vitest';
import { checkRefs } from '../src/content/refs.ts';
import { readersDisagree } from '../src/content/versions.ts';
import { runOp } from '../src/dispatch.ts';
import type { EditItem, EditResult } from '../src/ops/edit.ts';
import type { FractionBox, InspectTextResult } from '../src/ops/inspect-text.ts';
import { proofDifference } from '../src/proof.ts';
import { PDFDocument } from 'pdf-lib';
import { noopCtx, openWithPdfjs, proofReadings } from './helpers.ts';

const buf = (b: Uint8Array) => b.slice().buffer as ArrayBuffer;

/** A plain, well-formed PDF with a classic xref table; objects numbered 1..n in order. */
function classicPdf(bodies: string[], root = '1 0 R'): Uint8Array {
  let out = '%PDF-1.7\n%\xe2\xe3\xcf\xd3\n';
  const offs: number[] = [];
  bodies.forEach((b, i) => {
    offs.push(out.length);
    out += `${i + 1} 0 obj\n${b}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${bodies.length + 1}\n0000000000 65535 f \n`;
  for (const o of offs) out += `${String(o).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${bodies.length + 1} /Root ${root} >>\nstartxref\n${xref}\n%%EOF\n`;
  return Uint8Array.from(out, (c) => c.charCodeAt(0));
}

const stream = (data: string) => `<< /Length ${data.length} >>\nstream\n${data}\nendstream`;
const line = (y: number, s: string) => `BT /F1 14 Tf 72 ${y} Td (${s}) Tj ET`;
const RES = '/Resources << /Font << /F1 3 0 R >> >>';

async function inspect(bytes: Uint8Array) {
  const out = await runOp('inspectText', { file: { name: 'in.pdf', bytes: buf(bytes) } }, noopCtx);
  return (out.data as InspectTextResult).pages;
}

async function pdfjsTexts(bytes: Uint8Array) {
  const task = openWithPdfjs(bytes);
  const doc = await task.promise;
  const pages: string[] = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const c = await (await doc.getPage(i)).getTextContent();
    pages.push(c.items.map((it) => ('str' in it ? it.str : '')).join(' '));
  }
  await task.destroy();
  return pages;
}

/** proveRemoval (apps/web/src/lib/proof.ts) minus rendering, with PROOF_ALL_PAGES = false. */
async function editorProof(
  original: Uint8Array,
  proof: Uint8Array,
  removed: Map<number, FractionBox[]>,
): Promise<string | null> {
  const [a, b] = await Promise.all([proofReadings(original), proofReadings(proof)]);
  if (a.length !== b.length) return 'the page count differs';
  for (let i = 0; i < a.length; i++) {
    const shape = (p: (typeof a)[number]) => `${p.width}x${p.height}@${p.rotate}`;
    if (shape(a[i]!) !== shape(b[i]!)) return `page ${i + 1} has another size or turn`;
  }
  for (const [i, boxes] of removed) {
    if (!a[i] || !b[i]) return `page ${i + 1} missing`; // proveRemoval would throw on getPage
    const why = proofDifference(a[i]!, b[i]!, boxes);
    if (why) return `page ${i + 1}: ${why}`;
  }
  return null;
}

/**
 * The editor's save path for removeText-only edits (Edit.tsx `go`): no `pages` check (that is
 * sent only with redact boxes), the saved file is its own proof copy, removedRuns mapped to the
 * boxes from inspectText.
 */
async function editorRemoveText(bytes: Uint8Array, page: number, runIds: number[]) {
  const info = await inspect(bytes);
  const edits: EditItem[] = [{ kind: 'removeText', page, hash: info[page]!.hash, runs: runIds }];
  const out = await runOp(
    'edit',
    { file: { name: 'in.pdf', bytes: buf(bytes) }, images: [], edits },
    noopCtx,
  );
  const saved = out.files[0]!.bytes;
  const result = out.data as EditResult;
  expect(result.proof).not.toBeNull();
  const removed = new Map<number, FractionBox[]>();
  for (const { page: p, ids } of result.proof!.removedRuns) {
    removed.set(
      p,
      ids.map((id) => info[p]!.runs.find((r) => r.id === id)!.box),
    );
  }
  return { saved, proof: await editorProof(bytes, saved, removed) };
}

/**
 * The page list the editor now sends with every removal (pdf.js's count and every page's ref),
 * checked by core on its own: `checkPages` in ops/edit.ts, without the first gate.
 */
async function removeWithPages(bytes: Uint8Array, page: number) {
  const { checkPages } = await import('../src/ops/edit.ts');
  const task = openWithPdfjs(bytes);
  const doc = await task.promise;
  const refs: [number, number, number][] = [];
  for (let i = 0; i < doc.numPages; i++) {
    const r = (await doc.getPage(i + 1)).ref!;
    refs.push([i, r.num, r.gen]);
  }
  await task.destroy();
  const pdf = await PDFDocument.load(bytes, { updateMetadata: false });
  void page;
  checkPages(pdf, { count: refs.length, refs });
}

describe('review 3: a page tree pdf.js and pdf-lib walk differently (now refused)', () => {
  // Root /Count 2, Kids [N, B]; N is /Pages with /Count 1 but two kids [A, A2].
  // pdf.js trusts /Count when skipping subtrees: its pages are [A, B] (2 pages, last page found,
  // so no recovery). pdf-lib walks every kid: [A, A2, B]. A2 is a decoy laid out like B.
  const file = classicPdf([
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [4 0 R 9 0 R] /Count 2 >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
    '<< /Type /Pages /Parent 2 0 R /Kids [5 0 R 7 0 R] /Count 1 >>',
    `<< /Type /Page /Parent 4 0 R /MediaBox [0 0 612 792] ${RES} /Contents 6 0 R >>`,
    stream(line(700, 'Cover page')),
    `<< /Type /Page /Parent 4 0 R /MediaBox [0 0 612 792] ${RES} /Contents 8 0 R >>`,
    stream(`${line(700, 'Account: XXXXXXXXXX')}\n${line(500, 'Keep this line')}`),
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] ${RES} /Contents 10 0 R >>`,
    stream(`${line(700, 'Account: SECRET4711')}\n${line(500, 'Keep this line')}`),
  ]);

  it('the readers disagree on the pages; the first gate now notices (/Count 1, two kids)', async () => {
    const ctx = (await PDFDocument.load(file, { updateMetadata: false })).context;
    expect(readersDisagree(file, ctx)).toMatch(/\/Count 1 but has 2 pages/);
    expect(checkRefs(ctx)).toEqual({ wrongGeneration: 0, missing: 0, tooLarge: false });
    expect(await pdfjsTexts(file)).toEqual(['Cover page', 'Account: SECRET4711 Keep this line']);
    expect((await inspect(file)).length).toBe(3);
  });

  it('was BREAK: removing the line on page 2 is refused', async () => {
    const info = await inspect(file);
    const run = info[1]!.runs.find((r) => r.box.y < 0.2)!;
    await expect(editorRemoveText(file, 1, [run.id])).rejects.toMatchObject({
      code: 'invalid_input',
    });
  });

  it('and the page list the editor sends would refuse it on its own', async () => {
    await expect(removeWithPages(file, 1)).rejects.toThrow(
      /pages can be read in more than one way/,
    );
  });
});

describe('review 3: a page only pdf-lib sees (now refused, for removeText too)', () => {
  // Root /Count 2, one /Pages kid N with /Count 2 but three kids [A, B, C]. pdf.js trusts the
  // root /Count: pages [A, B]; its last page is found, so it never recovers the tree. pdf-lib
  // walks every kid: [A, B, C]. Pages 1 and 2 are the same object to both readers, so nothing
  // the editor compares differs. C, which pdf.js never shows, draws B's content stream.
  const build = (cContents: string, extra: string[] = []) =>
    classicPdf([
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [4 0 R] /Count 2 >>',
      '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
      '<< /Type /Pages /Parent 2 0 R /Kids [5 0 R 7 0 R 9 0 R] /Count 2 >>',
      `<< /Type /Page /Parent 4 0 R /MediaBox [0 0 612 792] ${RES} /Contents 6 0 R >>`,
      stream(line(700, 'Cover page')),
      `<< /Type /Page /Parent 4 0 R /MediaBox [0 0 612 792] ${RES} /Contents 8 0 R >>`,
      stream(`${line(700, 'Account: SECRET4711')}\n${line(500, 'Keep this line')}`),
      `<< /Type /Page /Parent 4 0 R /MediaBox [0 0 612 792] ${RES} /Contents ${cContents} >>`,
      ...extra,
    ]);

  for (const [name, file] of [
    ['C shares B’s content stream', build('8 0 R')],
    ['C has its own copy', build('10 0 R', [stream(line(700, 'Account: SECRET4711'))])],
  ] as const) {
    it(`was BREAK (${name}): the first gate refuses, and so does the page list`, async () => {
      const ctx = (await PDFDocument.load(file, { updateMetadata: false })).context;
      expect(readersDisagree(file, ctx)).toMatch(/\/Count 2 but has 3 pages/);
      expect(await pdfjsTexts(file)).toEqual(['Cover page', 'Account: SECRET4711 Keep this line']);
      const info = await inspect(file);
      expect(info.length).toBe(3); // core sees a third page; the editor shows "of 2"
      const run = info[1]!.runs.find((r) => r.box.y < 0.2)!;
      await expect(editorRemoveText(file, 1, [run.id])).rejects.toMatchObject({
        code: 'invalid_input',
      });
      await expect(removeWithPages(file, 1)).rejects.toThrow(/pages can be read/);
    });
  }
});

describe('review 3: the rendered check against ordinary removals', () => {
  /** renderedDifference (web lib/proof.ts) at scale 2, with renderPage (pdf.js + napi canvas). */
  async function rendered(a: Uint8Array, b: Uint8Array, page: number, boxes: FractionBox[]) {
    const { renderPage } = await import('./helpers.ts');
    const { pixelDifference, PROOF } = await import('../src/proof.ts');
    const x = await renderPage(a, page + 1, 2);
    const y = await renderPage(b, page + 1, 2);
    const padX = (PROOF.maskPadPt / 612) * x.width;
    const padY = (PROOF.maskPadPt / 792) * x.height;
    const masks = boxes.map(
      (r) =>
        [
          r.x * x.width - padX,
          r.y * x.height - padY,
          (r.x + r.width) * x.width + padX,
          (r.y + r.height) * x.height + padY,
        ] as [number, number, number, number],
    );
    return pixelDifference(x.data, y.data, x.width, x.height, masks);
  }

  for (const [name, content] of [
    ['plain ASCII', 'BT /F1 24 Tf 72 600 Td (Plain words here) Tj ET'],
    ['accented capitals', 'BT /F1 24 Tf 72 600 Td (\\311mile \\305sa \\312tre \\302ge) Tj ET'],
    ['descenders and brackets', 'BT /F1 24 Tf 72 600 Td (jpgqy [\\(|\\)] {}) Tj ET'],
  ] as const) {
    it(`removing a ${name} line: pixels outside the masks`, async () => {
      const file = classicPdf([
        '<< /Type /Catalog /Pages 2 0 R >>',
        '<< /Type /Pages /Kids [4 0 R] /Count 1 >>',
        '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] ${RES} /Contents 5 0 R >>`,
        stream(`${content}\n${line(300, 'Keep this line')}`),
      ]);
      const info = await inspect(file);
      const run = info[0]!.runs.find((r) => r.box.y < 0.4)!;
      const { saved, proof } = await editorRemoveText(file, 0, [run.id]);
      expect(proof).toBeNull();
      const n = await rendered(file, saved, 0, [run.box]);
      process.stdout.write(`RENDER ${name}: ${n} pixels differ (limit 4)\n`);
      expect(n).toBeLessThanOrEqual(4);
    });
  }
});
