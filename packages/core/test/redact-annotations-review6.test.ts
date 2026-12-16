// Sixth independent review (flips review 5's tests, adds new attacks); its findings now assert
// the fixes (FIXED), with the attacks kept. Fifth of ADR 0009 amendment 1 (PR #57): annotations under a text-only
// redaction box. Focus: where "under the box" is decided (pdf-lib's view of the page and
// /Rect) against where pdf.js finds and draws the annotation, the proof's mask, and ordinary
// annotated files (MiKTeX hyperref, LibreOffice).
import { existsSync, readFileSync } from 'node:fs';
import {
  PDFArray,
  type PDFDict,
  PDFDocument,
  PDFName,
  type PDFPage,
  type PDFRef,
  PDFString,
  StandardFonts,
} from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { runOp } from './run-op.ts';
import type { EditItem, EditResult } from '../src/ops/edit.ts';
import type { FractionBox, InspectTextResult, PageTextInfo } from '../src/ops/inspect-text.ts';
import { coveredAnnotations, goneAnnotations } from '../src/proof.ts';
import { noopCtx, openWithPdfjs, proofOf, proofReadings } from './helpers.ts';
import { qpdf } from './qpdf.ts';

const enc = new TextEncoder();
const buf = (b: Uint8Array) => b.slice().buffer as ArrayBuffer;
const SECRET = 'BT /F1 14 Tf 72 700 Td (SECRET 4711) Tj ET';
const KEEP = 'BT /F1 14 Tf 72 500 Td (Keep this line) Tj ET';
type Box = FractionBox;
// User space x 70..200, y 688..712.
const OVER_SECRET: Box = { x: 70 / 612, y: 80 / 792, width: 130 / 612, height: 24 / 792 };
const UNDER = [80, 695, 150, 710];

type Build = (doc: PDFDocument, pages: PDFPage[]) => void;

async function file(build: Build, pageCount = 1): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const ctx = doc.context;
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const pages: PDFPage[] = [];
  for (let i = 0; i < pageCount; i++) {
    const page = doc.addPage([612, 792]);
    page.node.set(
      PDFName.of('Contents'),
      ctx.register(ctx.stream(enc.encode(i === 0 ? `${SECRET}\n${KEEP}` : KEEP))),
    );
    page.node.set(PDFName.of('Resources'), ctx.obj({ Font: { F1: font.ref } }) as PDFDict);
    pages.push(page);
  }
  build(doc, pages);
  return doc.save({ useObjectStreams: false });
}

function annot(doc: PDFDocument, page: PDFPage, fields: Record<string, unknown>): PDFRef {
  const ctx = doc.context;
  const ref = ctx.register(ctx.obj({ Type: 'Annot', P: page.ref, F: 4, ...fields } as never));
  const list = ctx.lookup(page.node.get(PDFName.of('Annots')));
  if (list instanceof PDFArray) list.push(ref);
  else page.node.set(PDFName.of('Annots'), ctx.obj([ref]));
  return ref;
}

async function inspect(bytes: Uint8Array): Promise<PageTextInfo[]> {
  const out = await runOp('inspectText', { file: { name: 'in.pdf', bytes: buf(bytes) } }, noopCtx);
  return (out.data as InspectTextResult).pages;
}

async function redact(bytes: Uint8Array, box: Box = OVER_SECRET, page = 0, unpainted = false) {
  const info = await inspect(bytes);
  const edits: EditItem[] = [{ kind: 'redact', page, hash: info[page]!.hash, ...box }];
  const out = await runOp(
    'edit',
    { file: { name: 'in.pdf', bytes: buf(bytes) }, images: [], edits, unpainted },
    noopCtx,
  );
  return { bytes: out.files[0]!.bytes, data: out.data as EditResult, info };
}

/** The editor's proof inputs for one text-only box: removed-run boxes and the box as a cover. */
async function proofFor(bytes: Uint8Array, box: Box = OVER_SECRET, page = 0) {
  const r = await redact(bytes, box, page, true);
  const removed = new Map<number, FractionBox[]>();
  for (const { page: p, ids } of r.data.proof!.removedRuns) {
    removed.set(
      p,
      ids.map((id) => r.info[p]!.runs.find((x) => x.id === id)!.box),
    );
  }
  const covers = new Map([[page, [box]]]);
  return { ...r, why: await proofOf(bytes, r.bytes, removed, new Set(), new Set(), covers) };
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

/** What pdf.js (as a viewer) lists on a page: subtype, rect, url, contents. */
async function pdfjsAnnots(bytes: Uint8Array, pageNumber = 1) {
  const task = openWithPdfjs(bytes);
  const doc = await task.promise;
  const list = (await (await doc.getPage(pageNumber)).getAnnotations()) as {
    subtype: string;
    rect: number[];
    url?: string;
    contentsObj?: { str: string };
  }[];
  await task.destroy();
  return list.map((a) => ({
    subtype: a.subtype,
    rect: a.rect,
    url: a.url,
    contents: a.contentsObj?.str,
  }));
}

const meets = (r: number[], u: number[]) =>
  r[0]! < u[2]! && u[0]! < r[2]! && r[1]! < u[3]! && u[1]! < r[3]!;
const BOX_USER = [70, 688, 200, 712];

describe('review 5 flipped: B1 inherited /Annots is refused', () => {
  const inherited = (subtype: 'Link' | 'Square') =>
    file((doc, [page]) => {
      const ctx = doc.context;
      const a = ctx.register(
        ctx.obj({
          Type: 'Annot',
          Subtype: subtype,
          Rect: UNDER,
          C: [1, 0, 0],
          Contents: PDFString.of('INHERITEDCOMMENT'),
          A: { S: 'URI', URI: PDFString.of('https://example.invalid/INHERITEDURI') },
        } as never),
      );
      (ctx.lookup(page!.node.get(PDFName.of('Parent'))) as PDFDict).set(
        PDFName.of('Annots'),
        ctx.obj([a]),
      );
    });

  it('a link on the /Pages node under the box: refused', async () => {
    const bytes = await inherited('Link');
    expect((await pdfjsAnnots(bytes))[0]!.url).toContain('INHERITEDURI');
    await expect(redact(bytes)).rejects.toMatchObject({ code: 'invalid_input' });
  });

  it('a comment on the /Pages node under the box: refused', async () => {
    await expect(redact(await inherited('Square'))).rejects.toMatchObject({
      code: 'invalid_input',
    });
  });

  it("removing a page's last annotation leaves an empty /Annots", async () => {
    const bytes = await file((doc, [page]) => {
      annot(doc, page!, {
        Subtype: 'Link',
        Rect: UNDER,
        A: { S: 'URI', URI: PDFString.of('https://example.invalid/LASTURI') },
      });
    });
    const { bytes: saved } = await redact(bytes);
    const out = await PDFDocument.load(saved);
    const list = out.context.lookup(out.getPage(0).node.get(PDFName.of('Annots')));
    expect(list instanceof PDFArray && list.size() === 0).toBe(true);
  });
});

describe('review 5 flipped: a Text note with no appearance is matched by its 22 pt icon', () => {
  it('a tiny /Rect left of the box whose icon is over the box: the note goes', async () => {
    const bytes = await file((doc, [page]) => {
      annot(doc, page!, {
        Subtype: 'Text',
        Rect: [60, 715, 61, 716],
        Contents: PDFString.of('ICONNOTESECRET'),
      });
    });
    const { bytes: saved, why, data } = await proofFor(bytes);
    expect(data.removedAnnotations).toEqual([{ page: 0, kinds: { comment: 1 } }]);
    expect(why).toBe(null);
    expect(await rawText(saved)).not.toContain('ICONNOTESECRET');
  });

  it('a tall /Rect touching the box whose icon is far away: kept, and the proof passes', async () => {
    const bytes = await file((doc, [page]) => {
      annot(doc, page!, {
        Subtype: 'Text',
        Rect: [195, 600, 400, 780],
        Contents: PDFString.of('far'),
      });
    });
    const { why, data } = await proofFor(bytes);
    expect(data.removedAnnotations).toEqual([]);
    expect(why).toBe(null);
  });
});

describe('review 5 flipped: the proof pads as core and masks only what is gone', () => {
  it('a kept full-page link 1.2 pt from the box is neither covered nor masked', async () => {
    const bytes = await file((doc, [page]) => {
      annot(doc, page!, {
        Subtype: 'Link',
        Rect: [201.2, 0, 612, 792],
        A: { S: 'URI', URI: PDFString.of('https://example.invalid/near') },
      });
    });
    const { bytes: saved, data, why } = await proofFor(bytes);
    expect(data.removedAnnotations).toEqual([]);
    expect(why).toBe(null);
    const [before] = await proofReadings(bytes);
    const [after] = await proofReadings(saved);
    expect(coveredAnnotations(before!, [OVER_SECRET])).toHaveLength(0);
    expect(goneAnnotations(before!, after!)).toHaveLength(0);
  });
});

describe('B2 (review 6): text markup with no appearance is drawn at its /QuadPoints, not its /Rect', () => {
  // pdf.js Highlight/Underline/Squiggly/StrikeOut: getQuadPoints(dict, null) (no check
  // against /Rect), and with no /AP _setDefaultAppearance sets data.rect to the quads' box
  // and draws there (the annotation clip is data.rect). shownRect returns the /Rect for them.
  const QUAD_OVER_BOX = [80, 710, 150, 710, 80, 695, 150, 695];
  for (const subtype of ['Highlight', 'Underline', 'Squiggly', 'StrikeOut']) {
    it(`FIXED: a ${subtype} drawn over the box, /Rect elsewhere, goes with its text`, async () => {
      const bytes = await file((doc, [page]) => {
        annot(doc, page!, {
          Subtype: subtype,
          Rect: [300, 100, 400, 120],
          QuadPoints: QUAD_OVER_BOX,
          C: [1, 0, 0],
          Contents: PDFString.of(`MARKUPSECRET${subtype}`),
        });
      });
      const seen = await pdfjsAnnots(bytes);
      expect(meets(seen[0]!.rect, BOX_USER), 'pdf.js shows it over the box').toBe(true);
      let saved: Uint8Array;
      try {
        const r = await proofFor(bytes);
        expect(r.why).toBe(null);
        saved = r.bytes;
      } catch (e) {
        expect((e as { code?: string }).code).toBe('invalid_input');
        return;
      }
      const after = (await pdfjsAnnots(saved)).filter((a) => meets(a.rect, BOX_USER));
      expect(
        after.map((a) => a.contents),
        `a ${subtype} pdf.js draws under the box survived`,
      ).toEqual([]);
    });
  }

  it('FIXED, the converse: /Rect touching the box, quads far away: kept, the proof passes', async () => {
    const bytes = await file((doc, [page]) => {
      annot(doc, page!, {
        Subtype: 'Highlight',
        Rect: UNDER,
        QuadPoints: [300, 120, 400, 120, 300, 100, 400, 100],
        Contents: PDFString.of('far highlight'),
      });
    });
    const { why, data } = await proofFor(bytes);
    expect(data.removedAnnotations).toEqual([]);
    expect(why).toBe(null);
  });

  it('quads that can not be read, no appearance: the page is refused', async () => {
    for (const quads of [
      [80, 710, 150],
      [80, 710, 150, 710, 80, 695, 150, 'x'],
    ]) {
      const bytes = await file((doc, [page]) => {
        annot(doc, page!, {
          Subtype: 'Underline',
          Rect: [300, 100, 400, 120],
          QuadPoints: quads,
          Contents: PDFString.of('bad quads'),
        });
      });
      await expect(redact(bytes)).rejects.toMatchObject({ code: 'invalid_input' });
    }
  });

  it("a Squiggly's wave below its quads reaches the box: it goes", async () => {
    // Quad 712..742: the wave runs from 712 - 10 to 712 + 10, into the box (top 712 + 1 pt pad).
    const bytes = await file((doc, [page]) => {
      annot(doc, page!, {
        Subtype: 'Squiggly',
        Rect: [80, 712, 150, 742],
        QuadPoints: [80, 742, 150, 742, 80, 712.5, 150, 712.5],
        Contents: PDFString.of('WAVESECRET'),
      });
    });
    const seen = await pdfjsAnnots(bytes);
    expect(meets(seen[0]!.rect, BOX_USER)).toBe(true);
    const { bytes: saved, why, data } = await proofFor(bytes);
    expect(data.removedAnnotations).toEqual([{ page: 0, kinds: { comment: 1 } }]);
    expect(why).toBe(null);
    expect(await rawText(saved)).not.toContain('WAVESECRET');
  });

  it('control: with an appearance stream it is drawn in its /Rect (kept, proof passes)', async () => {
    const bytes = await file((doc, [page]) => {
      const ctx = doc.context;
      const ap = ctx.register(
        ctx.stream(enc.encode('1 1 0 rg 0 0 100 20 re f'), {
          Type: 'XObject',
          Subtype: 'Form',
          BBox: [0, 0, 100, 20],
        } as never),
      );
      annot(doc, page!, {
        Subtype: 'Highlight',
        Rect: [300, 100, 400, 120],
        QuadPoints: QUAD_OVER_BOX,
        AP: { N: ap },
        Contents: PDFString.of('ap highlight'),
      });
    });
    const seen = await pdfjsAnnots(bytes);
    expect(meets(seen[0]!.rect, BOX_USER)).toBe(false);
    const { why, data } = await proofFor(bytes);
    expect(data.removedAnnotations).toEqual([]);
    expect(why).toBe(null);
  });
});

describe('shownRect against pdf.js data.rect for subtypes drawn without /AP', () => {
  // pdf.js clips every annotation to data.rect; the claim to test is data.rect within shownRect
  // (core's matching rect), here read back through inspectText.
  const cases: [string, Record<string, unknown>][] = [
    ['Square', { Subtype: 'Square', Rect: [300, 300, 400, 400], BS: { W: 30 } }],
    ['Circle', { Subtype: 'Circle', Rect: [300, 300, 400, 400], Border: [0, 0, 30] }],
    [
      'FreeText',
      {
        Subtype: 'FreeText',
        Rect: [300, 300, 400, 400],
        DA: PDFString.of('/Helv 12 Tf 0 g'),
        Contents: PDFString.of('x'),
      },
    ],
    ['Caret', { Subtype: 'Caret', Rect: [300, 300, 400, 400] }],
    ['Stamp', { Subtype: 'Stamp', Rect: [300, 300, 400, 400] }],
    [
      'Line in',
      { Subtype: 'Line', Rect: [300, 300, 400, 400], L: [300, 300, 400, 400], BS: { W: 10 } },
    ],
    ['Line out', { Subtype: 'Line', Rect: [0, 0, 10, 10], L: [300, 300, 400, 400], BS: { W: 10 } }],
    [
      'Line out, /Border',
      { Subtype: 'Line', Rect: [0, 0, 10, 10], L: [300, 300, 400, 400], Border: [0, 0, 10] },
    ],
    [
      'Line out, /BS without /W, /Border 10',
      {
        Subtype: 'Line',
        Rect: [0, 0, 10, 10],
        L: [300, 300, 400, 400],
        BS: { S: 'S' },
        Border: [0, 0, 10],
      },
    ],
    [
      'PolyLine out',
      { Subtype: 'PolyLine', Rect: [0, 0, 10, 10], Vertices: [300, 300, 400, 400, 300, 400] },
    ],
    [
      'Polygon out',
      {
        Subtype: 'Polygon',
        Rect: [0, 0, 10, 10],
        Vertices: [300, 300, 400, 400, 300, 400],
        BS: { W: 4 },
      },
    ],
    [
      'Ink out',
      { Subtype: 'Ink', Rect: [0, 0, 10, 10], InkList: [[300, 300, 400, 400]], BS: { W: 4 } },
    ],
    ['Text NoRotate+NoZoom', { Subtype: 'Text', Rect: [300, 300, 301, 301], F: 4 | 8 | 16 }],
    [
      'Highlight quads in rect',
      {
        Subtype: 'Highlight',
        Rect: [300, 300, 400, 400],
        QuadPoints: [300, 400, 400, 400, 300, 300, 400, 300],
      },
    ],
    [
      'Squiggly quads in rect',
      {
        Subtype: 'Squiggly',
        Rect: [300, 300, 400, 320],
        QuadPoints: [300, 320, 400, 320, 300, 300, 400, 300],
      },
    ],
  ];
  for (const [name, fields] of cases) {
    it(`${name}: pdf.js data.rect lies within core's rect (+1 pt)`, async () => {
      const bytes = await file((doc, [page]) => {
        annot(doc, page!, fields);
      });
      const seen = (await pdfjsAnnots(bytes))[0];
      const info = await inspect(bytes);
      const a = info[0]!.annotations[0]!;
      const core = [
        a.x * 612 - 1,
        (1 - a.y - a.height) * 792 - 1,
        (a.x + a.width) * 612 + 1,
        (1 - a.y) * 792 + 1,
      ];
      if (!seen) return; // pdf.js shows nothing
      const r = seen.rect;
      expect(
        r[0]! >= core[0]! && r[1]! >= core[1]! && r[2]! <= core[2]! && r[3]! <= core[3]!,
        `pdf.js ${JSON.stringify(r)} vs core ${JSON.stringify(core.map(Math.round))}`,
      ).toBe(true);
    });
  }
});

describe('false refusals from shownRect padding', () => {
  it('FIXED: an Ink comment with no /AP whose points sit inside its /Rect, 9 pt right of the box: kept, the proof passes', async () => {
    const bytes = await file((doc, [page]) => {
      annot(doc, page!, {
        Subtype: 'Ink',
        Rect: [210, 600, 300, 700],
        InkList: [[212, 690, 290, 610]],
        BS: { W: 4 },
        Contents: PDFString.of('ink'),
      });
    });
    const seen = await pdfjsAnnots(bytes);
    expect(meets(seen[0]!.rect, [69, 687, 201, 713])).toBe(false);
    const { why, data } = await proofFor(bytes);
    // pdf.js clips to the /Rect when the padded points meet it; core now does the same.
    expect(data.removedAnnotations).toEqual([]);
    expect(why).toBe(null);
  });
});

describe('render 1 masks the gone box, render 2 has no annotations: a kept annotation changed inside it', () => {
  // The removed link is also the optional-content group (/Type /OCG) that hides a kept Square
  // comment inside the link's (large) /Rect but away from the box. The sweep deletes the kept
  // comment's /OC (a reference to the removed annotation), so the comment becomes visible.
  // pdf.js's getAnnotations fields don't include optional content, so the comment "matches";
  // render 1 masks the link's whole /Rect; render 2 draws no annotations.
  it('FIXED: a link that is also an OCG (/Type /OCG) is not taken off: refused', async () => {
    const bytes = await file((doc, [page]) => {
      const ctx = doc.context;
      const link = annot(doc, page!, {
        Type: 'OCG',
        Name: PDFString.of('layer'),
        Subtype: 'Link',
        Rect: [60, 400, 300, 720],
        A: { S: 'URI', URI: PDFString.of('https://example.invalid/OCLINK') },
      });
      const ap = ctx.register(
        ctx.stream(enc.encode('1 0 0 rg 0 0 60 60 re f'), {
          Type: 'XObject',
          Subtype: 'Form',
          BBox: [0, 0, 60, 60],
        } as never),
      );
      annot(doc, page!, {
        Subtype: 'Square',
        Rect: [220, 450, 280, 510],
        AP: { N: ap },
        OC: link,
        Contents: PDFString.of('hidden comment'),
      });
      doc.catalog.set(
        PDFName.of('OCProperties'),
        ctx.obj({ OCGs: [link], D: { OFF: [link], Order: [link] } } as never),
      );
    });
    let r;
    try {
      r = await proofFor(bytes);
    } catch (e) {
      expect((e as { code?: string }).code).toBe('invalid_input');
      return;
    }
    // Was the comment hidden before and shown after? Compare renders around it without masks.
    const { renderedDifference } = await import('./helpers.ts');
    const visibleChange = await renderedDifference(bytes, r.bytes, 0, [OVER_SECRET], true);
    const out = await PDFDocument.load(r.bytes);
    const sq = out
      .getPage(0)
      .node.lookup(PDFName.of('Annots'), PDFArray)
      .asArray()
      .map((x) => out.context.lookup(x) as PDFDict);
    const hasOc = sq.some((d) => d.has(PDFName.of('OC')));
    expect(
      { why: r.why, visibleChange: visibleChange > 4, hasOc },
      'kept comment changed (hidden -> shown) while the proof passed',
    ).toEqual({ why: expect.anything(), visibleChange: false, hasOc: true });
  });
});
describe('controls: what holds', () => {
  it('a widget under a text-only box is refused (picture way)', async () => {
    const bytes = await file((doc, [page]) => {
      const ctx = doc.context;
      const w = annot(doc, page!, {
        Subtype: 'Widget',
        FT: 'Tx',
        T: PDFString.of('f1'),
        V: PDFString.of('FIELDSECRET'),
        Rect: UNDER,
      });
      doc.catalog.set(PDFName.of('AcroForm'), ctx.obj({ Fields: [w] }));
    });
    const info = await inspect(bytes);
    expect(info[0]!.annotations[0]!.locked).toBe(true);
    await expect(redact(bytes)).rejects.toMatchObject({ code: 'invalid_input' });
  });

  it('a link with no /Subtype-name but /FT (merged widget written as Link) is refused', async () => {
    const bytes = await file((doc, [page]) => {
      annot(doc, page!, { Subtype: 'Link', FT: 'Tx', V: PDFString.of('X'), Rect: UNDER });
    });
    await expect(redact(bytes)).rejects.toMatchObject({ code: 'invalid_input' });
  });

  it('a link on a rotated page with a crop box offset: removed when under the box, kept otherwise', async () => {
    const bytes = await file((doc, [page]) => {
      page!.node.set(PDFName.of('CropBox'), doc.context.obj([0, 0, 612, 792]));
      annot(doc, page!, {
        Subtype: 'Link',
        Rect: UNDER,
        A: { S: 'URI', URI: PDFString.of('https://example.invalid/UNDERURI') },
      });
      annot(doc, page!, {
        Subtype: 'Link',
        Rect: [80, 495, 150, 510],
        A: { S: 'URI', URI: PDFString.of('https://example.invalid/KEPTURI') },
      });
    });
    const { bytes: saved, why } = await proofFor(bytes);
    expect(why).toBe(null);
    const raw = await rawText(saved);
    expect(raw).not.toContain('UNDERURI');
    expect(raw).toContain('KEPTURI');
  });

  it('a link with /OpenAction sharing its action dict: accepted, address kept (shared-object limit)', async () => {
    const bytes = await file((doc, [page]) => {
      const ctx = doc.context;
      const a = ctx.register(
        ctx.obj({ S: 'URI', URI: PDFString.of('https://example.invalid/OPENACTIONURI') } as never),
      );
      annot(doc, page!, { Subtype: 'Link', Rect: UNDER, A: a });
      doc.catalog.set(PDFName.of('OpenAction'), a);
    });
    const { bytes: saved } = await redact(bytes);
    expect(await pdfjsAnnots(saved)).toEqual([]);
    expect(await rawText(saved)).toContain('OPENACTIONURI');
  });
});

describe('ordinary annotated files, generated locally', () => {
  const dir = process.env.R57_DIR ?? '';
  const ordinary = async (name: string, word: string, gone: string, kept: string[]) => {
    const path = `${dir}/${name}`;
    if (!dir || !existsSync(path)) return 'skipped';
    const bytes = new Uint8Array(readFileSync(path));
    const seen = await pdfjsAnnots(bytes);
    // A box over the link's own area (from pdf.js), as a user would draw it over the link text.
    const target = seen.find((a) => a.url?.includes(gone))!;
    expect(target, `${name} has the link`).toBeTruthy();
    const [x1, y1, x2, y2] = target.rect as [number, number, number, number];
    const task = openWithPdfjs(bytes);
    const p = await (await task.promise).getPage(1);
    const [, , W, H] = p.view as number[];
    await task.destroy();
    const box: Box = {
      x: (x1 + 1) / W!,
      y: (H! - y2 + 1) / H!,
      width: (x2 - x1 - 2) / W!,
      height: (y2 - y1 - 2) / H!,
    };
    void word;
    const r = await proofFor(bytes, box);
    expect(r.why, `${name}: proof`).toBe(null);
    const after = await pdfjsAnnots(r.bytes);
    expect(
      after.some((a) => a.url?.includes(gone)),
      `${name}: link gone`,
    ).toBe(false);
    for (const k of kept)
      expect(
        after.some((a) => a.url?.includes(k)),
        `${name}: ${k} kept`,
      ).toBe(true);
    const raw = await rawText(r.bytes);
    expect(raw, `${name}: address gone`).not.toContain(gone);
    return 'ran';
  };

  it('MiKTeX hyperref: \\href under the box goes, \\url and \\ref stay', async () => {
    await ordinary('hr.pdf', 'SECRET', 'secret-path', ['example.invalid/other']);
  });

  // lo.pdf: soffice --convert-to pdf of an HTML page whose links have text-decoration:none.
  // With LibreOffice's default underlined links the underline is a drawing under the box and
  // the text-only way is refused ('a picture or drawing'), as on main.
  it('LibreOffice: a link under the box goes, the other stays', async () => {
    await ordinary('lo.pdf', 'SECRET', 'lo-secret', ['example.invalid/keep']);
  });
});

describe('review 6, B3 fixed: what else names a removed annotation', () => {
  const hidden = (type: string) =>
    file((doc, [page]) => {
      const ctx = doc.context;
      const link = annot(doc, page!, {
        Type: type,
        Subtype: 'Link',
        Rect: UNDER,
        A: { S: 'URI', URI: PDFString.of('https://example.invalid/OCLINK') },
      });
      const ap = ctx.register(
        ctx.stream(enc.encode('1 0 0 rg 0 0 60 60 re f'), {
          Type: 'XObject',
          Subtype: 'Form',
          BBox: [0, 0, 60, 60],
        } as never),
      );
      annot(doc, page!, {
        Subtype: 'Square',
        Rect: [220, 450, 280, 510],
        AP: { N: ap },
        OC: link,
        Contents: PDFString.of('hidden comment'),
      });
      doc.catalog.set(
        PDFName.of('OCProperties'),
        ctx.obj({ OCGs: [link], D: { OFF: [link], Order: [link] } } as never),
      );
    });

  it('a link with /Type /Annot named by /OCProperties and a kept /OC: locked as shared, refused', async () => {
    const bytes = await hidden('Annot');
    const info = await inspect(bytes);
    expect(info[0]!.annotations.find((a) => a.kind === 'link')!.locked).toBe(true);
    await expect(redact(bytes)).rejects.toMatchObject({ code: 'invalid_input' });
  });

  it('references in the places the sweep cuts are fine: an indirect /Annots, a Hide action', async () => {
    const bytes = await file((doc, [page]) => {
      const ctx = doc.context;
      const link = annot(doc, page!, {
        Subtype: 'Link',
        Rect: UNDER,
        A: { S: 'URI', URI: PDFString.of('https://example.invalid/GONEURI') },
      });
      page!.node.set(PDFName.of('Annots'), ctx.register(ctx.obj([link])));
      annot(doc, page!, {
        Subtype: 'Link',
        Rect: [80, 495, 150, 510],
        A: { S: 'Hide', T: [link] },
      });
    });
    const { bytes: saved, why, data } = await proofFor(bytes);
    expect(data.removedAnnotations).toEqual([{ page: 0, kinds: { link: 1 } }]);
    expect(why).toBe(null);
    expect(await rawText(saved)).not.toContain('GONEURI');
  });

  it("render 1 doesn't mask where a kept annotation draws", async () => {
    const { renderChecks, subtractBox } = await import('../src/proof.ts');
    expect(
      subtractBox({ x: 0, y: 0, width: 1, height: 1 }, { x: 0.4, y: 0.4, width: 0.2, height: 0.2 }),
    ).toHaveLength(4);
    // A removed full-page link and a kept comment inside it: the comment's area is not masked.
    const bytes = await file((doc, [page]) => {
      annot(doc, page!, { Subtype: 'Link', Rect: [0, 0, 612, 792] });
      annot(doc, page!, {
        Subtype: 'Square',
        Rect: [300, 300, 360, 360],
        Contents: PDFString.of('k'),
      });
    });
    const [before] = await proofReadings(bytes);
    const after = {
      ...before!,
      annotations: before!.annotations.filter((a) => a.subtype !== 'Link'),
    };
    const [withAnnots] = renderChecks(before!, after, []);
    const centre = { x: 330 / 612, y: (792 - 330) / 792 };
    const inside = (b: FractionBox) =>
      centre.x > b.x && centre.x < b.x + b.width && centre.y > b.y && centre.y < b.y + b.height;
    expect(withAnnots!.masks.length).toBeGreaterThan(1);
    expect(withAnnots!.masks.some(inside)).toBe(false);
  });
});
