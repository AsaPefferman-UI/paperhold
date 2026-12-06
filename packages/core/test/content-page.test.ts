// Reading page content and fonts from pdf-lib objects (content/page.ts): every malformed or
// unsupported case becomes a refusal reason, never a throw.
import { zlibSync } from 'fflate';
import { PDFDict, PDFDocument, PDFName, PDFString } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import {
  inflateCapped,
  MAX_CONTENT_BYTES,
  pageResources,
  readContent,
  readFont,
  readPageText,
} from '../src/content/page.ts';

const enc = new TextEncoder();

async function docWithPage() {
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  return { doc, ctx: doc.context, page };
}

describe('readFont', () => {
  it('reads Identity-H CID widths from both /W forms, with /DW for the rest', async () => {
    const { ctx } = await docWithPage();
    const cid = ctx.obj({
      Type: 'Font',
      Subtype: 'CIDFontType2',
      DW: 700,
      W: [1, [100, 200], 10, 12, 300],
      FontDescriptor: ctx.obj({ Flags: 2, Ascent: 900, Descent: -250, ItalicAngle: 0 }),
    });
    const font = readFont(
      ctx,
      ctx.obj({
        Type: 'Font',
        Subtype: 'Type0',
        BaseFont: 'ABCDEF+NotoSerif-Bold',
        Encoding: 'Identity-H',
        DescendantFonts: [cid],
      }) as PDFDict,
    );
    expect(font.codeLength).toBe(2);
    expect(font.refuse).toBeUndefined();
    expect([font.width(1), font.width(2), font.width(11), font.width(50)]).toEqual([
      100, 200, 300, 700,
    ]);
    expect(font).toMatchObject({ ascent: 900, descent: -250, family: 'serif', bold: true });
  });

  it('refuses vertical and other CID encodings', async () => {
    const { ctx } = await docWithPage();
    const type0 = (encoding: unknown) =>
      readFont(
        ctx,
        ctx.obj({ Type: 'Font', Subtype: 'Type0', Encoding: encoding as string }) as PDFDict,
      ).refuse;
    expect(type0('Identity-V')).toBe('vertical-text');
    expect(type0('UniJIS-UCS2-V')).toBe('vertical-text');
    expect(type0('UniJIS-UCS2-H')).toBe('font-encoding');
    expect(type0(undefined)).toBe('font-encoding');
    const cmap = (wmode: number) => {
      const stream = ctx.stream(enc.encode('cmap'), { WMode: wmode });
      const d = ctx.obj({ Type: 'Font', Subtype: 'Type0' }) as PDFDict;
      d.set(PDFName.of('Encoding'), ctx.register(stream));
      return readFont(ctx, d).refuse;
    };
    expect(cmap(1)).toBe('vertical-text');
    expect(cmap(0)).toBe('font-encoding');
  });

  it('refuses Type 3 fonts', async () => {
    const { ctx } = await docWithPage();
    const font = readFont(
      ctx,
      ctx.obj({ Type: 'Font', Subtype: 'Type3', Widths: [500], FirstChar: 65 }) as PDFDict,
    );
    expect(font.refuse).toBe('type3-font');
  });

  it('reads simple /Widths, falling back to /MissingWidth', async () => {
    const { ctx } = await docWithPage();
    const font = readFont(
      ctx,
      ctx.obj({
        Type: 'Font',
        Subtype: 'TrueType',
        BaseFont: 'Courier-ish',
        FirstChar: 65,
        Widths: [600, 610],
        FontDescriptor: ctx.obj({ Flags: 0, MissingWidth: 444, Ascent: 5000, Descent: 10 }),
      }) as PDFDict,
    );
    expect([font.width(65), font.width(66), font.width(90)]).toEqual([600, 610, 444]);
    // Out-of-range metrics are replaced with sane defaults.
    expect([font.ascent, font.descent]).toEqual([800, -200]);
    expect(font.family).toBe('mono');
  });

  it('uses standard-font metrics when a base-14 font has no /Widths', async () => {
    const { ctx } = await docWithPage();
    const font = readFont(
      ctx,
      ctx.obj({ Type: 'Font', Subtype: 'Type1', BaseFont: 'Helvetica-Bold' }) as PDFDict,
    );
    expect(font.width(65)).toBe(722);
    expect(font.width(1)).toBe(500);
    expect(font.bold).toBe(true);
    const plain = readFont(ctx, ctx.obj({ Type: 'Font', Subtype: 'Type1' }) as PDFDict);
    expect(plain.width(65)).toBe(500);
  });

  it('reads italic from the descriptor', async () => {
    const { ctx } = await docWithPage();
    const font = readFont(
      ctx,
      ctx.obj({
        Type: 'Font',
        Subtype: 'Type1',
        BaseFont: 'SomeFace',
        FontDescriptor: ctx.obj({ ItalicAngle: -12, FontWeight: 700 }),
      }) as PDFDict,
    );
    expect(font).toMatchObject({ italic: true, bold: true, family: 'sans' });
  });
});

describe('readContent', () => {
  const content = 'BT /F1 12 Tf 72 700 Td (Hi) Tj ET';

  it('joins a /Contents array with a newline and skips a dangling reference', async () => {
    const { ctx, page } = await docWithPage();
    const a = ctx.register(ctx.flateStream(enc.encode('q')));
    const b = ctx.register(ctx.stream(enc.encode('Q')));
    const dangling = ctx.nextRef();
    page.node.set(PDFName.of('Contents'), ctx.obj([a, dangling, b]));
    const r = readContent(page);
    expect(new TextDecoder().decode(r.content!)).toBe('q\nQ');
    expect(r.streams).toHaveLength(2);
    expect(r.refs).toHaveLength(3);
  });

  it('reports a page with no content', async () => {
    const { page } = await docWithPage();
    page.node.delete(PDFName.of('Contents'));
    expect(readContent(page).refuse).toBe('no-content');
  });

  it('refuses filters other than Flate, and Flate with a predictor', async () => {
    const { ctx, page } = await docWithPage();
    const set = (dict: Record<string, unknown>, bytes = enc.encode(content)) =>
      page.node.set(PDFName.of('Contents'), ctx.register(ctx.stream(bytes, dict as never)));
    set({ Filter: 'LZWDecode' });
    expect(readContent(page).refuse).toBe('content-filter');
    set({ Filter: ['FlateDecode', 'ASCIIHexDecode'] });
    expect(readContent(page).refuse).toBe('content-filter');
    set({ Filter: 'FlateDecode', DecodeParms: { Predictor: 12 } }, zlibSync(enc.encode(content)));
    expect(readContent(page).refuse).toBe('content-filter');
    set({ Filter: ['FlateDecode'] }, zlibSync(enc.encode(content)));
    expect(readContent(page).refuse).toBeNull();
    set({ Filter: 'FlateDecode' }, enc.encode('not deflate data'));
    expect(readContent(page).refuse).toBe('malformed');
  });

  it('refuses a /Contents entry that is not a stream', async () => {
    const { ctx, page } = await docWithPage();
    page.node.set(PDFName.of('Contents'), ctx.obj([ctx.register(ctx.obj({ A: 1 }))]));
    expect(readContent(page).refuse).toBe('malformed');
  });

  it('stops inflating past the cap', () => {
    const big = zlibSync(new Uint8Array(1024 * 1024));
    expect(inflateCapped(big, 2 * 1024 * 1024)).toHaveLength(1024 * 1024);
    expect(() => inflateCapped(big, 1000)).toThrow();
    expect(MAX_CONTENT_BYTES).toBe(32 * 1024 * 1024);
  });

  it('refuses a page whose content inflates past the limit', async () => {
    const { ctx, page } = await docWithPage();
    const bomb = zlibSync(new Uint8Array(MAX_CONTENT_BYTES + 1024), { level: 9 });
    page.node.set(
      PDFName.of('Contents'),
      ctx.register(ctx.stream(bomb, { Filter: 'FlateDecode' } as never)),
    );
    expect(readContent(page).refuse).toBe('too-complex');
  });
});

describe('pageResources', () => {
  it('reads /Properties, form XObjects and fonts, and caches fonts', async () => {
    const { ctx, page, doc } = await docWithPage();
    const font = await doc.embedFont('Helvetica');
    const p1 = ctx.obj({ MCID: 4 }) as PDFDict;
    p1.set(PDFName.of('Alt'), PDFString.of('x'));
    const form = ctx.stream(enc.encode(''), {
      Type: 'XObject',
      Subtype: 'Form',
      BBox: [0, 0, 10, 10],
      Matrix: [2, 0, 0, 2, 5, 5],
    } as never);
    const image = ctx.stream(enc.encode(''), { Type: 'XObject', Subtype: 'Image' } as never);
    const noBox = ctx.stream(enc.encode(''), { Subtype: 'Form', BBox: [0, 0] } as never);
    page.node.set(
      PDFName.of('Resources'),
      ctx.obj({
        Font: { F1: font.ref },
        Properties: { P1: p1, P2: { MCID: 1.5 } },
        XObject: { X1: ctx.register(form), Im: ctx.register(image), Bad: ctx.register(noBox) },
      }),
    );
    const res = pageResources(page);
    expect(res.font('F1')).toBe(res.font('F1'));
    expect(res.font('Nope')).toBeUndefined();
    expect(res.propertiesReplaceText('P1')).toBe(true);
    expect(res.propertiesReplaceText('P2')).toBe(false);
    expect(res.propertiesMcid!('P1')).toBe(4);
    expect(res.propertiesMcid!('P2')).toBeNull();
    expect(res.form('X1')).toEqual({ bbox: [0, 0, 10, 10], matrix: [2, 0, 0, 2, 5, 5] });
    expect(res.form('Im')).toBeUndefined();
    expect(res.form('Bad')).toBeUndefined();
    expect(res.mcidAltText!(0)).toBe(false);
  });

  it('marks MCIDs under a described element, through MCRs and bare numbers, skipping OBJR', async () => {
    const { ctx, page, doc } = await docWithPage();
    // An element with /ActualText whose kids are an MCR (MCID 3) and a bare MCID (7).
    const kids = ctx.obj([ctx.obj({ Type: 'MCR', MCID: 3, Pg: page.ref }), 7]);
    const elem = ctx.obj({ Type: 'StructElem', S: 'P', K: kids, Pg: page.ref }) as PDFDict;
    elem.set(PDFName.of('ActualText'), PDFString.of('x'));
    const objr = ctx.obj({ Type: 'OBJR', Obj: page.ref });
    const root = ctx.obj({ Type: 'StructTreeRoot', K: [ctx.register(elem), objr] });
    doc.catalog.set(PDFName.of('StructTreeRoot'), ctx.register(root));
    const res = pageResources(page);
    expect(res.mcidAltText!(3)).toBe(true);
    expect(res.mcidAltText!(7)).toBe(true);
    expect(res.mcidAltText!(8)).toBe(false);
  });
});

describe('readPageText', () => {
  it('passes a content refusal through with no runs', async () => {
    const { ctx, page } = await docWithPage();
    page.node.set(
      PDFName.of('Contents'),
      ctx.register(ctx.stream(enc.encode('x'), { Filter: 'DCTDecode' } as never)),
    );
    const r = readPageText(page);
    expect(r.refuse).toBe('content-filter');
    expect(r.interpretation.runs).toEqual([]);
  });
});
