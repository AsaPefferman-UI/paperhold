// Review 5 (PR #61 at 9eac419), from code reading: pdf-lib 1.17's decodePDFRawStream applies no
// /DecodeParms predictor (it reads only LZW's EarlyChange), and its object-stream parser uses
// it. pdf.js reverses PNG and TIFF predictors. So one object stream can hold different objects
// for the two readers. pdf-lib's full rewrite writes its own reading of every object, and the
// download then shows pdf.js something it didn't show before. This was a BREAK: removing a line
// on page 1 passed every gate, and the download showed a black box on page 2 that pdf.js hadn't
// drawn. The every-page proof then compared text and annotations, not graphics on unedited
// pages; since review 6 it also compares what every unedited page draws (readDrawing).
// Now the first gate refuses any object stream pdf.js may decode differently (decodeMismatch),
// and core's own stream decoder refuses the same streams.
import { deflateSync } from 'node:zlib';
import {
  PDFContext,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFNumber,
  type PDFObject,
  PDFRawStream,
  PDFRef,
} from 'pdf-lib';
import { decodeStream } from '../src/content/page.ts';
import { describe, expect, it } from 'vitest';
import { readersDisagree } from '../src/content/versions.ts';
import { runOp } from './run-op.ts';
import type { EditItem } from '../src/ops/edit.ts';
import type { InspectTextResult } from '../src/ops/inspect-text.ts';
import { noopCtx, openWithPdfjs, proofOf, renderPage } from './helpers.ts';

const buf = (b: Uint8Array) => b.slice().buffer as ArrayBuffer;
const ascii = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));
const line = (y: number, s: string) => `BT /F1 14 Tf 72 ${y} Td (${s}) Tj ET`;
const stream = (d: string) => `<< /Length ${d.length} >>\nstream\n${d}\nendstream`;

const FIRST = 16;
const HALF = 16; // bytes per pixel (/Colors 16, 8 bits); two pixels (/Columns 2) per row

/**
 * The object stream's data as stored, for /Predictor 2 (TIFF). pdf.js adds each row's first
 * half to its second half; pdf-lib reads the bytes as stored. A row whose first half is NULs
 * reads the same in both. A row whose first half is `NUL % NUL… \n NUL` is a comment in both,
 * and turns its NUL-edged second half into a comment for pdf.js only: pdf-lib reads what is
 * inside. So pdf.js reads object 6 as `<</ca 0>>` and pdf-lib as `<</ca 1 /Z 0>>`.
 */
function objectStream(): Uint8Array {
  const row = (first: number[], second: number[]) => {
    const r = new Uint8Array(2 * HALF);
    r.set(first, 0);
    r.set(second, HALF);
    return r;
  };
  const text = (s: string) => [...ascii(s)];
  const zeros = (n: number) => new Array<number>(n).fill(0);
  const header = text(`6 ${HALF}`.padEnd(FIRST, ' ')); // object 6 starts at the next row
  const hidden = [0, 0x25, ...zeros(HALF - 4), 0x0a, 0];
  const rows = [
    row(header, zeros(HALF)), // never parsed: object 6 is at offset 16
    row(zeros(HALF), text('<</ca ')),
    row(hidden, [0, 0, ...text('1 /Z')]), // only pdf-lib reads "1 /Z"
    row(zeros(HALF), text('0>>')),
  ];
  const out = new Uint8Array(rows.length * 2 * HALF);
  rows.forEach((r, k) => out.set(r, k * 2 * HALF));
  return out;
}

const TIFF = `/Filter /FlateDecode /DecodeParms << /Predictor 2 /Colors ${HALF} /Columns 2 >>`;

/**
 * Pages 1 and 2; page 2 fills a box through ExtGState 6, which only the object stream holds.
 * `decoding` is the object stream's /Filter and /DecodeParms; `data` its stored bytes.
 */
function build(
  decoding = TIFF,
  data: Uint8Array = deflateSync(objectStream()),
  xref: (rows: Uint8Array) => { decoding: string; data: Uint8Array } = (rows) => ({
    decoding: '',
    data: rows,
  }),
): Uint8Array {
  const RES = '/Font << /F1 3 0 R >>';
  const plain: [number, string][] = [
    [1, '<< /Type /Catalog /Pages 2 0 R >>'],
    [2, '<< /Type /Pages /Kids [4 0 R 5 0 R] /Count 2 >>'],
    [3, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>'],
    [
      4,
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << ${RES} >> /Contents 7 0 R >>`,
    ],
    [
      5,
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << ${RES} /ExtGState << /G1 6 0 R >> >> /Contents 8 0 R >>`,
    ],
    [7, stream(`${line(700, 'Remove this line')}\n${line(500, 'Keep this line')}`)],
    [8, stream(`q /G1 gs 0 0 0 rg 150 300 300 200 re f Q\n${line(700, 'Page two')}`)],
  ];
  const parts: Uint8Array[] = [ascii('%PDF-1.7\n%\xe2\xe3\xcf\xd3\n')];
  let size = parts[0]!.length;
  const offsets = new Map<number, number>();
  const add = (b: Uint8Array) => {
    parts.push(b);
    size += b.length;
  };
  for (const [n, body] of plain) {
    offsets.set(n, size);
    add(ascii(`${n} 0 obj\n${body}\nendobj\n`));
  }
  offsets.set(9, size);
  add(
    ascii(
      `9 0 obj\n<< /Type /ObjStm /N 1 /First ${FIRST} ${decoding} /Length ${data.length} >>\n` +
        'stream\n',
    ),
  );
  add(data);
  add(ascii('\nendstream\nendobj\n'));
  offsets.set(10, size);
  const rows = new Uint8Array(11 * 7);
  for (let n = 0; n <= 10; n++) {
    const at = n * 7;
    if (n === 0) continue;
    if (n === 6) {
      rows.set([2, 0, 0, 0, 9, 0, 0], at);
      continue;
    }
    const o = offsets.get(n)!;
    rows.set([1, (o >>> 24) & 255, (o >>> 16) & 255, (o >>> 8) & 255, o & 255, 0, 0], at);
  }
  const xrefAt = size;
  const table = xref(rows);
  add(
    ascii(
      `10 0 obj\n<< /Type /XRef /Size 11 /Root 1 0 R /W [1 4 2] ${table.decoding} ` +
        `/Length ${table.data.length} >>\nstream\n`,
    ),
  );
  add(table.data);
  add(ascii(`\nendstream\nendobj\nstartxref\n${xrefAt}\n%%EOF\n`));
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

async function pdfjsPages(bytes: Uint8Array) {
  const task = openWithPdfjs(bytes);
  const doc = await task.promise;
  const refs: [number, number, number][] = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const p = await doc.getPage(i);
    refs.push([i - 1, p.ref!.num, p.ref!.gen]);
  }
  await task.destroy();
  return { count: refs.length, refs };
}

/** Red, green and blue at the box's centre on page 2 (scale 0.5). */
async function boxCentre(bytes: Uint8Array): Promise<number[]> {
  const { width, data } = await renderPage(bytes, 2, 0.5);
  const x = 150;
  const y = 196; // (792 - 400) / 2
  const i = (y * width + x) * 4;
  return [data[i]!, data[i + 1]!, data[i + 2]!];
}

const file = build();

describe('review 5: an object stream with a predictor reads differently in pdf-lib', () => {
  it('pdf.js and pdf-lib read object 6 differently', async () => {
    const doc = await PDFDocument.load(file, { updateMetadata: false });
    const six = doc.context.lookup(PDFRef.of(6, 0));
    expect(six).toBeInstanceOf(PDFDict);
    expect((six as PDFDict).get(PDFName.of('ca'))).toEqual(PDFNumber.of(1));
    // pdf.js draws no box on page 2 of the original.
    expect(await boxCentre(file)).toEqual([255, 255, 255]);
  });

  it("pdf-lib's rewrite shows pdf.js a box on page 2 that wasn't there", async () => {
    const rewrite = await (
      await PDFDocument.load(file, { updateMetadata: false })
    ).save({
      useObjectStreams: false,
    });
    expect((await boxCentre(rewrite))[0]).toBeLessThan(50);
  });

  it("since review 6 the proof also compares page 2's drawing, and refuses pdf-lib's rewrite", async () => {
    const rewrite = await (await PDFDocument.load(file, { updateMetadata: false })).save();
    expect(await proofOf(file, rewrite)).toBe('page 2: drawing operation 2 differs');
    expect((await boxCentre(rewrite))[0]).toBeLessThan(50);
  });

  it('the first gate refuses it: the object stream has a predictor', async () => {
    const ctx = (await PDFDocument.load(file, { updateMetadata: false })).context;
    expect(readersDisagree(file, ctx)).toBe(
      'stream 9: has a /Predictor, which pdf.js applies and pdf-lib does not',
    );
  });

  it('was BREAK: removing a line on page 1 is refused', async () => {
    const info = (
      (await runOp('inspectText', { file: { name: 'in.pdf', bytes: buf(file) } }, noopCtx))
        .data as InspectTextResult
    ).pages;
    const run = info[0]!.runs.find((r) => r.box.y < 0.2)!; // the top line
    const edits: EditItem[] = [
      { kind: 'removeText', page: 0, hash: info[0]!.hash, runs: [run.id] },
    ];
    await expect(
      runOp(
        'edit',
        {
          file: { name: 'in.pdf', bytes: buf(file) },
          images: [],
          edits,
          pages: await pdfjsPages(file),
        },
        noopCtx,
      ),
    ).rejects.toMatchObject({ code: 'invalid_input' });
  });
});

describe('review 5 sweep: other decoding pdf.js does and pdf-lib does not', () => {
  // The same object stream, readable the same way by both, stored under other parameters.
  const same = ascii(`6 0`.padEnd(FIRST, ' ') + '<</ca 0>>');
  const gate = async (bytes: Uint8Array) =>
    readersDisagree(bytes, (await PDFDocument.load(bytes, { updateMetadata: false })).context);

  it('a PNG predictor (/Predictor 12) is refused by name, not by accident', async () => {
    expect(
      await gate(build('/Filter /FlateDecode /DecodeParms << /Predictor 12 /Columns 4 >>')),
    ).toMatch(/stream 9: has a \/Predictor/);
  });

  it('parameters given as an array, one per filter, are checked too', async () => {
    expect(
      await gate(build(`/Filter [/FlateDecode] /DecodeParms [${'<< /Predictor 2 >>'}]`)),
    ).toMatch(/stream 9: has a \/Predictor/);
  });

  it('/F and /DP, which pdf.js reads before /Filter and /DecodeParms, are refused', async () => {
    // pdf-lib inflates; pdf.js would decode ASCII hex instead.
    expect(await gate(build('/Filter /FlateDecode /F /ASCIIHexDecode', deflateSync(same)))).toMatch(
      /stream 9: uses \/F or \/DP/,
    );
    expect(
      await gate(build('/Filter /FlateDecode /DP << /Predictor 12 >>', deflateSync(same))),
    ).toMatch(/stream 9: uses \/F or \/DP/);
  });

  it("a filter abbreviation pdf.js knows and pdf-lib doesn't leaves pdf-lib without the object", async () => {
    expect(await gate(build('/Filter /Fl', deflateSync(same)))).toBe(
      'object 6 is listed but not read',
    );
  });

  it('no predictor, /Predictor 1 and other parameters alone still pass', async () => {
    expect(await gate(build('/Filter /FlateDecode', deflateSync(same)))).toBeNull();
    expect(
      await gate(
        build('/Filter /FlateDecode /DecodeParms << /Predictor 1 /Columns 4 >>', deflateSync(same)),
      ),
    ).toBeNull();
    expect(await gate(build('', same))).toBeNull();
  });

  it("core's own decoder (content, fonts) refuses the same streams", async () => {
    const ctx = PDFContext.create();
    const content = (dict: Record<string, PDFObject>, data: Uint8Array) =>
      PDFRawStream.of(ctx.obj(dict as never) as unknown as PDFDict, data);
    const z = deflateSync(ascii('BT ET'));
    const fl = PDFName.of('FlateDecode');
    expect(decodeStream(ctx, content({ Filter: fl }, z), 1000)).toBeInstanceOf(Uint8Array);
    expect(decodeStream(ctx, content({ F: fl }, z), 1000)).toBe('content-filter');
    expect(decodeStream(ctx, content({ Filter: fl, DP: ctx.obj({}) }, z), 1000)).toBe(
      'content-filter',
    );
    expect(
      decodeStream(
        ctx,
        content({ Filter: ctx.obj([fl]), DecodeParms: ctx.obj([{ Predictor: 12 }]) }, z),
        1000,
      ),
    ).toBe('content-filter');
  });
});

describe('review 5 sweep: core reads an xref stream only as pdf.js would', () => {
  const same = ascii(`6 0`.padEnd(FIRST, ' ') + '<</ca 0>>');
  const plainStream = '/Filter /FlateDecode';
  const gate = async (bytes: Uint8Array) =>
    readersDisagree(bytes, (await PDFDocument.load(bytes, { updateMetadata: false })).context);
  /** The table's rows behind PNG "None" tags, as pdf.js reads /Predictor 12 /Columns 7. */
  const png = (rows: Uint8Array) => {
    const out = new Uint8Array((rows.length / 7) * 8);
    for (let k = 0; k < rows.length / 7; k++) out.set(rows.subarray(k * 7, k * 7 + 7), k * 8 + 1);
    return deflateSync(out);
  };
  const withTable = (decoding: string, data: (rows: Uint8Array) => Uint8Array) =>
    build(plainStream, deflateSync(same), (rows) => ({ decoding, data: data(rows) }));

  it('a predicted table passes, with its parameters in a dictionary or a one-entry array', async () => {
    expect(
      await gate(
        withTable('/Filter /FlateDecode /DecodeParms << /Predictor 12 /Columns 7 >>', png),
      ),
    ).toBeNull();
    expect(
      await gate(
        withTable('/Filter [/FlateDecode] /DecodeParms [<< /Predictor 12 /Columns 7 >>]', png),
      ),
    ).toBeNull();
  });

  it('/F, /DP, other colours or bit depths, and indirect parameters are refused', async () => {
    const refused = "the cross-reference table can't be read";
    for (const decoding of [
      '/Filter /FlateDecode /F /ASCIIHexDecode /DecodeParms << /Predictor 12 /Columns 7 >>',
      '/Filter /FlateDecode /DP << /Predictor 12 /Columns 7 >>',
      '/Filter /FlateDecode /DecodeParms << /Predictor 12 /Columns 7 /Colors 1 /BPC 4 >>',
      '/Filter /FlateDecode /DecodeParms << /Predictor 12 /Columns 7 /Colors 2 >>',
      '/Filter /FlateDecode /DecodeParms << /Predictor 3 0 R /Columns 7 >>',
      '/Filter /FlateDecode /DecodeParms 3 0 R',
    ]) {
      expect(await gate(withTable(decoding, png)), decoding).toBe(refused);
    }
  });

  it('review 18: /BPC read before /BitsPerComponent, and predictors above 15, as pdf.js does', async () => {
    const refused = "the cross-reference table can't be read";
    // pdf.js reads /BPC 4 here; core read /BitsPerComponent 8.
    expect(
      await gate(
        withTable(
          '/Filter /FlateDecode /DecodeParms << /Predictor 12 /Columns 7 /BitsPerComponent 8 /BPC 4 >>',
          png,
        ),
      ),
    ).toBe(refused);
    // pdf.js throws "Unsupported predictor" and rebuilds its table; core read it as PNG.
    expect(
      await gate(
        withTable('/Filter /FlateDecode /DecodeParms << /Predictor 16 /Columns 7 >>', png),
      ),
    ).toBe(refused);
    expect(
      await gate(
        withTable('/Filter /FlateDecode /DecodeParms << /Predictor 15 /Columns 7 >>', png),
      ),
    ).toBeNull();
  });
});
