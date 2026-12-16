// Review of PR #66 (picture way: holders exempt from the leftover check). Each test builds a file
// where the old page draws something marked, turns page 1 into a picture, and checks that the
// marked content is either gone from the output or the save is refused. Real-file tests read
// LibreOffice / pdflatex samples from REVIEW66_SAMPLES (skipped when absent).
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  PDFDict,
  PDFDocument,
  PDFName,
  PDFRawStream,
  PDFRef,
  PDFStream,
  PDFString,
  StandardFonts,
} from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { runOp } from '../src/dispatch.ts';
import type { EditResult } from '../src/ops/edit.ts';
import type { InspectTextResult, PageTextInfo } from '../src/ops/inspect-text.ts';
import { noopCtx, pageTexts, renderPage } from './helpers.ts';
import { qpdf } from './qpdf.ts';

const SAMPLES =
  process.env.REVIEW66_SAMPLES ??
  'C:/Users/asape/AppData/Local/Temp/claude/f3b8aac4cffb3cae/a687f4a1-fa08-4f6a-8344-9761f7527a1b/scratchpad/samples66';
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
      /still in the file|can’t be turned into a picture|could not be verified/,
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
 * LibreOffice's multi-page shape: one R on the page tree, both pages and both pages'
 * transparency forms. Tr1 (page 1 only) draws text FORMTEXT; Tr2 is page 2's.
 */
async function loTwoPages(o: { tr2?: boolean; collide?: boolean; annotOnP2?: boolean } = {}) {
  const doc = await PDFDocument.create();
  const ctx = doc.context;
  const font = (await doc.embedFont(StandardFonts.Helvetica)).ref;
  const fonts = ctx.register(ctx.obj({ F1: font }));
  const xobjects = ctx.register(ctx.obj({ Im1: image(doc, 'IMGSECRET!!!') }));
  const R = ctx.register(
    ctx.obj({
      Font: fonts,
      XObject: xobjects,
      ExtGState: ctx.register(ctx.obj({ GS1: ctx.register(ctx.obj({ CA: 0.6, ca: 0.6 })) })),
      ProcSet: ['PDF', 'Text', 'ImageC'],
    }),
  );
  const xo = ctx.lookup(xobjects) as PDFDict;
  xo.set(PDFName.of('Tr1'), form(doc, 'BT /F1 9 Tf 72 500 Td (FORMTEXT-ONE) Tj ET', R));
  if (o.tr2 !== false) xo.set(PDFName.of('Tr2'), form(doc, '0 0 1 rg 72 100 50 50 re f', R));
  const p1 = doc.addPage([612, 792]);
  p1.node.set(PDFName.of('Contents'), content(doc, P1));
  p1.node.set(PDFName.of('Resources'), R);
  const p2 = doc.addPage([612, 792]);
  const p2ops = `${o.tr2 !== false ? '/Tr2 Do ' : ''}${o.collide ? '/Im1 BMC EMC ' : ''}BT /F1 12 Tf 72 700 Td (Page two) Tj ET`;
  p2.node.set(PDFName.of('Contents'), content(doc, p2ops));
  p2.node.set(PDFName.of('Resources'), R);
  if (o.annotOnP2) {
    const ap = ctx.register(
      ctx.stream(enc.encode('0 0 1 rg 0 0 10 10 re f'), {
        Type: 'XObject',
        Subtype: 'Form',
        BBox: [0, 0, 10, 10],
        Resources: R,
      } as never),
    );
    const annot = ctx.register(
      ctx.obj({ Type: 'Annot', Subtype: 'Square', Rect: [10, 10, 20, 20], AP: { N: ap } }),
    );
    p2.node.set(PDFName.of('Annots'), ctx.obj([annot]));
  }
  (ctx.lookup(p1.node.get(PDFName.of('Parent'))) as PDFDict).set(PDFName.of('Resources'), R);
  return doc.save({ useObjectStreams: false });
}

/** Single page, LibreOffice shape, plus `extra` entries added to R. */
async function loOnePage(extra: (doc: PDFDocument, R: PDFDict) => void, ops = P1) {
  const doc = await PDFDocument.create();
  const ctx = doc.context;
  const font = (await doc.embedFont(StandardFonts.Helvetica)).ref;
  const xobjects = ctx.register(ctx.obj({ Im1: image(doc, 'IMGSECRET!!!') }));
  const Rref = ctx.register(
    ctx.obj({
      Font: ctx.register(ctx.obj({ F1: font })),
      XObject: xobjects,
      ExtGState: { GS1: ctx.register(ctx.obj({ CA: 0.6, ca: 0.6 })) },
    }),
  );
  const R = ctx.lookup(Rref) as PDFDict;
  (ctx.lookup(xobjects) as PDFDict).set(
    PDFName.of('Tr1'),
    form(doc, '0 0 1 rg 72 640 200 40 re f', Rref),
  );
  extra(doc, R);
  const p1 = doc.addPage([612, 792]);
  p1.node.set(PDFName.of('Contents'), content(doc, ops));
  p1.node.set(PDFName.of('Resources'), Rref);
  (ctx.lookup(p1.node.get(PDFName.of('Parent'))) as PDFDict).set(PDFName.of('Resources'), Rref);
  return doc.save({ useObjectStreams: false });
}

describe('PR 66 review: holder exemption cannot hide old content', () => {
  it('an array under another key of R holding a stream is still a leftover', async () => {
    const bytes = await loOnePage((doc, R) => {
      R.set(PDFName.of('Junk'), doc.context.obj([marked(doc, 'ARRSECRET!!', {})]));
    });
    await expectSafe(bytes, ['ARRSECRET', 'IMGSECRET']);
  });

  it('an indirect array under another key of R is still a leftover', async () => {
    const bytes = await loOnePage((doc, R) => {
      R.set(
        PDFName.of('Junk'),
        doc.context.register(doc.context.obj([marked(doc, 'IARRSECRET!', {})])),
      );
    });
    await expectSafe(bytes, ['IARRSECRET', 'IMGSECRET']);
  });

  it('an indirect non-resource dict in R holding a stream is emptied (holder) and the stream goes', async () => {
    const bytes = await loOnePage((doc, R) => {
      R.set(
        PDFName.of('Junk'),
        doc.context.register(doc.context.obj({ S: marked(doc, 'DICTSECRET!', {}) })),
      );
    });
    await expectSafe(bytes, ['DICTSECRET', 'IMGSECRET']);
  });

  it('nested resources: the form Tr1 has its own resources with a marked font and image', async () => {
    const bytes = await loOnePage((doc, R) => {
      const ctx = doc.context;
      const R2 = ctx.register(
        ctx.obj({
          XObject: ctx.register(ctx.obj({ Im9: image(doc, 'NESTSECRET!!') })),
          Font: {
            F9: ctx.register(
              ctx.obj({
                Type: 'Font',
                Subtype: 'Type1',
                BaseFont: 'Helvetica',
                FontDescriptor: ctx.register(
                  ctx.obj({ FontFile3: marked(doc, 'FONTSECRET!', {}) }),
                ),
              }),
            ),
          },
        }),
      );
      (ctx.lookup(R.get(PDFName.of('XObject'))) as PDFDict).set(
        PDFName.of('Tr3'),
        form(doc, '/Im9 Do BT /F9 9 Tf (x) Tj ET', R2),
      );
    }, `${P1} /Tr3 Do`);
    await expectSafe(bytes, ['NESTSECRET', 'FONTSECRET', 'IMGSECRET']);
  });

  it('a form under R reaching back to another indirect resources dict that reaches R', async () => {
    const bytes = await loOnePage((doc, R) => {
      const ctx = doc.context;
      const Rref = ctx.getObjectRef(R)!;
      const R2 = ctx.register(
        ctx.obj({ XObject: { Im8: image(doc, 'LOOPSECRET!!') }, Parent: Rref }),
      );
      (ctx.lookup(R.get(PDFName.of('XObject'))) as PDFDict).set(
        PDFName.of('Tr4'),
        form(doc, '/Im8 Do', R2),
      );
    }, `${P1} /Tr4 Do`);
    await expectSafe(bytes, ['LOOPSECRET', 'IMGSECRET']);
  });

  it('/Properties and /Shading maps (indirect) in R', async () => {
    const bytes = await loOnePage((doc, R) => {
      const ctx = doc.context;
      const fn = marked(doc, 'SHADSECRET!', {
        FunctionType: 4,
        Domain: [0, 1],
        Range: [0, 1, 0, 1, 0, 1],
      });
      R.set(
        PDFName.of('Shading'),
        ctx.register(
          ctx.obj({
            Sh1: ctx.register(
              ctx.obj({
                ShadingType: 2,
                ColorSpace: 'DeviceRGB',
                Coords: [0, 0, 100, 0],
                Function: fn,
              }),
            ),
          }),
        ),
      );
      R.set(
        PDFName.of('Properties'),
        ctx.register(
          ctx.obj({
            MC1: ctx.register(
              ctx.obj({
                Metadata: marked(doc, 'PROPSECRET!', { Type: 'Metadata', Subtype: 'XML' }),
              }),
            ),
          }),
        ),
      );
    }, `${P1} /Sh1 sh /P /MC1 BDC EMC`);
    await expectSafe(bytes, ['SHADSECRET', 'PROPSECRET', 'IMGSECRET']);
  });

  it('a direct string under another key of R survives (not drawn; nit only)', async () => {
    const bytes = await loOnePage((_doc, R) => {
      R.set(PDFName.of('Note'), PDFString.of('STRSECRET'));
    });
    const r = await attempt(bytes);
    expect(r.refused).toBe(false);
    if (!r.refused) {
      expect(r.raw).not.toContain('IMGSECRET');
      expect(r.raw).toContain('STRSECRET'); // documents behaviour, see report
    }
  });

  it('R inherited through three /Pages levels, page 2 under a sibling node', async () => {
    const doc = await PDFDocument.create();
    const ctx = doc.context;
    const font = (await doc.embedFont(StandardFonts.Helvetica)).ref;
    const xobjects = ctx.register(ctx.obj({ Im1: image(doc, 'IMGSECRET!!!') }));
    const R = ctx.register(
      ctx.obj({ Font: ctx.register(ctx.obj({ F1: font })), XObject: xobjects }),
    );
    (ctx.lookup(xobjects) as PDFDict).set(PDFName.of('Tr1'), form(doc, '0 0 1 rg 1 1 5 5 re f', R));
    const p1 = doc.addPage([612, 792]);
    const p2 = doc.addPage([612, 792]);
    p1.node.set(PDFName.of('Contents'), content(doc, P1));
    p2.node.set(PDFName.of('Contents'), content(doc, 'BT /F1 12 Tf 72 700 Td (Page two) Tj ET'));
    const rootRef = p1.node.get(PDFName.of('Parent')) as PDFRef;
    const root = ctx.lookup(rootRef) as PDFDict;
    root.set(PDFName.of('Resources'), R);
    const a = ctx.register(ctx.obj({ Type: 'Pages', Parent: rootRef, Count: 1 }));
    const b = ctx.register(ctx.obj({ Type: 'Pages', Parent: a, Count: 1 }));
    const c = ctx.register(ctx.obj({ Type: 'Pages', Parent: rootRef, Count: 1, Kids: [p2.ref] }));
    (ctx.lookup(a) as PDFDict).set(PDFName.of('Kids'), ctx.obj([b]));
    (ctx.lookup(b) as PDFDict).set(PDFName.of('Kids'), ctx.obj([p1.ref]));
    root.set(PDFName.of('Kids'), ctx.obj([a, c]));
    p1.node.set(PDFName.of('Parent'), b);
    p2.node.set(PDFName.of('Parent'), c);
    p1.node.delete(PDFName.of('Resources'));
    p2.node.delete(PDFName.of('Resources'));
    const bytes = await doc.save({ useObjectStreams: false });
    const r = await expectSafe(bytes, ['IMGSECRET']);
    expect(r.refused).toBe(false);
    if (!r.refused) expect((await pageTexts(r.out))[1]).toContain('Page two');
  });

  // --- Were pre-existing (also on 1.6.0): "used" was reachability, not drawing. Fixed. ---

  it('FIXED: LibreOffice two pages, page 2 has its own transparency form on R', async () => {
    // Tr2's /Resources is R, which names page 1's Im1 and Tr1; Tr2 draws neither.
    const bytes = await loTwoPages();
    const r = await expectSafe(bytes, ['IMGSECRET', 'FORMTEXT-ONE']);
    expect(r.refused).toBe(false);
    if (!r.refused) {
      expect((await pageTexts(r.out))[0]!.trim()).toBe('');
      expect((await pageTexts(r.out))[1]).toContain('Page two');
    }
  });

  it('control: same file without Tr2 removes page 1 content', async () => {
    const bytes = await loTwoPages({ tr2: false });
    await expectSafe(bytes, ['IMGSECRET', 'FORMTEXT-ONE']);
  });

  it('FIXED: page 2 names Im1 only as a marked-content tag', async () => {
    const r = await expectSafe(await loTwoPages({ tr2: false, collide: true }), ['IMGSECRET']);
    expect(r.refused).toBe(false);
  });

  it('FIXED control (no holder involved): shared XObject map, page 2 names Im1 as a tag', async () => {
    const doc = await PDFDocument.create();
    const ctx = doc.context;
    const font = (await doc.embedFont(StandardFonts.Helvetica)).ref;
    const X = ctx.register(ctx.obj({ Im1: image(doc, 'IMGSECRET!!!') }));
    const p1 = doc.addPage([612, 792]);
    p1.node.set(
      PDFName.of('Contents'),
      content(doc, 'q 150 40 0 0 72 685 cm /Im1 Do Q BT /F1 14 Tf 72 600 Td (SECRET 4711) Tj ET'),
    );
    p1.node.set(PDFName.of('Resources'), ctx.obj({ Font: { F1: font }, XObject: X }));
    const p2 = doc.addPage([612, 792]);
    p2.node.set(
      PDFName.of('Contents'),
      content(doc, '/Im1 BMC EMC BT /F1 12 Tf 72 700 Td (Page two) Tj ET'),
    );
    p2.node.set(PDFName.of('Resources'), ctx.obj({ Font: { F1: font }, XObject: X }));
    const r = await expectSafe(await doc.save({ useObjectStreams: false }), ['IMGSECRET']);
    expect(r.refused).toBe(false);
    if (!r.refused) expect((await pageTexts(r.out))[1]).toContain('Page two');
  });

  it("FIXED: page 2's annotation appearance uses R as its resources", async () => {
    const r = await expectSafe(await loTwoPages({ tr2: false, annotOnP2: true }), [
      'IMGSECRET',
      'FORMTEXT-ONE',
    ]);
    expect(r.refused).toBe(false);
  });
});

// ---------------- Real files ----------------

const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

/** Every stream's raw bytes in a file, hashed. */
async function streamHashes(bytes: Uint8Array) {
  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  const out = new Map<string, string>();
  for (const [ref, obj] of doc.context.enumerateIndirectObjects()) {
    if (obj instanceof PDFRawStream) out.set(sha(obj.getContents()), String(ref));
  }
  return { doc, hashes: out };
}
/** Text pdf.js reads from a form XObject in `bytes`, drawn on a fresh page. */
async function formText(bytes: Uint8Array, ref: string) {
  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  const [n, g] = ref.split(' ').map(Number);
  const page = doc.addPage([2000, 2000]);
  page.node.set(PDFName.of('Resources'), doc.context.obj({ XObject: { X: PDFRef.of(n!, g!) } }));
  page.node.set(
    PDFName.of('Contents'),
    doc.context.register(doc.context.stream(enc.encode('/X Do'))),
  );
  const texts = await pageTexts(await doc.save());
  return texts[texts.length - 1]!;
}

describe('PR 66 review: real LibreOffice and pdflatex files', () => {
  const files = [
    'lo-impress-1slide-transp.pdf',
    'lo-impress-2slides-transp.pdf',
    'lo-impress-mixed.pdf',
    'lo-impress-plain.pdf',
    'lo-draw-2pages-transp.pdf',
    'tex1.pdf',
  ];
  /** Files where page 1's own text survived in a transparency form (1.6.0; none now). */
  const leaky = new Set<string>();
  for (const f of files) {
    const path = join(SAMPLES, f);
    it.skipIf(!existsSync(path))(
      `${f}: page 1 can be pictured; report what of page 1 survives`,
      async () => {
        const bytes = new Uint8Array(readFileSync(path));
        const before = await streamHashes(bytes);
        const out = await pictured(bytes); // no false refusal
        expect(out.data.pictures).toEqual([0]);
        const texts = await pageTexts(out.bytes);
        expect(texts[0]!.trim()).toBe('');
        const after = await streamHashes(out.bytes);
        // XObjects (images, forms) of the input still present in the output, by raw bytes.
        const survivors: string[] = [];
        for (const [h, ref] of before.hashes) {
          if (!after.hashes.has(h)) continue;
          const [n, g] = ref.split(' ').map(Number);
          const o = before.doc.context.lookup(PDFRef.of(n!, g!));
          if (!(o instanceof PDFStream)) continue;
          const st = o.dict.get(PDFName.of('Subtype'));
          if (st instanceof PDFName && ['Image', 'Form'].includes(st.decodeText())) {
            const t =
              st.decodeText() === 'Form' ? await formText(out.bytes, after.hashes.get(h)!) : '';
            survivors.push(
              `${ref}->${after.hashes.get(h)} ${st.decodeText()} ${JSON.stringify(t.trim())}`,
            );
          }
        }
        console.info(
          `[review66] ${f}: pages=${texts.length} p2=${JSON.stringify(texts[1]?.slice(0, 40))}\n  surviving XObjects: ${survivors.join('\n    ') || 'none'}`,
        );
        const secretInForms = survivors.some((s) => s.includes('SECRET'));
        console.info(`[review66] ${f}: page-1 secret text in a surviving form: ${secretInForms}`);
        expect(secretInForms).toBe(leaky.has(f));
      },
    );
  }

  const writer = join(SAMPLES, 'lo-writer-2pages-transp.pdf');
  it.skipIf(!existsSync(writer))(
    'FIXED false refusal: Writer page 2 content whose compressed data ends in 0x0D',
    async () => {
      // pdf-lib drops the stream's last byte (0x0D, the end of the zlib checksum) as a line end;
      // the deflate data is complete without it, which is all pdf.js reads.
      const bytes = new Uint8Array(readFileSync(writer));
      const doc = await PDFDocument.load(bytes);
      const s = doc.context.lookup(
        doc.getPages()[1]!.node.get(PDFName.of('Contents')),
      ) as PDFRawStream;
      const len = doc.context.lookup(s.dict.get(PDFName.of('Length'))) as unknown as {
        asNumber(): number;
      };
      expect(len.asNumber()).toBe(s.contents.length + 1);
      const before = await pageTexts(bytes);
      const out = await pictured(bytes);
      expect(out.data.pictures).toEqual([0]);
      const texts = await pageTexts(out.bytes);
      expect(texts[0]!.trim()).toBe('');
      expect(texts[1]).toBe(before[1]);
    },
  );
});
