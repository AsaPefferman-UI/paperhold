// Review of PR #66, round 2: attacks on the walker that reads what other pages draw. Over-counts
// (what keeps something of the old page in the file) must not leak; under-counts (a name it
// misses) must not change another page. The real files are in fixtures/real.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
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
import { readContent } from '../src/content/page.ts';
import { runOp } from './run-op.ts';
import { loadPdf } from '../src/pdf.ts';
import { READ_TWO_WAYS } from '../src/proof.ts';
import type { EditResult } from '../src/ops/edit.ts';
import type { InspectTextResult, PageTextInfo } from '../src/ops/inspect-text.ts';
import { noopCtx, pageTexts, renderPage } from './helpers.ts';
import { qpdf } from './qpdf.ts';

const SAMPLES = fileURLToPath(new URL('../fixtures/real/', import.meta.url));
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

/** Page 2 rendered before and after must match (the picture way must not damage other pages). */
async function samePage2(before: Uint8Array, after: Uint8Array) {
  const a = await renderPage(before, 2, 1);
  const b = await renderPage(after, 2, 1);
  expect([b.width, b.height]).toEqual([a.width, a.height]);
  let diff = 0;
  for (let i = 0; i < a.data.length; i++) if (Math.abs(a.data[i]! - b.data[i]!) > 2) diff++;
  return diff;
}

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

/** Turned into a picture (not refused), page 2 drawn as before; the output's raw text. */
async function accepted(bytes: Uint8Array): Promise<string> {
  const r = await attempt(bytes);
  if (r.refused) throw new Error('refused');
  expect(await samePage2(bytes, r.out)).toBe(0);
  return r.raw;
}

/**
 * As `accepted`, unless the first gate refuses the file as order-dependent (since 1.6.1: a Type
 * 3 font borrowing a page's resources, or a colour space whose reference leads to a named
 * one, draws differently by page order in pdf.js). Then any removal is refused, before the
 * picture way reads it, which is safe; the test checks that is why.
 */
async function acceptedOrGate(bytes: Uint8Array): Promise<void> {
  let why: string | null = null;
  await loadPdf(bytes.slice(), { onReaders: (w) => (why = w) });
  if (why === null) {
    await accepted(bytes);
    return;
  }
  expect(why).toMatch(/Type 3|colour space/);
  await expect(pictured(bytes)).rejects.toThrow(READ_TWO_WAYS);
}

describe('round 2: round-1 leaks flipped', () => {
  it('LibreOffice two pages, page 2 has its own transparency form on R: page 1 content goes', async () => {
    const bytes = await loTwoPages();
    const r = await expectSafe(bytes, ['IMGSECRET', 'FORMTEXT-ONE']);
    expect(r.refused).toBe(false);
    if (!r.refused) {
      expect((await pageTexts(r.out))[1]).toContain('Page two');
      expect(await samePage2(bytes, r.out)).toBe(0);
    }
  });
  it('page 2 names Im1 only as a marked-content tag: Im1 goes', async () => {
    const r = await expectSafe(await loTwoPages({ tr2: false, collide: true }), ['IMGSECRET']);
    expect(r.refused).toBe(false);
  });
  it('control without holders: shared XObject map, page 2 names Im1 as a tag: Im1 goes', async () => {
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
    p2.node.set(PDFName.of('Contents'), content(doc, `/Im1 BMC EMC ${P2TEXT}`));
    p2.node.set(PDFName.of('Resources'), ctx.obj({ Font: { F1: font }, XObject: X }));
    const r = await expectSafe(await doc.save({ useObjectStreams: false }), ['IMGSECRET']);
    expect(r.refused).toBe(false);
  });
  it("page 2's annotation appearance uses R as its resources: page 1 content goes", async () => {
    const r = await expectSafe(await loTwoPages({ tr2: false, annotOnP2: true }), [
      'IMGSECRET',
      'FORMTEXT-ONE',
    ]);
    expect(r.refused).toBe(false);
  });
});

describe('round 2: attacks on the Drawing walker', () => {
  // ---- over-counting (would keep page 1 content) ----
  it('catalog /AcroForm /DR is R: a holder, pruned like the page’s', async () => {
    const bytes = await shape(P2TEXT, ({ doc, Rref }) => {
      doc.catalog.set(
        PDFName.of('AcroForm'),
        doc.context.obj({ Fields: [], DR: Rref, DA: '/F1 0 Tf 0 g' }),
      );
    });
    const raw = await accepted(bytes);
    expect(raw).not.toContain('IMGSECRET');
    expect(raw).not.toContain('FORMTEXT-ONE');
  });
  it('page 2 has a private /PieceInfo pointing at R: kept, a known over-count', async () => {
    const bytes = await shape(P2TEXT, ({ doc, Rref, p2 }) => {
      p2.set(PDFName.of('PieceInfo'), doc.context.obj({ App: { Private: Rref } }));
    });
    // Page 2 links to R itself, so what R names stays with it (listed in the PR).
    expect(await accepted(bytes)).toContain('IMGSECRET');
  });
  it("page 2's hidden annotation draws Im1: kept, a known over-count", async () => {
    const bytes = await shape(P2TEXT, ({ doc, Rref, p2 }) => {
      const ctx = doc.context;
      const ap = ctx.register(
        ctx.stream(enc.encode('q 10 0 0 10 0 0 cm /Im1 Do Q'), {
          Type: 'XObject',
          Subtype: 'Form',
          BBox: [0, 0, 10, 10],
          Resources: Rref,
        } as never),
      );
      p2.set(
        PDFName.of('Annots'),
        ctx.obj([
          ctx.register(
            ctx.obj({
              Type: 'Annot',
              Subtype: 'Square',
              F: 2,
              Rect: [10, 10, 20, 20],
              AP: { N: ap },
            }),
          ),
        ]),
      );
    });
    // Its appearance is read whatever its flags say (listed in the PR).
    expect(await accepted(bytes)).toContain('IMGSECRET');
  });

  // ---- under-counting (would damage page 2, or refuse) ----
  it('FIXED blocker: page 2 inline image with an Indexed colour space whose base is a named resource', async () => {
    const bytes = await shape(
      `${P2TEXT} q 200 0 0 200 100 100 cm BI /W 1 /H 1 /BPC 8 /CS [/I /CS0 1 <FF000000FF00>] ID \x01 EI Q`,
      ({ doc, R }) => {
        R.set(
          PDFName.of('ColorSpace'),
          doc.context.register(
            doc.context.obj({
              CS0: doc.context.register(
                doc.context.obj(['CalRGB', { WhitePoint: [0.9505, 1, 1.089] }]),
              ),
            }),
          ),
        );
      },
    );
    // page 1 also uses CS0, so CS0 is in what page 1's resources reach
    await accepted(bytes);
  });
  it('page 2 ExtGState soft mask group (no resources: borrows) drawing a form from R', async () => {
    const bytes = await shape(`/GS2 gs 0 0 1 rg 50 50 300 300 re f ${P2TEXT}`, ({ doc, R, X }) => {
      const ctx = doc.context;
      X.set(PDFName.of('Tr9'), form(doc, '1 g 0 0 612 792 re f', ctx.getObjectRef(R)!));
      const g = ctx.register(
        ctx.stream(enc.encode('/Tr9 Do'), {
          Type: 'XObject',
          Subtype: 'Form',
          BBox: [0, 0, 612, 792],
          Group: { S: 'Transparency', CS: 'DeviceGray' },
        } as never),
      );
      (ctx.lookup(R.get(PDFName.of('ExtGState'))) as PDFDict).set(
        PDFName.of('GS2'),
        ctx.register(ctx.obj({ SMask: { S: 'Luminosity', G: g } })),
      );
    });
    expect(await accepted(bytes)).not.toContain('IMGSECRET');
  });
  it('page 2 tiling pattern with its own resources drawing text in F1 and Im1', async () => {
    const bytes = await shape(
      `/Pattern cs /P2 scn 50 50 300 300 re f ${P2TEXT}`,
      ({ doc, R, fonts, X }) => {
        const ctx = doc.context;
        const pat = ctx.register(
          ctx.stream(enc.encode('BT /F1 20 Tf 0 10 Td (PAT) Tj ET q 20 0 0 20 0 30 cm /Im1 Do Q'), {
            PatternType: 1,
            PaintType: 1,
            TilingType: 1,
            BBox: [0, 0, 60, 60],
            XStep: 60,
            YStep: 60,
            Resources: { Font: fonts, XObject: ctx.getObjectRef(X)! },
          } as never),
        );
        R.set(PDFName.of('Pattern'), ctx.register(ctx.obj({ P2: pat })));
      },
    );
    await accepted(bytes);
  });
  it('page 2 Type 3 font in the shared font map, CharProc borrowing page resources (draws Im1)', async () => {
    const bytes = await shape(`BT /T3 50 Tf 100 300 Td (a) Tj ET ${P2TEXT}`, ({ doc, fonts }) => {
      const ctx = doc.context;
      const proc = ctx.register(ctx.stream(enc.encode('1000 0 d0 q 800 0 0 800 0 0 cm /Im1 Do Q')));
      const t3 = ctx.register(
        ctx.obj({
          Type: 'Font',
          Subtype: 'Type3',
          FontBBox: [0, 0, 1000, 1000],
          FontMatrix: [0.001, 0, 0, 0.001, 0, 0],
          CharProcs: { a: proc },
          Encoding: { Type: 'Encoding', Differences: [97, 'a'] },
          FirstChar: 97,
          LastChar: 97,
          Widths: [1000],
        }),
      );
      (ctx.lookup(fonts) as PDFDict).set(PDFName.of('T3'), t3);
    });
    await acceptedOrGate(bytes);
  });
  it('page 2 shading pattern via scn, function stream', async () => {
    const bytes = await shape(`/Pattern cs /SP scn 50 50 300 300 re f ${P2TEXT}`, ({ doc, R }) => {
      const ctx = doc.context;
      const fn = ctx.register(
        ctx.stream(enc.encode('{ dup 0 exch }'), {
          FunctionType: 4,
          Domain: [0, 1],
          Range: [0, 1, 0, 1, 0, 1],
        } as never),
      );
      R.set(
        PDFName.of('Pattern'),
        ctx.register(
          ctx.obj({
            SP: ctx.register(
              ctx.obj({
                PatternType: 2,
                Shading: {
                  ShadingType: 2,
                  ColorSpace: 'DeviceRGB',
                  Coords: [50, 0, 350, 0],
                  Function: fn,
                },
              }),
            ),
          }),
        ),
      );
    });
    await accepted(bytes);
  });
  it('page 2 optional content: /OC /oc1 BDC around Im2 with oc1 in /Properties', async () => {
    const bytes = await shape(
      `/OC /oc1 BDC q 100 0 0 100 300 300 cm /Im2 Do Q EMC ${P2TEXT}`,
      ({ doc, R, X }) => {
        const ctx = doc.context;
        X.set(PDFName.of('Im2'), image(doc, 'KEEPIMG!!!!!'));
        const ocg = ctx.register(ctx.obj({ Type: 'OCG', Name: PDFString.of('Layer') }));
        R.set(PDFName.of('Properties'), ctx.register(ctx.obj({ oc1: ocg })));
        doc.catalog.set(PDFName.of('OCProperties'), ctx.obj({ OCGs: [ocg], D: { ON: [ocg] } }));
      },
    );
    const raw = await accepted(bytes);
    expect(raw).toContain('KEEPIMG');
    expect(raw).not.toContain('IMGSECRET');
  });
});

describe('round 2: FIXED blocker - named colour spaces inside colour space arrays', () => {
  it('page 2 uses /CS0 cs where CS0 is [/Indexed /CS1 ...] and CS1 is in the shared map', async () => {
    const bytes = await shape(`/CS0 cs 1 sc 50 50 300 300 re f ${P2TEXT}`, ({ doc, R }) => {
      const ctx = doc.context;
      const cs1 = ctx.register(ctx.obj(['CalRGB', { WhitePoint: [0.9505, 1, 1.089] }]));
      const cs0 = ctx.register(
        ctx.obj(['Indexed', 'CS1', 1, PDFString.of('\xff\x00\x00\x00\xff\x00')]),
      );
      R.set(PDFName.of('ColorSpace'), ctx.register(ctx.obj({ CS0: cs0, CS1: cs1 })));
    });
    await acceptedOrGate(bytes);
  });
});

describe('round 2: real files (no false refusals; nothing of page 1 left; page 2 unchanged)', () => {
  const files = [
    'lo-impress-1slide-transp.pdf',
    'lo-impress-2slides-transp.pdf',
    'lo-impress-2slides-form.pdf',
    'lo-impress-mixed.pdf',
    'lo-impress-plain.pdf',
    'lo-draw-2pages-transp.pdf',
    'lo-writer-2pages-transp.pdf',
    'tex1.pdf',
  ];
  for (const f of files) {
    const path = join(SAMPLES, f);
    it(f, async () => {
      const bytes = new Uint8Array(readFileSync(path));
      const out = await pictured(bytes);
      expect(out.data.pictures).toEqual([0]);
      const texts = await pageTexts(out.bytes);
      expect(texts[0]!.trim()).toBe('');
      const doc = await PDFDocument.load(out.bytes, { updateMetadata: false });
      const forms: string[] = [];
      let red = 0;
      for (const [ref, o] of doc.context.enumerateIndirectObjects()) {
        if (!(o instanceof PDFStream)) continue;
        const st = o.dict.get(PDFName.of('Subtype'));
        if (String(st) === '/Form') forms.push(String(ref));
        if (String(st) === '/Image' && o instanceof PDFRawStream) {
          const { decodePDFRawStream } = await import('pdf-lib');
          try {
            const px = decodePDFRawStream(o).decode();
            if (px[0] === 220 && px[1] === 30 && px[2] === 30) red++;
          } catch {
            /* not decodable here */
          }
        }
      }
      let secret = false;
      for (const ref of forms) {
        const [n, g] = ref.split(' ').map(Number);
        const d = await PDFDocument.load(out.bytes, { updateMetadata: false });
        const page = d.addPage([2000, 2000]);
        page.node.set(
          PDFName.of('Resources'),
          d.context.obj({ XObject: { X: PDFRef.of(n!, g!) } }),
        );
        page.node.set(
          PDFName.of('Contents'),
          d.context.register(d.context.stream(enc.encode('/X Do'))),
        );
        const t = await pageTexts(await d.save());
        if (t[t.length - 1]!.includes('SECRET')) secret = true;
      }
      const diff = texts.length > 1 ? await samePage2(bytes, out.bytes) : 0;
      expect(secret).toBe(false);
      if (f !== 'tex1.pdf') expect(red).toBe(0); // tex1 draws red.png on page 2 too
      expect(diff).toBe(0);
    });
  }
});

describe('round 2: FIXED blocker - form field on page 2 whose appearance uses R', () => {
  // LibreOffice's shape with form fields (lo-impress-2slides-form.pdf): page 2's widget is in
  // /AcroForm /Fields, and its /AP /N has /Resources R. The catalog walk is plain reachability,
  // so it goes Fields -> widget -> AP -> R -> every page's images and forms: all "drawn".
  it('page 1 image and form text must not survive', async () => {
    const bytes = await shape(P2TEXT, ({ doc, Rref, p2 }) => {
      const ctx = doc.context;
      const ap = ctx.register(
        ctx.stream(enc.encode('/Tx BMC EMC'), {
          Type: 'XObject',
          Subtype: 'Form',
          BBox: [0, 0, 100, 20],
          Resources: Rref,
        } as never),
      );
      const w = ctx.register(
        ctx.obj({
          Type: 'Annot',
          Subtype: 'Widget',
          FT: 'Tx',
          T: PDFString.of('f2'),
          Rect: [30, 30, 130, 50],
          F: 4,
          P: p2.get(PDFName.of('Parent')) ? undefined : undefined,
          AP: { N: ap },
        }),
      );
      p2.set(PDFName.of('Annots'), ctx.obj([w]));
      doc.catalog.set(PDFName.of('AcroForm'), ctx.obj({ Fields: [w] }));
    });
    const r = await expectSafe(bytes, ['IMGSECRET', 'FORMTEXT-ONE']);
    expect(r.refused).toBe(false);
  });
});

describe('round 2: one-byte-short /Length rule (page.ts)', () => {
  /** One page whose content stream is `data` with an indirect /Length `len`, then "\nendstream". */
  function rawPdf(data: Uint8Array, len: number) {
    const parts: (string | Uint8Array)[] = [];
    parts.push('%PDF-1.7\n1 0 obj <</Type/Catalog/Pages 2 0 R>> endobj\n');
    parts.push('2 0 obj <</Type/Pages/Kids[3 0 R]/Count 1>> endobj\n');
    parts.push('3 0 obj <</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]/Contents 4 0 R>> endobj\n');
    parts.push(
      '4 0 obj <</Length 5 0 R/Filter/FlateDecode>>\nstream\n',
      data,
      '\nendstream\nendobj\n',
    );
    parts.push(`5 0 obj ${len} endobj\n`);
    let bs = parts.map((p) => (typeof p === 'string' ? new TextEncoder().encode(p) : p));
    const head = new Uint8Array(bs.reduce((a, b) => a + b.length, 0));
    {
      let k = 0;
      for (const b of bs) {
        head.set(b, k);
        k += b.length;
      }
    }
    const text = new TextDecoder('latin1').decode(head);
    const offs = [1, 2, 3, 4, 5].map((n) => text.indexOf(`${n} 0 obj`));
    const xref = `xref\n0 6\n0000000000 65535 f \n${offs.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}trailer <</Root 1 0 R/Size 6>>\nstartxref\n${head.length}\n%%EOF\n`;
    bs = [head, new TextEncoder().encode(xref)];
    const out = new Uint8Array(bs.reduce((a, b) => a + b.length, 0));
    let at = 0;
    for (const b of bs) {
      out.set(b, at);
      at += b.length;
    }
    return out;
  }
  const stored = (s: string) => {
    const d = new TextEncoder().encode(s);
    return new Uint8Array([
      0x78,
      0x01,
      0x01,
      d.length & 255,
      d.length >> 8,
      ~d.length & 255,
      (~d.length >> 8) & 255,
      ...d,
    ]);
  };
  it('a stored block whose last data byte (CR) pdf-lib drops is refused, not read short', async () => {
    const data = stored('0 0 1 rg 10 10 50 50 re f\r'); // no checksum: pdf.js never reads it
    const doc = await PDFDocument.load(rawPdf(data, data.length), { updateMetadata: false });
    const c = readContent(doc.getPages()[0]!);
    expect(c.refuse).toBe('malformed');
  });
  it('a complete deflate followed by one CR byte (checksum region) reads as pdf.js reads it', async () => {
    const d = stored('0 0 1 rg 10 10 50 50 re f');
    const data = new Uint8Array([...d, 0x0d]);
    const bytes = rawPdf(data, data.length);
    const doc = await PDFDocument.load(bytes, { updateMetadata: false });
    const c = readContent(doc.getPages()[0]!);
    expect(c.refuse).toBe(null);
    expect(new TextDecoder().decode(c.content!)).toBe('0 0 1 rg 10 10 50 50 re f');
    // pdf.js draws the same blue square
    const r = await renderPage(bytes, 1, 1);
    const i = 4 * (200 - 30) * r.width + 4 * 30;
    expect([r.data[i], r.data[i + 1], r.data[i + 2]]).toEqual([0, 0, 255]);
  });
});

describe('round 2: the rest of the file and colour spaces, more shapes', () => {
  const widget = (doc: PDFDocument, Rref: PDFRef, da?: string) =>
    doc.context.register(
      doc.context.obj({
        Type: 'Annot',
        Subtype: 'Widget',
        FT: 'Tx',
        T: PDFString.of('f'),
        Rect: [30, 30, 130, 50],
        ...(da ? { DA: PDFString.of(da) } : {}),
        AP: {
          N: doc.context.register(
            doc.context.stream(enc.encode('/Tx BMC EMC'), {
              Type: 'XObject',
              Subtype: 'Form',
              BBox: [0, 0, 100, 20],
              Resources: Rref,
            } as never),
          ),
        },
      }),
    );

  it('a widget only in /Fields (on no page) keeps nothing of page 1', async () => {
    const bytes = await shape(P2TEXT, ({ doc, Rref }) => {
      doc.catalog.set(PDFName.of('AcroForm'), doc.context.obj({ Fields: [widget(doc, Rref)] }));
    });
    await expectSafe(bytes, ['IMGSECRET', 'FORMTEXT-ONE']);
  });

  it('/DR is R: the font a field’s /DA names stays, the rest of R goes', async () => {
    let font = '';
    const bytes = await shape(P2TEXT, ({ doc, Rref, p2, fonts }) => {
      const ctx = doc.context;
      const f2 = ctx.register(ctx.obj({ Type: 'Font', Subtype: 'Type1', BaseFont: 'Courier' }));
      font = String(f2);
      (ctx.lookup(fonts) as PDFDict).set(PDFName.of('F2'), f2);
      const w = widget(doc, Rref, '/F2 0 Tf 0 g');
      p2.set(PDFName.of('Annots'), ctx.obj([w]));
      ctx.lookup(Rref, PDFDict); // R stays page 1's and the form's
      doc.catalog.set(PDFName.of('AcroForm'), ctx.obj({ Fields: [w], DR: Rref }));
    });
    const raw = await accepted(bytes);
    expect(raw).not.toContain('IMGSECRET');
    expect(raw).not.toContain('FORMTEXT-ONE');
    const out = await PDFDocument.load((await pictured(bytes)).bytes, { updateMetadata: false });
    const dr = out.context.lookup(
      (out.catalog.lookup(PDFName.of('AcroForm'), PDFDict) as PDFDict).get(PDFName.of('DR')),
      PDFDict,
    );
    const f = out.context.lookup(dr.get(PDFName.of('Font')), PDFDict);
    expect(String(f.get(PDFName.of('F2')))).toBe(font);
  });

  it('a form reached from the catalog (a named appearance) is read: what it draws stays', async () => {
    const bytes = await shape(P2TEXT, ({ doc, Rref }) => {
      const ctx = doc.context;
      const ap = ctx.register(
        ctx.stream(enc.encode('q 10 0 0 10 0 0 cm /Im1 Do Q'), {
          Type: 'XObject',
          Subtype: 'Form',
          BBox: [0, 0, 10, 10],
          Resources: Rref,
        } as never),
      );
      doc.catalog.set(PDFName.of('Names'), ctx.obj({ AP: { Names: [PDFString.of('a'), ap] } }));
    });
    const raw = await accepted(bytes);
    expect(raw).toContain('IMGSECRET'); // the named appearance draws it
    expect(raw).not.toContain('FORMTEXT-ONE');
  });

  it('a form reached from the catalog drawing nothing of page 1 keeps nothing of it', async () => {
    const bytes = await shape(P2TEXT, ({ doc, Rref }) => {
      const ctx = doc.context;
      const ap = ctx.register(
        ctx.stream(enc.encode('0 0 1 rg 0 0 10 10 re f'), {
          Type: 'XObject',
          Subtype: 'Form',
          BBox: [0, 0, 10, 10],
          Resources: Rref,
        } as never),
      );
      doc.catalog.set(PDFName.of('Names'), ctx.obj({ AP: { Names: [PDFString.of('a'), ap] } }));
    });
    await expectSafe(bytes, ['IMGSECRET', 'FORMTEXT-ONE']);
  });

  /** Page 2 fills with colour space CS0 (in R), which names CS1 (in R) as `inner`. */
  const spaces = (
    p2: string,
    cs0: (cs1: string) => unknown[],
    extra?: (doc: PDFDocument, R: PDFDict) => void,
  ) =>
    shape(`${p2} ${P2TEXT}`, ({ doc, R }) => {
      const ctx = doc.context;
      const cs1 = ctx.register(ctx.obj(['CalRGB', { WhitePoint: [0.9505, 1, 1.089] }]));
      R.set(
        PDFName.of('ColorSpace'),
        ctx.register(ctx.obj({ CS0: ctx.register(ctx.obj(cs0('CS1') as never)), CS1: cs1 })),
      );
      extra?.(doc, R);
    });
  const tint = (n: number) =>
    ({
      FunctionType: 2,
      Domain: [0, 1],
      C0: Array(n).fill(0),
      C1: Array(n).fill(1),
      N: 1,
    }) as unknown;

  it('Separation with a named alternate', async () => {
    await acceptedOrGate(
      await spaces('/CS0 cs 1 sc 50 50 300 300 re f', (n) => ['Separation', 'Spot', n, tint(3)]),
    );
  });
  it('DeviceN with a named alternate', async () => {
    await acceptedOrGate(
      await spaces('/CS0 cs 1 sc 50 50 300 300 re f', (n) => ['DeviceN', ['Spot'], n, tint(3)]),
    );
  });
  it('an uncoloured pattern over a named underlying space', async () => {
    await acceptedOrGate(
      await spaces(
        '/CS0 cs 1 0 0 /P0 scn 50 50 300 300 re f',
        (n) => ['Pattern', n],
        (doc, R) => {
          const ctx = doc.context;
          const pat = ctx.register(
            ctx.stream(enc.encode('0 0 10 10 re f'), {
              PatternType: 1,
              PaintType: 2,
              TilingType: 1,
              BBox: [0, 0, 20, 20],
              XStep: 20,
              YStep: 20,
              Resources: {},
            } as never),
          );
          R.set(PDFName.of('Pattern'), ctx.register(ctx.obj({ P0: pat })));
        },
      ),
    );
  });
  it('a shading whose /ColorSpace is a name', async () => {
    await acceptedOrGate(
      await spaces(
        '/Sh0 sh',
        () => ['Indexed', 'CS1', 1, PDFString.of('\xff\x00\x00\x00\xff\x00')],
        (doc, R) => {
          const ctx = doc.context;
          R.set(
            PDFName.of('Shading'),
            ctx.register(
              ctx.obj({
                Sh0: {
                  ShadingType: 2,
                  ColorSpace: 'CS1',
                  Coords: [50, 0, 350, 0],
                  Function: tint(3),
                },
              } as never),
            ),
          );
        },
      ),
    );
  });
  it('an inline image naming a space nested in its array', async () => {
    await accepted(
      await spaces(
        'q 200 0 0 200 100 100 cm BI /W 1 /H 1 /BPC 8 /CS [/I [/I /CS1 1 <FF000000FF00>] 0 <00>] ID \x00 EI Q',
        () => ['DeviceRGB'],
      ),
    );
  });
});

describe('round 2: pages that share a changed dictionary', () => {
  it('the LibreOffice shape lists page 2; pages of their own list none', async () => {
    const lo = await shape(P2TEXT);
    expect((await pictured(lo)).data.shared).toEqual([1]);
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    for (const t of ['SECRET', 'two', 'three'])
      doc.addPage([200, 200]).drawText(t, { font, x: 10, y: 100 });
    const own = await doc.save();
    expect((await pictured(own)).data.shared).toEqual([]);
  });
  it('a page inheriting a changed dictionary from the page tree is listed', async () => {
    const bytes = await shape(P2TEXT, ({ p2 }) => p2.delete(PDFName.of('Resources')));
    expect((await pictured(bytes)).data.shared).toEqual([1]);
  });
});
