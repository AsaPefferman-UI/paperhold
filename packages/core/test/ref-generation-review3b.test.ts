// Review 3, second round (PR #61 at 2178667). The BREAK is now refused: the first gate checks
// every reached stream's /Length (lengthProblem), and the proof compares every page. The editor's gate as Edit.tsx now runs it:
// pdf.js's full page list sent as `pages` (checkPages), core's first gate, then proveRemoval
// (count, every page's size and turn, text/annotations on pages with removals only).
import { PDFDocument } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { readersDisagree } from '../src/content/versions.ts';
import { runOp } from './run-op.ts';
import type { EditItem, EditResult } from '../src/ops/edit.ts';
import type { FractionBox, InspectTextResult } from '../src/ops/inspect-text.ts';
import { noopCtx, openWithPdfjs, proofOf } from './helpers.ts';

const latin1 = new TextDecoder('latin1');
const buf = (b: Uint8Array) => b.slice().buffer as ArrayBuffer;

/** Objects numbered 1..n in order (a body may be raw, including its own stream), classic xref. */
function classicPdf(bodies: string[]): Uint8Array {
  let out = '%PDF-1.7\n%\xe2\xe3\xcf\xd3\n';
  const offs: number[] = [];
  bodies.forEach((b, i) => {
    offs.push(out.length);
    out += `${i + 1} 0 obj\n${b}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${bodies.length + 1}\n0000000000 65535 f \n`;
  for (const o of offs) out += `${String(o).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${bodies.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Uint8Array.from(out, (c) => c.charCodeAt(0));
}
const stream = (d: string) => `<< /Length ${d.length} >>\nstream\n${d}\nendstream`;
const line = (y: number, s: string) => `BT /F1 14 Tf 72 ${y} Td (${s}) Tj ET`;
const RES = '/Resources << /Font << /F1 3 0 R >> >>';

async function pdfjsView(bytes: Uint8Array) {
  const task = openWithPdfjs(bytes);
  const doc = await task.promise;
  const texts: string[] = [];
  const refs: [number, number, number][] = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const p = await doc.getPage(i);
    refs.push([i - 1, p.ref!.num, p.ref!.gen]);
    const c = await p.getTextContent();
    texts.push(c.items.map((it) => ('str' in it ? it.str : '')).join(' '));
  }
  await task.destroy();
  return { texts, pages: { count: refs.length, refs } };
}

async function inspect(bytes: Uint8Array) {
  const out = await runOp('inspectText', { file: { name: 'in.pdf', bytes: buf(bytes) } }, noopCtx);
  return (out.data as InspectTextResult).pages;
}

/** Edit.tsx `go` for a removeText-only save: pages sent, own proof copy, proveRemoval. */
async function editorRemoveText(bytes: Uint8Array, page: number, runIds: number[]) {
  const info = await inspect(bytes);
  const { pages } = await pdfjsView(bytes);
  const edits: EditItem[] = [{ kind: 'removeText', page, hash: info[page]!.hash, runs: runIds }];
  const out = await runOp(
    'edit',
    { file: { name: 'in.pdf', bytes: buf(bytes) }, images: [], edits, pages },
    noopCtx,
  );
  const saved = out.files[0]!.bytes;
  const result = out.data as EditResult;
  const removed = new Map<number, FractionBox[]>();
  for (const { page: p, ids } of result.proof!.removedRuns) {
    removed.set(
      p,
      ids.map((id) => info[p]!.runs.find((r) => r.id === id)!.box),
    );
  }
  return { saved, proof: await proofOf(bytes, saved, removed) };
}

describe('review 3b: pdf-lib and pdf.js end a stream at different endstreams', () => {
  // Page 3's content has /Length pointing at an indirect number (as LibreOffice writes it).
  // pdf.js resolves it, finds "endstream" there and stops: page 3 reads "Appendix". pdf-lib
  // only uses a direct /Length; otherwise it scans for "endstream" counting every "stream" it
  // passes as a nested stream, so a "%stream" comment makes it skip the first endstream and
  // take the hidden line too. Its full rewrite then writes the long stream with a direct
  // /Length, and pdf.js on the download shows the hidden line on page 3.
  const shortPart = `${line(700, 'Appendix')}\n%stream\n`;
  const page3 = `<< /Length 11 0 R >>\nstream\n${shortPart}endstream\n${line(600, 'SECRET4711')}\nendstream`;
  const build = () =>
    classicPdf([
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [4 0 R 6 0 R 8 0 R] /Count 3 >>',
      '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] ${RES} /Contents 5 0 R >>`,
      stream(`${line(700, 'Account SECRET4711')}\n${line(500, 'Keep this line')}`),
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] ${RES} /Contents 7 0 R >>`,
      stream(line(700, 'Middle page')),
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] ${RES} /Contents 9 0 R >>`,
      page3,
      '<< /Producer (x) >>',
      // The length pdf.js uses: up to (not including) the EOL before the first endstream.
      String(shortPart.length - 1),
    ]);
  const file = build();

  it('the first gate now refuses the original: /Length and the data pdf-lib read differ', async () => {
    const ctx = (await PDFDocument.load(file, { updateMetadata: false })).context;
    expect(readersDisagree(file, ctx)).toMatch(
      /stream 9: \/Length says \d+ bytes but \d+ were read/,
    );
    const { texts } = await pdfjsView(file);
    expect(texts).toEqual(['Account SECRET4711 Keep this line', 'Middle page', 'Appendix']);
  });

  it('was BREAK: removing the line on page 1 is refused', async () => {
    const info = await inspect(file);
    const run = info[0]!.runs.find((r) => r.box.y < 0.2)!;
    await expect(editorRemoveText(file, 0, [run.id])).rejects.toMatchObject({
      code: 'invalid_input',
    });
  });

  it("and the proof, now on every page, would refuse pdf-lib's rewrite on page 3", async () => {
    const rewrite = await (await PDFDocument.load(file, { updateMetadata: false })).save();
    expect(latin1.decode(rewrite)).toContain('SECRET4711');
    expect(await proofOf(file, rewrite)).toMatch(/^page 3: text "SECRET4711"/);
  });
});
