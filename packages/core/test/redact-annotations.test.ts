// Redact area and annotations (ADR 0009, amendment 1, narrowed after its second review). A
// text-only redaction box takes the links and standalone comments it touches off the page, and
// whatever only they held (addresses, actions, comment text, appearance streams, the
// descriptions a structure element gives a link) leaves the file. Each attack puts a secret in
// one of those places, under the box, and checks the saved bytes (qpdf, streams uncompressed) no
// longer hold it. Anything else under a box (form fields, pop-ups and replies, attachments,
// media, unknown kinds, anything also on another page) is refused: the picture way takes it.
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
    message: expect.stringMatching(/can’t be removed \(.*kind of annotation/),
  });

describe('text-only redaction takes links and standalone comments under the box off the page', () => {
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

  it('removes a link whose action is a GoToR, a Launch, or a chain', async () => {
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

  it('removes standalone comments, their appearance streams and rich text', async () => {
    for (const Subtype of ['Text', 'FreeText', 'Stamp', 'Square', 'Ink', 'Highlight']) {
      const bytes = await file((doc, [page]) => {
        annot(doc, page!, {
          Subtype,
          Rect: UNDER,
          T: PDFString.of('AUTHORSECRET'),
          Contents: PDFString.of('NOTESECRET'),
          RC: doc.context.register(doc.context.stream(enc.encode('<body>RICHSECRET</body>'))),
          AP: { N: appearance(doc, 'APSECRET') },
        });
      });
      const out = await expectGone(bytes, ['AUTHORSECRET', 'NOTESECRET', 'RICHSECRET', 'APSECRET']);
      expect(out.data.removedAnnotations).toEqual([{ page: 0, kinds: { comment: 1 } }]);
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

  it('a tagged link: its object reference and the descriptions its element gives go', async () => {
    const bytes = await file((doc, [page]) => {
      const ctx = doc.context;
      const link = annot(doc, page!, {
        Subtype: 'Link',
        Rect: UNDER,
        A: { S: 'URI', URI: PDFString.of('TAGGEDSECRET') },
        StructParent: 0,
      });
      // The element points at the annotation directly and through an indirect reference.
      const objr = ctx.register(ctx.obj({ Type: 'OBJR', Obj: link, Pg: page!.ref }));
      const elem = ctx.register(
        ctx.obj({
          Type: 'StructElem',
          S: 'Link',
          Alt: PDFString.of('ALTSECRET'),
          ActualText: PDFString.of('ACTUALSECRET'),
          E: PDFString.of('EXPANSIONSECRET'),
          K: [objr, { Type: 'OBJR', Obj: link }],
        } as never),
      );
      const kept = ctx.register(
        ctx.obj({ Type: 'StructElem', S: 'P', Alt: PDFString.of('kept alt') } as never),
      );
      const root = ctx.register(
        ctx.obj({
          Type: 'StructTreeRoot',
          K: [elem, kept],
          ParentTree: { Nums: [0, elem] },
        } as never),
      );
      doc.catalog.set(PDFName.of('StructTreeRoot'), root);
      // An action and a destination that name it.
      doc.catalog.set(PDFName.of('OpenAction'), ctx.obj({ S: 'Hide', T: link }));
    });
    const out = await expectGone(
      bytes,
      ['TAGGEDSECRET', 'ALTSECRET', 'ACTUALSECRET', 'EXPANSIONSECRET'],
      ['kept alt'],
    );
    const doc = await PDFDocument.load(out.bytes);
    expect(doc.catalog.has(PDFName.of('StructTreeRoot'))).toBe(true);
    expect(await pageTexts(out.bytes)).toHaveLength(1);
  });

  it('keeps a value something else in the file also holds, and refuses nothing for it', async () => {
    // The same URI written in a kept link elsewhere: a value check by equality must not refuse.
    const bytes = await file((doc, [page]) => {
      for (const Rect of [UNDER, AWAY]) {
        annot(doc, page!, {
          Subtype: 'Link',
          Rect,
          A: { S: 'URI', URI: PDFString.of('https://example.org/same') },
        });
      }
    });
    await expectGone(bytes, [], ['https://example.org/same']);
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

describe('text-only redaction refuses everything else under the box (the picture way takes it)', () => {
  /** Refused, and inspectText says the annotation under the box is locked. */
  async function locked(build: Build, pages = 1) {
    const bytes = await file(build, pages);
    await refused(redact(bytes));
    const [info] = await inspect(bytes);
    const under = info!.annotations.filter((a) => a.y < 0.15 && a.x < 0.3);
    expect(under.length).toBeGreaterThan(0);
    expect(under.every((a) => a.locked)).toBe(true);
  }

  it('form fields and widgets, however they are written', async () => {
    // A widget of a field.
    await locked((doc, [page]) => {
      const ctx = doc.context;
      const field = ctx.register(
        ctx.obj({ FT: 'Tx', T: PDFString.of('name'), V: PDFString.of('FIELDSECRET') }),
      );
      const w = annot(doc, page!, { Subtype: 'Widget', Parent: field, Rect: UNDER });
      (ctx.lookup(field) as PDFDict).set(PDFName.of('Kids'), ctx.obj([w]));
      acroForm(doc, [field]);
    });
    // A merged field and widget, written inside /Annots.
    await locked((doc, [page]) => {
      addToAnnots(
        page!,
        doc.context.obj({
          Type: 'Annot',
          Subtype: 'Widget',
          FT: 'Tx',
          V: PDFString.of('V'),
          Rect: UNDER,
        }),
      );
    });
    // A field kid whose /Subtype is a string, and one that calls itself a link.
    for (const Subtype of [PDFString.of('Widget'), PDFName.of('Link')]) {
      await locked((doc, [page]) => {
        const ctx = doc.context;
        const field = ctx.register(ctx.obj({ FT: 'Tx', V: PDFString.of('V') }));
        const w = annot(doc, page!, { Subtype, Parent: field, Rect: UNDER });
        (ctx.lookup(field) as PDFDict).set(PDFName.of('Kids'), ctx.obj([w]));
      });
    }
    // A comment carrying field keys.
    await locked((doc, [page]) => {
      annot(doc, page!, { Subtype: 'Text', Rect: UNDER, V: PDFString.of('V'), Opt: [] });
    });
  });

  it('pop-ups, replies, and comments that have or are named by either', async () => {
    // A pop-up under the box.
    await locked((doc, [page]) => {
      annot(doc, page!, { Subtype: 'Popup', Rect: UNDER, Open: true });
    });
    // A comment with a pop-up elsewhere.
    await locked((doc, [page]) => {
      const popup = annot(doc, page!, { Subtype: 'Popup', Rect: AWAY }, false);
      annot(doc, page!, { Subtype: 'Text', Rect: UNDER, Popup: popup });
    });
    // A reply under the box, and a comment a reply on another page answers.
    await locked((doc, [page]) => {
      const note = annot(doc, page!, { Subtype: 'Text', Rect: AWAY });
      annot(doc, page!, { Subtype: 'Text', Rect: UNDER, IRT: note });
    });
    await locked((doc, [page, page2]) => {
      const note = annot(doc, page!, { Subtype: 'Text', Rect: UNDER });
      annot(doc, page2!, { Subtype: 'Text', Rect: AWAY, IRT: note });
    }, 2);
    // A comment whose pop-up names it from outside any /Annots.
    await locked((doc, [page]) => {
      const note = annot(doc, page!, { Subtype: 'Text', Rect: UNDER });
      annot(doc, page!, { Subtype: 'Popup', Rect: AWAY, Parent: note }, false);
    });
  });

  it('attachments, media and other kinds', async () => {
    for (const Subtype of [
      'FileAttachment',
      'Screen',
      'Sound',
      'Movie',
      'RichMedia',
      'Watermark',
      'Unknown',
    ]) {
      await locked((doc, [page]) => {
        annot(doc, page!, { Subtype, Rect: UNDER });
      });
    }
    await locked((doc, [page]) => {
      annot(doc, page!, { Subtype: PDFString.of('Link'), Rect: UNDER });
    });
  });

  it('an annotation also listed on another page, or a shared /Annots array', async () => {
    await locked((doc, [page, page2]) => {
      const ref = annot(doc, page!, { Subtype: 'Link', Rect: UNDER });
      addToAnnots(page2!, ref);
    }, 2);
    await locked((doc, [page, page2]) => {
      const ctx = doc.context;
      const list = ctx.register(
        ctx.obj([annot(doc, page!, { Subtype: 'Link', Rect: UNDER }, false)]),
      );
      page!.node.set(PDFName.of('Annots'), list);
      page2!.node.set(PDFName.of('Annots'), list);
    }, 2);
  });

  it('unreadable annotations', async () => {
    let bytes = await file((doc, [page]) => {
      page!.node.set(PDFName.of('Annots'), doc.context.obj([doc.context.obj(5)]));
    });
    await refused(redact(bytes));
    bytes = await file((doc, [page]) => {
      annot(doc, page!, { Subtype: 'Link', Rect: [1, 2, 3] });
    });
    await refused(redact(bytes));
  });
});

describe('inspectText says what each annotation is', () => {
  it('kinds, which a box can take, and the whole page locked when /Annots can’t be read', async () => {
    let bytes = await file((doc, [page]) => {
      for (const Subtype of ['Link', 'Widget', 'Text', 'Popup', 'Screen']) {
        annot(doc, page!, { Subtype, Rect: UNDER });
      }
    });
    let [info] = await inspect(bytes);
    expect(info!.annotations.map((a) => [a.kind, a.locked])).toEqual([
      ['link', false],
      ['field', true],
      ['comment', false],
      ['comment', true],
      ['other', true],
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

  /** Remove a plan, then let `tamper` act as a bug would, sweep, save and load. */
  async function doctored(bytes: Uint8Array, tamper: (doc: PDFDocument) => void) {
    const doc = await PDFDocument.load(bytes);
    const page = doc.getPage(0);
    const plan = annotationsUnder(doc, page, [area]);
    expect(plan.locked).toBeNull();
    const removal = removeAnnotations(doc, page, 0, plan, [area]);
    tamper(doc);
    sweepUnreachable(doc.context);
    return { out: await PDFDocument.load(await doc.save()), removal };
  }

  it('finds a value only the removed annotation held, copied anywhere, by value', async () => {
    const bytes = await file((doc, [page]) => {
      annot(doc, page!, {
        Subtype: 'Link',
        Rect: UNDER,
        A: { S: 'URI', URI: PDFString.of('https://example.org/VALUESECRET') },
        AP: { N: appearance(doc, 'APVALUESECRET') },
      });
    });
    // A copy of the URI string in the document information.
    let { out, removal } = await doctored(bytes, (doc) => {
      doc.setSubject('https://example.org/VALUESECRET');
    });
    expect(() => verifyAnnotationsGone(out, removal)).toThrow(/held is still in the file/);
    // A copy of the appearance stream, under a new object number.
    ({ out, removal } = await doctored(bytes, (doc) => {
      const ctx = doc.context;
      const s = ctx.stream(enc.encode('BT /Helv 10 Tf 2 4 Td (APVALUESECRET) Tj ET'));
      doc.catalog.set(PDFName.of('Copy'), ctx.register(s));
    }));
    expect(() => verifyAnnotationsGone(out, removal)).toThrow(/held is still in the file/);
    // Untouched: passes.
    ({ out, removal } = await doctored(bytes, () => {}));
    expect(() => verifyAnnotationsGone(out, removal)).not.toThrow();
  });

  it('catches a field value newly left with nothing showing it, and a lost thread link', async () => {
    const bytes = await file((doc, [page]) => {
      annot(doc, page!, { Subtype: 'Link', Rect: UNDER });
      annot(doc, page!, {
        Subtype: 'Text',
        Rect: AWAY,
        IRT: annot(doc, page!, { Subtype: 'Text', Rect: [300, 300, 320, 320] }),
      });
    });
    let { out, removal } = await doctored(bytes, (doc) => {
      const ctx = doc.context;
      doc.catalog.set(
        PDFName.of('Stray'),
        ctx.register(ctx.obj({ FT: 'Tx', V: PDFString.of('v') })),
      );
    });
    expect(() => verifyAnnotationsGone(out, removal)).toThrow(/value was left behind/);
    ({ out, removal } = await doctored(bytes, (doc) => {
      const list = doc.getPage(0).node.lookup(PDFName.of('Annots'), PDFArray);
      // The link (first) is gone; the reply is second, after the comment it answers.
      list.lookup(1, PDFDict).delete(PDFName.of('IRT'));
    }));
    expect(() => verifyAnnotationsGone(out, removal)).toThrow(/lost part of its thread/);
  });

  it('removeAnnotations refuses a locked plan', async () => {
    const doc = await PDFDocument.load(await file(() => {}));
    const page = doc.getPage(0);
    expect(() =>
      removeAnnotations(doc, page, 0, { annots: [{} as never], locked: 'shared' }, [area]),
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
    expect(outcomes).toEqual([
      'link:removed',
      'link:removed',
      'field:refused',
      'field:refused',
      'field:refused',
      'field:refused',
      'comment:refused', // has a pop-up
      'comment:refused', // the pop-up
      'comment:refused', // a reply
      'comment:removed', // FreeText with an appearance
      'comment:removed', // hidden note
      'other:refused', // attachment
      'comment:removed', // written inside /Annots
    ]);
  });
});
