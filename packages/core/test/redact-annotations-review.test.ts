// Independent review of ADR 0009 amendment 1 (annotations under a text-only redaction box).
// Each attack puts a secret where an annotation under the box carries it, redacts the text-only
// way, and requires either a refusal or saved bytes (qpdf, streams uncompressed) without it.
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
import { noopCtx } from './helpers.ts';
import { qpdf } from './qpdf.ts';

const enc = new TextEncoder();
const buf = (b: Uint8Array) => b.slice().buffer as ArrayBuffer;
const SECRET = 'BT /F1 14 Tf 72 700 Td (SECRET 4711) Tj ET';
const KEEP = 'BT /F1 14 Tf 72 500 Td (Keep this line) Tj ET';
const OVER_SECRET = { x: 70 / 612, y: 80 / 792, width: 130 / 612, height: 24 / 792 };
const UNDER = [80, 695, 150, 710];
const AWAY = [72, 100, 200, 130];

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

function annot(
  doc: PDFDocument,
  page: PDFPage,
  fields: Record<string, unknown>,
  listed = true,
): PDFRef {
  const ctx = doc.context;
  const ref = ctx.register(ctx.obj({ Type: 'Annot', P: page.ref, F: 4, ...fields } as never));
  if (listed) {
    const list = ctx.lookup(page.node.get(PDFName.of('Annots')));
    if (list instanceof PDFArray) list.push(ref);
    else page.node.set(PDFName.of('Annots'), ctx.obj([ref]));
  }
  return ref;
}

async function inspect(bytes: Uint8Array): Promise<PageTextInfo[]> {
  const out = await runOp('inspectText', { file: { name: 'in.pdf', bytes: buf(bytes) } }, noopCtx);
  return (out.data as InspectTextResult).pages;
}

async function redact(bytes: Uint8Array) {
  const info = await inspect(bytes);
  const edits: EditItem[] = [{ kind: 'redact', page: 0, hash: info[0]!.hash, ...OVER_SECRET }];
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
async function goneOrRefused(bytes: Uint8Array, secrets: string[]) {
  const before = await rawText(bytes);
  for (const s of secrets) expect(before, `fixture holds ${s}`).toContain(s);
  let out;
  try {
    out = await redact(bytes);
  } catch (e) {
    expect((e as { code?: string }).code).toBe('invalid_input');
    return 'refused';
  }
  const raw = await rawText(out.bytes);
  for (const s of ['SECRET 4711', ...secrets])
    expect(raw, `${s} survived the redaction`).not.toContain(s);
  return 'removed';
}

describe('BREAKS: secret survives a text-only redaction', () => {
  it('B1: widget under the box inherits /V from a parent field whose /Kids is empty', async () => {
    // pdf.js (and the spec) inherit /V through /Parent, so the widget shows FIELDSECRET under the
    // box. annotationsUnder only checks that every listed kid is gone (vacuously true for []),
    // and dropFields only drops a field whose non-empty /Kids it emptied, so the parent stays.
    const bytes = await file((doc, [page]) => {
      const ctx = doc.context;
      const field = ctx.register(
        ctx.obj({ FT: 'Tx', T: PDFString.of('ssn'), V: PDFString.of('FIELDSECRET'), Kids: [] }),
      );
      annot(doc, page!, { Subtype: 'Widget', Parent: field, Rect: UNDER });
      doc.catalog.set(PDFName.of('AcroForm'), ctx.register(ctx.obj({ Fields: [field] } as never)));
    });
    await goneOrRefused(bytes, ['FIELDSECRET']);
  });

  it("B2: the widget's terminal field is not in /Fields but is still referenced (/CO)", async () => {
    // dropFields only marks fields it meets walking /Fields as removed; the unlink walk then has
    // no reason to cut /CO's reference, so the field and its value stay reachable.
    const bytes = await file((doc, [page]) => {
      const ctx = doc.context;
      const field = ctx.register(
        ctx.obj({ FT: 'Tx', T: PDFString.of('total'), V: PDFString.of('FIELDSECRET') }),
      );
      const w = annot(doc, page!, { Subtype: 'Widget', Parent: field, Rect: UNDER });
      (ctx.lookup(field) as PDFDict).set(PDFName.of('Kids'), ctx.obj([w]));
      doc.catalog.set(
        PDFName.of('AcroForm'),
        ctx.register(ctx.obj({ Fields: [], CO: [field] } as never)),
      );
    });
    await goneOrRefused(bytes, ['FIELDSECRET']);
  });

  it("B2b: same, the field kept alive by a kept link's Hide action", async () => {
    const bytes = await file((doc, [page]) => {
      const ctx = doc.context;
      const field = ctx.register(
        ctx.obj({ FT: 'Tx', T: PDFString.of('t'), V: PDFString.of('FIELDSECRET') }),
      );
      const w = annot(doc, page!, { Subtype: 'Widget', Parent: field, Rect: UNDER });
      (ctx.lookup(field) as PDFDict).set(PDFName.of('Kids'), ctx.obj([w]));
      annot(doc, page!, { Subtype: 'Link', Rect: AWAY, A: { S: 'Hide', T: field } });
      doc.catalog.set(PDFName.of('AcroForm'), ctx.register(ctx.obj({ Fields: [] } as never)));
    });
    await goneOrRefused(bytes, ['FIELDSECRET']);
  });

  it('B3: a kid of a field that is not /Subtype /Widget: dropFields never runs', async () => {
    // Subtype written as a string: pageAnnotations calls it "other", so removeAnnotations skips
    // the form entirely; the field (in /Fields, value FIELDSECRET) loses its only kid and stays.
    const bytes = await file((doc, [page]) => {
      const ctx = doc.context;
      const field = ctx.register(
        ctx.obj({ FT: 'Tx', T: PDFString.of('ssn'), V: PDFString.of('FIELDSECRET') }),
      );
      const w = annot(doc, page!, { Subtype: PDFString.of('Widget'), Parent: field, Rect: UNDER });
      (ctx.lookup(field) as PDFDict).set(PDFName.of('Kids'), ctx.obj([w]));
      doc.catalog.set(PDFName.of('AcroForm'), ctx.register(ctx.obj({ Fields: [field] } as never)));
    });
    await goneOrRefused(bytes, ['FIELDSECRET']);
  });

  it('B4: a pop-up under the box whose markup annotation names it only by /Popup', async () => {
    // The thread follows a pop-up's /Parent and replies' /IRT, but not a kept annotation's
    // /Popup pointing into the box. The open pop-up shows POPUPSECRET under the box (viewers
    // that pair by /Popup); the note keeps its /Contents.
    const bytes = await file((doc, [page]) => {
      const popup = annot(doc, page!, { Subtype: 'Popup', Rect: UNDER, Open: true });
      annot(doc, page!, {
        Subtype: 'Text',
        Rect: [500, 100, 520, 120],
        Contents: PDFString.of('POPUPSECRET'),
        Popup: popup,
      });
    });
    await goneOrRefused(bytes, ['POPUPSECRET']);
  });
});

describe('ADR overclaims (secret held by an object a kept owner also references)', () => {
  it('O1: a link action shared with a link outside the box stays (table says "removed, with its action")', async () => {
    const bytes = await file((doc, [page]) => {
      const ctx = doc.context;
      const action = ctx.register(ctx.obj({ S: 'URI', URI: PDFString.of('https://x/LINKSECRET') }));
      annot(doc, page!, { Subtype: 'Link', Rect: UNDER, A: action });
      annot(doc, page!, { Subtype: 'Link', Rect: AWAY, A: action });
    });
    const out = await redact(bytes);
    expect(await rawText(out.bytes)).toContain('LINKSECRET'); // documents the limitation
  });

  it('O2: a JavaScript action also in the /Names /JavaScript tree stays', async () => {
    const bytes = await file((doc, [page]) => {
      const ctx = doc.context;
      const js = ctx.register(
        ctx.obj({ S: 'JavaScript', JS: PDFString.of('app.alert("JSSECRET")') }),
      );
      annot(doc, page!, { Subtype: 'Link', Rect: UNDER, A: js });
      doc.catalog.set(
        PDFName.of('Names'),
        ctx.obj({ JavaScript: { Names: [PDFString.of('a'), js] } } as never),
      );
    });
    const out = await redact(bytes);
    expect(await rawText(out.bytes)).toContain('JSSECRET');
  });
});

describe('HOLDS: attacks that the change handles', () => {
  it('a /Next chain and /AA actions on a link', async () => {
    const bytes = await file((doc, [page]) => {
      annot(doc, page!, {
        Subtype: 'Link',
        Rect: UNDER,
        A: {
          S: 'URI',
          URI: PDFString.of('A1SECRET'),
          Next: [
            {
              S: 'URI',
              URI: PDFString.of('A2SECRET'),
              Next: { S: 'JavaScript', JS: PDFString.of('A3SECRET') },
            },
          ],
        },
        AA: { E: { S: 'JavaScript', JS: PDFString.of('AASECRET') } },
      });
    });
    expect(await goneOrRefused(bytes, ['A1SECRET', 'A2SECRET', 'A3SECRET', 'AASECRET'])).toBe(
      'removed',
    );
  });

  it('a radio group split across the box edge refuses', async () => {
    const bytes = await file((doc, [page]) => {
      const ctx = doc.context;
      const field = ctx.register(
        ctx.obj({
          FT: 'Btn',
          Ff: 49152,
          T: PDFString.of('r'),
          V: PDFName.of('RADIOSECRET'),
          Opt: [PDFString.of('OPTSECRET'), PDFString.of('b')],
        }),
      );
      const kids = [
        [80, 695, 95, 710],
        [300, 695, 315, 710],
      ].map((Rect) => annot(doc, page!, { Subtype: 'Widget', Parent: field, Rect }));
      (ctx.lookup(field) as PDFDict).set(PDFName.of('Kids'), ctx.obj(kids));
      doc.catalog.set(PDFName.of('AcroForm'), ctx.register(ctx.obj({ Fields: [field] } as never)));
    });
    expect(await goneOrRefused(bytes, ['RADIOSECRET', 'OPTSECRET'])).toBe('refused');
  });

  it('a whole field with /Opt, XFA as an array of streams, NeedAppearances', async () => {
    const bytes = await file((doc, [page]) => {
      const ctx = doc.context;
      const w = annot(doc, page!, {
        Subtype: 'Widget',
        FT: 'Ch',
        T: PDFString.of('c'),
        V: PDFString.of('CHOICESECRET'),
        Opt: [[PDFString.of('EXPSECRET'), PDFString.of('CHOICESECRET')]],
        Rect: UNDER,
      });
      const xfa = ctx.register(ctx.stream(enc.encode('<data>XFASECRET</data>')));
      doc.catalog.set(
        PDFName.of('AcroForm'),
        ctx.register(
          ctx.obj({
            Fields: [w],
            NeedAppearances: true,
            XFA: [PDFString.of('datasets'), xfa],
          } as never),
        ),
      );
    });
    // Narrowed after the second review: form fields and widgets need the picture way.
    expect(await goneOrRefused(bytes, ['CHOICESECRET', 'EXPSECRET', 'XFASECRET'])).toBe('refused');
  });

  it('a popup under the box whose parent is on another page refuses', async () => {
    const bytes = await file((doc, [page, page2]) => {
      const note = annot(doc, page2!, {
        Subtype: 'Text',
        Rect: AWAY,
        Contents: PDFString.of('NOTESECRET'),
      });
      const popup = annot(doc, page!, { Subtype: 'Popup', Rect: UNDER, Parent: note, Open: true });
      (doc.context.lookup(note) as PDFDict).set(PDFName.of('Popup'), popup);
    }, 2);
    expect(await goneOrRefused(bytes, ['NOTESECRET'])).toBe('refused');
  });

  it('structure tree OBJR, outline and /Dests pointing at the link', async () => {
    const bytes = await file((doc, [page]) => {
      const ctx = doc.context;
      const link = annot(doc, page!, {
        Subtype: 'Link',
        Rect: UNDER,
        StructParent: 0,
        A: ctx.register(ctx.obj({ S: 'URI', URI: PDFString.of('STRUCTSECRET') })),
      });
      const elem = ctx.register(
        ctx.obj({ Type: 'StructElem', S: 'Link', K: [{ Type: 'OBJR', Obj: link }] } as never),
      );
      doc.catalog.set(
        PDFName.of('StructTreeRoot'),
        ctx.register(
          ctx.obj({ Type: 'StructTreeRoot', K: [elem], ParentTree: { Nums: [0, elem] } } as never),
        ),
      );
      doc.catalog.set(PDFName.of('Dests'), ctx.obj({ d: { A: link } } as never));
    });
    // A destination's /A naming the annotation isn't a place the sweep is meant to cut, so the
    // link is locked (review 6, B3: `EXPECTED_REFS`). Without it, the struct OBJR goes.
    expect(await goneOrRefused(bytes, ['STRUCTSECRET'])).toBe('refused');
  });

  it('structure tree OBJR and /ParentTree pointing at the link', async () => {
    const bytes = await file((doc, [page]) => {
      const ctx = doc.context;
      const link = annot(doc, page!, {
        Subtype: 'Link',
        Rect: UNDER,
        StructParent: 0,
        A: ctx.register(ctx.obj({ S: 'URI', URI: PDFString.of('STRUCTSECRET') })),
      });
      const elem = ctx.register(
        ctx.obj({ Type: 'StructElem', S: 'Link', K: [{ Type: 'OBJR', Obj: link }] } as never),
      );
      doc.catalog.set(
        PDFName.of('StructTreeRoot'),
        ctx.register(
          ctx.obj({ Type: 'StructTreeRoot', K: [elem], ParentTree: { Nums: [0, elem] } } as never),
        ),
      );
    });
    expect(await goneOrRefused(bytes, ['STRUCTSECRET'])).toBe('removed');
  });

  it('inverted rect; zero-width rect; hidden flag', async () => {
    const bytes = await file((doc, [page]) => {
      annot(doc, page!, {
        Subtype: 'Text',
        Rect: [150, 710, 80, 695],
        Contents: PDFString.of('INVSECRET'),
      });
      annot(doc, page!, {
        Subtype: 'Text',
        Rect: [100, 695, 100, 710],
        F: 2,
        Contents: PDFString.of('ZEROSECRET'),
      });
    });
    expect(await goneOrRefused(bytes, ['INVSECRET', 'ZEROSECRET'])).toBe('removed');
  });

  it('an older revision (incremental update) holding the annotation', async () => {
    const base = await file((doc, [page]) => {
      annot(doc, page!, { Subtype: 'Text', Rect: UNDER, Contents: PDFString.of('OLDREVSECRET') });
    });
    // A real incremental update: a new revision whose page has no /Annots; the comment is only in
    // the older revision's bytes.
    const doc = await PDFDocument.load(base);
    const pageRef = doc.getPage(0).ref;
    const pageDict = doc.getPage(0).node.clone();
    pageDict.delete(PDFName.of('Annots'));
    const text = new TextDecoder('latin1').decode(base);
    const prev = Number(/startxref\s+(\d+)/.exec(text.slice(text.lastIndexOf('startxref')))![1]);
    const size = doc.context.largestObjectNumber + 1;
    const root = String(doc.context.trailerInfo.Root);
    /** The update, written after `sep` (pdf-lib ends its file without a line break). */
    const update = (sep: string) => {
      const objOffset = base.length + sep.length;
      const obj = `${pageRef.objectNumber} 0 obj\n${pageDict.toString()}\nendobj\n`;
      const off = String(objOffset).padStart(10, '0');
      const tail = `xref\n${pageRef.objectNumber} 1\n${off} 00000 n \ntrailer\n<< /Size ${size} /Root ${root} /Prev ${prev} >>\nstartxref\n${objOffset + obj.length}\n%%EOF\n`;
      return new Uint8Array([...base, ...enc.encode(sep + obj + tail)]);
    };
    // A real update starts on a new line.
    const bytes = update('\n');
    expect((await PDFDocument.load(bytes)).getPage(0).node.has(PDFName.of('Annots'))).toBe(false);
    // qpdf reads the newest revision too, so check the raw saved bytes instead.
    const out = await redact(bytes);
    expect(new TextDecoder('latin1').decode(out.bytes)).not.toContain('OLDREVSECRET');
    // Written straight after "%%EOF" ("%%EOF5 0 obj"), the header scan doesn't count it, so the
    // first gate (1.6.1) refuses rather than guess which revision each reader takes.
    await expect(redact(update(''))).rejects.toMatchObject({ code: 'invalid_input' });
  });
});
