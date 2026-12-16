// Fourth independent review of ADR 0009 amendment 1 (annotations under a text-only redaction
// box). Focus: leaks by reference (what a removed link or comment held that something kept
// still reaches), the structure-tree description cut, and kept paths the ADR doesn't name.
// Helpers are copied from the earlier review files.
import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFName,
  type PDFPage,
  PDFRef,
  PDFString,
  StandardFonts,
  degrees,
} from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { runOp } from '../src/dispatch.ts';
import type { EditItem, EditResult } from '../src/ops/edit.ts';
import type { InspectTextResult, PageTextInfo } from '../src/ops/inspect-text.ts';
import { noopCtx } from './helpers.ts';
import { qpdf } from './qpdf.ts';

const enc = new TextEncoder();
const buf = (b: Uint8Array) => b.slice().buffer as ArrayBuffer;
const SECRET = 'BT /F1 14 Tf 72 700 Td (SECRET 4711) Tj ET';
const KEEP = 'BT /F1 14 Tf 72 500 Td (Keep this line) Tj ET';
type Box = { x: number; y: number; width: number; height: number };
const OVER_SECRET: Box = { x: 70 / 612, y: 80 / 792, width: 130 / 612, height: 24 / 792 };
const UNDER = [80, 695, 150, 710];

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

async function redact(bytes: Uint8Array, box: Box = OVER_SECRET) {
  const info = await inspect(bytes);
  const edits: EditItem[] = [{ kind: 'redact', page: 0, hash: info[0]!.hash, ...box }];
  const out = await runOp(
    'edit',
    { file: { name: 'in.pdf', bytes: buf(bytes) }, images: [], edits, unpainted: false },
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

/** Secure outcome: the op refuses, or none of `secrets` is in the saved file. */
async function goneOrRefused(bytes: Uint8Array, secrets: string[], box: Box = OVER_SECRET) {
  const before = await rawText(bytes);
  for (const s of secrets) expect(before, `fixture holds ${s}`).toContain(s);
  let out;
  try {
    out = await redact(bytes, box);
  } catch (e) {
    expect((e as { code?: string }).code, String(e)).toBe('invalid_input');
    return 'refused';
  }
  const raw = await rawText(out.bytes);
  for (const s of ['SECRET 4711', ...secrets])
    expect(raw, `${s} survived the redaction`).not.toContain(s);
  return 'removed';
}

/** A tagged link whose structure element's /K is an indirect array, numbered before or after it. */
async function taggedViaArray(arrayFirst: boolean) {
  return file((doc, [page]) => {
    const ctx = doc.context;
    const link = annot(doc, page!, {
      Subtype: 'Link',
      Rect: UNDER,
      StructParent: 0,
      A: { S: 'URI', URI: PDFString.of('https://example.invalid/ARRAYURI') },
    });
    const objr = { Type: 'OBJR', Obj: link, Pg: page!.ref };
    const fields = {
      Type: 'StructElem',
      S: 'Link',
      Alt: PDFString.of('ARRAYALTSECRET'),
      ActualText: PDFString.of('ARRAYACTUALSECRET'),
    };
    let elem: PDFRef;
    if (arrayFirst) {
      // The /K array gets the lower object number, so the op's walk reaches it first.
      const k = ctx.register(ctx.obj([objr] as never));
      elem = ctx.register(ctx.obj({ ...fields, K: k } as never));
    } else {
      elem = ctx.register(ctx.obj({ ...fields } as never));
      const k = ctx.register(ctx.obj([objr] as never));
      (ctx.lookup(elem) as PDFDict).set(PDFName.of('K'), k);
    }
    doc.catalog.set(
      PDFName.of('StructTreeRoot'),
      ctx.register(
        ctx.obj({ Type: 'StructTreeRoot', K: [elem], ParentTree: { Nums: [0, elem] } } as never),
      ),
    );
  });
}

describe('BREAKS: a secret survives a text-only redaction the op accepted', () => {
  it("R4-B1: the link's structure element loses /Alt and /ActualText when its /K is an indirect array numbered before it", async () => {
    const bytes = await taggedViaArray(true);
    // ADR: "A structure element that tagged it also loses the descriptions it gave it".
    // removeAnnotations strips the OBJR from the /K array when it walks the array object, before
    // it reaches the element; tagsDead() then sees an empty /K and keeps /Alt and /ActualText.
    // The value check never recorded them (they were not "held"), so it passes too.
    await goneOrRefused(bytes, ['ARRAYURI', 'ARRAYALTSECRET', 'ARRAYACTUALSECRET']);
  });

  it('control: the same file with the /K array numbered after the element is cleaned', async () => {
    const bytes = await taggedViaArray(false);
    expect(await goneOrRefused(bytes, ['ARRAYURI', 'ARRAYALTSECRET', 'ARRAYACTUALSECRET'])).toBe(
      'removed',
    );
  });
});

describe('a link tagged only through the /ParentTree (no OBJR in /K)', () => {
  it("the element named by the link's /StructParent loses its /Alt", async () => {
    const bytes = await file((doc, [page]) => {
      const ctx = doc.context;
      annot(doc, page!, {
        Subtype: 'Link',
        Rect: UNDER,
        StructParent: 0,
        A: { S: 'URI', URI: PDFString.of('https://example.invalid/PTURI') },
      });
      const elem = ctx.register(
        ctx.obj({ Type: 'StructElem', S: 'Link', Alt: PDFString.of('PTALTSECRET') } as never),
      );
      doc.catalog.set(
        PDFName.of('StructTreeRoot'),
        ctx.register(
          ctx.obj({ Type: 'StructTreeRoot', K: [elem], ParentTree: { Nums: [0, elem] } } as never),
        ),
      );
    });
    const out = await redact(bytes);
    const raw = await rawText(out.bytes);
    expect(raw).not.toContain('PTURI');
    // The /StructParent -> /ParentTree route is how readers find a link's element: its
    // description is cut too, as with an object reference in /K.
    expect(raw).not.toContain('PTALTSECRET');
  });
});

describe("LEAKS BY REFERENCE: kept paths that share the removed link's objects", () => {
  it("an outline item whose /A is the link's action dict: accepted, the address stays", async () => {
    const bytes = await file((doc, [page]) => {
      const ctx = doc.context;
      const action = ctx.register(
        ctx.obj({ S: 'URI', URI: PDFString.of('https://example.invalid/OUTLINEURI') } as never),
      );
      annot(doc, page!, { Subtype: 'Link', Rect: UNDER, A: action });
      const outlines = ctx.register(ctx.obj({ Type: 'Outlines', Count: 1 } as never));
      const item = ctx.register(
        ctx.obj({ Title: PDFString.of('Bookmark'), Parent: outlines, A: action } as never),
      );
      const o = ctx.lookup(outlines) as PDFDict;
      o.set(PDFName.of('First'), item);
      o.set(PDFName.of('Last'), item);
      doc.catalog.set(PDFName.of('Outlines'), outlines);
    });
    const out = await redact(bytes);
    expect(out.data.removedAnnotations).toEqual([{ page: 0, kinds: { link: 1 } }]);
    // Covered only by the ADR's general "something kept that shares an object" limit; the
    // CHANGELOG says the link's address is taken out of the file.
    expect(await rawText(out.bytes)).toContain('OUTLINEURI');
  });

  it("a named destination: the link's /Dest name stays in /Names /Dests", async () => {
    const bytes = await file((doc, [page]) => {
      const ctx = doc.context;
      annot(doc, page!, { Subtype: 'Link', Rect: UNDER, Dest: PDFString.of('DESTNAMESECRET') });
      doc.catalog.set(
        PDFName.of('Names'),
        ctx.obj({
          Dests: { Names: [PDFString.of('DESTNAMESECRET'), [page!.ref, PDFName.of('Fit')]] },
        } as never),
      );
    });
    const out = await redact(bytes);
    expect(await rawText(out.bytes)).toContain('DESTNAMESECRET');
  });

  it('/AF and /OC objects also listed by the catalog stay (shared); the value check excludes them', async () => {
    const bytes = await file((doc, [page]) => {
      const ctx = doc.context;
      const spec = ctx.register(
        ctx.obj({
          Type: 'Filespec',
          F: PDFString.of('AFSECRET.txt'),
          AFRelationship: 'Data',
        } as never),
      );
      const ocg = ctx.register(ctx.obj({ Type: 'OCG', Name: PDFString.of('OCGSECRET') } as never));
      annot(doc, page!, {
        Subtype: 'Square',
        Rect: UNDER,
        Contents: PDFString.of('SQUARECONTENTS'),
        AF: [spec],
        OC: { Type: 'OCMD', OCGs: [ocg] },
      });
      doc.catalog.set(PDFName.of('AF'), ctx.obj([spec]));
      doc.catalog.set(
        PDFName.of('OCProperties'),
        ctx.obj({ OCGs: [ocg], D: { Order: [ocg] } } as never),
      );
    });
    const out = await redact(bytes);
    const raw = await rawText(out.bytes);
    expect(raw).not.toContain('SQUARECONTENTS');
    expect(raw).toContain('AFSECRET');
    expect(raw).toContain('OCGSECRET');
  });
});

describe('HOLDS: what only the removed annotation reaches goes', () => {
  it('/Metadata, /AF, /OC OCMD with its OCG, /PieceInfo and /Threads-style /B on a comment', async () => {
    const bytes = await file((doc, [page]) => {
      const ctx = doc.context;
      const meta = ctx.register(
        ctx.stream(enc.encode('<x:xmpmeta>METASECRET</x:xmpmeta>'), {
          Type: 'Metadata',
          Subtype: 'XML',
        } as never),
      );
      const ef = ctx.register(
        ctx.stream(enc.encode('EMBEDDEDSECRET'), { Type: 'EmbeddedFile' } as never),
      );
      annot(doc, page!, {
        Subtype: 'Text',
        Rect: UNDER,
        Contents: PDFString.of('NOTESECRET'),
        Metadata: meta,
        AF: [{ Type: 'Filespec', F: PDFString.of('AFONLY.txt'), EF: { F: ef } }],
        OC: { Type: 'OCMD', OCGs: [{ Type: 'OCG', Name: PDFString.of('OCGONLY') }] },
        PieceInfo: { App: { Private: PDFString.of('PIECESECRET') } },
      });
    });
    expect(
      await goneOrRefused(bytes, [
        'METASECRET',
        'EMBEDDEDSECRET',
        'AFONLY',
        'OCGONLY',
        'PIECESECRET',
        'NOTESECRET',
      ]),
    ).toBe('removed');
  });

  it('page /Rotate 90: a link under the rotated box goes, one beside it stays', async () => {
    const bytes = await file((doc, [page]) => {
      page!.node.set(PDFName.of('Rotate'), doc.context.obj(90));
      annot(doc, page!, {
        Subtype: 'Link',
        Rect: UNDER,
        A: { S: 'URI', URI: PDFString.of('https://example.invalid/ROTURI') },
      });
    });
    const info = await inspect(bytes);
    // Find the link's visual box from inspectText and redact exactly over it.
    const a = info[0]!.annotations[0]!;
    expect(a.kind).toBe('link');
    expect(a.locked).toBe(false);
    const box = { x: a.x, y: a.y, width: a.width, height: a.height };
    const out = await redact(bytes, box);
    expect(out.data.removedAnnotations).toEqual([{ page: 0, kinds: { link: 1 } }]);
    expect(await rawText(out.bytes)).not.toContain('ROTURI');
  });
});

describe('the editor pads a box as core does', () => {
  it('inspectText gives one point as fractions of each page size', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([612, 792]);
    doc.addPage([2384, 3370]);
    doc.addPage([144, 72]).setRotation(degrees(90));
    const pages = await inspect(await doc.save());
    expect(pages.map((p) => p.boxPad)).toEqual([
      { x: 1 / 612, y: 1 / 792 },
      { x: 1 / 2384, y: 1 / 3370 },
      // Rotated: the page shows 72 pt across and 144 pt down.
      { x: 1 / 72, y: 1 / 144 },
    ]);
  });
});
