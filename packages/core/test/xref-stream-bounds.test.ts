import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { deflateSync } from 'node:zlib';
import {
  PDFArray,
  PDFContext,
  PDFDocument,
  PDFName,
  PDFNumber,
  PDFRawStream,
  PDFXRefStreamParser,
} from 'pdf-lib';
import { describe, expect, it, vi } from 'vitest';
import { loadPdf, preflight } from '../src/pdf.ts';

/**
 * patches/pdf-lib@1.17.1.patch bounds PDFXRefStreamParser by its data: the regex preflight in
 * pdf.ts is only a first filter, and a fuzz-found bypass (name escapes, comments, indirect
 * values, signs) of it hung the tab while pdf-lib walked a huge /Size, /Index or /W.
 */

const parse = (dict: Record<string, number | number[]>, data: number[]) => {
  const context = PDFContext.create();
  const d = context.obj({ Type: 'XRef' });
  for (const [key, value] of Object.entries(dict)) {
    if (!Array.isArray(value)) {
      d.set(PDFName.of(key), PDFNumber.of(value));
      continue;
    }
    const array = PDFArray.withContext(context);
    for (const n of value) array.push(PDFNumber.of(n));
    d.set(PDFName.of(key), array);
  }
  const stream = PDFRawStream.of(d, Uint8Array.from(data));
  return PDFXRefStreamParser.forStream(stream).parseIntoContext();
};

// Three entries of widths 1 2 1: free 0, in-use at 0x10, in-use at 0x20 generation 3.
const data = [0, 0, 0, 0, 1, 0, 0x10, 0, 1, 0, 0x20, 3];

describe('the patched cross-reference stream parser', () => {
  it('still reads an ordinary stream exactly', () => {
    const entries = parse({ Size: 3, W: [1, 2, 1] }, data);
    expect(entries.map((e) => [e.ref.objectNumber, e.ref.generationNumber, e.offset])).toEqual([
      [0, 0, 0],
      [1, 0, 0x10],
      [2, 3, 0x20],
    ]);
    expect(entries.map((e) => e.deleted)).toEqual([true, false, false]);
    const sub = parse({ Size: 30, W: [1, 2, 1], Index: [10, 1, 20, 2] }, data);
    expect(sub.map((e) => e.ref.objectNumber)).toEqual([10, 20, 21]);
    // A type width of 0 means every entry is in use (type 1).
    const typeless = parse({ Size: 2, W: [0, 1, 0] }, [5, 6]);
    expect(typeless.map((e) => [e.offset, e.deleted])).toEqual([
      [5, false],
      [6, false],
    ]);
  });

  // Each would have pdf-lib walk far past the 12 bytes of data. The sizes stay fast unpatched,
  // so a regression fails here instead of hanging (an infinite width would only hang).
  it.each([
    ['a huge /Size', { Size: 1e6, W: [1, 2, 1] }, 3],
    ['a huge /Index count', { Size: 3, W: [1, 2, 1], Index: [0, 1e6] }, 3],
    ['many /Index subsections', { Size: 3, W: [1, 2, 1], Index: [0, 2, 5, 2, 9, 1e6] }, 3],
    ['a huge width', { Size: 1e4, W: [1, 1000, 1] }, 0],
    ['widths that are all zero', { Size: 1e6, W: [0, 0, 0] }, 0],
    ['negative widths', { Size: 1e6, W: [-1, -5, -1] }, 0],
    ['too few widths', { Size: 1e6, W: [1, 2] }, 4],
    ['fractional widths (pdf-lib loops ceil(w) times)', { Size: 1e6, W: [0.5, 1.5, 0.5] }, 3],
  ])('stops when the data runs out: %s', (_, dict, most) => {
    expect(parse(dict, data).length).toBeLessThanOrEqual(most);
  });

  it('is the build every bundler resolves', () => {
    // Node (vitest) loads cjs; Vite bundles es; the readable dist builds are patched too.
    const root = dirname(createRequire(import.meta.url).resolve('pdf-lib/package.json'));
    for (const file of [
      'cjs/core/parser/PDFXRefStreamParser.js',
      'es/core/parser/PDFXRefStreamParser.js',
      'dist/pdf-lib.esm.js',
      'dist/pdf-lib.js',
    ])
      expect(readFileSync(join(root, file), 'utf8'), file).toContain('paperholdEntriesLeft');
    // And the loader asks for the trailer only.
    for (const file of [
      'cjs/core/parser/PDFParser.js',
      'es/core/parser/PDFParser.js',
      'dist/pdf-lib.esm.js',
      'dist/pdf-lib.js',
    ])
      expect(readFileSync(join(root, file), 'utf8'), file).toContain('parseIntoContext(true)');
  });
});

/**
 * A one-page PDF with a classic trailer, plus a cross-reference stream (object 4) whose
 * dictionary slips past the preflight regexes. pdf-lib parses objects in file order, so the
 * indirect values (objects 5 and 6) come first. pdf-lib needs a /Size to get as far as the
 * loop, so every case has one.
 */
const withXrefStream = (dict: string, data = '\x01\x00\x10\x00\x01\x00\x20\x00') => {
  const objects = [
    '5 0 obj 999999999999 endobj',
    '6 0 obj [ 1 2 99999999 ] endobj',
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
    '2 0 obj << /Type /Pages /Kids [ 3 0 R ] /Count 1 >> endobj',
    '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [ 0 0 200 200 ] >> endobj',
    `4 0 obj << /Type /XRef ${dict} /Root 1 0 R /Length ${data.length} >> stream\n${data}\nendstream endobj`,
  ];
  let body = '%PDF-1.7\n';
  const offsets: number[] = [];
  for (const o of objects) {
    offsets[Number(o.split(' ')[0])] = body.length;
    body += `${o}\n`;
  }
  const xref = body.length;
  body += 'xref\n0 7\n0000000000 65535 f \n';
  for (let n = 1; n <= 6; n++) body += `${String(offsets[n]).padStart(10, '0')} 00000 n \n`;
  body += `trailer << /Size 7 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Uint8Array.from(body, (c) => c.charCodeAt(0));
};

describe('preflight bypasses no longer hang pdf-lib', () => {
  // Unpatched, each of these takes from seconds to forever (review of #83).
  it.each([
    ['a #xx name escape', '/#57 [ 1 2 99999999 ] /Size 3'],
    ['a comment in /W', '/W [ 1 2 % note\n 99999999 ] /Size 3'],
    ['an indirect /W', '/W 6 0 R /Size 3'],
    ['an indirect /Size', '/W [ 1 2 2 ] /Size 5 0 R'],
    ['a signed /Index count', '/W [ 1 2 2 ] /Index [ 0 +3000000 ] /Size 3'],
    ['four widths', '/W [ 1 2 99999999 0 ] /Index [ 0 2 ] /Size 3'],
  ])('%s', { timeout: 10_000 }, async (_, dict) => {
    const bytes = withXrefStream(dict);
    expect(() => preflight(bytes), 'the regexes must miss it').not.toThrow();
    const doc = await loadPdf(bytes);
    expect(doc.getPageCount()).toBe(1);
    // And pdf-lib on its own, the way the worker's other callers load it.
    const raw = await PDFDocument.load(bytes, { updateMetadata: false });
    expect(raw.getPageCount()).toBe(1);
  });

  it('reads only the trailer, so a stream that inflates hugely makes no entries', async () => {
    // Unpatched, each decoded byte became an entry object (/W [1 0 0]): a 1 KB file with two
    // Flate layers ran out of memory. The decoded size itself is not limited here.
    const data = String.fromCharCode(...deflateSync(new Uint8Array(1 << 20)));
    const bytes = withXrefStream('/W [ 1 0 0 ] /Size 5 0 R /Filter /FlateDecode', data);
    expect(() => preflight(bytes)).not.toThrow();
    const entries = vi.spyOn(PDFXRefStreamParser.prototype, 'parseEntries');
    try {
      expect((await loadPdf(bytes)).getPageCount()).toBe(1);
      expect(entries).not.toHaveBeenCalled();
    } finally {
      entries.mockRestore();
    }
  });
});
