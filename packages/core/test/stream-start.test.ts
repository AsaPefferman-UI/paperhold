// Where a stream's data starts (PR #61 review 14 F). pdf-lib starts it after `stream` and SP CR
// LF, CR LF, CR or LF, if there; pdf.js after the next line end, wherever it is. The first gate
// refuses a stream unless the two start at the same byte.
import { PDFContext, type PDFDict } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { deflateRawSync, deflateSync } from 'node:zlib';
import {
  FlateHeaderError,
  decodeChecked,
  decodeMismatch,
  inflateCapped,
} from '../src/content/page.ts';
import { definitions, fontFileKind } from '../src/content/versions.ts';
import { loadPdf } from '../src/pdf.ts';
import { runOp } from '../src/dispatch.ts';
import type { InspectTextResult } from '../src/ops/inspect-text.ts';
import { noopCtx } from './helpers.ts';
import { pdfLibStreamData, pdfjsHexString, pdfjsStreamData } from '../src/content/pdfjs-syntax.ts';

const latin = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));

/**
 * A one-page file whose content stream follows `stream` with `after`, then its data. Its
 * /Length is pdf-lib's length (bytes from where pdf-lib starts), so `lengthProblem` passes.
 */
function file(
  after: string,
  data = 'BT /F1 24 Tf 72 700 Td (Hello) Tj ET',
  extra: [number, string][] = [],
  dict = '',
): Uint8Array {
  const lead = /^( \r\n|\r\n|\r|\n)/.exec(after)?.[0] ?? '';
  const length = after.length - lead.length + data.length;
  let out = '%PDF-1.7\n%\xe2\xe3\xcf\xd3\n';
  const at: number[] = [];
  for (const [n, body] of [
    [1, '<< /Type /Catalog /Pages 2 0 R >>'],
    [2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>'],
    [
      3,
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    ],
    [4, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'],
    [5, `<< ${dict}/Length ${length} >>\nstream${after}${data}\nendstream`],
    ...extra,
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

async function gate(bytes: Uint8Array): Promise<string | null> {
  let why: string | null = null;
  await loadPdf(bytes.slice(), { onReaders: (w) => (why = w) });
  return why;
}

describe('stream data start: pdf-lib and pdf.js', () => {
  const at = (s: string) => {
    const b = latin(`stream${s}DATA`);
    return [pdfLibStreamData(b, 0), pdfjsStreamData(b, 0)];
  };
  it('agree after CR LF, LF, CR and SP CR LF', () => {
    expect(at('\r\n')).toEqual([8, 8]);
    expect(at('\n')).toEqual([7, 7]);
    expect(at('\r')).toEqual([7, 7]);
    expect(at(' \r\n')).toEqual([9, 9]);
    expect(at('\r\r\n')).toEqual([7, 7]);
  });
  it('differ after SP LF, a tab, or no line end', () => {
    expect(at(' \n')).toEqual([6, 8]);
    expect(at('\t\r\n')).toEqual([6, 9]);
    expect(at('(x\n')).toEqual([6, 9]);
  });

  for (const [what, after] of [
    ['CR LF', '\r\n'],
    ['LF', '\n'],
    ['CR', '\r'],
    ['SP CR LF', ' \r\n'],
  ] as const) {
    it(`a stream after ${what} passes the gate`, async () => {
      expect(await gate(file(after))).toBe(null);
    });
  }
  for (const [what, after] of [
    ['SP LF', ' \n'],
    ['two spaces and LF', '  \n'],
    ['a tab and CR LF', '\t\r\n'],
  ] as const) {
    it(`a stream after ${what} is refused`, async () => {
      expect(await gate(file(after))).toMatch(/stream 5: its data starts at another byte/);
    });
  }
  it('a stream whose data follows `stream` directly is refused', async () => {
    expect(await gate(file('', '(x) Tj\nBT /F1 24 Tf 72 700 Td (Hello) Tj ET'))).toMatch(
      /stream 5: its data starts at another byte/,
    );
  });
});

// Review 15 H: every stream either reader parses goes through one check (`streamProblem`), not
// only the streams the document reaches.
describe('every stream in the file, reached or not', () => {
  const PLAIN = 'BT /F1 24 Tf 72 700 Td (Hello) Tj ET';
  it('an unreached stream whose data the two start elsewhere is refused', async () => {
    const data = '(x\nBT ET';
    expect(
      await gate(
        file('\n', PLAIN, [[6, `<< /Length ${data.length} >>\nstream${data}\nendstream`]]),
      ),
    ).toMatch(/stream 6: its data starts at another byte/);
  });
  it('an unreached stream with a wrong /Length is refused', async () => {
    expect(
      await gate(file('\n', PLAIN, [[6, '<< /Length 3 >>\nstream\nBT ET q Q\nendstream']])),
    ).toMatch(/stream 6: \/Length says 3 bytes/);
  });
  it('an unreached stream whose indirect /Length differs from what pdf-lib reads is refused', async () => {
    expect(
      await gate(
        file('\n', PLAIN, [
          [6, '<< /Length 7 0 R >>\nstream\nBT ET\nendstream'],
          [7, '9'],
        ]),
      ),
    ).toMatch(/stream 6: \/Length says 9 bytes but 5 were read/);
  });
  it('an unreached, well-formed stream passes', async () => {
    expect(await gate(file('\n', PLAIN, [[6, '<< /Length 5 >>\nstream\nBT ET\nendstream']]))).toBe(
      null,
    );
  });
});

describe('decode settings pdf.js and pdf-lib read differently (decodeMismatch)', () => {
  const ctx = PDFContext.create();
  const why = (o: Record<string, unknown>) =>
    decodeMismatch(ctx, ctx.obj(o as never) as unknown as PDFDict);
  it('one filter with an array of parameters', () => {
    expect(why({ Filter: 'LZWDecode', DecodeParms: [{ EarlyChange: 0 }] })).toMatch(/array/);
    expect(why({ Filter: 'FlateDecode', DecodeParms: [] })).toMatch(/array/);
  });
  it('several filters with one dictionary', () => {
    expect(why({ Filter: ['FlateDecode'], DecodeParms: { Columns: 4 } })).toMatch(/several/);
  });
  it('an /EarlyChange other than 0 or 1', () => {
    expect(why({ Filter: 'LZWDecode', DecodeParms: { EarlyChange: 2 } })).toMatch(/EarlyChange/);
    expect(why({ Filter: 'LZWDecode', DecodeParms: { EarlyChange: true } })).toMatch(/EarlyChange/);
  });
  it('matching shapes pass', () => {
    expect(why({ Filter: 'LZWDecode', DecodeParms: { EarlyChange: 0 } })).toBe(null);
    expect(why({ Filter: ['ASCIIHexDecode', 'FlateDecode'], DecodeParms: [null, null] })).toBe(
      null,
    );
    expect(why({ Filter: 'FlateDecode' })).toBe(null);
  });
});

// Review 15 G: hex strings as pdf.js's lexer reads them.
describe('pdfjsHexString', () => {
  it('skips white space, ignores other non-hex characters, pads an odd last digit', () => {
    expect(pdfjsHexString('46 6F 6F')).toBe('Foo');
    expect(pdfjsHexString('46\n6f\t6F')).toBe('Foo');
    expect(pdfjsHexString('46z6F6F')).toBe('Foo');
    expect(pdfjsHexString('466F7')).toBe('Fop');
  });
});

// Review 16 I: headers found as pdf-lib and pdf.js read them.
describe('definitions: object headers', () => {
  const at = (text: string) => [...definitions(latin(text)).entries()];
  it('needs no white space before `obj`', () => {
    expect(at('x\n10 0obj\n<< >>\nendobj')).toEqual([[10, [2]]]);
    expect(at('10 0\nobj')).toEqual([[10, [0]]]);
    expect(at('10 0 obj')).toEqual([[10, [0]]]);
  });
  it('still skips `obj` inside words and after `endobj`', () => {
    expect(at('endobj10 0 obj')).toEqual([]);
    expect(at('10 0 objx')).toEqual([]);
  });
});

// Review 16 J: every decode core does of file data checks how pdf.js would decode it first.
describe('decodeChecked', () => {
  const ctx = PDFContext.create();
  const data = latin('BT ET');
  it('decodes what both readers decode alike', () => {
    expect(decodeChecked(ctx, ctx.stream(data) as never)).toEqual(data);
  });
  it('refuses a predictor, and LZW with an array of parameters', () => {
    const predicted = ctx.stream(data, { Filter: 'FlateDecode', DecodeParms: { Predictor: 10 } });
    expect(decodeChecked(ctx, predicted as never)).toBe(null);
    const lzw = ctx.stream(data, { Filter: 'LZWDecode', DecodeParms: [{ EarlyChange: 0 }] });
    expect(decodeChecked(ctx, lzw as never)).toBe(null);
  });
  it('a font file pdf.js reads as empty does not count as embedded (fontFileKind)', () => {
    const ttf = Uint8Array.of(0, 1, 0, 0, 0, 0, 0, 0);
    expect(fontFileKind(ctx, ctx.stream(ttf) as never)).toBe('TrueType');
    const lzw = ctx.stream(ttf, { Filter: 'LZWDecode', DecodeParms: [{ EarlyChange: 0 }] });
    expect(fontFileKind(ctx, lzw as never)).toBe(null);
  });
});

// Review 17 K: Flate data is read only as pdf.js's FlateStream reads it, never as raw deflate.
describe('inflateCapped: only what pdf.js inflates', () => {
  const text = latin('BT /F1 24 Tf 72 700 Td (Visible line) Tj ET');
  it('refuses raw deflate and a bad FCHECK, method or FDICT', () => {
    expect(() => inflateCapped(new Uint8Array(deflateRawSync(text)), 1e6)).toThrow(
      FlateHeaderError,
    );
    const z = new Uint8Array(deflateSync(text));
    const bad = (i: number, v: number) => {
      const c = z.slice();
      c[i] = v;
      return c;
    };
    expect(() => inflateCapped(bad(1, z[1]! ^ 1), 1e6)).toThrow(FlateHeaderError); // FCHECK
    expect(() => inflateCapped(bad(0, 0x79), 1e6)).toThrow(FlateHeaderError); // method 9
    expect(() => inflateCapped(Uint8Array.of(0x78, 0xbb, 0, 0, 0, 0), 1e6)).toThrow(
      FlateHeaderError,
    ); // FDICT (0x78bb % 31 === 0)
  });
  it('reads a valid header with a missing or wrong checksum, as pdf.js does', () => {
    const z = new Uint8Array(deflateSync(text));
    expect(inflateCapped(z, 1e6)).toEqual(text);
    expect(inflateCapped(z.subarray(0, z.length - 4), 1e6)).toEqual(text);
    const wrong = z.slice();
    wrong[wrong.length - 1]! ^= 0xff;
    expect(inflateCapped(wrong, 1e6)).toEqual(text);
  });
  it('reads empty data as empty', () => {
    expect(inflateCapped(new Uint8Array(0), 1e6)).toHaveLength(0);
  });
  it('a raw-deflate content stream is unreadable to core, as to pdf.js', async () => {
    const z = String.fromCharCode(...deflateRawSync(text));
    const bytes = file('\n', z, [], '/Filter /FlateDecode ');
    const out = await runOp(
      'inspectText',
      { file: { name: 'in.pdf', bytes: bytes.slice().buffer } },
      noopCtx,
    );
    const page = (out.data as InspectTextResult).pages[0]!;
    expect(page.runs).toHaveLength(0);
    expect(page.refuse).toBe('malformed');
  });
});
