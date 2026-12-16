// Redacting an area (ADR 0009). Every test that redacts checks the words are gone from the saved
// bytes themselves (qpdf, streams uncompressed) and from what pdf.js reads, and every check that
// refuses has a test that it does.
import { deflateSync } from 'fflate';
import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFRef,
  PDFString,
  degrees,
  StandardFonts,
} from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { EVERYWHERE, interpret, type Resources } from '../src/content/interpreter.ts';
import {
  checkBlackBoxes,
  decodePicture,
  replaceWithPicture,
  verifyPicture,
} from '../src/content/redact.ts';
import { sweepUnreachable } from '../src/content/remove.ts';
import { runOp } from '../src/dispatch.ts';
import type { EditItem, EditResult } from '../src/ops/edit.ts';
import type { InspectTextResult, PageTextInfo } from '../src/ops/inspect-text.ts';
import { noopCtx, pageTexts, renderPage } from './helpers.ts';
import { qpdf } from './qpdf.ts';

const enc = new TextEncoder();
const buf = (b: Uint8Array) => b.slice().buffer as ArrayBuffer;

/** A one-page PDF (612 x 792) drawing `content`, with /F1 = Helvetica and the given extras. */
async function onePage(
  content: string,
  opts: {
    rotate?: number;
    image?: boolean;
    form?: boolean;
    annot?: { rect: number[]; hidden?: boolean; field?: string };
    tagged?: string;
    secondPageSharesContent?: boolean;
  } = {},
): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const ctx = doc.context;
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([612, 792]);
  if (opts.rotate) page.setRotation(degrees(opts.rotate));
  // Uncompressed, so a surviving copy shows in the saved bytes as they are.
  const stream = ctx.register(ctx.stream(enc.encode(content)));
  page.node.set(PDFName.of('Contents'), stream);
  const xobjects: Record<string, unknown> = {};
  if (opts.image) {
    const px = new Uint8Array(4 * 4 * 3).fill(40);
    xobjects.Im1 = ctx.register(
      ctx.stream(px, {
        Type: 'XObject',
        Subtype: 'Image',
        Width: 4,
        Height: 4,
        ColorSpace: 'DeviceRGB',
        BitsPerComponent: 8,
      }),
    );
  }
  if (opts.form) {
    xobjects.Fm1 = ctx.register(
      ctx.stream(enc.encode('BT /F1 12 Tf 0 0 Td (FORMSECRET) Tj ET'), {
        Type: 'XObject',
        Subtype: 'Form',
        BBox: [0, 0, 200, 20],
        Resources: { Font: { F1: font.ref } },
      }),
    );
  }
  page.node.set(
    PDFName.of('Resources'),
    ctx.obj({ Font: { F1: font.ref }, XObject: xobjects as Record<string, PDFRef> }) as PDFDict,
  );
  if (opts.annot) {
    const a = ctx.obj({
      Type: 'Annot',
      Subtype: opts.annot.field ? 'Widget' : 'Text',
      Rect: opts.annot.rect,
      F: opts.annot.hidden ? 2 : 4,
      P: page.ref,
      Contents: PDFString.of('ANNOTSECRET'),
    }) as PDFDict;
    if (opts.annot.field) {
      a.set(PDFName.of('FT'), PDFName.of('Tx'));
      a.set(PDFName.of('T'), PDFString.of('name'));
      a.set(PDFName.of('V'), PDFString.of(opts.annot.field));
    }
    const ref = ctx.register(a);
    page.node.set(PDFName.of('Annots'), ctx.obj([ref]));
    if (opts.annot.field) {
      doc.catalog.set(PDFName.of('AcroForm'), ctx.register(ctx.obj({ Fields: [ref] })));
    }
  }
  if (opts.tagged) {
    const elem = ctx.obj({
      Type: 'StructElem',
      S: 'P',
      Pg: page.ref,
      K: 0,
      ActualText: PDFString.of(opts.tagged),
    });
    doc.catalog.set(
      PDFName.of('StructTreeRoot'),
      ctx.register(ctx.obj({ Type: 'StructTreeRoot', K: ctx.register(elem) })),
    );
  }
  if (opts.secondPageSharesContent) {
    const p2 = doc.addPage([612, 792]);
    p2.node.set(PDFName.of('Contents'), stream);
    p2.node.set(PDFName.of('Resources'), ctx.obj({ Font: { F1: font.ref } }) as PDFDict);
  }
  return doc.save({ useObjectStreams: false });
}

const SECRET = 'BT /F1 14 Tf 72 700 Td (SECRET 4711) Tj ET';
const KEEP = 'BT /F1 14 Tf 72 500 Td (Keep this line) Tj ET';
/** Fractions of a 612 x 792 page around SECRET 4711 (x 72, baseline 700). */
const OVER_SECRET = { x: 70 / 612, y: 80 / 792, width: 130 / 612, height: 24 / 792 };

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

const redact = (hash: string, box = OVER_SECRET, page = 0): EditItem => ({
  kind: 'redact',
  page,
  hash,
  ...box,
});

/** The saved file with every stream uncompressed, as text. */
async function rawText(bytes: Uint8Array): Promise<string> {
  const r = await qpdf(
    ['--qdf', '--object-streams=disable', '--stream-data=uncompress', '/in.pdf', '/out.pdf'],
    { 'in.pdf': bytes },
    ['out.pdf'],
  );
  expect(r.code === 0 || r.code === 3, r.stderr).toBe(true);
  return new TextDecoder('latin1').decode(r.files['out.pdf']);
}

/** The page as displayed, at `dpi`, on white, with the boxes painted black (as the editor does). */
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

const refused = (p: Promise<unknown>) => expect(p).rejects.toMatchObject({ code: 'invalid_input' });

describe('painted areas', () => {
  const res: Resources = {
    font: () => undefined,
    propertiesReplaceText: () => false,
    form: () => undefined,
    isImage: (name) => name === 'Im1',
  };
  const paints = (c: string) => interpret(enc.encode(c), res).paints;

  it('records filled and stroked paths, images, inline images and shadings', () => {
    expect(paints('10 20 30 40 re f')).toEqual([[10, 20, 40, 60]]);
    // A stroke reaches past its path by its line width (and miter).
    const [s] = paints('2 w 10 20 m 50 20 l S');
    expect(s![0]).toBeLessThan(10);
    expect(s![2]).toBeGreaterThan(50);
    expect(paints('q 100 0 0 50 300 400 cm /Im1 Do Q')).toEqual([[300, 400, 400, 450]]);
    expect(paints('q 10 0 0 10 5 5 cm BI /W 1 /H 1 /CS /G /BPC 8 ID \x00 EI Q')).toEqual([
      [5, 5, 15, 15],
    ]);
    expect(paints('/Sh1 sh')).toEqual([EVERYWHERE]);
    // An XObject that is not a readable image or form may draw anywhere.
    expect(paints('/Unknown Do')).toEqual([EVERYWHERE]);
    // A curve is bounded by its control points.
    expect(paints('0 0 m 10 100 20 -50 30 0 c f')).toEqual([[0, -50, 30, 100]]);
  });

  it('leaves out white-only fills, clipping paths and unpainted paths', () => {
    expect(paints('1 g 0 0 612 792 re f')).toEqual([]);
    expect(paints('1 1 1 rg 0 0 612 792 re f')).toEqual([]);
    expect(paints('0 0 0 0 k 0 0 612 792 re f')).toEqual([]);
    expect(paints('0 0 100 100 re W n')).toEqual([]);
    // White fill with a stroke still shows.
    expect(paints('1 g 0 0 100 100 re B')).toHaveLength(1);
    // A pattern fill is not known to be white.
    expect(paints('/Pattern cs /P1 scn 0 0 100 100 re f')).toHaveLength(1);
  });

  it('merges past the limit instead of growing without end', () => {
    const many = Array.from({ length: 5000 }, (_, i) => `${i} 0 1 1 re f`).join('\n');
    const p = paints(many);
    expect(p.length).toBeLessThanOrEqual(4001);
    expect(Math.min(...p.map((b) => b[0]))).toBe(0);
    expect(Math.max(...p.map((b) => b[2]))).toBe(5000);
  });

  it('are reported by inspectText as fractions of the page', async () => {
    const bytes = await onePage(`${SECRET}\n0 g 300 100 50 50 re f`, {
      annot: { rect: [400, 400, 450, 450], hidden: true },
    });
    const [info] = await inspect(bytes);
    expect(info!.drawn).toHaveLength(1);
    expect(info!.drawn[0]!.x).toBeCloseTo(300 / 612, 3);
    expect(info!.annotations).toHaveLength(1);
  });
});

describe('redact, text only', () => {
  it('removes the text under the box and paints it black', async () => {
    const bytes = await onePage(`${SECRET}\n${KEEP}`);
    const [info] = await inspect(bytes);
    const out = await edit(bytes, [redact(info!.hash)]);
    expect(out.data.removed).toEqual([{ page: 0, runs: 1 }]);
    expect(out.data.pictures).toEqual([]);
    const raw = await rawText(out.bytes);
    expect(raw).not.toContain('SECRET');
    expect(raw).not.toContain('4711');
    expect(raw).toContain('Keep this line');
    expect((await pageTexts(out.bytes))[0]).not.toContain('SECRET');
    const r = await renderPage(out.bytes, 1, 1);
    const at = (fx: number, fy: number) => {
      const i = (Math.floor(fy * r.height) * r.width + Math.floor(fx * r.width)) * 4;
      return [r.data[i], r.data[i + 1], r.data[i + 2]];
    };
    expect(
      at(OVER_SECRET.x + OVER_SECRET.width / 2, OVER_SECRET.y + OVER_SECRET.height / 2),
    ).toEqual([0, 0, 0]);
  });

  it('removes a run that only touches the box, whole', async () => {
    const bytes = await onePage(
      'BT /F1 14 Tf 72 700 Td (SECRET and a long tail that runs past the box) Tj ET',
    );
    const [info] = await inspect(bytes);
    const out = await edit(bytes, [redact(info!.hash)]);
    const raw = await rawText(out.bytes);
    expect(raw).not.toContain('SECRET');
    expect(raw).not.toContain('long tail');
  });

  it('allows white fills under the box, and text placed on top of it', async () => {
    const bytes = await onePage(`1 g 0 0 612 792 re f\n0 g\n${SECRET}`);
    const [info] = await inspect(bytes);
    const out = await edit(bytes, [
      redact(info!.hash),
      {
        kind: 'text',
        page: 0,
        x: OVER_SECRET.x,
        y: OVER_SECRET.y,
        text: 'Removed',
        font: 'sans',
        bold: false,
        italic: false,
        size: 10,
        color: '#ffffff',
      },
    ]);
    const raw = await rawText(out.bytes);
    expect(raw).not.toContain('SECRET');
    expect((await pageTexts(out.bytes))[0]).toContain('Removed');
  });

  it('refuses when a picture, drawing, embedded graphics or shading is under the box', async () => {
    const cases = [
      `${SECRET}\nq 100 0 0 30 60 690 cm /Im1 Do Q`,
      `${SECRET}\n0 g 80 695 20 10 re f`,
      // Text turned into outlines: a filled path, and no text at all.
      '0 g 80 700 m 90 715 l 100 700 l h f',
      `${SECRET}\nq 1 0 0 1 72 690 cm /Fm1 Do Q`,
      `${SECRET}\n/Sh1 sh`,
      `${SECRET}\n0 G 1 w 72 698 m 200 698 l S`,
    ];
    for (const content of cases) {
      const bytes = await onePage(content, { image: true, form: true });
      const [info] = await inspect(bytes);
      await refused(edit(bytes, [redact(info!.hash)]));
    }
  });

  it('refuses when a form whose box can’t be read draws anywhere on the page', async () => {
    const doc = await PDFDocument.create();
    const ctx = doc.context;
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const page = doc.addPage([612, 792]);
    // No /BBox: its text can be anywhere, so it can't be known to be away from the box.
    const fm = ctx.register(
      ctx.stream(enc.encode('BT /F1 14 Tf 72 700 Td (FORMSECRET) Tj ET'), {
        Type: 'XObject',
        Subtype: 'Form',
        Resources: { Font: { F1: font.ref } },
      }),
    );
    page.node.set(PDFName.of('Contents'), ctx.register(ctx.stream(enc.encode('/Fm1 Do'))));
    page.node.set(
      PDFName.of('Resources'),
      ctx.obj({ Font: { F1: font.ref }, XObject: { Fm1: fm } }) as PDFDict,
    );
    const bytes = await doc.save({ useObjectStreams: false });
    const [info] = await inspect(bytes);
    await refused(edit(bytes, [redact(info!.hash)]));
  });

  it('takes a form field or comment under the box off the page, even a hidden one', async () => {
    // Amendment 1: no longer a refusal. Attacks are in redact-annotations.test.ts.
    for (const hidden of [false, true]) {
      const bytes = await onePage(SECRET, { annot: { rect: [100, 700, 150, 720], hidden } });
      const [info] = await inspect(bytes);
      const out = await edit(bytes, [redact(info!.hash)]);
      expect(out.data.removedAnnotations).toEqual([{ page: 0, kinds: { comment: 1 } }]);
      expect(await rawText(out.bytes)).not.toContain('ANNOTSECRET');
    }
  });

  it('refuses text it can’t remove, unreadable pages and a stale hash', async () => {
    // Clipping text (rendering mode 7) is not removable.
    let bytes = await onePage('BT 7 Tr /F1 14 Tf 72 700 Td (SECRET 4711) Tj ET');
    let [info] = await inspect(bytes);
    await refused(edit(bytes, [redact(info!.hash)]));
    // Text in a font the page doesn't have.
    bytes = await onePage('BT /F9 14 Tf 72 700 Td (SECRET 4711) Tj ET');
    [info] = await inspect(bytes);
    await refused(edit(bytes, [redact(info!.hash)]));
    bytes = await onePage(SECRET);
    await refused(edit(bytes, [redact('0'.repeat(64))]));
    await refused(edit(bytes, [redact('not a hash')]));
    [info] = await inspect(bytes);
    await refused(edit(bytes, [redact(info!.hash, { ...OVER_SECRET, width: 0 })]));
    await refused(edit(bytes, [redact(info!.hash, OVER_SECRET, 3)]));
  });

  it('paints a box with nothing under it, and the page keeps its text', async () => {
    const bytes = await onePage(KEEP);
    const [info] = await inspect(bytes);
    const out = await edit(bytes, [redact(info!.hash)]);
    expect(out.data.removed).toEqual([]);
    expect(await rawText(out.bytes)).toContain('Keep this line');
  });
});

describe('redact by turning the page into a picture', () => {
  const tough = () =>
    onePage(`${SECRET}\n${KEEP}\nq 100 0 0 30 60 690 cm /Im1 Do Q\nq 1 0 0 1 72 300 cm /Fm1 Do Q`, {
      image: true,
      form: true,
      annot: { rect: [72, 690, 200, 720], field: 'FIELDSECRET' },
      tagged: 'ALTSECRET',
    });

  it('replaces the page with its picture, and nothing of the old page stays', async () => {
    const bytes = await tough();
    const [info] = await inspect(bytes);
    const png = await picture(bytes, [OVER_SECRET]);
    const out = await edit(
      bytes,
      [{ kind: 'redactPage', page: 0, hash: info!.hash, image: 0, boxes: [OVER_SECRET] }],
      [png],
    );
    expect(out.data.pictures).toEqual([0]);
    const raw = await rawText(out.bytes);
    for (const word of [
      'SECRET',
      '4711',
      'FORMSECRET',
      'FIELDSECRET',
      'ALTSECRET',
      'ANNOTSECRET',
    ]) {
      expect(raw, word).not.toContain(word);
    }
    // The page is a picture: no text left to read on it.
    expect((await pageTexts(out.bytes))[0]!.trim()).toBe('');
    const doc = await PDFDocument.load(out.bytes);
    expect(doc.catalog.has(PDFName.of('StructTreeRoot'))).toBe(false);
    const acro = doc.catalog.lookup(PDFName.of('AcroForm'), PDFDict);
    expect(acro.lookup(PDFName.of('Fields'), PDFArray).size()).toBe(0);
    const page = doc.getPage(0);
    expect(page.node.has(PDFName.of('Annots'))).toBe(false);
    // The box is black in the saved picture.
    const r = await renderPage(out.bytes, 1, 1);
    const i =
      (Math.floor((OVER_SECRET.y + OVER_SECRET.height / 2) * r.height) * r.width +
        Math.floor((OVER_SECRET.x + OVER_SECRET.width / 2) * r.width)) *
      4;
    expect([r.data[i], r.data[i + 1], r.data[i + 2]]).toEqual([0, 0, 0]);
  });

  it('keeps a turned page’s shape, and draws items added on top of the picture', async () => {
    const bytes = await onePage(SECRET, { rotate: 90 });
    const [info] = await inspect(bytes);
    const box = { x: 0.1, y: 0.1, width: 0.2, height: 0.2 };
    const png = await picture(bytes, [box]);
    const out = await edit(
      bytes,
      [
        { kind: 'redactPage', page: 0, hash: info!.hash, image: 0, boxes: [box] },
        {
          kind: 'text',
          page: 0,
          x: 0.5,
          y: 0.5,
          text: 'Signed',
          font: 'serif',
          bold: false,
          italic: false,
          size: 12,
          color: '#000000',
        },
      ],
      [png],
    );
    const page = (await PDFDocument.load(out.bytes)).getPage(0);
    expect(page.getRotation().angle).toBe(0);
    expect(page.getWidth()).toBeCloseTo(792, 0);
    expect(page.getHeight()).toBeCloseTo(612, 0);
    const text = (await pageTexts(out.bytes))[0]!;
    expect(text).toContain('Signed');
    expect(text).not.toContain('SECRET');
  });

  it('leaves a content stream another page still draws on that page', async () => {
    const bytes = await onePage(SECRET, { secondPageSharesContent: true });
    const [info] = await inspect(bytes);
    const png = await picture(bytes, [OVER_SECRET]);
    const out = await edit(
      bytes,
      [{ kind: 'redactPage', page: 0, hash: info!.hash, image: 0, boxes: [OVER_SECRET] }],
      [png],
    );
    const texts = await pageTexts(out.bytes);
    expect(texts[0]!.trim()).toBe('');
    expect(texts[1]).toContain('SECRET');
  });

  it('refuses a picture that is not black under every box, or does not fit the page', async () => {
    const bytes = await onePage(SECRET);
    const [info] = await inspect(bytes);
    const item = (boxes = [OVER_SECRET]): EditItem => ({
      kind: 'redactPage',
      page: 0,
      hash: info!.hash,
      image: 0,
      boxes,
    });
    // Black somewhere else: the box still shows the words.
    await refused(edit(bytes, [item()], [await picture(bytes, [{ ...OVER_SECRET, y: 0.5 }])]));
    // Too coarse, and the wrong shape.
    await refused(edit(bytes, [item()], [await picture(bytes, [OVER_SECRET], 40)]));
    const other = await onePage(SECRET, { rotate: 90 });
    await refused(edit(bytes, [item()], [await picture(other, [OVER_SECRET])]));
    // Not a PNG, a PNG that is not 8-bit RGB(A), and one with transparent pixels.
    await refused(edit(bytes, [item()], [enc.encode('\xff\xd8\xff not really').buffer]));
    await refused(edit(bytes, [item()], [png(10, 13, 0, () => [0])]));
    await refused(edit(bytes, [item()], [png(612, 792, 6, () => [0, 0, 0, 0])]));
    // Stale hash, a box with no size, other removals on the page, and the same page twice.
    const good = await picture(bytes, [OVER_SECRET]);
    await refused(edit(bytes, [{ ...item(), hash: '0'.repeat(64) } as EditItem], [good]));
    await refused(edit(bytes, [item([{ ...OVER_SECRET, height: 0 }])], [good]));
    await refused(
      edit(bytes, [item(), { kind: 'removeText', page: 0, hash: info!.hash, runs: [0] }], [good]),
    );
    await refused(edit(bytes, [item(), redact(info!.hash)], [good]));
    await refused(edit(bytes, [item(), item()], [good]));
    await refused(edit(bytes, [{ ...item(), image: 4 } as EditItem], [good]));
  });
});

/** A PNG made by hand: `type` 0 (gray), 2 (RGB) or 6 (RGBA), 8-bit, every pixel `px(x, y)`. */
function png(
  width: number,
  height: number,
  type: 0 | 2 | 6,
  px: (x: number, y: number) => number[],
): ArrayBuffer {
  const channels = type === 0 ? 1 : type === 2 ? 3 : 4;
  const raw = new Uint8Array((width * channels + 1) * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      raw.set(px(x, y), y * (width * channels + 1) + 1 + x * channels);
    }
  }
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (b: Uint8Array) => {
    let c = 0xffffffff;
    for (const v of b) c = crcTable[(c ^ v) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (name: string, data: Uint8Array) => {
    const out = new Uint8Array(12 + data.length);
    const v = new DataView(out.buffer);
    v.setUint32(0, data.length);
    out.set(enc.encode(name), 4);
    out.set(data, 8);
    v.setUint32(8 + data.length, crc(out.subarray(4, 8 + data.length)));
    return out;
  };
  const ihdr = new Uint8Array(13);
  const v = new DataView(ihdr.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  ihdr.set([8, type, 0, 0, 0], 8);
  // zlib wrapper around a raw deflate stream.
  const body = deflateSync(raw);
  const zlib = new Uint8Array(body.length + 6);
  zlib.set([0x78, 0x9c], 0);
  zlib.set(body, 2);
  let a = 1;
  let b = 0;
  for (const x of raw) {
    a = (a + x) % 65521;
    b = (b + a) % 65521;
  }
  new DataView(zlib.buffer).setUint32(body.length + 2, ((b << 16) | a) >>> 0);
  const parts = [
    new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib),
    chunk('IEND', new Uint8Array(0)),
  ];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out.buffer;
}

describe('picture checks', () => {
  it('decodes every PNG row filter the same way', async () => {
    // A canvas PNG uses adaptive filters; compare with the pixels drawn.
    const { createCanvas } = await import('@napi-rs/canvas');
    const c = createCanvas(64, 48);
    const g = c.getContext('2d');
    const grad = g.createLinearGradient(0, 0, 64, 48);
    grad.addColorStop(0, '#ff0000');
    grad.addColorStop(1, '#0000ff');
    g.fillStyle = grad;
    g.fillRect(0, 0, 64, 48);
    g.fillStyle = '#000';
    g.fillRect(10, 10, 20, 10);
    const want = g.getImageData(0, 0, 64, 48).data;
    const pic = decodePicture(new Uint8Array(await c.encode('png')));
    expect(pic.width).toBe(64);
    for (let i = 0; i < 64 * 48; i++) {
      expect([pic.rgb[i * 3], pic.rgb[i * 3 + 1], pic.rgb[i * 3 + 2]]).toEqual([
        want[i * 4],
        want[i * 4 + 1],
        want[i * 4 + 2],
      ]);
    }
    checkBlackBoxes(pic, [{ x: 10 / 64, y: 10 / 48, width: 20 / 64, height: 10 / 48 }]);
    // Box edges between pixels are rounded inwards.
    expect(() =>
      checkBlackBoxes(pic, [{ x: 9.5 / 64, y: 9.5 / 48, width: 21 / 64, height: 11 / 48 }]),
    ).not.toThrow();
    expect(() =>
      checkBlackBoxes(pic, [{ x: 10 / 64, y: 10 / 48, width: 23 / 64, height: 10 / 48 }]),
    ).toThrow();
  });

  it('refuses truncated and oversized PNGs', () => {
    const good = new Uint8Array(png(8, 8, 2, () => [0, 0, 0]));
    expect(() => decodePicture(good.subarray(0, good.length - 20))).toThrow();
    const huge = new Uint8Array(png(1, 1, 2, () => [0, 0, 0]));
    new DataView(huge.buffer).setUint32(16, 100_000);
    new DataView(huge.buffer).setUint32(20, 100_000);
    expect(() => decodePicture(huge)).toThrow();
  });
});

describe('the picture check catches a doctored result', () => {
  async function replaced(opts: Parameters<typeof onePage>[1] = {}) {
    const bytes = await onePage(SECRET, { annot: { rect: [400, 400, 450, 450] }, ...opts });
    const [info] = await inspect(bytes);
    const doc = await PDFDocument.load(bytes);
    const page = doc.getPage(0);
    const pic = new Uint8Array(await picture(bytes, [OVER_SECRET]));
    const r = await replaceWithPicture(doc, page, info!.hash, pic, [OVER_SECRET]);
    return { doc, page, r };
  }

  it('passes when nothing was changed', async () => {
    const { doc, page, r } = await replaced();
    sweepUnreachable(doc.context);
    expect(() => verifyPicture(doc, page, r)).not.toThrow();
  });

  it('fails when the page keeps an old entry, an old part, its annotation or the tree', async () => {
    const doctors: ((d: Awaited<ReturnType<typeof replaced>>) => void)[] = [
      ({ page }) => page.node.set(PDFName.of('PieceInfo'), PDFString.of('x')),
      ({ doc, page }) => {
        // Draw with an object from before (the old font).
        const font = [...doc.context.enumerateIndirectObjects()].find(
          ([, o]) => o instanceof PDFDict && o.get(PDFName.of('Type')) === PDFName.of('Font'),
        )![0];
        page.node
          .lookup(PDFName.of('Resources'), PDFDict)
          .set(PDFName.of('Font'), doc.context.obj({ F1: font }));
      },
      ({ doc, r }) => {
        // The old annotation, still reachable from the catalog.
        const [num, gen] = r.oldAnnots[0]!.split(' ').map(Number);
        doc.catalog.set(PDFName.of('Keep'), PDFRef.of(num!, gen!));
      },
      ({ doc }) => doc.catalog.set(PDFName.of('StructTreeRoot'), doc.context.obj({})),
      ({ page }) =>
        page.node
          .lookup(PDFName.of('Resources'), PDFDict)
          .set(PDFName.of('XObject'), page.doc.context.obj({})),
      ({ page }) => page.node.set(PDFName.of('Contents'), page.doc.context.obj([])),
    ];
    for (const [i, doctor] of doctors.entries()) {
      const d = await replaced();
      doctor(d);
      sweepUnreachable(d.doc.context);
      expect(() => verifyPicture(d.doc, d.page, d.r), `doctor ${i}`).toThrow(
        /could not be verified/,
      );
    }
  });
});

describe('old page content used elsewhere', () => {
  /** onePage(SECRET), plus a second page whose comment's appearance is page 1's content. */
  async function sharedWithComment(): Promise<Uint8Array> {
    const doc = await PDFDocument.load(await onePage(SECRET));
    const contents = doc.getPage(0).node.get(PDFName.of('Contents'))!;
    const page2 = doc.addPage([612, 792]);
    const annot = doc.context.obj({
      Type: 'Annot',
      Subtype: 'Square',
      Rect: [0, 0, 10, 10],
      AP: { N: contents },
    });
    page2.node.set(PDFName.of('Annots'), doc.context.obj([doc.context.register(annot)]));
    return doc.save();
  }

  it('refuses a page picture before saving, naming the page', async () => {
    const bytes = await sharedWithComment();
    const [info] = await inspect(bytes);
    const png = await picture(bytes, [OVER_SECRET]);
    await expect(
      edit(
        bytes,
        [{ kind: 'redactPage', page: 0, hash: info!.hash, image: 0, boxes: [OVER_SECRET] }],
        [png],
      ),
    ).rejects.toMatchObject({
      code: 'unsupported',
      message: expect.stringMatching(/Page 1’s content is also used by another part/),
    });
  });

  it('refuses an area redaction before saving, naming the page', async () => {
    const bytes = await sharedWithComment();
    const [info] = await inspect(bytes);
    await expect(edit(bytes, [redact(info!.hash)])).rejects.toMatchObject({
      code: 'unsupported',
      message: expect.stringMatching(/Page 1’s content is also used by another part/),
    });
  });
});
