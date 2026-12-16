// Review 8 (PR #61 at c188c76): the pdf.js syntax mirror (`pdfjs-syntax.ts`, `syntaxProblem`)
// and render inputs outside the compared operator list.
//
// Since this review: the first gate reads object stream members as pdf.js bounds them, refuses
// offsets out of order, and reads classic trailers and xref-stream dictionaries with the
// mirror; the proof compares pdf.js's own `transparency` flag for every page. Each BLOCKER is
// refused by the gate, and the proof alone refuses pdf-lib's rewrite of it.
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
import { pdfjsObject } from '../src/content/pdfjs-syntax.ts';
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
 * A file with a cross-reference stream. Objects 1-7 as in earlier reviews (page 2 gets
 * `resources`, `content` and `page`), `extra` from number 8, then an uncompressed object stream
 * holding `packed` (object numbers from 20) at the given offsets (`pairs` text overrides the
 * computed header), then the xref stream.
 */
function buildPacked(o: {
  resources?: string;
  content: string;
  page?: string;
  extra?: string[];
  /** The object stream's header ("num offset ..." pairs) and its object data. */
  header: string;
  data: string;
  count: number;
  /** No end-of-line between the object stream's data and "endstream". */
  tight?: boolean;
}): Uint8Array {
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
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
  const packNum = objs.length + 1;
  const xrefNum = packNum + 1;
  const head = `${o.header} `;
  const packData = head + o.data;
  offsets.push(out.length);
  out += `${packNum} 0 obj\n<< /Type /ObjStm /N ${o.count} /First ${head.length} /Length ${packData.length} >>\nstream\n${packData}${o.tight ? '' : '\n'}endstream\nendobj\n`;
  const xrefAt = out.length;
  // W [1 4 2]: objects 0..xrefNum, then 20..20+count-1 in the object stream.
  const rows: number[][] = [[0, 0, 65535]];
  offsets.forEach((off) => rows.push([1, off, 0]));
  rows.push([1, xrefAt, 0]);
  for (let k = 0; k < o.count; k++) rows.push([2, packNum, k]);
  const bytes: number[] = [];
  for (const [t, f2, f3] of rows) {
    bytes.push(t!, (f2! >>> 24) & 255, (f2! >>> 16) & 255, (f2! >>> 8) & 255, f2! & 255);
    bytes.push((f3! >>> 8) & 255, f3! & 255);
  }
  const bin = String.fromCharCode(...bytes);
  out += `${xrefNum} 0 obj\n<< /Type /XRef /Size ${20 + o.count} /W [1 4 2] /Index [0 ${xrefNum + 1} 20 ${o.count}] /Root 1 0 R /Length ${bin.length} >>\nstream\n${bin}\nendstream\nendobj\n`;
  out += `startxref\n${xrefAt}\n%%EOF\n`;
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

/** pdf.js's own reading of object `num` 0 of a file (through the worker's xref). */
async function pdfjsSees(bytes: Uint8Array, pageNumber: number) {
  const task = getDocument({ data: bytes.slice(), verbosity: 0 });
  const doc = await task.promise;
  const page = await doc.getPage(pageNumber);
  const ops = await page.getOperatorList();
  await task.destroy();
  return ops.fnArray.length;
}

// (An annotation appearance would not do: pdf.js composites the transparent canvas back before
// it draws the first annotation, `#restoreInitialState` in `beginAnnotation`.)
// A Type 3 font whose one glyph fills its square white with blend mode Difference, from the
// font's own resources. pdf.js draws glyphs on the page canvas, so on an opaque white canvas the
// square is black; on the transparent canvas pdf.js uses when it decides the page has blend
// modes, it is white. `hasBlendModes` looks at the page's ExtGStates and forms, not at fonts.
const type3 = [
  // 8: the font
  '<< /Type /Font /Subtype /Type3 /FontBBox [0 0 1000 1000] /FontMatrix [0.001 0 0 0.001 0 0] /CharProcs << /a 9 0 R >> /Encoding << /Type /Encoding /Differences [97 /a] >> /FirstChar 97 /LastChar 97 /Widths [1000] /Resources << /ExtGState << /D << /BM /Difference >> >> >> >>',
  // 9: the glyph
  stream('1000 0 d0 /D gs 1 1 1 rg 0 0 1000 1000 re f'),
];
const glyph = 'BT /T3 200 Tf 150 300 Td (a) Tj ET';

describe('review 8: an object stream member pdf.js reads only up to the next member', () => {
  // pdf.js (XRef.fetchCompressed) parses member i of an object stream from a sub-stream that
  // ends where member i+1 begins. pdf-lib (PDFObjectStreamParser) and the first gate
  // (`tableObject` + `syntaxProblem`, which give the mirror the whole decoded stream from the
  // member's offset) read past that point. Header "20 0 21 7", data "/Normal1 ": pdf.js reads
  // object 20 as /Normal and object 21 as 1; pdf-lib and the mirror read /Normal1 and 1.
  // pdf-lib writes "/Normal1", which pdf.js then reads as /Normal1.
  //
  // Object 20 is the /BM of an ExtGState that page 2 lists but never uses, so the operator list
  // is identical; only pdf.js's page-level transparency flag changes: /Normal is no blend mode,
  // /Normal1 is one. The flag is a render input the proof does not compare (proof.ts says a
  // blend mode that changes pixels is in the list; here it is, in the Type 3 glyph, but the
  // flag that decides what it does comes from an unused resource).
  const file = buildPacked({
    resources: '/Font << /T3 8 0 R >> /ExtGState << /GS9 << /BM 20 0 R >> >>',
    content: glyph,
    extra: type3,
    header: '20 0 21 7',
    data: '/Normal1 ',
    count: 2,
  });

  it('the mirror reads the member past its end, as pdf-lib does', () => {
    const data = ascii('/Normal1 ');
    expect(pdfjsObject(data, 0)).toEqual({ value: { name: 'Normal1' } });
    // What pdf.js's sub-stream holds:
    expect(pdfjsObject(data.subarray(0, 7), 0)).toEqual({ value: { name: 'Normal' } });
    expect(syntaxProblem(data, 0)).toBeNull();
    // Given the bytes pdf.js reads, the gate sees the two readings differ.
    expect(syntaxProblem(data, 0, [data.subarray(0, 7), 0])).toMatch(
      /\{"name":"Normal"\} vs \{"name":"Normal1"\}/,
    );
  });

  it('was BLOCKER: the member pdf.js cuts short is refused, and the proof alone refuses the rewrite', async () => {
    expect(await pdfjsSees(file, 2)).toBeGreaterThan(0);
    expect(at(await render(file, 2), 250, 400)).toEqual([0, 0, 0]); // Difference on white
    expect(await gate(file)).toMatch(
      /^object 20: pdf\.js would read pdf-lib's rewrite of it differently \(.*"Normal".* vs .*"Normal1"/,
    );
    expect(await removeOnPage1(file)).toEqual({ refused: 'invalid_input' });
    expect(at(await render(await rewritten(file), 2), 250, 400)).toEqual([255, 255, 255]);
    expect(await proofOfRewrite(file)).toBe(
      "page 2: pdf.js's transparency flag is on in the saved file",
    );
  });

  it('control: the same file with the members apart ("21 8") draws the same after the edit', async () => {
    const same = buildPacked({
      resources: '/Font << /T3 8 0 R >> /ExtGState << /GS9 << /BM 20 0 R >> >>',
      content: glyph,
      extra: type3,
      header: '20 0 21 8',
      data: '/Normal 1 ',
      count: 2,
    });
    const r = await removeOnPage1(same);
    if ('refused' in r) throw new Error(`refused: ${r.refused}`);
    expect(r.proof).toBeNull();
    expect(r.changed).toBe(0);
  });
});

describe('review 8: object stream members pdf.js cannot read at all', () => {
  // pdf.js computes each member's length as the next offset minus this one and throws
  // ("Invalid offset in the ObjStm stream") when it is negative, for every member of the
  // stream. pdf-lib and the first gate go to each offset and never compare offsets. Header
  // "20 7 21 0": object 20 (an ExtGState with /BM /Multiply that page 2 lists and never uses)
  // fails in pdf.js, and `hasBlendModes` skips an ExtGState it can't fetch; pdf-lib's rewrite
  // stores it plainly, so the saved file has the blend mode and the page's transparency flag.
  const packed = (header: string, data: string) =>
    buildPacked({
      resources: '/Font << /T3 8 0 R >> /ExtGState << /GS9 20 0 R >>',
      content: glyph,
      extra: type3,
      header,
      data,
      count: 2,
    });

  it('was BLOCKER: offsets out of order are refused, and the proof alone refuses the rewrite', async () => {
    const file = packed('20 7 21 0', '1      << /BM /Multiply >> ');
    expect(await gate(file)).toBe('object 20: its object stream 10 lists offsets out of order');
    expect(await removeOnPage1(file)).toEqual({ refused: 'invalid_input' });
    expect(at(await render(file, 2), 250, 400)).toEqual([0, 0, 0]);
    expect(at(await render(await rewritten(file), 2), 250, 400)).toEqual([255, 255, 255]);
    expect(await proofOfRewrite(file)).toBe(
      "page 2: pdf.js's transparency flag is on in the saved file",
    );
  });

  it('two members at the same offset (pdf.js reads nothing for the first) are refused', async () => {
    expect(await gate(packed('20 0 21 0', '<< /BM /Multiply >> '))).toBe(
      'object 20: its object stream 10 lists offsets out of order',
    );
  });

  it('an object listed twice in one object stream is refused', async () => {
    expect(await gate(packed('20 0 20 20', '<< /BM /Normal >>   << /BM /Multiply >> '))).toMatch(
      /lists an object twice|not where the cross-reference table says/,
    );
  });

  it('control: increasing offsets pass and the edit draws the same', async () => {
    const file = packed('20 0 21 20', '<< /BM /Multiply >>  1 ');
    expect(await gate(file)).toBeNull();
    const r = await removeOnPage1(file);
    if ('refused' in r) throw new Error(`refused: ${r.refused}`);
    expect(r.proof).toBeNull();
    expect(r.changed).toBe(0);
  });
});

describe('review 8: the last member of an uncompressed object stream', () => {
  // For the last member pdf.js's sub-stream has no length, and `Stream.makeSubStream` of a
  // file-backed stream then runs to the end of the FILE, past the stream's data. With no
  // end-of-line before "endstream", "/Normal" + "endstream" is one name to pdf.js
  // (/Normalendstream, a blend mode), while pdf-lib and the gate's mirror read the decoded data
  // only (/Normal). pdf-lib writes "/Normal": the transparency flag turns off in the saved file.
  const last = (tight: boolean) =>
    buildPacked({
      resources: '/Font << /T3 8 0 R >> /ExtGState << /GS9 << /BM 20 0 R >> >>',
      content: glyph,
      extra: type3,
      header: '20 0',
      data: '/Normal',
      count: 1,
      tight,
    });

  it('was BLOCKER: the member running into "endstream" is refused, and the proof alone refuses the rewrite', async () => {
    const file = last(true);
    expect(await gate(file)).toMatch(/^object 20: .*"Normalendstream".* vs .*"Normal"/);
    expect(await removeOnPage1(file)).toEqual({ refused: 'invalid_input' });
    expect(at(await render(file, 2), 250, 400)).toEqual([255, 255, 255]);
    expect(at(await render(await rewritten(file), 2), 250, 400)).toEqual([0, 0, 0]);
    expect(await proofOfRewrite(file)).toBe(
      "page 2: pdf.js's transparency flag is off in the saved file",
    );
  });

  it('control: with an end of line before "endstream" it passes', async () => {
    const file = last(false);
    expect(await gate(file)).toBeNull();
    const r = await removeOnPage1(file);
    if ('refused' in r) throw new Error(`refused: ${r.refused}`);
    expect(r.proof).toBeNull();
    expect(r.changed).toBe(0);
  });
});

describe('review 8: the classic trailer is read with regular expressions, not the mirror', () => {
  // readTable takes /Prev (and /Root, /XRefStm) from the trailer text with
  // /\/Prev\s+(\d+)/, so "/Prev 123" inside a string counts. pdf.js parses the trailer and
  // sees no /Prev. The gate then fills its table from a section pdf.js never reads: object 20
  // is listed only there. pdf.js has no entry for it and reads null; pdf-lib reads the
  // object and the saved file lists it.
  function classic(): Uint8Array {
    const objs = [
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [4 0 R 5 0 R] /Count 2 >>',
      '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 6 0 R >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /T3 8 0 R >> /ExtGState << /GS9 20 0 R >> >> /Contents 7 0 R >>',
      stream(`${line(700, 'Remove this line')}\n${line(500, 'Keep this line')}`),
      stream(glyph),
      ...type3,
    ];
    let out = '%PDF-1.7\n%\xe2\xe3\xcf\xd3\n';
    const offsets: number[] = [];
    objs.forEach((body, i) => {
      offsets.push(out.length);
      out += `${i + 1} 0 obj\n${body}\nendobj\n`;
    });
    const at20 = out.length;
    out += '20 0 obj\n<< /BM /Multiply >>\nendobj\n';
    const older = out.length;
    out += `xref\n20 1\n${String(at20).padStart(10, '0')} 00000 n \ntrailer\n<< /Size 21 >>\n`;
    const xref = out.length;
    out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
    for (const o of offsets) out += `${String(o).padStart(10, '0')} 00000 n \n`;
    out += `trailer\n<< /Size 21 /Root 1 0 R /Note (/Prev ${older}) >>\nstartxref\n${xref}\n%%EOF\n`;
    return ascii(out);
  }

  it('was BLOCKER: "/Prev" in a trailer string is not a /Prev; refused, and the proof alone refuses the rewrite', async () => {
    const file = classic();
    // pdf.js doesn't list object 20; pdf-lib reads it.
    expect(await gate(file)).toBe('object 20 is not where the cross-reference table says');
    expect(await removeOnPage1(file)).toEqual({ refused: 'invalid_input' });
    expect(at(await render(file, 2), 250, 400)).toEqual([0, 0, 0]);
    expect(at(await render(await rewritten(file), 2), 250, 400)).toEqual([255, 255, 255]);
    expect(await proofOfRewrite(file)).toBe(
      "page 2: pdf.js's transparency flag is on in the saved file",
    );
  });
});

describe('review 8: nits in the mirror', () => {
  it('nit: after a sign or point, NUL and form feed end a number in the mirror but not in pdf.js', () => {
    // pdf.js's getNumber returns 0 only for isWhiteSpace (space, tab, CR, LF), "(", "<" or
    // EOF and throws on anything else; the mirror uses specialChars === 1, which also has
    // NUL and FF. pdf-lib can't parse "-" or "." alone, so the gate refuses these anyway.
    // Fixed: the mirror throws, as pdf.js does, and the gate refuses.
    expect(pdfjsObject(ascii('[-\x00]'), 0)).toBeUndefined();
    expect(pdfjsObject(ascii('[.\x0c]'), 0)).toBeUndefined();
    expect(pdfjsObject(ascii('[- ]'), 0)).toEqual({ value: [0] });
    expect(syntaxProblem(ascii('[-\x00]'), 0)).toBe("pdf.js can't read it");
  });
});

describe('review 8: the gate reads headers, trailers and xref streams as pdf.js does', () => {
  it('nit: "N G obj.5" (pdf.js reads the word "obj.5" and throws) is refused', async () => {
    const file = ascii(
      String.fromCharCode(
        ...buildPacked({
          resources: '/Font << /T3 8 0 R >>',
          content: glyph,
          extra: type3,
          header: '20 0',
          data: '1',
          count: 1,
        }),
      ).replace('8 0 obj\n', '8 0 obj.5'),
    );
    expect(await gate(file)).toMatch(/object 8|cross-reference table/);
  });

  it('a /Prev in a string of an xref stream dictionary is not taken as one', async () => {
    const base = buildPacked({
      resources: '/Font << /T3 8 0 R >>',
      content: glyph,
      extra: type3,
      header: '20 0',
      data: '1',
      count: 1,
    });
    const text = String.fromCharCode(...base);
    // Same length: the xref offsets stay right.
    const doctored = ascii(text.replace('/Type /XRef', '/T(/Prev 0)'));
    expect(doctored.length).toBe(base.length);
    // Not an xref stream to pdf.js's reading of the dictionary (no /Type /XRef) and no /Prev.
    expect(await gate(doctored)).toBe("the cross-reference table can't be read");
    expect(await gate(base)).toBeNull();
  });

  it('an xref stream whose /W is a reference is refused (pdf.js would resolve it)', async () => {
    const base = buildPacked({
      resources: '/Font << /T3 8 0 R >>',
      content: glyph,
      extra: type3,
      header: '20 0',
      data: '1',
      count: 1,
    });
    const text = String.fromCharCode(...base);
    expect(await gate(ascii(text.replace('/W [1 4 2]', '/W 3 0 R  ')))).toBe(
      "the cross-reference table can't be read",
    );
  });
});

describe("review 8: the proof reads pdf.js's own transparency flag", () => {
  it('a page whose unused ExtGState names a blend mode reads transparency true', async () => {
    const { drawings } = await import('./helpers.ts');
    const file = buildPacked({
      resources: '/ExtGState << /GS9 << /BM /Multiply >> >>',
      content: '0 0 0 rg 10 10 10 10 re f',
      header: '20 0',
      data: '1',
      count: 1,
    });
    const plain = buildPacked({
      resources: '/ExtGState << /GS9 << /BM /Normal >> >>',
      content: '0 0 0 rg 10 10 10 10 re f',
      header: '20 0',
      data: '1',
      count: 1,
    });
    expect((await drawings(file, [1])).get(1)![1]).toBe('transparency true');
    expect((await drawings(plain, [1])).get(1)![1]).toBe('transparency false');
  });

  it('readDrawing refuses a page when pdf.js gives no flag (no hook, or the hook is not called)', async () => {
    const { readDrawing } = await import('../src/proof.ts');
    const page = {
      getOperatorList: async () => ({ fnArray: [], argsArray: [] }),
      objs: { get: () => undefined },
      commonObjs: { get: () => undefined },
      view: [0, 0, 612, 792],
      userUnit: 1,
      rotate: 0,
    };
    const oc = { isVisible: () => true };
    await expect(readDrawing(page, oc)).rejects.toThrow('pdf.js gives no transparency flag');
    const _transport = { getRenderingIntent: () => ({ cacheKey: '1_x_y' }) };
    const silent = { ...page, _transport, _startRenderPage: () => undefined };
    await expect(readDrawing(silent, oc)).rejects.toThrow('pdf.js sent no transparency flag');
    // And the hook is put back.
    expect(Object.hasOwn(silent, '_startRenderPage')).toBe(true);
    // Review 9: a flag sent for another intent (another cacheKey) doesn't count.
    const other = {
      ...page,
      _transport,
      _startRenderPage: () => undefined,
      async getOperatorList() {
        (this as { _startRenderPage(t: boolean, k: string): void })._startRenderPage(true, '2_x_y');
        return { fnArray: [], argsArray: [] };
      },
    };
    await expect(readDrawing(other, oc)).rejects.toThrow('pdf.js sent no transparency flag');
    const right = {
      ...other,
      async getOperatorList() {
        (this as { _startRenderPage(t: boolean, k: string): void })._startRenderPage(true, '1_x_y');
        return { fnArray: [], argsArray: [] };
      },
    };
    expect((await readDrawing(right, oc))[1]).toBe('transparency true');
  });
});
