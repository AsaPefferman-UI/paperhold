// Review 11's gate rules, both ways: what must still pass (real producers' shapes) and what is
// refused. The reviewer's tests (ref-generation-review11.test.ts) show each refused shape is
// order-dependent in pdf.js.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { PDFDocument, PDFRef } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { orderProblem } from '../src/content/versions.ts';
import { PDFJS_STANDARD_FONT_NAMES } from '../src/content/pdfjs-standard-fonts.ts';

const latin = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));
function classic(objects: [num: number, body: string | [string, string]][]): Uint8Array {
  let out = '%PDF-1.7\n';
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
const doc = (res: string, extra: [number, string | [string, string]][] = []) =>
  classic([
    [1, '<< /Type /Catalog /Pages 2 0 R >>'],
    [2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>'],
    [
      3,
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << ${res} >> /Contents 4 0 R >>`,
    ],
    [4, ['<< >>', '0 0 m']],
    ...extra,
  ]);
const order = async (bytes: Uint8Array) => {
  const d = await PDFDocument.load(bytes);
  return orderProblem(d.context, d.context.trailerInfo.Root as PDFRef);
};

describe('review 11: system fonts', () => {
  it("the standard font names are pdf.js's own (getStdFontMap)", () => {
    const worker = readFileSync(
      fileURLToPath(
        new URL('../node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs', import.meta.url),
      ),
      'utf8',
    );
    const start = worker.indexOf('const getStdFontMap = getLookupTableFactory(function (t) {');
    const body = worker.slice(start, worker.indexOf('\n});', start));
    const keys = [...body.matchAll(/^\s*t(?:\["([^"]+)"\]|\.(\w+)) = /gm)].map((m) => m[1] ?? m[2]);
    expect(keys.length).toBeGreaterThan(50);
    expect(new Set(keys)).toEqual(PDFJS_STANDARD_FONT_NAMES);
  });

  const simple = (base: string, d?: number) =>
    `<< /Type /Font /Subtype /TrueType /BaseFont /${base} /FirstChar 32 /LastChar 33 /Widths [500 600] /Encoding /WinAnsiEncoding${d ? ` /FontDescriptor ${d} 0 R` : ''} >>`;
  const descriptor = (name: string, file = '') =>
    `<< /Type /FontDescriptor /FontName /${name} /Flags 32 /FontBBox [0 0 1000 1000] /ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 700 /StemV 80${file} >>`;

  it('standard fonts repeated across dictionaries pass (Word, merged files)', async () => {
    for (const base of ['Helvetica', 'Arial', 'Arial,Bold', 'TimesNewRoman', 'Courier']) {
      const bytes = doc('/Font << /F1 10 0 R /F2 11 0 R >>', [
        [10, simple(base, 12)],
        [11, simple(base, 13)],
        [12, descriptor(base)],
        [13, descriptor(base)],
      ]);
      expect(await order(bytes), base).toBe(null);
    }
  });

  it('embedded fonts of one name pass (subsets of one font in merged files)', async () => {
    const bytes = doc('/Font << /F1 10 0 R /F2 11 0 R >>', [
      [10, simple('ABCDEF+Foo', 12)],
      [11, simple('GHIJKL+Foo', 13)],
      [12, descriptor('ABCDEF+Foo', ' /FontFile2 14 0 R')],
      [13, descriptor('GHIJKL+Foo', ' /FontFile2 15 0 R')],
      // Files that start as font programs pdf.js recognises (review 12: others count as none).
      [14, ['<< >>', '\0\x01\0\0 font one']],
      [15, ['<< >>', 'true font two']],
    ]);
    expect(await order(bytes)).toBe(null);
  });

  it('an empty font file counts as not embedded; subset prefixes are stripped', async () => {
    const bytes = doc('/Font << /F1 10 0 R /F2 11 0 R >>', [
      [10, simple('ABCDEF+Foo', 12)],
      [11, simple('GHIJKL+Foo', 13)],
      [12, descriptor('ABCDEF+Foo', ' /FontFile2 14 0 R')],
      [13, descriptor('GHIJKL+Foo')],
      [14, ['<< >>', '']],
    ]);
    expect(await order(bytes)).toMatch(/two different fonts named Foo are not embedded/);
  });

  it('a font reached only through an ExtGState, with no /Type, still counts', async () => {
    const bytes = doc('/Font << /F1 10 0 R >> /ExtGState << /G 11 0 R >>', [
      [10, simple('Foo', 12)],
      [11, '<< /Type /ExtGState /Font [13 0 R 12] >>'],
      [12, descriptor('Foo')],
      [13, simple('Foo').replace('/Type /Font ', '')],
    ]);
    expect(await order(bytes)).toMatch(/share font descriptor|named Foo are not embedded/);
  });
});

describe('review 11: Type 3 glyphs with /Resources', () => {
  const type3 = (
    glyph: string,
    resources: string,
    extra: [number, string | [string, string]][] = [],
  ) =>
    doc('/Font << /T3 10 0 R >>', [
      [
        10,
        `<< /Type /Font /Subtype /Type3 /FontBBox [0 0 1000 1000] /FontMatrix [0.001 0 0 0.001 0 0] /CharProcs << /a 11 0 R >> /Encoding << /Type /Encoding /Differences [97 /a] >> /FirstChar 97 /LastChar 97 /Widths [1000] /Resources << ${resources} >> >>`,
      ],
      [11, ['<< >>', glyph]],
      ...extra,
    ]);
  const image: [number, [string, string]] = [
    20,
    [
      '<< /Type /XObject /Subtype /Image /Width 1 /Height 1 /BitsPerComponent 8 /ColorSpace /DeviceGray >>',
      '\x00',
    ],
  ];
  const form: [number, [string, string]] = [
    21,
    ['<< /Type /XObject /Subtype /Form /BBox [0 0 1 1] >>', '0 0 1 1 re f'],
  ];

  const withFont: [number, [string, string]] = [
    22,
    [
      '<< /Type /XObject /Subtype /Form /BBox [0 0 1 1] /Resources << /Font << /F 23 0 R >> >> >>',
      'BT /F 1 Tf (A) Tj ET',
    ],
  ];
  const helvetica: [number, string] = [
    23,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  const tiling = (res: string): [number, [string, string]] => [
    24,
    [
      `<< /PatternType 1 /PaintType 1 /TilingType 1 /BBox [0 0 1 1] /XStep 1 /YStep 1 /Resources << ${res} >> >>`,
      '0 0 1 1 re f',
    ],
  ];

  it('images, paths, fontless forms, soft masks and patterns pass (pdfTeX, Chromium emoji)', async () => {
    const pass = [
      type3('1000 0 d0 q 1000 0 0 1000 0 0 cm /Im Do Q', '/XObject << /Im 20 0 R >>', [image]),
      type3('1000 0 d0 0 0 1000 1000 re f', '/ProcSet [/PDF]'),
      type3('1000 0 d0 BI /W 1 /H 1 /CS /G /BPC 8 ID \x00 EI', '/ProcSet [/PDF /ImageB]'),
      type3('1000 0 d0 /X Do', '/XObject << /X 21 0 R >>', [form]),
      type3(
        '1000 0 d0 /G gs 0 0 1 1 re f',
        '/ExtGState << /G << /SMask << /S /Luminosity /G 21 0 R >> >> >>',
        [form],
      ),
      type3('1000 0 d0 /Pattern cs /P scn 0 0 1 1 re f', '/Pattern << /P 24 0 R >>', [tiling('')]),
    ];
    for (const [i, bytes] of pass.entries()) expect(await order(bytes), `case ${i}`).toBe(null);
  });

  it('a font, or a form, soft mask or pattern that loads one, is refused; so is an unreadable glyph', async () => {
    const loads = /a Type 3 font’s glyph (loads a font|draws something that loads a font)/;
    const refused = [
      type3('1000 0 d0 BT /F 1 Tf (A) Tj ET', '/Font << /F 23 0 R >>', [helvetica]),
      type3('1000 0 d0 /X Do', '/XObject << /X 22 0 R >>', [withFont, helvetica]),
      type3('1000 0 d0 /Missing Do', '/XObject << >>'),
      type3(
        '1000 0 d0 /G gs 0 0 1 1 re f',
        '/ExtGState << /G << /SMask << /S /Luminosity /G 22 0 R >> >> >>',
        [withFont, helvetica],
      ),
      type3('1000 0 d0 /G gs 0 0 1 1 re f', '/ExtGState << /G << /Font [23 0 R 12] >> >>', [
        helvetica,
      ]),
      type3('1000 0 d0 /Pattern cs /P scn 0 0 1 1 re f', '/Pattern << /P 24 0 R >>', [
        tiling('/Font << /F 23 0 R >>'),
        helvetica,
      ]),
    ];
    for (const [i, bytes] of refused.entries())
      expect(await order(bytes), `case ${i}`).toMatch(loads);
    expect(await order(type3('1000 0 d0 BI /W 1 /H 1 /BPC 8 ID \x00', '/ProcSet [/PDF]'))).toMatch(
      /can’t be read/,
    );
  });
});
