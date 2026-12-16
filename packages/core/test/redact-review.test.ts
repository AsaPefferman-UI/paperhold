// Redact area: the independent review's attacks (ADR 0009, review gate). Each one built a page
// where the secret is visible under the box (checked by rendering it with pdf.js) and, before
// the fixes, came out of a successful redaction with the secret still in the file. Each now
// either removes the secret or refuses.
import { PDFDict, PDFDocument, PDFName, PDFRef, PDFString, StandardFonts } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { interpret, type Resources } from '../src/content/interpreter.ts';
import { runOp } from '../src/dispatch.ts';
import type { EditItem, EditResult } from '../src/ops/edit.ts';
import type { InspectTextResult, PageTextInfo } from '../src/ops/inspect-text.ts';
import { noopCtx, pageTexts, renderPage } from './helpers.ts';
import { qpdf } from './qpdf.ts';

const enc = new TextEncoder();
const buf = (b: Uint8Array) => b.slice().buffer as ArrayBuffer;

async function inspect(bytes: Uint8Array): Promise<PageTextInfo[]> {
  const out = await runOp('inspectText', { file: { name: 'in.pdf', bytes: buf(bytes) } }, noopCtx);
  return (out.data as InspectTextResult).pages;
}
async function edit(bytes: Uint8Array, edits: EditItem[], images: ArrayBuffer[] = []) {
  const out = await runOp(
    'edit',
    { file: { name: 'in.pdf', bytes: buf(bytes) }, images, edits },
    noopCtx,
  );
  return { bytes: out.files[0]!.bytes, data: out.data as EditResult };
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
async function picture(
  bytes: Uint8Array,
  boxes: { x: number; y: number; width: number; height: number }[],
  dpi = 100,
  page = 1,
): Promise<ArrayBuffer> {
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
  for (const b of boxes) {
    const x1 = Math.floor(b.x * r.width);
    const y1 = Math.floor(b.y * r.height);
    g.fillRect(
      x1,
      y1,
      Math.ceil((b.x + b.width) * r.width) - x1,
      Math.ceil((b.y + b.height) * r.height) - y1,
    );
  }
  return new Uint8Array(await canvas.encode('png')).buffer as ArrayBuffer;
}
/** Darkest pixel (min of r,g,b) inside a fractional box of the rendered page. */
async function darkest(
  bytes: Uint8Array,
  b: { x: number; y: number; width: number; height: number },
) {
  const r = await renderWhite(bytes);
  let min = 255;
  for (let y = Math.ceil(b.y * r.height); y < Math.floor((b.y + b.height) * r.height); y++) {
    for (let x = Math.ceil(b.x * r.width); x < Math.floor((b.x + b.width) * r.width); x++) {
      const i = (y * r.width + x) * 4;
      const a = r.data[i + 3]! / 255;
      const v = Math.min(r.data[i]!, r.data[i + 1]!, r.data[i + 2]!) * a + 255 * (1 - a);
      min = Math.min(min, v);
    }
  }
  return min;
}

/** Render page 1 at 72 dpi on a white canvas with pdf.js background white, as the editor's renderPicture does. */
async function renderWhite(bytes: Uint8Array) {
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const { fileURLToPath } = await import('node:url');
  const root = new URL('../node_modules/pdfjs-dist/', import.meta.url);
  const task = getDocument({
    data: bytes.slice(),
    standardFontDataUrl: fileURLToPath(new URL('standard_fonts/', root)).replaceAll(
      String.fromCharCode(92),
      '/',
    ),
    verbosity: 0,
  });
  const doc = await task.promise;
  const page = await doc.getPage(1);
  const viewport = page.getViewport({ scale: 1 });
  const { createCanvas } = await import('@napi-rs/canvas');
  const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
  const context = canvas.getContext('2d');
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({
    canvas: canvas as never,
    canvasContext: context as never,
    viewport,
    background: '#ffffff',
  } as never).promise;
  const image = context.getImageData(0, 0, canvas.width, canvas.height);
  await task.destroy();
  return { width: canvas.width, height: canvas.height, data: image.data };
}

/** Build a page with a raw content stream and given resources. */
async function build(
  content: string,
  setup: (
    doc: PDFDocument,
    page: ReturnType<PDFDocument['addPage']>,
    font: PDFRef,
  ) => Record<string, unknown>,
) {
  const doc = await PDFDocument.create();
  const ctx = doc.context;
  const font = (await doc.embedFont(StandardFonts.Helvetica)).ref;
  const page = doc.addPage([612, 792]);
  page.node.set(PDFName.of('Contents'), ctx.register(ctx.stream(enc.encode(content))));
  const res = setup(doc, page, font);
  page.node.set(PDFName.of('Resources'), ctx.obj(res as never) as unknown as PDFDict);
  return { doc, bytes: await doc.save({ useObjectStreams: false }) };
}

const box = (x1: number, y1: number, x2: number, y2: number) => ({
  x: x1 / 612,
  y: (792 - y2) / 792,
  width: (x2 - x1) / 612,
  height: (y2 - y1) / 792,
});

describe('redact review: text-only way', () => {
  it('a white fill counts as painting when a blend mode, soft mask or transfer is set', () => {
    const res = (blends: boolean): Resources => ({
      font: () => undefined,
      propertiesReplaceText: () => false,
      form: () => undefined,
      extGState: () => ({ font: false, blends }),
    });
    const content = enc.encode('q /GS1 gs 1 g 100 700 100 20 re f Q');
    expect(interpret(content, res(false)).paints).toEqual([]);
    expect(interpret(content, res(true)).paints.length).toBe(1);
  });

  it('refuses a page whose font is set through the graphics state (/Font in an ExtGState)', async () => {
    const { bytes } = await build(
      'BT /F1 1 Tf /GS1 gs 72 700 Td (SECRET) Tj ET',
      (doc, _p, font) => ({
        Font: { F1: font },
        ExtGState: { GS1: doc.context.obj({ Type: 'ExtGState', Font: [font, 40] }) },
      }),
    );
    // 40 pt SECRET spans roughly x 72..225, y 692..729. Box over its right part.
    const b = box(150, 695, 225, 730);
    expect(await darkest(bytes, b)).toBeLessThan(60); // glyphs visible under the box
    const [info] = await inspect(bytes);
    await expect(
      edit(bytes, [{ kind: 'redact', page: 0, hash: info!.hash, ...b }]),
    ).rejects.toThrow(/can’t be removed/);
  });

  it('refuses text in a font whose widths are guessed (no /Widths, not a standard font)', async () => {
    const { bytes } = await build('BT /F9 20 Tf 72 700 Td (WWWWWWWWWW) Tj ET', (doc) => ({
      Font: {
        F9: doc.context.obj({ Type: 'Font', Subtype: 'TrueType', BaseFont: 'Verdana' }),
      },
    }));
    // Core thinks the run ends at 72 + 10*0.5*20 = 172. Box beyond that.
    const b = box(180, 695, 260, 720);
    expect(await darkest(bytes, b)).toBeLessThan(60);
    const [info] = await inspect(bytes);
    await expect(
      edit(bytes, [{ kind: 'redact', page: 0, hash: info!.hash, ...b }]),
    ).rejects.toThrow(/can’t be removed/);
  });

  it('places the box on what is shown when the crop box is larger than the media box', async () => {
    const { doc } = await build('BT /F1 14 Tf 300 700 Td (SECRET 4711) Tj ET', (_d, _p, font) => ({
      Font: { F1: font },
    }));
    const page = doc.getPage(0);
    page.node.set(PDFName.of('CropBox'), doc.context.obj([0, 0, 1224, 792]));
    const bytes = await doc.save({ useObjectStreams: false });
    const r = await renderPage(bytes, 1, 1);
    expect(r.width).toBe(612); // pdf.js shows crop ∩ media
    // The editor's box, as fractions of what pdf.js shows (612 wide), over SECRET.
    const b = box(296, 692, 390, 716);
    expect(await darkest(bytes, b)).toBeLessThan(60);
    const [info] = await inspect(bytes);
    const out = await edit(bytes, [{ kind: 'redact', page: 0, hash: info!.hash, ...b }]);
    expect(out.data.removed).toEqual([{ page: 0, runs: 1 }]);
    expect((await pageTexts(out.bytes))[0]).not.toContain('SECRET');
  });

  it('places the box right on a page whose media box is written top-down', async () => {
    const { doc } = await build('BT /F1 14 Tf 300 700 Td (SECRET 4711) Tj ET', (_d, _p, font) => ({
      Font: { F1: font },
    }));
    doc.getPage(0).node.set(PDFName.of('MediaBox'), doc.context.obj([0, 792, 612, 0]));
    const bytes = await doc.save({ useObjectStreams: false });
    const b = box(296, 692, 390, 716);
    expect(await darkest(bytes, b)).toBeLessThan(60);
    const [info] = await inspect(bytes);
    const out = await edit(bytes, [{ kind: 'redact', page: 0, hash: info!.hash, ...b }]);
    expect(out.data.removed).toEqual([{ page: 0, runs: 1 }]);
    expect((await pageTexts(out.bytes))[0]).not.toContain('SECRET');
  });

  it('refuses a page with a number it can’t read in cm (pdf.js reads --300 as -300)', async () => {
    const { bytes } = await build(
      'q 1 0 0 1 --300 0 cm BT /F1 14 Tf 600 700 Td (SECRET 4711) Tj ET Q',
      (_d, _p, font) => ({
        Font: { F1: font },
      }),
    );
    const b = box(296, 692, 390, 716);
    expect(await darkest(bytes, b)).toBeLessThan(60);
    const [info] = await inspect(bytes);
    await expect(
      edit(bytes, [{ kind: 'redact', page: 0, hash: info!.hash, ...b }]),
    ).rejects.toThrow(/can’t be removed/);
  });

  it('refuses an image placed by a cm it can’t read', async () => {
    const { bytes } = await build('q 150 0 0 40 300 685 cm 1 0 0 1 --2 0 cm /Im1 Do Q', (doc) => ({
      XObject: {
        Im1: doc.context.register(
          doc.context.stream(enc.encode('IMGSECRET!!!'.repeat(4)), {
            Type: 'XObject',
            Subtype: 'Image',
            Width: 4,
            Height: 4,
            ColorSpace: 'DeviceRGB',
            BitsPerComponent: 8,
          }),
        ),
      },
    }));
    const b = box(10, 690, 140, 720);
    expect(await darkest(bytes, b)).toBeLessThan(200);
    const [info] = await inspect(bytes);
    await expect(
      edit(bytes, [{ kind: 'redact', page: 0, hash: info!.hash, ...b }]),
    ).rejects.toThrow(/can’t be removed/);
  });

  it('finds glyphs a big TJ offset jumps back past', async () => {
    const { bytes } = await build(
      'BT /F1 14 Tf 72 700 Td [(SECRET) 20000 (x)] TJ ET',
      (_d, _p, font) => ({
        Font: { F1: font },
      }),
    );
    const b = box(100, 695, 140, 715);
    expect(await darkest(bytes, b)).toBeLessThan(60);
    const [info] = await inspect(bytes);
    const out = await edit(bytes, [{ kind: 'redact', page: 0, hash: info!.hash, ...b }]);
    expect(out.data.removed).toEqual([{ page: 0, runs: 1 }]);
    expect((await pageTexts(out.bytes))[0]).not.toContain('SECRET');
  });

  it('a form whose box overflows counts as painting the whole page', () => {
    const res: Resources = {
      font: () => undefined,
      propertiesReplaceText: () => false,
      form: () => ({ bbox: [0, 0, 1e-300, 1e-300], matrix: [1e300, 0, 0, 1e300, 0, 0] }),
      isImage: () => false,
    };
    const i = interpret(enc.encode('q 10000000000 0 0 10000000000 0 0 cm /Fm1 Do Q'), res);
    expect(i.forms).toEqual([]);
    expect(i.paints).toEqual([[-1e9, -1e9, 1e9, 1e9]]);
  });
});

describe('redact review: page to picture', () => {
  /** Image whose bytes spell a marker, so a surviving copy shows in the raw file. */
  const secretImage = (doc: PDFDocument) =>
    doc.context.register(
      doc.context.stream(enc.encode('IMGSECRET!!!'.repeat(4)), {
        Type: 'XObject',
        Subtype: 'Image',
        Width: 4,
        Height: 4,
        ColorSpace: 'DeviceRGB',
        BitsPerComponent: 8,
      }),
    );
  const B = box(60, 680, 260, 730);

  it('takes the page’s image out of resources inherited from the page tree', async () => {
    const doc = await PDFDocument.create();
    const ctx = doc.context;
    const page = doc.addPage([612, 792]);
    page.node.set(
      PDFName.of('Contents'),
      ctx.register(ctx.stream(enc.encode('q 150 40 0 0 72 685 cm /Im1 Do Q'))),
    );
    page.node.delete(PDFName.of('Resources'));
    const pagesNode = ctx.lookup(page.node.get(PDFName.of('Parent'))) as PDFDict;
    pagesNode.set(PDFName.of('Resources'), ctx.obj({ XObject: { Im1: secretImage(doc) } }));
    const bytes = await doc.save({ useObjectStreams: false });
    expect(await rawText(bytes)).toContain('IMGSECRET');
    const [info] = await inspect(bytes);
    const out = await edit(
      bytes,
      [{ kind: 'redactPage', page: 0, hash: info!.hash, image: 0, boxes: [B] }],
      [await picture(bytes, [B])],
    );
    expect(out.data.pictures).toEqual([0]);
    expect(await rawText(out.bytes)).not.toContain('IMGSECRET');
  });

  it('takes the page’s image out of a resource dictionary shared with another page', async () => {
    const doc = await PDFDocument.create();
    const ctx = doc.context;
    const font = (await doc.embedFont(StandardFonts.Helvetica)).ref;
    const shared = ctx.register(
      ctx.obj({ Font: { F1: font }, XObject: { Im1: secretImage(doc) } }),
    );
    const p1 = doc.addPage([612, 792]);
    p1.node.set(
      PDFName.of('Contents'),
      ctx.register(ctx.stream(enc.encode('q 150 40 0 0 72 685 cm /Im1 Do Q'))),
    );
    p1.node.set(PDFName.of('Resources'), shared);
    const p2 = doc.addPage([612, 792]);
    p2.node.set(
      PDFName.of('Contents'),
      ctx.register(ctx.stream(enc.encode('BT /F1 12 Tf 72 700 Td (Page two) Tj ET'))),
    );
    p2.node.set(PDFName.of('Resources'), shared);
    const bytes = await doc.save({ useObjectStreams: false });
    const [info] = await inspect(bytes);
    const out = await edit(
      bytes,
      [{ kind: 'redactPage', page: 0, hash: info!.hash, image: 0, boxes: [B] }],
      [await picture(bytes, [B])],
    );
    expect(out.data.pictures).toEqual([0]);
    expect(await rawText(out.bytes)).not.toContain('IMGSECRET');
    expect((await pageTexts(out.bytes))[1]).toContain('Page two');
  });

  it('keeps an image another page still draws', async () => {
    const doc = await PDFDocument.create();
    const ctx = doc.context;
    const shared = ctx.register(ctx.obj({ XObject: { Im1: secretImage(doc) } }));
    for (let i = 0; i < 2; i++) {
      const p = doc.addPage([612, 792]);
      p.node.set(
        PDFName.of('Contents'),
        ctx.register(ctx.stream(enc.encode('q 150 0 0 40 72 685 cm /Im1 Do Q'))),
      );
      p.node.set(PDFName.of('Resources'), shared);
    }
    const bytes = await doc.save({ useObjectStreams: false });
    const [info] = await inspect(bytes);
    const out = await edit(
      bytes,
      [{ kind: 'redactPage', page: 0, hash: info!.hash, image: 0, boxes: [B] }],
      [await picture(bytes, [B])],
    );
    expect(out.data.pictures).toEqual([0]);
    expect(await rawText(out.bytes)).toContain('IMGSECRET');
  });

  it('drops structure elements an outline item points to (/SE)', async () => {
    const doc = await PDFDocument.create();
    const ctx = doc.context;
    const font = (await doc.embedFont(StandardFonts.Helvetica)).ref;
    const page = doc.addPage([612, 792]);
    page.node.set(
      PDFName.of('Contents'),
      ctx.register(
        ctx.stream(enc.encode('/P <</MCID 0>> BDC BT /F1 14 Tf 72 700 Td (SECRET 4711) Tj ET EMC')),
      ),
    );
    page.node.set(PDFName.of('Resources'), ctx.obj({ Font: { F1: font } }) as PDFDict);
    page.node.set(PDFName.of('StructParents'), ctx.obj(0));
    const rootRef = ctx.nextRef();
    const elem = ctx.register(
      ctx.obj({
        Type: 'StructElem',
        S: 'P',
        P: rootRef,
        Pg: page.ref,
        K: 0,
        ActualText: PDFString.of('TAGSECRET 4711'),
      }),
    );
    ctx.assign(rootRef, ctx.obj({ Type: 'StructTreeRoot', K: elem }));
    doc.catalog.set(PDFName.of('StructTreeRoot'), rootRef);
    const outlines = ctx.nextRef();
    const item = ctx.register(
      ctx.obj({
        Title: PDFString.of('Heading'),
        Parent: outlines,
        SE: elem,
        Dest: [page.ref, 'Fit'],
      }),
    );
    ctx.assign(outlines, ctx.obj({ Type: 'Outlines', First: item, Last: item, Count: 1 }));
    doc.catalog.set(PDFName.of('Outlines'), outlines);
    const bytes = await doc.save({ useObjectStreams: false });
    const [info] = await inspect(bytes);
    const out = await edit(
      bytes,
      [{ kind: 'redactPage', page: 0, hash: info!.hash, image: 0, boxes: [B] }],
      [await picture(bytes, [B])],
    );
    const raw = await rawText(out.bytes);
    expect(raw).not.toContain('TAGSECRET');
    expect(raw).toContain('Heading');
  });
});

// ---------- Second review ----------

const secret = (doc: PDFDocument) =>
  doc.context.register(
    doc.context.stream(enc.encode('IMGSECRET!!!'.repeat(4)), {
      Type: 'XObject',
      Subtype: 'Image',
      Width: 4,
      Height: 4,
      ColorSpace: 'DeviceRGB',
      BitsPerComponent: 8,
    }),
  );

async function refusesText(bytes: Uint8Array, b: ReturnType<typeof box>) {
  const [info] = await inspect(bytes);
  await expect(edit(bytes, [{ kind: 'redact', page: 0, hash: info!.hash, ...b }])).rejects.toThrow(
    /can’t be removed/,
  );
}

describe('redact review 2: text-only way', () => {
  const helv = (_d: PDFDocument, _p: unknown, font: PDFRef) => ({ Font: { F1: font } });
  const textAt = box(296, 692, 390, 716);

  it('refuses a number too long to read (pdf.js reads all of it)', async () => {
    const z = '0'.repeat(125);
    const { bytes } = await build(`q 150 0 0 40 ${z}300 685 cm /Im1 Do Q`, (doc) => ({
      XObject: { Im1: secret(doc) },
    }));
    const b = box(320, 690, 440, 720);
    expect(await darkest(bytes, b)).toBeLessThan(200);
    await refusesText(bytes, b);
  });

  it('refuses a name too long to look up', async () => {
    const long = 'G' + 'x'.repeat(130);
    const { bytes } = await build(
      `BT /F1 1 Tf /${long} gs 72 700 Td (SECRET) Tj ET`,
      (doc, _p, font) => ({
        Font: { F1: font },
        ExtGState: { [long]: doc.context.obj({ Type: 'ExtGState', Font: [font, 40] }) },
      }),
    );
    await refusesText(bytes, box(150, 695, 225, 730));
  });

  it('refuses an ExtGState name the page does not have', async () => {
    const { bytes } = await build('BT /F1 14 Tf /GS9 gs 300 700 Td (SECRET 4711) Tj ET', helv);
    await refusesText(bytes, textAt);
  });

  for (const content of [
    '1 g --1 g 100 690 200 30 re f',
    'BT /F1 14 Tf 14 TL 300 714 Td --1 --1 (SECRET) " ET',
    'BT /F1 14 Tf 14 TL 300 714 Td /a /b (SECRET) " ET',
    "BT /F1 14 Tf 14 TL 300 714 Td 5 ' (SECRET) Tj ET",
    'BT /F1 14 Tf 72 700 Td [(A) --20000 (SECRET)] TJ ET',
  ]) {
    it(`refuses operands it can’t read: ${content}`, async () => {
      const { bytes } = await build(content, helv);
      const b = content.includes('re f') ? box(120, 695, 280, 715) : textAt;
      expect(await darkest(bytes, b)).toBeLessThan(60);
      await refusesText(bytes, b);
    });
  }

  it('a white fill counts as paint when /TR2 inverts it, even with /TR /Identity', async () => {
    const { bytes } = await build('q /GS1 gs 1 g 100 690 200 30 re f Q', (doc) => {
      const fn = doc.context.obj({ FunctionType: 2, Domain: [0, 1], C0: [1], C1: [0], N: 1 });
      return {
        ExtGState: { GS1: doc.context.obj({ Type: 'ExtGState', TR: 'Identity', TR2: fn }) },
      };
    });
    const b = box(120, 695, 280, 715);
    expect(await darkest(bytes, b)).toBeLessThan(60);
    await refusesText(bytes, b);
  });

  it('refuses any page with Type 3 text (its glyphs may be drawn anywhere)', async () => {
    const { bytes } = await build('BT /T3 1 Tf 72 700 Td (aaaaa) Tj ET', (doc) => ({
      Font: {
        T3: doc.context.obj({
          Type: 'Font',
          Subtype: 'Type3',
          FontBBox: [0, 0, 1, 1],
          FontMatrix: [1, 0, 0, 1, 0, 0],
          FirstChar: 97,
          LastChar: 97,
          Widths: [60],
          Encoding: { Type: 'Encoding', Differences: [97, 'a'] },
          CharProcs: {
            a: doc.context.register(doc.context.stream(enc.encode('60 0 d0 0 0 50 20 re f'))),
          },
        }),
      },
    }));
    const b = box(200, 702, 250, 718);
    expect(await darkest(bytes, b)).toBeLessThan(60);
    await refusesText(bytes, b);
  });
});

describe('redact review 2: page to picture', () => {
  const B = box(60, 680, 260, 730);
  async function toPicture(bytes: Uint8Array) {
    const [info] = await inspect(bytes);
    return edit(
      bytes,
      [{ kind: 'redactPage', page: 0, hash: info!.hash, image: 0, boxes: [B] }],
      [await picture(bytes, [B])],
    );
  }
  /** Two pages sharing one resource dictionary; page 1 draws `draw`, page 2 has `content2`. */
  async function sharing(
    res: (doc: PDFDocument) => Record<string, unknown>,
    draw: string,
    content2: (doc: PDFDocument) => PDFRef,
  ) {
    const doc = await PDFDocument.create();
    const ctx = doc.context;
    const font = (await doc.embedFont(StandardFonts.Helvetica)).ref;
    const shared = ctx.register(ctx.obj({ Font: { F1: font }, ...res(doc) } as never));
    const p1 = doc.addPage([612, 792]);
    p1.node.set(PDFName.of('Contents'), ctx.register(ctx.stream(enc.encode(draw))));
    p1.node.set(PDFName.of('Resources'), shared);
    const p2 = doc.addPage([612, 792]);
    p2.node.set(PDFName.of('Contents'), content2(doc));
    p2.node.set(PDFName.of('Resources'), shared);
    return doc.save({ useObjectStreams: false });
  }
  const pageTwo = (doc: PDFDocument) =>
    doc.context.register(doc.context.stream(enc.encode('BT /F1 12 Tf 72 700 Td (Page two) Tj ET')));
  const drawIm = 'q 150 0 0 40 72 685 cm /Im1 Do Q';
  const unsafe = /shares images, fonts or other parts/;

  it('refuses when a page sharing its resources can’t be read', async () => {
    const bytes = await sharing(
      (doc) => ({ XObject: { Im1: secret(doc) } }),
      drawIm,
      (doc) => {
        const hex = Buffer.from('BT /F1 12 Tf 72 700 Td (Page two) Tj ET').toString('hex') + '>';
        return doc.context.register(
          doc.context.stream(enc.encode(hex), { Filter: 'ASCIIHexDecode' }),
        );
      },
    );
    await expect(toPicture(bytes)).rejects.toThrow(unsafe);
  });

  it('takes out a shared image named with a # escape that no other page uses', async () => {
    const bytes = await sharing(
      (doc) => {
        const xo = doc.context.obj({}) as PDFDict;
        xo.set(PDFName.of('Im 1'), secret(doc));
        return { XObject: xo };
      },
      'q 150 0 0 40 72 685 cm /Im#201 Do Q',
      pageTwo,
    );
    const out = await toPicture(bytes);
    expect(await rawText(out.bytes)).not.toContain('IMGSECRET');
    expect((await pageTexts(out.bytes))[1]).toContain('Page two');
  });

  it('keeps an image another page draws through a form borrowing the shared resources', async () => {
    const bytes = await sharing(
      (doc) => ({
        XObject: {
          Im1: secret(doc),
          Fm1: doc.context.register(
            doc.context.stream(enc.encode('q 100 0 0 40 72 600 cm /Im1 Do Q'), {
              Type: 'XObject',
              Subtype: 'Form',
              BBox: [0, 0, 612, 792],
            }),
          ),
        },
      }),
      drawIm,
      (doc) => doc.context.register(doc.context.stream(enc.encode('/Fm1 Do'))),
    );
    // Page 2 draws Im1 too (Fm1 has no resources: it uses page 2's), so it stays; page 1's own
    // content goes. Before #66's review this was refused as unknowable.
    const out = await toPicture(bytes);
    expect(out.data.pictures).toEqual([0]);
    expect(await rawText(out.bytes)).toContain('IMGSECRET');
    const doc = await PDFDocument.load(out.bytes);
    const r2 = doc.getPages()[1]!.node.Resources()!;
    const xo = doc.context.lookup(r2.get(PDFName.of('XObject'))) as PDFDict;
    expect(xo.has(PDFName.of('Im1'))).toBe(true);
    expect(xo.has(PDFName.of('Fm1'))).toBe(true);
  });

  it('takes out a direct entry of shared resources (a soft mask drawing the image)', async () => {
    const bytes = await sharing(
      (doc) => {
        const group = doc.context.register(
          doc.context.stream(enc.encode(drawIm), {
            Type: 'XObject',
            Subtype: 'Form',
            BBox: [0, 0, 612, 792],
            Group: { S: 'Transparency', CS: 'DeviceRGB' },
            Resources: { XObject: { Im1: secret(doc) } },
          }),
        );
        return { ExtGState: { GS1: { SMask: { S: 'Luminosity', G: group } } } };
      },
      'q /GS1 gs 0 g 72 685 150 40 re f Q',
      pageTwo,
    );
    const out = await toPicture(bytes);
    expect(await rawText(out.bytes)).not.toContain('IMGSECRET');
    expect((await pageTexts(out.bytes))[1]).toContain('Page two');
  });

  it('takes out inherited /Properties that quote the page’s text', async () => {
    const doc = await PDFDocument.create();
    const ctx = doc.context;
    const font = (await doc.embedFont(StandardFonts.Helvetica)).ref;
    const page = doc.addPage([612, 792]);
    page.node.set(
      PDFName.of('Contents'),
      ctx.register(
        ctx.stream(enc.encode('/Span /MC0 BDC BT /F1 14 Tf 72 700 Td (SECRET) Tj ET EMC')),
      ),
    );
    page.node.delete(PDFName.of('Resources'));
    const pagesNode = ctx.lookup(page.node.get(PDFName.of('Parent'))) as PDFDict;
    pagesNode.set(
      PDFName.of('Resources'),
      ctx.obj({
        Font: { F1: font },
        Properties: { MC0: ctx.obj({ ActualText: PDFString.of('PROPSECRET') }) },
      }),
    );
    const out = await toPicture(await doc.save({ useObjectStreams: false }));
    expect(await rawText(out.bytes)).not.toContain('PROPSECRET');
  });
});
