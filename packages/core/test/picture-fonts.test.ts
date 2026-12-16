// Review 12's strict rules for turning a page into a picture (pictureProblem): between each
// pictured page and the rest of the document, no different fonts may share a descriptor or a
// name, and no Type 3 glyph may load a font or draw a form without /Resources. Both ways: what
// is refused, and what must still pass.
import { PDFDocument, PDFRef } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { fontFileKind, orderProblem, pictureProblem } from '../src/content/versions.ts';
import { PDFRawStream } from 'pdf-lib';

const latin = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));
type Obj = [num: number, body: string | [string, string]];
function classic(objects: Obj[]): Uint8Array {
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

/** Pages (objects 3, 4, 5 …) with the given resources and page entries, plus objects. */
function pages(list: { res: string; more?: string }[], extra: Obj[], catalog = ''): Uint8Array {
  const kids = list.map((_, i) => `${3 + i} 0 R`).join(' ');
  return classic([
    [1, `<< /Type /Catalog /Pages 2 0 R ${catalog} >>`],
    [2, `<< /Type /Pages /Kids [${kids}] /Count ${list.length} >>`],
    ...list.map((p, i): Obj => [
      3 + i,
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << ${p.res} >> /Contents 9 0 R ${p.more ?? ''} >>`,
    ]),
    [9, ['<< >>', '0 0 m']],
    ...extra,
  ]);
}
const font = (base: string, descriptor?: number) =>
  `<< /Type /Font /Subtype /TrueType /BaseFont /${base}${descriptor ? ` /FontDescriptor ${descriptor} 0 R` : ''} >>`;
const desc = (name: string, file?: number) =>
  `<< /Type /FontDescriptor /FontName /${name} /Flags 32 /FontBBox [0 0 1000 1000] /ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 700 /StemV 80${file ? ` /FontFile2 ${file} 0 R` : ''} >>`;
const TT = ['<< >>', '\0\x01\0\0 a TrueType file'] as [string, string];

/** pictureProblem for picturing the given pages (0-based). */
async function check(bytes: Uint8Array, pictured: number[]) {
  const d = await PDFDocument.load(bytes);
  const all = d.getPages();
  return pictureProblem(
    d.context,
    d.context.trailerInfo.Root as PDFRef,
    pictured.map((n) => all[n]!.node),
  );
}

describe('rule 1: a shared font descriptor', () => {
  it('two different fonts with one descriptor, on two pages: refused either way', async () => {
    const bytes = pages(
      [{ res: '/Font << /F 20 0 R >>' }, { res: '/Font << /F 21 0 R >>' }],
      [
        [20, font('ABCDEF+Foo', 30)],
        [21, font('GHIJKL+Bar', 30)],
        [30, desc('Foo', 31)],
        [31, TT],
      ],
    );
    for (const p of [0, 1]) expect(await check(bytes, [p])).toMatch(/font descriptor/);
  });

  it('the same font object on both pages passes', async () => {
    const bytes = pages(
      [{ res: '/Font << /F 20 0 R >>' }, { res: '/Font << /G 20 0 R >>' }],
      [
        [20, font('Foo', 30)],
        [30, desc('Foo', 31)],
        [31, TT],
      ],
    );
    expect(await check(bytes, [0])).toBe(null);
  });

  it('two pictured pages are checked against each other too', async () => {
    const bytes = pages(
      [{ res: '/Font << /F 20 0 R >>' }, { res: '/Font << /F 21 0 R >>' }, { res: '' }],
      [
        [20, font('Foo', 30)],
        [21, font('Bar', 30)],
        [30, desc('Foo', 31)],
        [31, TT],
      ],
    );
    expect(await check(bytes, [0, 1])).toMatch(/font descriptor/);
    expect(await check(bytes, [2])).toBe(null);
  });

  it('a font reached only through another page’s annotation, or the form fields, counts', async () => {
    const ap =
      '<< /Type /XObject /Subtype /Form /BBox [0 0 1 1] /Resources << /Font << /F 21 0 R >> >> >>';
    const annotated = pages(
      [{ res: '/Font << /F 20 0 R >>' }, { res: '', more: '/Annots [40 0 R]' }],
      [
        [20, font('Foo', 30)],
        [21, font('Bar', 30)],
        [30, desc('Foo', 31)],
        [31, TT],
        [40, '<< /Type /Annot /Subtype /Stamp /Rect [0 0 1 1] /AP << /N 41 0 R >> >>'],
        [41, [ap, '']],
      ],
    );
    expect(await check(annotated, [0])).toMatch(/font descriptor/);
    const fields = pages(
      [{ res: '/Font << /F 20 0 R >>' }],
      [
        [20, font('Foo', 30)],
        [21, font('Bar', 30)],
        [30, desc('Foo', 31)],
        [31, TT],
      ],
      '/AcroForm << /Fields [] /DR << /Font << /Helv 21 0 R >> >> >>',
    );
    expect(await check(fields, [0])).toMatch(/font descriptor/);
  });

  it('inherited resources are the pictured page’s own', async () => {
    const bytes = classic([
      [1, '<< /Type /Catalog /Pages 2 0 R >>'],
      [2, '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 /Resources << /Font << /F 20 0 R >> >> >>'],
      [3, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 9 0 R >>'],
      [
        4,
        '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F 21 0 R >> >> /Contents 9 0 R >>',
      ],
      [9, ['<< >>', '0 0 m']],
      [20, font('Foo', 30)],
      [21, font('Bar', 30)],
      [30, desc('Foo', 31)],
      [31, TT],
    ]);
    expect(await check(bytes, [0])).toMatch(/font descriptor/);
  });

  it('a link to another page does not make that page’s fonts the pictured page’s', async () => {
    // Pages 2 and 3 share a descriptor between them: that is not this check's business.
    const bytes = pages(
      [
        { res: '', more: '/Annots [40 0 R]' },
        { res: '/Font << /F 20 0 R >>' },
        { res: '/Font << /F 21 0 R >>' },
      ],
      [
        [20, font('Foo', 30)],
        [21, font('Bar', 30)],
        [30, desc('Foo', 31)],
        [31, TT],
        [40, '<< /Type /Annot /Subtype /Link /Rect [0 0 1 1] /Dest [4 0 R /Fit] >>'],
      ],
    );
    expect(await check(bytes, [0])).toBe(null);
  });
});

describe('rule 2: a shared name', () => {
  it('two different embedded fonts of one name (subset prefixes stripped): refused', async () => {
    const bytes = pages(
      [{ res: '/Font << /F 20 0 R >>' }, { res: '/Font << /F 21 0 R >>' }],
      [
        [20, font('ABCDEF+Foo', 30)],
        [21, font('GHIJKL+Foo', 32)],
        [30, desc('ABCDEF+Foo', 31)],
        [31, TT],
        [32, desc('GHIJKL+Foo', 33)],
        [33, TT],
      ],
    );
    // The gate passes it (both files are read): only picturing is refused.
    const d = await PDFDocument.load(bytes);
    expect(orderProblem(d.context, d.context.trailerInfo.Root as PDFRef)).toBe(null);
    expect(await check(bytes, [0])).toMatch(/shares the name Foo/);
  });

  it('a standard 14 name with no font file on either side passes; with a file, refused', async () => {
    const bare = pages(
      [{ res: '/Font << /F 20 0 R >>' }, { res: '/Font << /F 21 0 R >>' }],
      [
        [20, font('Helvetica')],
        [21, font('Helvetica')],
      ],
    );
    expect(await check(bare, [0])).toBe(null);
    const filed = pages(
      [{ res: '/Font << /F 20 0 R >>' }, { res: '/Font << /F 21 0 R >>' }],
      [
        [20, font('Helvetica')],
        [21, font('Helvetica', 30)],
        [30, desc('Helvetica', 31)],
        [31, TT],
      ],
    );
    expect(await check(filed, [0])).toMatch(/shares the name Helvetica/);
  });

  it('a name pdf.js maps to a standard font but not one of the 14 is refused', async () => {
    const bytes = pages(
      [{ res: '/Font << /F 20 0 R >>' }, { res: '/Font << /F 21 0 R >>' }],
      [
        [20, font('Arial')],
        [21, font('Arial')],
      ],
    );
    expect(await check(bytes, [0])).toMatch(/shares the name Arial/);
  });
});

describe('rule 3: Type 3 glyphs', () => {
  const type3 = (glyph: string, resources: string) =>
    pages(
      [{ res: '/Font << /T 20 0 R >>' }, { res: '' }],
      [
        [
          20,
          `<< /Type /Font /Subtype /Type3 /FontBBox [0 0 1 1] /FontMatrix [1 0 0 1 0 0] /CharProcs << /a 21 0 R >> /Encoding << /Type /Encoding /Differences [97 /a] >> /FirstChar 97 /LastChar 97 /Widths [1] ${resources} >>`,
        ],
        [21, ['<< >>', glyph]],
        [30, ['<< /Type /XObject /Subtype /Form /BBox [0 0 1 1] >>', '0 0 1 1 re f']],
        [
          31,
          ['<< /Type /XObject /Subtype /Form /BBox [0 0 1 1] /Resources << >> >>', '0 0 1 1 re f'],
        ],
        [
          32,
          [
            '<< /Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8 >>',
            '\0',
          ],
        ],
      ],
    );
  it('a glyph drawing a form without /Resources is refused', async () => {
    expect(
      await check(type3('1 0 d0 /X Do', '/Resources << /XObject << /X 30 0 R >> >>'), [0]),
    ).toMatch(/Type 3/);
  });
  it('a glyph naming a resource the font lacks is refused', async () => {
    expect(await check(type3('1 0 d0 /X Do', '/Resources << >>'), [0])).toMatch(/Type 3/);
  });
  it('a glyph drawing a form with its own resources, or an image, passes (pdfTeX, Chromium)', async () => {
    expect(
      await check(type3('1 0 d0 /X Do', '/Resources << /XObject << /X 31 0 R >> >>'), [0]),
    ).toBe(null);
    expect(
      await check(type3('1 0 d0 /X Do', '/Resources << /XObject << /X 32 0 R >> >>'), [0]),
    ).toBe(null);
    expect(await check(type3('1 0 d0 0 0 1 1 re f', ''), [0])).toBe(null);
  });
  it('the Type 3 rule applies to the pictured page only', async () => {
    expect(
      await check(type3('1 0 d0 /X Do', '/Resources << /XObject << /X 30 0 R >> >>'), [1]),
    ).toBe(null);
  });
});

describe('font files pdf.js reads (B2)', () => {
  const kind = async (data: string) => {
    const d = await PDFDocument.load(pages([{ res: '' }], [[20, ['<< >>', data]]]));
    return fontFileKind(d.context, d.context.lookup(PDFRef.of(20)) as PDFRawStream);
  };
  it('a file counts as embedded only when it starts as a font program', async () => {
    expect(await kind('\0\x01\0\0 …')).toBe('TrueType');
    expect(await kind('true …')).toBe('TrueType');
    expect(await kind('ttcf …')).toBe('TrueType collection');
    expect(await kind('OTTO …')).toBe('OpenType');
    expect(await kind('%!PS-AdobeFont-1.0 …')).toBe('Type 1');
    expect(await kind('\x80\x01 …')).toBe('Type 1');
    expect(await kind('\x01\0\x04\x02 …')).toBe('CFF');
    expect(await kind('not a font program')).toBe(null);
    expect(await kind('')).toBe(null);
  });
});

describe('review 13: string names, and widgets’ /DR fonts', () => {
  it('a /BaseFont or /FontName written as a string is a name (rule 2)', async () => {
    const strung = (base: string) =>
      `<< /Type /Font /Subtype /TrueType /BaseFont (${base}) /FontDescriptor 30 0 R >>`;
    const bytes = pages(
      [{ res: '/Font << /F 20 0 R >>' }, { res: '/Font << /F 21 0 R >>' }],
      [
        [20, strung('ABCDEF+Foo')],
        [21, font('Foo', 32)],
        [30, desc('ABCDEF+Foo', 31).replace('/FontName /ABCDEF+Foo', '/FontName <464F4F>')],
        [31, TT],
        [32, desc('Foo', 33)],
        [33, TT],
      ],
    );
    expect(await check(bytes, [0])).toMatch(/shares the name Foo/);
  });

  it('a string name is read byte for byte, as pdf.js does (review 14 D)', async () => {
    // 0xA0 is the euro sign in PDFDocEncoding, but pdf.js keeps the byte as U+00A0, which its
    // name normalizing strips as whitespace: `(Foo\240)` is Foo.
    const bytes = pages(
      [{ res: '/Font << /F 20 0 R >>' }, { res: '/Font << /F 21 0 R >>' }],
      [
        [20, '<< /Type /Font /Subtype /TrueType /BaseFont (Foo\\240) /FontDescriptor 30 0 R >>'],
        [21, font('Foo', 32)],
        [30, desc('Bar', 31)],
        [31, TT],
        [32, desc('Foo', 33)],
        [33, TT],
      ],
    );
    expect(await check(bytes, [0])).toMatch(/shares the name Foo/);
  });

  it('a hex string name is read as pdf.js lexes it (review 15 G)', async () => {
    // White space inside <...> is skipped: <46 6F 6F> is Foo, not pdf-lib's pairing.
    const bytes = pages(
      [{ res: '/Font << /F 20 0 R >>' }, { res: '/Font << /F 21 0 R >>' }],
      [
        [20, '<< /Type /Font /Subtype /TrueType /BaseFont <46 6F 6F> /FontDescriptor 30 0 R >>'],
        [21, font('Foo', 32)],
        [30, desc('Bar', 31)],
        [31, TT],
        [32, desc('Foo', 33)],
        [33, TT],
      ],
    );
    expect(await check(bytes, [0])).toMatch(/shares the name Foo/);
  });

  /** Page 1 has a widget; the font map is the form's /DR or its parent field's. */
  const withWidget = (where: 'form' | 'parent' | 'none', annot = 'Widget') =>
    pages(
      [{ res: '', more: '/Annots [40 0 R]' }, { res: '/Font << /F 21 0 R >>' }],
      [
        [20, font('Foo', 30)],
        [21, font('Bar', 30)],
        [30, desc('Foo', 31)],
        [31, TT],
        [
          40,
          `<< /Type /Annot /Subtype /${annot} /Rect [0 0 1 1] /DA (/Foo 12 Tf 0 g)${where === 'parent' ? ' /Parent 41 0 R' : ''} >>`,
        ],
        [41, '<< /FT /Tx /T (p) /Kids [40 0 R] /DR << /Font << /Foo 20 0 R >> >> >>'],
      ],
      where === 'form'
        ? '/AcroForm << /Fields [40 0 R] /NeedAppearances true /DR << /Font << /Foo 20 0 R >> >> >>'
        : '/AcroForm << /Fields [41 0 R] >>',
    );
  it('a widget brings the form’s /DR fonts to its page', async () => {
    expect(await check(withWidget('form'), [0])).toMatch(/font descriptor/);
  });
  it('a widget brings its parent field’s /DR fonts to its page', async () => {
    expect(await check(withWidget('parent'), [0])).toMatch(/font descriptor/);
  });
  it('a page whose annotation is no widget does not get the form’s /DR fonts', async () => {
    expect(await check(withWidget('form', 'Square'), [0])).toBe(null);
  });
});
