// Review of PR #66, round 3 (177a2bf), with its leaks flipped, and my tests of the fix. Each
// builds a file where the old page draws something marked, turns page 1 into a picture, and
// checks that the marked content is gone from the output or the save is refused. Real files are
// swept by the round 2 tests (fixtures/real).
import { PDFDict, PDFDocument, PDFName, PDFRef, PDFString, StandardFonts } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { runOp } from './run-op.ts';
import type { EditResult } from '../src/ops/edit.ts';
import type { InspectTextResult, PageTextInfo } from '../src/ops/inspect-text.ts';
import { noopCtx, renderPage } from './helpers.ts';
import { qpdf } from './qpdf.ts';

const enc = new TextEncoder();
const buf = (b: Uint8Array) => b.slice().buffer as ArrayBuffer;
const B = { x: 0.1, y: 0.08, width: 0.5, height: 0.06 };

async function inspect(bytes: Uint8Array): Promise<PageTextInfo[]> {
  const out = await runOp('inspectText', { file: { name: 'in.pdf', bytes: buf(bytes) } }, noopCtx);
  return (out.data as InspectTextResult).pages;
}
async function rawText(bytes: Uint8Array): Promise<string> {
  const r = await qpdf(
    ['--qdf', '--object-streams=disable', '--stream-data=uncompress', '/in.pdf', '/out.pdf'],
    { 'in.pdf': bytes },
    ['out.pdf'],
  );
  expect(r.code === 0 || r.code === 3, r.stderr).toBe(true);
  return new TextDecoder('latin1').decode(r.files['out.pdf']);
}
async function picture(bytes: Uint8Array, page = 1, dpi = 100): Promise<ArrayBuffer> {
  const r = await renderPage(bytes, page, dpi / 72);
  const data = new Uint8ClampedArray(r.data);
  for (let i = 0; i < data.length; i += 4) {
    const a = data[i + 3]! / 255;
    for (let c = 0; c < 3; c++) data[i + c] = Math.round(data[i + c]! * a + 255 * (1 - a));
    data[i + 3] = 255;
  }
  const { createCanvas } = await import('@napi-rs/canvas');
  const canvas = createCanvas(r.width, r.height);
  const g = canvas.getContext('2d');
  const img = g.createImageData(r.width, r.height);
  img.data.set(data);
  g.putImageData(img, 0, 0);
  g.fillStyle = '#000000';
  const x1 = Math.floor(B.x * r.width);
  const y1 = Math.floor(B.y * r.height);
  g.fillRect(
    x1,
    y1,
    Math.ceil((B.x + B.width) * r.width) - x1,
    Math.ceil((B.y + B.height) * r.height) - y1,
  );
  return new Uint8Array(await canvas.encode('png')).buffer as ArrayBuffer;
}
async function pictured(bytes: Uint8Array, page = 0) {
  const info = (await inspect(bytes))[page]!;
  const out = await runOp(
    'edit',
    {
      file: { name: 'in.pdf', bytes: buf(bytes) },
      images: [await picture(bytes, page + 1)],
      edits: [{ kind: 'redactPage', page, hash: info.hash, image: 0, boxes: [B] }],
    },
    noopCtx,
  );
  return { bytes: out.files[0]!.bytes, data: out.data as EditResult };
}
/** Outcome: 'refused' or the output's uncompressed text. */
async function attempt(
  bytes: Uint8Array,
): Promise<{ refused: true } | { refused: false; raw: string; out: Uint8Array }> {
  try {
    const out = await pictured(bytes);
    return { refused: false, raw: await rawText(out.bytes), out: out.bytes };
  } catch (e) {
    expect(String(e)).toMatch(
      /still in the file|can’t be turned into a picture|could not be verified|can be read in more than one way|look like fonts on other pages/,
    );
    return { refused: true };
  }
}
/** Safe: refused, or none of `markers` is in the output. */
async function expectSafe(bytes: Uint8Array, markers: string[]) {
  const raw0 = await rawText(bytes);
  for (const m of markers) expect(raw0, `input lacks ${m}`).toContain(m);
  const r = await attempt(bytes);
  if (!r.refused) for (const m of markers) expect(r.raw, `${m} survived`).not.toContain(m);
  return r;
}

const marked = (doc: PDFDocument, marker: string, dict: Record<string, unknown>) =>
  doc.context.register(doc.context.stream(enc.encode(marker.repeat(4)), dict as never));
const image = (doc: PDFDocument, marker: string) =>
  marked(doc, marker, {
    Type: 'XObject',
    Subtype: 'Image',
    Width: 4,
    Height: 4,
    ColorSpace: 'DeviceRGB',
    BitsPerComponent: 8,
  });
const content = (doc: PDFDocument, ops: string) =>
  doc.context.register(doc.context.stream(enc.encode(ops)));
const form = (doc: PDFDocument, ops: string, resources: unknown) =>
  doc.context.register(
    doc.context.stream(enc.encode(ops), {
      Type: 'XObject',
      Subtype: 'Form',
      BBox: [0, 0, 612, 792],
      Resources: resources,
      Group: { S: 'Transparency', CS: 'DeviceRGB', K: true },
    } as never),
  );
const P1 =
  'q 150 40 0 0 72 685 cm /Im1 Do Q /GS1 gs /Tr1 Do BT /F1 14 Tf 72 600 Td (SECRET 4711) Tj ET';

/**
 * LibreOffice's two-page shape: R on the page tree, both pages, and both pages' forms. Page 1
 * draws Im1 (IMGSECRET), Tr1 (FORMTEXT-ONE) and SECRET 4711. `p2` is page 2's content; `extra`
 * may add to R, its maps, page 2 or the catalog.
 */
async function shape(
  p2: string,
  extra: (x: {
    doc: PDFDocument;
    R: PDFDict;
    X: PDFDict;
    Rref: PDFRef;
    p2: PDFDict;
    fonts: PDFRef;
  }) => void = () => {},
) {
  const doc = await PDFDocument.create();
  const ctx = doc.context;
  const font = (await doc.embedFont(StandardFonts.Helvetica)).ref;
  const fonts = ctx.register(ctx.obj({ F1: font }));
  const xobjects = ctx.register(ctx.obj({ Im1: image(doc, 'IMGSECRET!!!') }));
  const Rref = ctx.register(
    ctx.obj({
      Font: fonts,
      XObject: xobjects,
      ExtGState: ctx.register(ctx.obj({ GS1: ctx.register(ctx.obj({ CA: 0.6, ca: 0.6 })) })),
    }),
  );
  const R = ctx.lookup(Rref) as PDFDict;
  const X = ctx.lookup(xobjects) as PDFDict;
  X.set(PDFName.of('Tr1'), form(doc, 'BT /F1 9 Tf 72 500 Td (FORMTEXT-ONE) Tj ET', Rref));
  const page1 = doc.addPage([612, 792]);
  page1.node.set(PDFName.of('Contents'), content(doc, P1));
  page1.node.set(PDFName.of('Resources'), Rref);
  const page2 = doc.addPage([612, 792]);
  page2.node.set(PDFName.of('Contents'), content(doc, p2));
  page2.node.set(PDFName.of('Resources'), Rref);
  (ctx.lookup(page1.node.get(PDFName.of('Parent'))) as PDFDict).set(PDFName.of('Resources'), Rref);
  extra({ doc, R, X, Rref, p2: page2.node, fonts });
  return doc.save({ useObjectStreams: false });
}
const P2TEXT = 'BT /F1 12 Tf 72 700 Td (Page two) Tj ET';

/** pdf.js op list of a page, ids renumbered (same rule as apps/web/src/lib/samePages.ts). */
const ID =
  /^(?:g_d\d+_)?(?:type3_)?(?:img|mask|pattern)_p\d+_\d+$|^g_d\d+_[fs]\d+$|^inline_img_\d+$|^\d+R\d*$/;
async function opList(bytes: Uint8Array, n: number) {
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const task = getDocument({
    data: bytes.slice(),
    useSystemFonts: false,
    disableFontFace: true,
    verbosity: 0,
  });
  const doc = await task.promise;
  const { fnArray, argsArray } = await (await doc.getPage(n)).getOperatorList();
  const ids = new Map<string, string>();
  const rep = (_k: string, v: unknown): unknown => {
    if (typeof v === 'string' && ID.test(v)) {
      let id = ids.get(v);
      if (id === undefined) ids.set(v, (id = `#${ids.size}`));
      return id;
    }
    if (ArrayBuffer.isView(v) && !(v instanceof DataView))
      return Array.from(v as unknown as ArrayLike<number>);
    return v;
  };
  const out = fnArray.map((f, i) => `${f}${JSON.stringify(argsArray[i] ?? null, rep)}`).join('\n');
  await task.destroy();
  return out;
}

describe('round 3: walker attacks (leaks)', () => {
  const widget = (doc: PDFDocument, extra: Record<string, unknown>, ap?: PDFRef) =>
    doc.context.register(
      doc.context.obj({
        Type: 'Annot',
        Subtype: 'Widget',
        FT: 'Tx',
        T: PDFString.of('w'),
        Rect: [30, 30, 130, 50],
        F: 4,
        ...(ap ? { AP: { N: ap } } : {}),
        ...extra,
      } as never),
    );
  const emptyAp = (doc: PDFDocument, res: unknown) =>
    doc.context.register(
      doc.context.stream(enc.encode('/Tx BMC EMC'), {
        Type: 'XObject',
        Subtype: 'Form',
        BBox: [0, 0, 100, 20],
        Resources: res,
      } as never),
    );

  it('page 2 widget with its own /DR = R (LibreOffice writes /DR on each widget)', async () => {
    const bytes = await shape(P2TEXT, ({ doc, Rref, p2 }) => {
      const w = widget(doc, { DR: Rref, DA: PDFString.of('/F1 0 Tf 0 g') }, emptyAp(doc, Rref));
      p2.set(PDFName.of('Annots'), doc.context.obj([w]));
      doc.catalog.set(PDFName.of('AcroForm'), doc.context.obj({ Fields: [w] }));
    });
    const r = await attempt(bytes);
    console.info(
      '[r3] widget /DR=R:',
      r.refused
        ? 'refused'
        : `accepted, IMGSECRET=${r.raw.includes('IMGSECRET')} FORMTEXT=${r.raw.includes('FORMTEXT-ONE')}`,
    );
    await expectSafe(bytes, ['IMGSECRET', 'FORMTEXT-ONE']);
  });
  it("page 2 widget's parent field (not an annotation) has /DR = R", async () => {
    const bytes = await shape(P2TEXT, ({ doc, Rref, p2 }) => {
      const ctx = doc.context;
      const parent = ctx.register(
        ctx.obj({ FT: 'Tx', T: PDFString.of('p'), DR: Rref, DA: PDFString.of('/F1 0 Tf 0 g') }),
      );
      const w = widget(doc, { Parent: parent }, emptyAp(doc, Rref));
      (ctx.lookup(parent) as PDFDict).set(PDFName.of('Kids'), ctx.obj([w]));
      p2.set(PDFName.of('Annots'), ctx.obj([w]));
      doc.catalog.set(PDFName.of('AcroForm'), ctx.obj({ Fields: [parent] }));
    });
    const r = await attempt(bytes);
    console.info(
      '[r3] parent field /DR=R:',
      r.refused
        ? 'refused'
        : `accepted, IMGSECRET=${r.raw.includes('IMGSECRET')} FORMTEXT=${r.raw.includes('FORMTEXT-ONE')}`,
    );
    await expectSafe(bytes, ['IMGSECRET', 'FORMTEXT-ONE']);
  });
  it('widget not on any page, in /Fields, AP draws Im1 from R', async () => {
    const bytes = await shape(P2TEXT, ({ doc, Rref }) => {
      const ap = doc.context.register(
        doc.context.stream(enc.encode('q 10 0 0 10 0 0 cm /Im1 Do Q'), {
          Type: 'XObject',
          Subtype: 'Form',
          BBox: [0, 0, 10, 10],
          Resources: Rref,
        } as never),
      );
      doc.catalog.set(PDFName.of('AcroForm'), doc.context.obj({ Fields: [widget(doc, {}, ap)] }));
    });
    // A widget on no page is not drawn: the image goes with page 1 (or the save is refused).
    await expectSafe(bytes, ['IMGSECRET']);
  });
  it('/DA string naming /Im1 Do with /DR = R', async () => {
    const bytes = await shape(P2TEXT, ({ doc, Rref }) => {
      doc.catalog.set(
        PDFName.of('AcroForm'),
        doc.context.obj({ Fields: [], DR: Rref, DA: PDFString.of('/F1 0 Tf /Im1 Do /Tr1 Do') }),
      );
    });
    // Only Tf counts in a /DA: Im1 and Tr1 are not drawn by it (round 3, nit 1).
    const r = await expectSafe(bytes, ['IMGSECRET', 'FORMTEXT-ONE']);
    expect(r.refused).toBe(false);
  });
  it('/Names /AP named appearance form using R and drawing nothing', async () => {
    const bytes = await shape(P2TEXT, ({ doc, Rref }) => {
      doc.catalog.set(
        PDFName.of('Names'),
        doc.context.obj({ AP: { Names: [PDFString.of('a'), emptyAp(doc, Rref)] } }),
      );
    });
    await expectSafe(bytes, ['IMGSECRET', 'FORMTEXT-ONE']);
  });
  it('/OpenAction and field /AA JavaScript, /Opt, /MK icon on page 2 widget using R', async () => {
    const bytes = await shape(P2TEXT, ({ doc, Rref, p2 }) => {
      const ctx = doc.context;
      const icon = emptyAp(doc, Rref);
      const w = widget(
        doc,
        {
          FT: 'Ch',
          Opt: [PDFString.of('a')],
          MK: { I: icon },
          AA: { K: { S: 'JavaScript', JS: PDFString.of('1') } },
        },
        emptyAp(doc, Rref),
      );
      p2.set(PDFName.of('Annots'), ctx.obj([w]));
      doc.catalog.set(PDFName.of('AcroForm'), ctx.obj({ Fields: [w], NeedAppearances: true }));
      doc.catalog.set(
        PDFName.of('OpenAction'),
        ctx.obj({ S: 'JavaScript', JS: PDFString.of('app.alert(1)') }),
      );
    });
    await expectSafe(bytes, ['IMGSECRET', 'FORMTEXT-ONE']);
  });
  it('/AcroForm /XFA stream naming nothing, StructTreeRoot /OBJR to Tr1', async () => {
    const bytes = await shape(P2TEXT, ({ doc, X }) => {
      const ctx = doc.context;
      doc.catalog.set(
        PDFName.of('AcroForm'),
        ctx.obj({ Fields: [], XFA: ctx.register(ctx.stream(enc.encode('<xdp/>'))) }),
      );
      const tr1 = X.get(PDFName.of('Tr1'));
      doc.catalog.set(
        PDFName.of('StructTreeRoot'),
        ctx.register(
          ctx.obj({
            Type: 'StructTreeRoot',
            K: ctx.register(
              ctx.obj({ Type: 'StructElem', S: 'Figure', K: { Type: 'OBJR', Obj: tr1 } }),
            ),
          }),
        ),
      );
    });
    await expectSafe(bytes, ['IMGSECRET', 'FORMTEXT-ONE']);
  });
});

describe('round 3: backstop', () => {
  it('page 2 widget not in /Fields, NeedAppearances, /DA font only in the AcroForm /DR font map shared with page 1', async () => {
    const doc = await PDFDocument.create();
    const ctx = doc.context;
    const helv = (await doc.embedFont(StandardFonts.Helvetica)).ref;
    const courier = (await doc.embedFont(StandardFonts.Courier)).ref;
    const fontMap = ctx.register(ctx.obj({ F1: helv, F9: courier }));
    const p1 = doc.addPage([612, 792]);
    p1.node.set(
      PDFName.of('Contents'),
      content(doc, 'BT /F1 14 Tf 72 600 Td (SECRET 4711) Tj ET BT /F9 14 Tf 72 500 Td (x) Tj ET'),
    );
    p1.node.set(PDFName.of('Resources'), ctx.obj({ Font: fontMap }));
    const p2 = doc.addPage([612, 792]);
    p2.node.set(PDFName.of('Contents'), content(doc, 'BT /F2 12 Tf 72 700 Td (Page two) Tj ET'));
    p2.node.set(PDFName.of('Resources'), ctx.obj({ Font: { F2: helv } }));
    const w = ctx.register(
      ctx.obj({
        Type: 'Annot',
        Subtype: 'Widget',
        FT: 'Tx',
        T: PDFString.of('orphan'),
        V: PDFString.of('Courier value'),
        DA: PDFString.of('/F9 12 Tf 0 g'),
        Rect: [72, 300, 300, 330],
        F: 4,
      }),
    );
    p2.node.set(PDFName.of('Annots'), ctx.obj([w]));
    doc.catalog.set(
      PDFName.of('AcroForm'),
      ctx.obj({ Fields: [], NeedAppearances: true, DR: { Font: fontMap } }),
    );
    const bytes = await doc.save({ useObjectStreams: false });
    const out = await pictured(bytes);
    const before = await opList(bytes, 2);
    const after = await opList(out.bytes, 2);
    const again = await opList(bytes, 2);
    const outDoc = await PDFDocument.load(out.bytes, { updateMetadata: false });
    const dr = outDoc.context.lookup(
      (outDoc.context.lookup(outDoc.catalog.get(PDFName.of('AcroForm'))) as PDFDict).get(
        PDFName.of('DR'),
      ),
    ) as PDFDict;
    const fm = outDoc.context.lookup(dr.get(PDFName.of('Font'))) as PDFDict;
    const a = before.split('\n'),
      b = after.split('\n');
    const firstDiff = a.findIndex((l, i) => l !== b[i]);
    console.info(
      '[r3] deterministic:',
      again === before,
      'DR fonts after:',
      fm.keys().map(String).join(','),
      'diff at',
      firstDiff,
      '\n  before:',
      a[firstDiff]?.slice(0, 200),
      '\n  after: ',
      b[firstDiff]?.slice(0, 200),
    );
    console.info(
      '[r3] orphan widget font: shared =',
      JSON.stringify(out.data.shared),
      'page-2 op list same =',
      before === after,
    );
    expect(out.data.shared.includes(1) || before === after).toBe(true);
  });
});

describe('round 3: widgets and the form’s /DR (mine)', () => {
  /** Page 1 draws F1 and F9 from a font map the form's /DR shares; page 2 has a widget. */
  async function formShape(widget: (doc: PDFDocument) => PDFRef, dr = true) {
    const doc = await PDFDocument.create();
    const ctx = doc.context;
    const helv = (await doc.embedFont(StandardFonts.Helvetica)).ref;
    const courier = (await doc.embedFont(StandardFonts.Courier)).ref;
    const fontMap = ctx.register(ctx.obj({ F1: helv, F9: courier }));
    const p1 = doc.addPage([612, 792]);
    p1.node.set(
      PDFName.of('Contents'),
      content(doc, 'BT /F1 14 Tf 72 600 Td (SECRET 4711) Tj ET BT /F9 14 Tf 72 500 Td (x) Tj ET'),
    );
    p1.node.set(PDFName.of('Resources'), ctx.obj({ Font: fontMap }));
    const p2 = doc.addPage([612, 792]);
    p2.node.set(PDFName.of('Contents'), content(doc, 'BT /F2 12 Tf 72 700 Td (Page two) Tj ET'));
    p2.node.set(PDFName.of('Resources'), ctx.obj({ Font: { F2: helv } }));
    p2.node.set(PDFName.of('Annots'), ctx.obj([widget(doc)]));
    doc.catalog.set(
      PDFName.of('AcroForm'),
      ctx.obj({ Fields: [], NeedAppearances: true, ...(dr ? { DR: { Font: fontMap } } : {}) }),
    );
    return doc.save({ useObjectStreams: false });
  }
  const fontsLeft = async (bytes: Uint8Array) => {
    const d = await PDFDocument.load(bytes, { updateMetadata: false });
    const form = d.context.lookup(d.catalog.get(PDFName.of('AcroForm'))) as PDFDict;
    const dr = d.context.lookup(form.get(PDFName.of('DR'))) as PDFDict;
    return (d.context.lookup(dr.get(PDFName.of('Font'))) as PDFDict)
      .keys()
      .map((k) => k.decodeText());
  };
  const plain = (doc: PDFDocument, extra: Record<string, unknown>) =>
    doc.context.register(
      doc.context.obj({
        Type: 'Annot',
        Subtype: 'Widget',
        FT: 'Tx',
        T: PDFString.of('w'),
        V: PDFString.of('value'),
        Rect: [72, 300, 300, 330],
        F: 4,
        ...extra,
      } as never),
    );

  it('a /DA inherited from the parent field keeps its font in the form’s /DR', async () => {
    const bytes = await formShape((doc) => {
      const ctx = doc.context;
      const parent = ctx.register(
        ctx.obj({ FT: 'Tx', T: PDFString.of('p'), DA: PDFString.of('/F9 12 Tf 0 g') }),
      );
      const w = plain(doc, { Parent: parent });
      (ctx.lookup(parent) as PDFDict).set(PDFName.of('Kids'), ctx.obj([w]));
      return w;
    });
    const out = await pictured(bytes);
    expect(await fontsLeft(out.bytes)).toContain('F9');
    expect(await opList(out.bytes, 2)).toBe(await opList(bytes, 2));
  });

  it('a page with a widget shares the form’s /DR: a font taken out of it lists that page', async () => {
    // The widget's /DA names F1 only; F9 (page 1's) goes from the shared map, so page 2 must
    // be compared by the backstop.
    const bytes = await formShape((doc) => plain(doc, { DA: PDFString.of('/F1 12 Tf 0 g') }));
    const out = await pictured(bytes);
    expect(await fontsLeft(out.bytes)).toEqual(['F1']);
    expect(out.data.shared).toEqual([1]);
  });

  it('without a widget on it, a page does not share the form’s /DR', async () => {
    const bytes = await formShape((doc) =>
      doc.context.register(
        doc.context.obj({ Type: 'Annot', Subtype: 'Square', Rect: [10, 10, 20, 20] }),
      ),
    );
    const out = await pictured(bytes);
    expect(out.data.shared).toEqual([]);
  });

  it('only Tf counts in a widget’s /DA: an image it names is not kept', async () => {
    const bytes = await shape(P2TEXT, ({ doc, Rref, p2 }) => {
      const ctx = doc.context;
      const w = ctx.register(
        ctx.obj({
          Type: 'Annot',
          Subtype: 'Widget',
          FT: 'Tx',
          T: PDFString.of('w'),
          Rect: [30, 30, 130, 50],
          DR: Rref,
          DA: PDFString.of('/F1 0 Tf /Im1 Do /Tr1 Do 0 g'),
        }),
      );
      p2.set(PDFName.of('Annots'), ctx.obj([w]));
      doc.catalog.set(PDFName.of('AcroForm'), ctx.obj({ Fields: [w] }));
    });
    const r = await expectSafe(bytes, ['IMGSECRET', 'FORMTEXT-ONE']);
    expect(r.refused).toBe(false);
  });
});
