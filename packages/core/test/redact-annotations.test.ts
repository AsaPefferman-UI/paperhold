// Redact area and annotations (ADR 0009, amendment 1). A text-only redaction box takes every
// annotation it touches off the page, whatever it is, with the rest of its thread, and whatever
// only those annotations held (link targets, field values, appearance streams, pop-up text,
// attached files) leaves the file. Each attack puts a secret in one of those places, under the
// box, and checks the saved bytes (qpdf, streams uncompressed) no longer hold it. Where the
// annotation can't be taken out without leaving its secret, or without changing another page,
// the op refuses.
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
import { annotatedPdf } from '../fuzz/content-corpus.ts';
import {
  annotationsUnder,
  removeAnnotations,
  verifyAnnotationsGone,
  type Rect,
} from '../src/content/redact.ts';
import { sweepUnreachable } from '../src/content/remove.ts';
import { runOp } from '../src/dispatch.ts';
import type { EditItem, EditResult } from '../src/ops/edit.ts';
import type { InspectTextResult, PageTextInfo } from '../src/ops/inspect-text.ts';
import { noopCtx, pageTexts } from './helpers.ts';
import { qpdf } from './qpdf.ts';

const enc = new TextEncoder();
const buf = (b: Uint8Array) => b.slice().buffer as ArrayBuffer;

const SECRET = 'BT /F1 14 Tf 72 700 Td (SECRET 4711) Tj ET';
const KEEP = 'BT /F1 14 Tf 72 500 Td (Keep this line) Tj ET';
/** Fractions of a 612 x 792 page around SECRET 4711: user space x 70-200, y 688-712. */
const OVER_SECRET = { x: 70 / 612, y: 80 / 792, width: 130 / 612, height: 24 / 792 };
/** Inside the box. */
const UNDER = [80, 695, 150, 710];
/** Far from it. */
const AWAY = [72, 100, 200, 130];

type Build = (doc: PDFDocument, pages: PDFPage[]) => void;

/** Pages of 612 x 792, the first drawing SECRET and KEEP, uncompressed; `build` adds annotations. */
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

/** Register an annotation on `page` (added to its /Annots unless `listed` is false). */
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

/** An appearance stream drawing `text` in Helvetica. */
function appearance(doc: PDFDocument, text: string): PDFRef {
  const ctx = doc.context;
  return ctx.register(
    ctx.stream(enc.encode(`BT /Helv 10 Tf 2 4 Td (${text}) Tj ET`), {
      Type: 'XObject',
      Subtype: 'Form',
      BBox: [0, 0, 70, 15],
      Resources: {
        Font: { Helv: ctx.obj({ Type: 'Font', Subtype: 'Type1', BaseFont: 'Helvetica' }) },
      },
    } as never),
  );
}

function acroForm(doc: PDFDocument, fields: PDFRef[], extra: Record<string, unknown> = {}) {
  const ctx = doc.context;
  doc.catalog.set(
    PDFName.of('AcroForm'),
    ctx.register(ctx.obj({ Fields: fields, ...extra } as never)),
  );
}

async function inspect(bytes: Uint8Array): Promise<PageTextInfo[]> {
  const out = await runOp('inspectText', { file: { name: 'in.pdf', bytes: buf(bytes) } }, noopCtx);
  return (out.data as InspectTextResult).pages;
}

async function edit(bytes: Uint8Array, edits: EditItem[], unpainted = false) {
  const out = await runOp(
    'edit',
    { file: { name: 'in.pdf', bytes: buf(bytes) }, images: [], edits, unpainted },
    noopCtx,
  );
  return { bytes: out.files[0]!.bytes, data: out.data as EditResult };
}

/** Redact OVER_SECRET on `page` (0-based), the text-only way. */
async function redact(bytes: Uint8Array, page = 0, unpainted = false) {
  const info = await inspect(bytes);
  return edit(bytes, [{ kind: 'redact', page, hash: info[page]!.hash, ...OVER_SECRET }], unpainted);
}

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

/** Redact, then check none of `secrets` and all of `kept` are in the saved bytes. */
async function expectGone(bytes: Uint8Array, secrets: string[], kept: string[] = []) {
  const before = await rawText(bytes);
  for (const s of [...secrets, ...kept]) expect(before, `fixture holds ${s}`).toContain(s);
  const out = await redact(bytes);
  const raw = await rawText(out.bytes);
  for (const s of ['SECRET 4711', ...secrets]) expect(raw, s).not.toContain(s);
  for (const s of ['Keep this line', ...kept]) expect(raw, s).toContain(s);
  return out;
}

const refused = (p: Promise<unknown>) =>
  expect(p).rejects.toMatchObject({
    code: 'invalid_input',
    message: expect.stringMatching(/can’t be removed on its own|form can’t be read/),
  });

describe('text-only redaction takes the annotations under the box off the page', () => {
  it('removes a link under the box, its URI with it, and keeps a link elsewhere', async () => {
    const bytes = await file((doc, [page]) => {
      annot(doc, page!, {
        Subtype: 'Link',
        Rect: UNDER,
        A: { S: 'URI', URI: PDFString.of('https://example.org/LINKSECRET') },
      });
      annot(doc, page!, {
        Subtype: 'Link',
        Rect: AWAY,
        A: { S: 'URI', URI: PDFString.of('https://example.org/kept-link') },
      });
    });
    const out = await expectGone(bytes, ['LINKSECRET'], ['kept-link']);
    expect(out.data.removedAnnotations).toEqual([{ page: 0, kinds: { link: 1 } }]);
    const page = (await PDFDocument.load(out.bytes)).getPage(0);
    expect(page.node.lookup(PDFName.of('Annots'), PDFArray).size()).toBe(1);
  });

  it('removes a link whose destination is a named action or a GoToR to a file', async () => {
    const bytes = await file((doc, [page]) => {
      annot(doc, page!, {
        Subtype: 'Link',
        Rect: UNDER,
        A: { S: 'GoToR', F: PDFString.of('GOTORSECRET.pdf'), D: [0, PDFName.of('Fit')] },
      });
      annot(doc, page!, {
        Subtype: 'Link',
        Rect: UNDER,
        A: {
          S: 'Launch',
          F: PDFString.of('LAUNCHSECRET.exe'),
          Next: { S: 'URI', URI: PDFString.of('NEXTSECRET') },
        },
      });
    });
    await expectGone(bytes, ['GOTORSECRET', 'LAUNCHSECRET', 'NEXTSECRET']);
  });

  it('removes a filled form field under the box: its value, appearance and form entry', async () => {
    const bytes = await file((doc, [page]) => {
      const field = annot(doc, page!, {
        Subtype: 'Widget',
        FT: 'Tx',
        T: PDFString.of('ssn'),
        V: PDFString.of('FIELDVALUESECRET'),
        Rect: UNDER,
        AP: { N: appearance(doc, 'FIELDAPSECRET') },
      });
      const kept = annot(doc, page!, {
        Subtype: 'Widget',
        FT: 'Tx',
        T: PDFString.of('name'),
        V: PDFString.of('kept-value'),
        Rect: AWAY,
      });
      acroForm(doc, [field, kept], { CO: [field, kept], XFA: PDFString.of('XFASECRET') });
    });
    const out = await expectGone(
      bytes,
      ['FIELDVALUESECRET', 'FIELDAPSECRET', 'XFASECRET'],
      ['kept-value'],
    );
    expect(out.data.removedAnnotations).toEqual([{ page: 0, kinds: { field: 1 } }]);
    const doc = await PDFDocument.load(out.bytes);
    const form = doc.catalog.lookup(PDFName.of('AcroForm'), PDFDict);
    expect(form.lookup(PDFName.of('Fields'), PDFArray).size()).toBe(1);
    expect(form.lookup(PDFName.of('CO'), PDFArray).size()).toBe(1);
    expect(form.has(PDFName.of('XFA'))).toBe(false);
    expect(
      doc
        .getForm()
        .getFields()
        .map((f) => f.getName()),
    ).toEqual(['name']);
  });

  it('removes a field whose widgets are all under the box, with the field and its value', async () => {
    const bytes = await file((doc, [page]) => {
      const ctx = doc.context;
      const field = ctx.register(
        ctx.obj({ FT: 'Btn', Ff: 49152, T: PDFString.of('choice'), V: PDFName.of('RADIOSECRET') }),
      );
      const kids = [
        [80, 695, 95, 710],
        [120, 695, 135, 710],
      ].map((Rect, i) =>
        annot(doc, page!, {
          Subtype: 'Widget',
          Parent: field,
          Rect,
          AS: PDFName.of(i === 0 ? 'RADIOSECRET' : 'Off'),
        }),
      );
      (ctx.lookup(field) as PDFDict).set(PDFName.of('Kids'), ctx.obj(kids));
      acroForm(doc, [field]);
    });
    await expectGone(bytes, ['RADIOSECRET', '(choice)']);
  });

  it('removes a pop-up comment under the box with the comment it shows, and its replies', async () => {
    const bytes = await file((doc, [page]) => {
      const ctx = doc.context;
      const note = annot(doc, page!, {
        Subtype: 'Text',
        Rect: AWAY,
        Contents: PDFString.of('POPUPNOTESECRET'),
        RC: PDFString.of('<body>RICHSECRET</body>'),
      });
      const popup = annot(doc, page!, { Subtype: 'Popup', Rect: UNDER, Parent: note, Open: true });
      (ctx.lookup(note) as PDFDict).set(PDFName.of('Popup'), popup);
      const reply = annot(doc, page!, {
        Subtype: 'Text',
        Rect: [300, 300, 320, 320],
        IRT: note,
        Contents: PDFString.of('REPLYSECRET'),
      });
      annot(doc, page!, {
        Subtype: 'Text',
        Rect: [330, 300, 350, 320],
        IRT: reply,
        Contents: PDFString.of('REPLY2SECRET'),
      });
      annot(doc, page!, {
        Subtype: 'Text',
        Rect: [400, 300, 420, 320],
        Contents: PDFString.of('unrelated note'),
      });
    });
    const out = await expectGone(
      bytes,
      ['POPUPNOTESECRET', 'RICHSECRET', 'REPLYSECRET', 'REPLY2SECRET'],
      ['unrelated note'],
    );
    // The pop-up is counted with its comment.
    expect(out.data.removedAnnotations).toEqual([{ page: 0, kinds: { comment: 3 } }]);
  });

  it('removes a comment under the box with its pop-up elsewhere, even one not in /Annots', async () => {
    const bytes = await file((doc, [page]) => {
      const ctx = doc.context;
      const note = annot(doc, page!, {
        Subtype: 'Text',
        Rect: UNDER,
        Contents: PDFString.of('NOTESECRET'),
      });
      const popup = annot(
        doc,
        page!,
        {
          Subtype: 'Popup',
          Rect: [300, 500, 500, 600],
          Parent: note,
          T: PDFString.of('POPUPTITLESECRET'),
        },
        false,
      );
      (ctx.lookup(note) as PDFDict).set(PDFName.of('Popup'), popup);
    });
    await expectGone(bytes, ['NOTESECRET', 'POPUPTITLESECRET']);
  });

  it('removes an annotation whose appearance stream holds the secret', async () => {
    for (const Subtype of ['FreeText', 'Stamp', 'Square', 'Ink', 'Watermark', 'Unknown']) {
      const bytes = await file((doc, [page]) => {
        annot(doc, page!, { Subtype, Rect: UNDER, AP: { N: appearance(doc, 'APSECRET') } });
      });
      await expectGone(bytes, ['APSECRET']);
    }
  });

  it('removes hidden annotations and ones written inside /Annots', async () => {
    const bytes = await file((doc, [page]) => {
      annot(doc, page!, {
        Subtype: 'Text',
        Rect: UNDER,
        F: 2,
        Contents: PDFString.of('HIDDENSECRET'),
      });
      addToAnnots(
        page!,
        doc.context.obj({
          Type: 'Annot',
          Subtype: 'FreeText',
          Rect: UNDER,
          Contents: PDFString.of('DIRECTSECRET'),
        }),
      );
    });
    await expectGone(bytes, ['HIDDENSECRET', 'DIRECTSECRET']);
  });

  it('removes a file attachment under the box, with the file', async () => {
    const bytes = await file((doc, [page]) => {
      const ctx = doc.context;
      const data = ctx.register(ctx.stream(enc.encode('ATTACHEDSECRET'), { Type: 'EmbeddedFile' }));
      annot(doc, page!, {
        Subtype: 'FileAttachment',
        Rect: UNDER,
        FS: { Type: 'Filespec', F: PDFString.of('a.txt'), EF: { F: data } },
      });
    });
    const out = await expectGone(bytes, ['ATTACHEDSECRET']);
    expect(out.data.removedAnnotations).toEqual([{ page: 0, kinds: { other: 1 } }]);
  });

  it('unlinks the removed annotations from everywhere else in the file', async () => {
    const bytes = await file((doc, [page, page2]) => {
      const ctx = doc.context;
      const link = annot(doc, page!, {
        Subtype: 'Link',
        Rect: UNDER,
        A: { S: 'URI', URI: PDFString.of('TAGGEDSECRET') },
        StructParent: 0,
      });
      // A tagged file's link element points at the annotation, directly and indirectly.
      const objr = ctx.register(ctx.obj({ Type: 'OBJR', Obj: link, Pg: page!.ref }));
      const elem = ctx.register(
        ctx.obj({
          Type: 'StructElem',
          S: 'Link',
          P: null,
          K: [objr, { Type: 'OBJR', Obj: link }],
        } as never),
      );
      const root = ctx.register(
        ctx.obj({ Type: 'StructTreeRoot', K: [elem], ParentTree: { Nums: [0, elem] } } as never),
      );
      (ctx.lookup(elem) as PDFDict).set(PDFName.of('P'), root);
      doc.catalog.set(PDFName.of('StructTreeRoot'), root);
      // A reply on another page, and an action that names it.
      annot(doc, page2!, {
        Subtype: 'Text',
        Rect: AWAY,
        IRT: link,
        Contents: PDFString.of('reply on page 2'),
      });
      doc.catalog.set(PDFName.of('OpenAction'), ctx.obj({ S: 'Hide', T: link }));
    }, 2);
    const out = await expectGone(bytes, ['TAGGEDSECRET'], ['reply on page 2']);
    const doc = await PDFDocument.load(out.bytes);
    // The reply stays on its page, no longer pointing at what was removed.
    const reply = doc.getPage(1).node.lookup(PDFName.of('Annots'), PDFArray).lookup(0, PDFDict);
    expect(reply.has(PDFName.of('IRT'))).toBe(false);
    expect(doc.catalog.has(PDFName.of('StructTreeRoot'))).toBe(true);
    expect(await pageTexts(out.bytes)).toHaveLength(2);
  });

  it('also takes them off the check copy the editor renders', async () => {
    const bytes = await file((doc, [page]) => {
      annot(doc, page!, {
        Subtype: 'FreeText',
        Rect: UNDER,
        AP: { N: appearance(doc, 'APSECRET') },
      });
    });
    const out = await redact(bytes, 0, true);
    expect(await rawText(out.bytes)).not.toContain('APSECRET');
  });

  it('leaves annotations alone when nothing touches the box', async () => {
    const bytes = await file((doc, [page]) => {
      annot(doc, page!, { Subtype: 'Text', Rect: AWAY, Contents: PDFString.of('kept note') });
    });
    const out = await expectGone(bytes, [], ['kept note']);
    expect(out.data.removedAnnotations).toEqual([]);
  });
});

describe('text-only redaction refuses what it can’t take out alone', () => {
  it('a field that also has a widget outside the box', async () => {
    for (const elsewhere of ['same page', 'other page']) {
      const bytes = await file((doc, [page, page2]) => {
        const ctx = doc.context;
        const field = ctx.register(
          ctx.obj({ FT: 'Tx', T: PDFString.of('name'), V: PDFString.of('FIELDSECRET') }),
        );
        const kids = [
          annot(doc, page!, { Subtype: 'Widget', Parent: field, Rect: UNDER }),
          elsewhere === 'same page'
            ? annot(doc, page!, { Subtype: 'Widget', Parent: field, Rect: AWAY })
            : annot(doc, page2!, { Subtype: 'Widget', Parent: field, Rect: AWAY }),
        ];
        (ctx.lookup(field) as PDFDict).set(PDFName.of('Kids'), ctx.obj(kids));
        acroForm(doc, [field]);
      }, 2);
      await refused(redact(bytes));
      const [info] = await inspect(bytes);
      expect(info!.annotations.filter((a) => a.locked)).toHaveLength(
        elsewhere === 'same page' ? 2 : 1,
      );
    }
  });

  it('a field whose value is inherited from a parent', async () => {
    const bytes = await file((doc, [page]) => {
      const ctx = doc.context;
      const group = ctx.register(ctx.obj({ T: PDFString.of('g'), V: PDFString.of('INHERITED') }));
      const field = annot(doc, page!, {
        Subtype: 'Widget',
        FT: 'Tx',
        T: PDFString.of('a'),
        Parent: group,
        Rect: UNDER,
      });
      (ctx.lookup(group) as PDFDict).set(PDFName.of('Kids'), ctx.obj([field]));
      acroForm(doc, [group]);
    });
    await refused(redact(bytes));
  });

  it('a field whose parent holds a default value (/DV) it inherits', async () => {
    const bytes = await file((doc, [page]) => {
      const ctx = doc.context;
      const group = ctx.register(ctx.obj({ T: PDFString.of('g'), DV: PDFString.of('DEFAULT') }));
      const field = annot(doc, page!, {
        Subtype: 'Widget',
        FT: 'Tx',
        T: PDFString.of('a'),
        Parent: group,
        Rect: UNDER,
      });
      (ctx.lookup(group) as PDFDict).set(PDFName.of('Kids'), ctx.obj([field]));
      acroForm(doc, [group]);
    });
    await refused(redact(bytes));
  });

  it('a comment with an author (/T) is not taken for a form field', async () => {
    const bytes = await file((doc, [page]) => {
      annot(doc, page!, {
        Subtype: 'Text',
        Rect: UNDER,
        T: PDFString.of('AUTHOR'),
        Contents: PDFString.of('NOTESECRET'),
      });
      acroForm(doc, [], { XFA: PDFString.of('kept-xfa') });
    });
    await expectGone(bytes, ['NOTESECRET', 'AUTHOR'], ['kept-xfa']);
  });

  it('an annotation also listed on another page, or a shared /Annots array', async () => {
    let bytes = await file((doc, [page, page2]) => {
      const ref = annot(doc, page!, { Subtype: 'Text', Rect: UNDER, Contents: PDFString.of('S') });
      addToAnnots(page2!, ref);
    }, 2);
    await refused(redact(bytes));
    bytes = await file((doc, [page, page2]) => {
      const ctx = doc.context;
      const list = ctx.register(
        ctx.obj([annot(doc, page!, { Subtype: 'Text', Rect: UNDER }, false)]),
      );
      page!.node.set(PDFName.of('Annots'), list);
      page2!.node.set(PDFName.of('Annots'), list);
    }, 2);
    await refused(redact(bytes));
    // A comment whose pop-up is on another page.
    bytes = await file((doc, [page, page2]) => {
      const ctx = doc.context;
      const note = annot(doc, page!, { Subtype: 'Text', Rect: UNDER });
      const popup = annot(doc, page2!, { Subtype: 'Popup', Rect: AWAY, Parent: note });
      (ctx.lookup(note) as PDFDict).set(PDFName.of('Popup'), popup);
    }, 2);
    await refused(redact(bytes));
  });

  it('unreadable annotations, and a form that can’t be walked', async () => {
    let bytes = await file((doc, [page]) => {
      page!.node.set(PDFName.of('Annots'), doc.context.obj([doc.context.obj(5)]));
    });
    await refused(redact(bytes));
    bytes = await file((doc, [page]) => {
      annot(doc, page!, { Subtype: 'Text', Rect: [1, 2, 3] });
    });
    await refused(redact(bytes));
    bytes = await file((doc, [page]) => {
      annot(doc, page!, { Subtype: 'Widget', FT: 'Tx', T: PDFString.of('a'), Rect: UNDER });
      doc.catalog.set(PDFName.of('AcroForm'), doc.context.obj([1]));
    });
    await refused(redact(bytes));
  });
});

describe('inspectText says what each annotation is', () => {
  it('kinds, and the whole page locked when /Annots can’t be read', async () => {
    let bytes = await file((doc, [page]) => {
      for (const Subtype of ['Link', 'Widget', 'Text', 'Popup', 'Screen']) {
        annot(doc, page!, { Subtype, Rect: UNDER });
      }
    });
    let [info] = await inspect(bytes);
    expect(info!.annotations.map((a) => [a.kind, a.locked])).toEqual([
      ['link', false],
      ['field', false],
      ['comment', false],
      ['comment', false],
      ['other', false],
    ]);
    bytes = await file((doc, [page]) => {
      page!.node.set(PDFName.of('Annots'), doc.context.obj(7));
    });
    [info] = await inspect(bytes);
    expect(info!.annotations).toEqual([
      { x: 0, y: 0, width: 1, height: 1, kind: 'other', locked: true },
    ]);
  });
});

describe('verifyAnnotationsGone', () => {
  const area: Rect = [70, 688, 200, 712];

  it('fails when an annotation is still under a box or a removed one is still in the file', async () => {
    const bytes = await file((doc, [page]) => {
      annot(doc, page!, { Subtype: 'Text', Rect: UNDER, Contents: PDFString.of('X') });
    });
    const doc = await PDFDocument.load(bytes);
    const page = doc.getPage(0);
    const plan = annotationsUnder(doc, page, [area]);
    expect(plan.annots).toHaveLength(1);
    const removal = removeAnnotations(doc, page, 0, plan, [area]);
    // Not swept: the removed annotation is still an object of the file.
    expect(() => verifyAnnotationsGone(doc, removal)).toThrow(/still in the file/);
    // Put back on the page: still under the box.
    addToAnnots(page, PDFRef.of(...(removal.gone[0]!.split(' ').map(Number) as [number, number])));
    expect(() => verifyAnnotationsGone(doc, removal)).toThrow(/still under a box/);
    // Unreadable.
    page.node.set(PDFName.of('Annots'), doc.context.obj(3));
    expect(() => verifyAnnotationsGone(doc, removal)).toThrow(/can’t be read/);
    expect(() => verifyAnnotationsGone(doc, { ...removal, page: 9 })).toThrow(/missing/);
  });

  /** Remove a plan with parts left out (as a buggy plan would), sweep, save and load. */
  async function doctored(
    bytes: Uint8Array,
    trim: (p: ReturnType<typeof annotationsUnder>) => void,
  ) {
    const doc = await PDFDocument.load(bytes);
    const page = doc.getPage(0);
    const plan = annotationsUnder(doc, page, [area]);
    expect(plan.locked).toBeNull();
    trim(plan);
    const removal = removeAnnotations(doc, page, 0, plan, [area]);
    sweepUnreachable(doc.context);
    return { out: await PDFDocument.load(await doc.save()), removal };
  }

  it('catches a field value left behind, without the plan’s list of fields', async () => {
    const bytes = await file((doc, [page]) => {
      const ctx = doc.context;
      const field = ctx.register(
        ctx.obj({ FT: 'Tx', T: PDFString.of('ssn'), V: PDFString.of('FIELDSECRET') }),
      );
      const w = annot(doc, page!, { Subtype: 'Widget', Parent: field, Rect: UNDER });
      (ctx.lookup(field) as PDFDict).set(PDFName.of('Kids'), ctx.obj([w]));
      acroForm(doc, [field]);
    });
    const { out, removal } = await doctored(bytes, (p) => p.fields.splice(0));
    expect(() => verifyAnnotationsGone(out, removal)).toThrow(/value was left behind/);
  });

  it('catches a kept comment that lost part of its thread', async () => {
    const bytes = await file((doc, [page]) => {
      const popup = annot(doc, page!, { Subtype: 'Popup', Rect: UNDER, Open: true });
      annot(doc, page!, {
        Subtype: 'Text',
        Rect: [500, 100, 520, 120],
        Contents: PDFString.of('POPUPSECRET'),
        Popup: popup,
      });
    });
    const { out, removal } = await doctored(bytes, (p) => {
      p.annots = p.annots.filter((a) => a.subtype === 'Popup');
    });
    expect(() => verifyAnnotationsGone(out, removal)).toThrow(/lost part of its thread/);
  });

  it('removeAnnotations refuses a locked plan', async () => {
    const doc = await PDFDocument.load(await file(() => {}));
    const page = doc.getPage(0);
    expect(() =>
      removeAnnotations(doc, page, 0, { annots: [{} as never], fields: [], locked: 'shared' }, [
        area,
      ]),
    ).toThrow();
  });
});

describe('the fuzz corpus’s annotated file', () => {
  it('each annotation is taken off with a box over it, or refused, never left', async () => {
    const bytes = await annotatedPdf();
    const [info] = await inspect(bytes);
    const outcomes: string[] = [];
    for (const a of info!.annotations) {
      const box = { x: a.x, y: a.y, width: a.width, height: a.height };
      const run = edit(bytes, [{ kind: 'redact', page: 0, hash: info!.hash, ...box }]);
      if (a.locked) {
        await refused(run);
        outcomes.push(`${a.kind}:refused`);
        continue;
      }
      const out = await run;
      const [after] = await inspect(out.bytes);
      expect(after!.annotations.length).toBeLessThan(info!.annotations.length);
      expect(after!.annotations.some((b) => b.x === a.x && b.y === a.y)).toBe(false);
      outcomes.push(`${a.kind}:removed`);
    }
    // Only the field that also shows on page 2 is refused.
    expect(outcomes).toEqual([
      'link:removed',
      'link:removed',
      'field:removed',
      'field:refused',
      'field:refused',
      'field:refused',
      'comment:removed',
      'comment:removed',
      'comment:removed',
      'comment:removed',
      'comment:removed',
      'other:removed',
      'comment:removed',
    ]);
  });
});
