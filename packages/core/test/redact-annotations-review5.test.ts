// Fifth review of ADR 0009 amendment 1 (annotations under a text-only redaction box): the
// annotation's place as pdf.js shows it, and the removal proof's pixel step. Helpers copied
// from the earlier review files.
import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFName,
  type PDFPage,
  PDFRef,
  PDFString,
  StandardFonts,
} from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { runOp } from './run-op.ts';
import type { EditItem, EditResult } from '../src/ops/edit.ts';
import type { InspectTextResult, PageTextInfo } from '../src/ops/inspect-text.ts';
import { noopCtx, openWithPdfjs, proofOf, proofReadings, renderedDifference } from './helpers.ts';
import { coveredAnnotations, PROOF, renderChecks } from '../src/proof.ts';
import { REDACT_PAD } from '../src/content/redact.ts';
import { qpdf } from './qpdf.ts';

const enc = new TextEncoder();
const buf = (b: Uint8Array) => b.slice().buffer as ArrayBuffer;
const SECRET = 'BT /F1 14 Tf 72 700 Td (SECRET 4711) Tj ET';
const KEEP = 'BT /F1 14 Tf 72 500 Td (Keep this line) Tj ET';
type Box = { x: number; y: number; width: number; height: number };
const OVER_SECRET: Box = { x: 70 / 612, y: 80 / 792, width: 130 / 612, height: 24 / 792 };

type Build = (doc: PDFDocument, pages: PDFPage[]) => void;

async function file(build: Build, pageCount = 1, useObjectStreams = false): Promise<Uint8Array> {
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
  return doc.save({ useObjectStreams });
}

function annot(
  doc: PDFDocument,
  page: PDFPage,
  fields: Record<string, unknown>,
  listed = true,
): PDFRef {
  const ctx = doc.context;
  const ref = ctx.register(ctx.obj({ Type: 'Annot', P: page.ref, F: 4, ...fields } as never));
  if (listed) addToAnnots(page, ref);
  return ref;
}

function addToAnnots(page: PDFPage, ref: PDFRef | PDFDict) {
  const ctx = page.doc.context;
  const list = ctx.lookup(page.node.get(PDFName.of('Annots')));
  if (list instanceof PDFArray) list.push(ref);
  else page.node.set(PDFName.of('Annots'), ctx.obj([ref]));
}

async function inspect(bytes: Uint8Array): Promise<PageTextInfo[]> {
  const out = await runOp('inspectText', { file: { name: 'in.pdf', bytes: buf(bytes) } }, noopCtx);
  return (out.data as InspectTextResult).pages;
}

async function redact(bytes: Uint8Array, box: Box = OVER_SECRET, unpainted = false) {
  const info = await inspect(bytes);
  const edits: EditItem[] = [{ kind: 'redact', page: 0, hash: info[0]!.hash, ...box }];
  const out = await runOp(
    'edit',
    { file: { name: 'in.pdf', bytes: buf(bytes) }, images: [], edits, unpainted },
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

/** The saved file with a red bar drawn on page 1 (a doctored result: what a core bug would make). */
async function withRedBar(bytes: Uint8Array): Promise<Uint8Array> {
  const doc = await PDFDocument.load(bytes);
  const page = doc.getPage(0);
  const ctx = doc.context;
  const old = page.node.get(PDFName.of('Contents'))!;
  const bar = ctx.register(ctx.stream(enc.encode('1 0 0 rg 300 100 200 60 re f')));
  const list = ctx.lookup(old);
  if (list instanceof PDFArray) list.push(bar);
  else page.node.set(PDFName.of('Contents'), ctx.obj([old, bar]));
  return doc.save();
}

/** The editor's masks for a page (web lib/proof.ts): removed runs, plus covered annotations. */
async function editorMasks(original: Uint8Array, removed: Box[], covers: Box[]) {
  const [before] = await proofReadings(original);
  const gone = coveredAnnotations(before!, covers).flatMap((x) =>
    [x.box, x.parentBox].filter((b): b is Box => !!b && typeof b === 'object'),
  );
  return [...removed, ...gone];
}

describe('review 5 (A) a sticky note is shown where its /Rect is not', () => {
  // pdf.js (TextAnnotation) shows a note with no appearance stream as a 22 pt icon hanging from
  // its /Rect's top-left corner, whatever the /Rect's size; Acrobat does the same.
  const note = () =>
    file((doc, [page]) => {
      annot(doc, page!, {
        Subtype: 'Text',
        Rect: [60, 722, 62, 724],
        Contents: PDFString.of('NOTESECRET'),
      });
    });
  it('pdf.js puts the note under the box', async () => {
    const task = openWithPdfjs(await note());
    const [a] = await (await (await task.promise).getPage(1)).getAnnotations();
    await task.destroy();
    expect(a.rect).toEqual([60, 702, 82, 724]); // meets the box: x 70-200, y 688-712
  });
  it('FIXED: core places the note where pdf.js shows it and takes it off with the box', async () => {
    const bytes = await note();
    const info = await inspect(bytes);
    expect(info[0]!.annotations).toHaveLength(1);
    const out = await redact(bytes);
    expect(out.data.removedAnnotations).toEqual([{ page: 0, kinds: { comment: 1 } }]);
    expect(await rawText(out.bytes)).not.toContain('NOTESECRET');
  });
});

describe('review 5 (A2) an ink comment drawn from its points, away from its /Rect', () => {
  // pdf.js draws an Ink (and Line, Polygon, PolyLine) comment with no appearance stream from its
  // points, and moves its box there when they miss the /Rect: drawn on the page canvas, so the
  // editor's own preview shows it under the box.
  const ink = () =>
    file((doc, [page]) => {
      annot(doc, page!, {
        Subtype: 'Ink',
        Rect: [400, 100, 420, 120],
        InkList: [[80, 700, 190, 700]],
        C: [0, 0, 1],
        Contents: PDFString.of('INKSECRET'),
      });
    });
  it('pdf.js draws the ink under the box', async () => {
    const task = openWithPdfjs(await ink());
    const [a] = await (await (await task.promise).getPage(1)).getAnnotations();
    await task.destroy();
    const [x1, y1, x2, y2] = a.rect as number[];
    expect(x1! < 200 && x2! > 70 && y1! < 712 && y2! > 688).toBe(true);
  });
  it('FIXED: core places the ink where pdf.js draws it and takes it off with the box', async () => {
    const out = await redact(await ink());
    expect(out.data.removedAnnotations).toEqual([{ page: 0, kinds: { comment: 1 } }]);
    expect(await rawText(out.bytes)).not.toContain('INKSECRET');
  });
});

describe('review 5 (B) a large removed annotation blinds the pixel step', () => {
  // A Square comment over the whole page meets the box, so the editor masks the whole page.
  const big = () =>
    file((doc, [page]) => {
      annot(doc, page!, { Subtype: 'Square', Rect: [0, 0, 612, 792], C: [0, 0, 1] });
    });
  it('core removes the comment with the line', async () => {
    const out = await redact(await big());
    expect(out.data.removedAnnotations).toEqual([{ page: 0, kinds: { comment: 1 } }]);
  });
  it('FIXED: a red bar added to the result is seen by the render without annotations', async () => {
    const bytes = await big();
    const out = await redact(bytes);
    const doctored = await withRedBar(out.bytes);
    // The old model: one render with annotations, the whole page masked, passes the bar.
    const masks = await editorMasks(bytes, [], [OVER_SECRET]);
    expect(masks.some((m) => m.width > 0.99 && m.height > 0.99)).toBe(true);
    expect(await renderedDifference(bytes, doctored, 0, masks)).toBeLessThanOrEqual(PROOF.pixels);
    // The editor's checks now (renderChecks): the render without annotations sees it.
    const [before] = await proofReadings(bytes);
    const [after] = await proofReadings(doctored);
    const checks = renderChecks(before!, after!, [OVER_SECRET]);
    expect(checks.map((c) => c.annotations)).toEqual([true, false]);
    const seen = await Promise.all(
      checks.map((c) => renderedDifference(bytes, doctored, 0, c.masks, c.annotations)),
    );
    expect(seen[1]).toBeGreaterThan(PROOF.pixels);
    // And the proof copy core makes (unpainted) passes both.
    const copy = (await redact(bytes, OVER_SECRET, true)).bytes;
    const clean = await Promise.all(
      checks.map((c) => renderedDifference(bytes, copy, 0, c.masks, c.annotations)),
    );
    expect(clean.every((n) => n <= PROOF.pixels)).toBe(true);
  });
});

describe("review 5 (C) the test helper's proof model skips pages with only covered annotations", () => {
  // A box over a link and no text: no run is removed, so the helper renders nothing and, the
  // page counting as edited, compares no drawing. The editor renders it with the link masked.
  const link = () =>
    file((doc, [page]) => {
      annot(doc, page!, { Subtype: 'Link', Rect: [300, 300, 400, 320] });
    });
  const box: Box = { x: 295 / 612, y: (792 - 325) / 792, width: 110 / 612, height: 30 / 792 };
  it('FIXED: the helper refuses a doctored result, as the editor does', async () => {
    const bytes = await link();
    const out = await redact(bytes, box);
    expect(out.data.removedAnnotations).toEqual([{ page: 0, kinds: { link: 1 } }]);
    const doctored = await withRedBar(out.bytes);
    const covers = new Map([[0, [box]]]);
    expect(await proofOf(bytes, doctored, new Map(), new Set(), new Set(), covers)).toMatch(
      /pixels differ/,
    );
    const copy = (await redact(bytes, box, true)).bytes;
    expect(await proofOf(bytes, copy, new Map(), new Set(), new Set(), covers)).toBe(null);
    const masks = await editorMasks(bytes, [], [box]);
    expect(await renderedDifference(bytes, doctored, 0, masks)).toBeGreaterThan(PROOF.pixels);
  });
});

describe('review 5: the proof pads as core does, and an emptied /Annots stays', () => {
  it("the proof's annotation pad is core's REDACT_PAD", () => {
    expect(PROOF.annotationPadPt).toBe(REDACT_PAD);
  });
  it('taking off the only annotation leaves an empty /Annots, so nothing can be inherited', async () => {
    const bytes = await file((doc, [page]) => {
      annot(doc, page!, { Subtype: 'Link', Rect: [80, 695, 150, 710] });
    });
    const out = await redact(bytes);
    expect(out.data.removedAnnotations).toEqual([{ page: 0, kinds: { link: 1 } }]);
    const saved = await PDFDocument.load(out.bytes);
    const list = saved.context.lookup(saved.getPage(0).node.get(PDFName.of('Annots')));
    expect(list).toBeInstanceOf(PDFArray);
    expect((list as PDFArray).size()).toBe(0);
  });
});
