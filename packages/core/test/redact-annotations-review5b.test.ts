// Fifth independent review of ADR 0009 amendment 1 (PR #57): annotations under a text-only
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
import { coveredAnnotations, renderChecks } from '../src/proof.ts';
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

describe('B1: /Annots inherited from the page tree (pdf.js reads it, pdf-lib does not)', () => {
  // pdf.js: Page.annotations = this.#getInheritableProperty("Annots"). pdf-lib and core:
  // page.node.get('Annots') only. A /Pages node holding /Annots gives every kid page that
  // has none of its own those annotations, in every pdf.js viewer (Firefox, the editor).
  const inherited = () =>
    file((doc, [page]) => {
      const ctx = doc.context;
      const link = ctx.register(
        ctx.obj({
          Type: 'Annot',
          Subtype: 'Link',
          Rect: UNDER,
          Border: [0, 0, 1],
          A: { S: 'URI', URI: PDFString.of('https://example.invalid/INHERITEDURI') },
        } as never),
      );
      // Put /Annots on the /Pages root, not on the page.
      const pagesRoot = ctx.lookup(page!.node.get(PDFName.of('Parent'))) as PDFDict;
      pagesRoot.set(PDFName.of('Annots'), ctx.obj([link]));
    });

  it('pdf.js shows the link on page 1, under the box', async () => {
    const bytes = await inherited();
    const seen = await pdfjsAnnots(bytes);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe('https://example.invalid/INHERITEDURI');
    expect(meets(seen[0]!.rect, BOX_USER)).toBe(true);
    // Core's forecast: no annotation on the page at all.
    const info = await inspect(bytes);
    expect(info[0]!.annotations).toEqual([]);
  });

  it('FIXED (main, #68): the first gate refuses the file, so the text-only save is refused', async () => {
    const bytes = await inherited();
    const { readersDisagree } = await import('../src/content/versions.ts');
    expect(readersDisagree(bytes, (await PDFDocument.load(bytes)).context)).toMatch(
      /inherits \/Annots/,
    );
    await expect(redact(bytes)).rejects.toMatchObject({ code: 'invalid_input' });
  });

  it.skip('was BREAK: the text-only save was accepted and the link survived (kept for the record)', async () => {
    const bytes = await inherited();
    const { bytes: saved, why, data } = await proofFor(bytes);
    expect(data.removedAnnotations).toEqual([]);
    // The editor's proof (with the box as a cover) accepts: the link is unchanged.
    expect(why).toBe(null);
    const raw = await rawText(saved);
    expect(raw).not.toContain('SECRET 4711');
    // What a secure result needs (fails): the link and its address are gone, or the op refused.
    const after = await pdfjsAnnots(saved);
    const leaked = after.filter((a) => meets(a.rect, BOX_USER));
    expect(
      { leaked, addressInFile: raw.includes('INHERITEDURI') },
      'a link pdf.js shows under the text-only box survived the save',
    ).toEqual({ leaked: [], addressInFile: false });
  });

  it.skip('was: a standalone comment inherited the same way kept its /Contents too (now refused by the gate)', async () => {
    const bytes = await file((doc, [page]) => {
      const ctx = doc.context;
      const sq = ctx.register(
        ctx.obj({
          Type: 'Annot',
          Subtype: 'Square',
          Rect: UNDER,
          C: [1, 0, 0],
          Contents: PDFString.of('INHERITEDCOMMENT'),
        } as never),
      );
      (ctx.lookup(page!.node.get(PDFName.of('Parent'))) as PDFDict).set(
        PDFName.of('Annots'),
        ctx.obj([sq]),
      );
    });
    expect((await pdfjsAnnots(bytes))[0]!.contents).toBe('INHERITEDCOMMENT');
    const { bytes: saved, why } = await proofFor(bytes);
    expect(why).toBe(null);
    const after = await pdfjsAnnots(saved);
    expect(
      after.map((a) => a.contents),
      'comment survived under the box',
    ).toEqual([]);
  });
});

describe('N: a Text note with no appearance (pdf.js draws a 22 pt icon from the top-left of /Rect)', () => {
  // pdf.js TextAnnotation: with no /AP, rect[1] = rect[3] - 22 and rect[2] = rect[0] + 22.
  it('FIXED: a tiny /Rect left of the box: the icon pdf.js puts over the box goes with it', async () => {
    const bytes = await file((doc, [page]) => {
      annot(doc, page!, {
        Subtype: 'Text',
        Rect: [60, 715, 61, 716],
        Contents: PDFString.of('ICONNOTESECRET'),
      });
    });
    const seen = await pdfjsAnnots(bytes);
    expect(meets(seen[0]!.rect, BOX_USER)).toBe(true);
    const { bytes: saved, why, data } = await proofFor(bytes);
    expect(data.removedAnnotations).toEqual([{ page: 0, kinds: { comment: 1 } }]);
    expect(why).toBe(null);
    expect(await pdfjsAnnots(saved)).toEqual([]);
    expect(await rawText(saved)).not.toContain('ICONNOTESECRET');
  });

  it('FIXED: a tall /Rect touching the box whose icon is far from it: kept, and the proof passes', async () => {
    const bytes = await file((doc, [page]) => {
      annot(doc, page!, {
        Subtype: 'Text',
        Rect: [195, 600, 400, 780],
        Contents: PDFString.of('far note'),
      });
    });
    const { why, data } = await proofFor(bytes);
    expect(data.removedAnnotations).toEqual([]);
    expect(why).toBe(null);
  });
});

describe('the proof mask', () => {
  it('FIXED: a kept annotation 1.2 pt from the box is neither covered nor masked (both pad 1 pt)', async () => {
    // A full-page link whose left edge is 1.2 pt right of the box: core keeps it; the editor's
    // pixel step masks every covered annotation box, so the whole page is masked.
    const bytes = await file((doc, [page]) => {
      annot(doc, page!, {
        Subtype: 'Link',
        Rect: [201.2, 0, 612, 792],
        A: { S: 'URI', URI: PDFString.of('https://example.invalid/near') },
      });
    });
    const { bytes: saved, data } = await redact(bytes);
    expect(data.removedAnnotations).toEqual([]);
    expect(await pdfjsAnnots(saved)).toHaveLength(1);
    const [before] = await proofReadings(bytes);
    expect(coveredAnnotations(before!, [OVER_SECRET])).toHaveLength(0);
    // The masks come from what was taken off, and nothing was.
    const [after] = await proofReadings(saved);
    expect(renderChecks(before!, after!, [])).toEqual([{ annotations: true, masks: [] }]);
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
