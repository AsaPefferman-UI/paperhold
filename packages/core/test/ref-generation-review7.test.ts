// Review 7 (PR #61 at 7ce8624): the operator-list comparison (`readDrawing`) for pages without
// removals, and `syntaxProblem`.
//
// Each case builds a two-page file: page 1 has a line to remove, page 2 draws something that
// depends on the object under test. It removes the line on page 1 through the edit op, runs
// core's model of the editor's proof (`proofOf`), and renders page 2 of the input and of the
// output with pdf.js, as the editor's preview does (`AnnotationMode.ENABLE`).
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { readersDisagree, syntaxProblem } from '../src/content/versions.ts';
import { readFixture } from '../fixtures/corpus.ts';
import { runOp, pagesOf } from './run-op.ts';
import type { EditItem } from '../src/ops/edit.ts';
import type { InspectTextResult } from '../src/ops/inspect-text.ts';
import { noopCtx, proofOf } from './helpers.ts';

const buf = (b: Uint8Array) => b.slice().buffer as ArrayBuffer;
const ascii = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));
const stream = (d: string, extra = '') =>
  `<< ${extra} /Length ${d.length} >>\nstream\n${d}\nendstream`;
const line = (y: number, s: string) => `BT /F1 14 Tf 72 ${y} Td (${s}) Tj ET`;
const pdfjsRoot = new URL('../node_modules/pdfjs-dist/', import.meta.url);

/**
 * A classic-xref file. `catalog` is added to the catalog, page 2 gets `resources`, `content`
 * and `page` (extra page keys); `extra` adds objects from number 8.
 */
function build(o: {
  catalog?: string;
  resources?: string;
  content: string;
  page?: string;
  extra?: string[];
}): Uint8Array {
  const objs = [
    `<< /Type /Catalog /Pages 2 0 R ${o.catalog ?? ''} >>`,
    '<< /Type /Pages /Kids [4 0 R 5 0 R] /Count 2 >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 6 0 R >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << ${o.resources ?? ''} >> /Contents 7 0 R ${o.page ?? ''} >>`,
    stream(`${line(700, 'Remove this line')}\n${line(500, 'Keep this line')}`),
    stream(o.content),
    ...(o.extra ?? []),
  ];
  let out = '%PDF-1.7\n%\xe2\xe3\xcf\xd3\n';
  const offsets: number[] = [];
  objs.forEach((body, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) out += `${String(off).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return ascii(out);
}

/** Render a page as the editor's preview does (thumbnails.ts: AnnotationMode.ENABLE). */
async function render(bytes: Uint8Array, pageNumber: number, scale = 0.5) {
  const task = getDocument({
    data: bytes.slice(),
    standardFontDataUrl: fileURLToPath(new URL('standard_fonts/', pdfjsRoot)).replaceAll('\\', '/'),
    verbosity: 0,
  });
  const doc = await task.promise;
  const page = await doc.getPage(pageNumber);
  const viewport = page.getViewport({ scale });
  const { createCanvas } = await import('@napi-rs/canvas');
  const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
  const context = canvas.getContext('2d');
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({
    canvas: canvas as unknown as HTMLCanvasElement,
    canvasContext: context as unknown as CanvasRenderingContext2D,
    viewport,
    annotationMode: 1, // AnnotationMode.ENABLE
  }).promise;
  const image = context.getImageData(0, 0, canvas.width, canvas.height);
  await task.destroy();
  return { width: canvas.width, data: image.data };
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

type Outcome = { refused: string } | { out: Uint8Array; proof: string | null; changed: number };

/** Remove page 1's top line with the edit op; on success compare page 2 as the preview draws it. */
async function removeOnPage1(file: Uint8Array, comparePage = 2): Promise<Outcome> {
  const info = (
    (await runOp('inspectText', { file: { name: 'in.pdf', bytes: buf(file) } }, noopCtx))
      .data as InspectTextResult
  ).pages;
  const run = info[0]!.runs.find((r) => r.box.y < 0.2) ?? info[0]!.runs[0]!;
  const edits: EditItem[] = [{ kind: 'removeText', page: 0, hash: info[0]!.hash, runs: [run.id] }];
  let out: Uint8Array;
  try {
    const result = await runOp(
      'edit',
      {
        file: { name: 'in.pdf', bytes: buf(file) },
        images: [],
        edits,
        pages: await pagesOf(file),
      },
      noopCtx,
    );
    out = new Uint8Array(result.files[0]!.bytes);
  } catch (e) {
    return { refused: String((e as { code?: string }).code ?? e) };
  }
  const proof = await proofOf(file, out, new Map([[0, [run.box]]]));
  const a = await render(file, comparePage);
  const b = await render(out, comparePage);
  return { out, proof, changed: differing(a.data, b.data) };
}

/** pdf-lib's plain rewrite of a file, and the proof (core's model of the editor's) on it. */
const rewritten = async (bytes: Uint8Array) =>
  (await PDFDocument.load(bytes, { updateMetadata: false })).save();
const proofOfRewrite = async (bytes: Uint8Array) => proofOf(bytes, await rewritten(bytes));

const gate = async (bytes: Uint8Array) =>
  readersDisagree(bytes, (await PDFDocument.load(bytes, { updateMetadata: false })).context);

/** Pixel at user-space point (x, y) of a 612x792 page rendered at 0.5. */
const at = (r: { width: number; data: Uint8ClampedArray }, x: number, y: number) => {
  const i = ((Math.round((792 - y) / 2) * r.width + Math.round(x / 2)) * 4) | 0;
  return [r.data[i], r.data[i + 1], r.data[i + 2]];
};

describe('review 7: a reference keyword run into a number ("8 0 R0")', () => {
  // pdf-lib's parseNumberOrRef takes "R" without checking for a delimiter, so "[8 0 R0]" is
  // [8 0 R, 0] to pdf-lib and [8, 0, R0] (no reference) to pdf.js. pdf-lib writes "[8 0 R 0]",
  // which pdf.js reads as a reference. Since this review `syntaxProblem` reads the source and
  // pdf-lib's rewrite with a mirror of pdf.js's parser and compares the two readings, and the
  // proof compares each page's optional content visibility.

  it('the first gate refuses "R0" in an array', async () => {
    expect(syntaxProblem(ascii('[8 0 R0]'), 0)).toMatch(
      /\[8,0,\{"cmd":"R0"\}\] vs \[\{"ref":"8 0"\},0\]/,
    );
  });

  it('was BLOCKER: an optional content group switched off only in the rewrite (/OFF [8 0 R0])', async () => {
    // Page 2 draws a black box in optional content group 8. pdf.js reads /OFF as holding no
    // reference, so the box shows; in the saved file /OFF lists group 8 and the box is hidden.
    // The page's operator list is the same (the OC id "8R" and the box), its text and
    // annotations too: visibility comes from the catalog when the page is rendered.
    const file = build({
      catalog: '/OCProperties << /OCGs [8 0 R] /D << /OFF [8 0 R0] >> >>',
      resources: '/Properties << /oc1 8 0 R >>',
      content: '/OC /oc1 BDC 0 0 0 rg 150 300 300 200 re f EMC',
      extra: ['<< /Type /OCG /Name (Layer) >>'],
    });
    expect(at(await render(file, 2), 300, 400)).toEqual([0, 0, 0]); // the box shows
    expect(await gate(file)).toMatch(/^object 1: pdf\.js would read pdf-lib's rewrite/);
    expect(await removeOnPage1(file)).toEqual({ refused: 'invalid_input' });
    // Without the first gate, the proof refuses pdf-lib's rewrite: group 8 is hidden in it.
    expect(await proofOfRewrite(file)).toBe(
      'page 2: optional content at drawing operation 1 is hidden in the saved file',
    );
    expect(at(await render(await rewritten(file), 2), 300, 400)).toEqual([255, 255, 255]);
  });

  it('was BLOCKER, reversed: hidden content appears (/BaseState /OFF /ON [8 0 R0])', async () => {
    const file = build({
      catalog: '/OCProperties << /OCGs [8 0 R] /D << /BaseState /OFF /ON [8 0 R0] >> >>',
      resources: '/Properties << /oc1 8 0 R >>',
      content: '/OC /oc1 BDC 0 0 0 rg 150 300 300 200 re f EMC',
      extra: ['<< /Type /OCG /Name (Layer) >>'],
    });
    expect(at(await render(file, 2), 300, 400)).toEqual([255, 255, 255]); // the box is hidden
    expect(await gate(file)).toMatch(/^object 1: pdf\.js would read pdf-lib's rewrite/);
    expect(await removeOnPage1(file)).toEqual({ refused: 'invalid_input' });
    expect(await proofOfRewrite(file)).toBe(
      'page 2: optional content at drawing operation 1 is shown in the saved file',
    );
    expect(at(await render(await rewritten(file), 2), 300, 400)).toEqual([0, 0, 0]);
  });

  it('control: the same trick in a form /BBox changes the operator list and is refused', async () => {
    // pdf.js: /BBox [0 0 10 0 R200] is five items, no box. pdf-lib: [0 0 (10 0 R) 200], written
    // "[0 0 10 0 R 200]", which a form's getArray resolves to [0 0 300 200] (object 10 is 300).
    // The bbox is an operator argument, so the proof refuses (here nothing visible changes).
    const form = stream(
      '0 0 0 rg 0 0 300 200 re f',
      '/Type /XObject /Subtype /Form /BBox [0 0 10 0 R200]',
    );
    const file = build({
      resources: '/XObject << /Fm1 8 0 R >>',
      content: 'q 1 0 0 1 150 300 cm /Fm1 Do Q',
      extra: [form, '<< >>', '300'],
    });
    // Now the first gate refuses it too; the proof alone still does.
    expect(await gate(file)).toMatch(/^object 8: pdf\.js would read pdf-lib's rewrite/);
    expect(await removeOnPage1(file)).toEqual({ refused: 'invalid_input' });
    expect(await proofOfRewrite(file)).toMatch(/^page 2: drawing operation/);
  });
});

describe('review 7: widget appearances are in the compared operator list', () => {
  // page.getOperatorList() defaults to AnnotationMode.ENABLE in pdf.js 6.5 (render() defaults
  // to ENABLE_FORMS), so widget appearances are compared, as the preview (ENABLE) draws them.
  it('a text widget appearance is in readDrawing', async () => {
    const file = build({
      catalog: '/AcroForm << /Fields [9 0 R] >>',
      content: '',
      page: '/Annots [9 0 R]',
      extra: [
        stream('0 0 0 rg 0 0 300 200 re f', '/Type /XObject /Subtype /Form /BBox [0 0 300 200]'),
        '<< /Type /Annot /Subtype /Widget /FT /Tx /T (name) /Rect [150 300 450 500] /F 4 /P 5 0 R /AP << /N 8 0 R >> >>',
      ],
    });
    const { drawings } = await import('./helpers.ts');
    const ops = (await drawings(file, [1])).get(1)!;
    expect(ops.some((o) => o.includes('[0,0,300,200]'))).toBe(true);
    expect(at(await render(file, 2), 300, 400)).toEqual([0, 0, 0]);
  });
});

describe('review 7: syntaxProblem lexing', () => {
  const s = (src: string) => syntaxProblem(ascii(src), 0);
  it('does not refuse # or keywords inside strings, hex strings and comments', () => {
    expect(s('<< /A (a \\( #6a ( nested ) truefalse \\) ) /B 1 >>')).toBeNull();
    expect(s('<< /A <23 36 61> /B (x)>>')).toBeNull();
    expect(s('<< /A 1 %#6a nulltrue\r/B 2 >>')).toBeNull();
    expect(s('<< /A (\\\\) /B (#6a) >>')).toBeNull();
  });
  it('still finds a bad name after a tricky string', () => {
    // Escaped backslash before the close paren: the string ends there.
    expect(s('<< /A (x\\\\) /G#6a 1 >>')).toMatch(/G#6a/);
    // Nested and escaped parens.
    expect(s('<< /A ((a)\\)(b)) /G#6a 1 >>')).toMatch(/G#6a/);
    // A hex string, then a comment, then the name.
    expect(s('<< /A <6a> % c\n /G#6a 1 >>')).toMatch(/G#6a/);
    // A name inside an array inside a dictionary.
    expect(s('<< /A [ (x) <00> /G#6a ] >>')).toMatch(/G#6a/);
  });
  it('a string containing "stream" or "endobj" does not end the scan', () => {
    expect(s('<< /A (endobj stream) /G#6a 1 >>')).toMatch(/G#6a/);
  });
  it('a name spelt "stream" inside a dictionary does not end the scan', () => {
    expect(s('<< /stream 1 /G#6a 1 >>')).toMatch(/G#6a/);
  });
  it('a bare word "stream" inside a dictionary does not end the scan (was the nit)', () => {
    // pdf.js reads the word as a value and goes on; pdf-lib can't read the dictionary.
    expect(s('<< /A stream /G#6a 1 >>')).toBe("pdf-lib can't read it");
  });
  it('a dictionary that pdf.js ends early at a nested "stream" is compared as pdf.js reads it', () => {
    // pdf.js's parser ends the inner dictionary before "stream" without consuming its ">>",
    // which then closes the outer one: /G#6a is outside the object for pdf.js.
    expect(s('<< /A << /B 1 >> stream /G#6a 1 >>')).not.toBeNull();
  });
  it('a top-level number object followed by a name stops after the object', () => {
    expect(s('5\nendobj')).toBeNull();
  });
});

describe('review 7: false refusals on ordinary multi-page files', () => {
  // Page 1 of simple.pdf (text to remove), then every page of other corpus files, copied with
  // pdf-lib. Removing a line on page 1 must pass the proof with every other page compared.
  const names = ['pdf-1.4.pdf', 'pdf-2.0.pdf', 'images.pdf', 'scanned.pdf', 'annotations.pdf'];
  for (const name of names) {
    it(`${name} after an edited page`, async () => {
      const doc = await PDFDocument.create();
      const first = await PDFDocument.load(readFixture('simple.pdf'));
      const [p1] = await doc.copyPages(first, [0]);
      doc.addPage(p1!);
      const other = await PDFDocument.load(readFixture(name));
      for (const p of await doc.copyPages(other, other.getPageIndices())) doc.addPage(p);
      const file = await doc.save({ useObjectStreams: false });
      const r = await removeOnPage1(file);
      if ('refused' in r) throw new Error(`refused: ${r.refused}`);
      expect(r.proof, name).toBeNull();
      expect(r.changed).toBe(0);
    });
  }

  it('unicode file (embedded subset fonts) and the same font on two pages', async () => {
    const file = readFixture('unicode-résumé-日本語.pdf');
    const r = await removeOnPage1(file);
    if ('refused' in r) throw new Error(`refused: ${r.refused}`);
    expect(r.proof).toBeNull();
    expect(r.changed).toBe(0);
  });

  it('a file whose text uses non-shortest decimals on page 2 (pdf-lib copies content streams)', async () => {
    const file = build({
      resources: '/Font << /F1 3 0 R >>',
      content: `0.30000000000000004 0.1 0.2 rg 72.000000001 300 300.5000 200 re f ${line(250, 'Page two')}`,
    });
    const r = await removeOnPage1(file);
    if ('refused' in r) throw new Error(`refused: ${r.refused}`);
    expect(r.proof).toBeNull();
  });
});

describe('review 7: render inputs outside the operator list', () => {
  // The proof alone (`proofOf`, no first gate) between a file and a copy whose catalog or page
  // says something else, as a reader mismatch would make it. Same-length swaps keep the xref.
  const swap = (bytes: Uint8Array, from: string, to: string) => {
    const text = String.fromCharCode(...bytes);
    expect(from.length).toBe(to.length);
    expect(text.includes(from)).toBe(true);
    return ascii(text.replace(from, to));
  };
  const box = '/OC /oc1 BDC 0 0 0 rg 150 300 300 200 re f EMC';

  it('a group switched off behind an optional content membership dictionary (OCMD)', async () => {
    const shown = build({
      catalog: '/OCProperties << /OCGs [8 0 R] /D << /ON  [8 0 R] >> >>',
      resources: '/Properties << /oc1 9 0 R >>',
      content: box,
      extra: ['<< /Type /OCG /Name (Layer) >>', '<< /Type /OCMD /OCGs [8 0 R] /P /AllOn >>'],
    });
    const hidden = swap(shown, '/ON  [8 0 R]', '/OFF [8 0 R]');
    expect(at(await render(shown, 2), 300, 400)).toEqual([0, 0, 0]);
    expect(at(await render(hidden, 2), 300, 400)).toEqual([255, 255, 255]);
    expect(await proofOf(shown, hidden)).toBe(
      'page 2: optional content at drawing operation 1 is hidden in the saved file',
    );
    expect(await proofOf(shown, shown)).toBeNull();
  });

  it("a group's /Usage /View /ViewState, which pdf.js reads for display", async () => {
    const on = build({
      catalog: '/OCProperties << /OCGs [8 0 R] /D << >> >>',
      resources: '/Properties << /oc1 8 0 R >>',
      content: box,
      extra: ['<< /Type /OCG /Name (Layer) /Usage << /View << /ViewState /ON  >> >> >>'],
    });
    const off = swap(on, '/ViewState /ON ', '/ViewState /OFF');
    expect(at(await render(off, 2), 300, 400)).toEqual([255, 255, 255]);
    expect(await proofOf(on, off)).toMatch(
      /^page 2: optional content .* hidden in the saved file$/,
    );
  });

  it('an annotation in an optional content group', async () => {
    const file = build({
      catalog: '/OCProperties << /OCGs [8 0 R] /D << /ON  [8 0 R] >> >>',
      content: '',
      page: '/Annots [10 0 R]',
      extra: [
        '<< /Type /OCG /Name (Layer) >>',
        stream('0 0 0 rg 0 0 300 200 re f', '/Type /XObject /Subtype /Form /BBox [0 0 300 200]'),
        '<< /Type /Annot /Subtype /Square /Rect [150 300 450 500] /F 4 /OC 8 0 R /AP << /N 9 0 R >> >>',
      ],
    });
    const off = swap(file, '/ON  [8 0 R]', '/OFF [8 0 R]');
    expect(at(await render(file, 2), 300, 400)).toEqual([0, 0, 0]);
    expect(at(await render(off, 2), 300, 400)).toEqual([255, 255, 255]);
    expect(await proofOf(file, off)).toMatch(
      /^page 2: optional content at drawing operation \d+ is hidden in the saved file$/,
    );
  });

  it('a crop box moved without changing its size', async () => {
    const file = build({
      content: '0 0 0 rg 150 300 300 200 re f',
      page: '/CropBox [0 0 600 780]',
    });
    const moved = swap(file, '/CropBox [0 0 600 780]', '/CropBox [9 9 609 789]');
    expect(await proofOf(file, moved)).toBe('page 2: its crop box, unit or turn differs');
  });

  it('no false refusal: a file with optional content read the same way keeps its layers', async () => {
    const file = build({
      catalog: '/OCProperties << /OCGs [8 0 R 9 0 R] /D << /OFF [8 0 R] >> >>',
      resources: '/Properties << /oc1 8 0 R /oc2 9 0 R >>',
      content: `${box} /OC /oc2 BDC 0 0 1 rg 150 100 300 100 re f EMC`,
      extra: ['<< /Type /OCG /Name (Hidden) >>', '<< /Type /OCG /Name (Shown) >>'],
    });
    expect(await gate(file)).toBeNull();
    const r = await removeOnPage1(file);
    if ('refused' in r) throw new Error(`refused: ${r.refused}`);
    expect(r.proof).toBeNull();
    expect(r.changed).toBe(0);
  });
});
