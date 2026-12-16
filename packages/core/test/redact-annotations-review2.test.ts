// Second independent review of ADR 0009 amendment 1 (annotations under a text-only redaction
// box). Each attack puts a secret where an annotation under the box carries it (or something
// tied to one), redacts the text-only way, and requires a refusal or saved bytes (qpdf, streams
// uncompressed) without it.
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
  if (listed) addToAnnots(page, ref);
  return ref;
}

function addToAnnots(page: PDFPage, ref: PDFRef | PDFDict) {
  const ctx = page.doc.context;
  const list = ctx.lookup(page.node.get(PDFName.of('Annots')));
  if (list instanceof PDFArray) list.push(ref);
  else page.node.set(PDFName.of('Annots'), ctx.obj([ref]));
}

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

describe('BREAKS: a secret survives a text-only redaction the op accepted', () => {
  it('R2-B1: /Opt inherited from an ancestor field stays (pdf.js inherits /Opt)', async () => {
    // pdf.js reads a choice field's options with getInheritableProperty, so the combo box under
    // the box lists OPTSECRET from its parent. annotationsUnder's `inherits` only looks for /V and
    // /DV on ancestors; the parent is kept because it has another (text) kid outside the box.
    const bytes = await file((doc, [page]) => {
      const ctx = doc.context;
      const group = ctx.register(
        ctx.obj({ T: PDFString.of('grp'), Opt: [PDFString.of('OPTSECRET')] } as never),
      );
      const choice = ctx.register(
        ctx.obj({ FT: 'Ch', Ff: 131072, T: PDFString.of('a'), Parent: group } as never),
      );
      const w = annot(doc, page!, { Subtype: 'Widget', Parent: choice, Rect: UNDER });
      (ctx.lookup(choice) as PDFDict).set(PDFName.of('Kids'), ctx.obj([w]));
      const text = ctx.register(
        ctx.obj({ FT: 'Tx', T: PDFString.of('b'), Parent: group } as never),
      );
      const w2 = annot(doc, page!, { Subtype: 'Widget', Parent: text, Rect: AWAY });
      (ctx.lookup(text) as PDFDict).set(PDFName.of('Kids'), ctx.obj([w2]));
      (ctx.lookup(group) as PDFDict).set(PDFName.of('Kids'), ctx.obj([choice, text]));
      acroForm(doc, [group]);
    });
    await goneOrRefused(bytes, ['OPTSECRET']);
  });

  it('R2-B2: a field/widget written inside /Annots is accepted, and /XFA (its data) is kept', async () => {
    // The ADR says a widget written inside /Annots is refused. That lock is only on the
    // "kid of a field" branch; a merged field/widget with field keys and no ref takes the
    // "field itself" branch, is not added to plan.fields, so dropFields never runs and /XFA,
    // which holds the field's value apart from the page, stays.
    const bytes = await file((doc, [page]) => {
      const ctx = doc.context;
      addToAnnots(
        page!,
        ctx.obj({
          Type: 'Annot',
          Subtype: 'Widget',
          FT: 'Tx',
          T: PDFString.of('ssn'),
          V: PDFString.of('DIRECTVALUE'),
          Rect: UNDER,
        } as never) as unknown as PDFDict,
      );
      const xfa = ctx.register(
        ctx.stream(
          enc.encode(
            '<xfa:datasets><xfa:data><ssn>XFADIRECTSECRET</ssn></xfa:data></xfa:datasets>',
          ),
        ),
      );
      acroForm(doc, [], { XFA: [PDFString.of('datasets'), xfa] });
    });
    await goneOrRefused(bytes, ['DIRECTVALUE', 'XFADIRECTSECRET']);
  });

  it('R2-B3: a pop-up under the box whose parent comment is on no page but is kept by a reply', async () => {
    // The thread walk only follows /Parent and /Popup to annotations listed on this page, and
    // locks only when the target is on another page's /Annots. A parent listed nowhere, kept
    // reachable by a reply's /IRT on page 2, keeps the words the pop-up showed.
    const bytes = await file((doc, [page, page2]) => {
      const ctx = doc.context;
      const comment = annot(
        doc,
        page!,
        { Subtype: 'Text', Rect: AWAY, Contents: PDFString.of('POPUPPARENTSECRET') },
        false,
      );
      const popup = annot(doc, page!, {
        Subtype: 'Popup',
        Parent: comment,
        Rect: UNDER,
        Open: true,
      });
      (ctx.lookup(comment) as PDFDict).set(PDFName.of('Popup'), popup);
      annot(doc, page2!, {
        Subtype: 'Text',
        Rect: AWAY,
        IRT: comment,
        Contents: PDFString.of('a reply'),
      });
    }, 2);
    await goneOrRefused(bytes, ['POPUPPARENTSECRET']);
  });

  it("R2-B4: a tagged link's structure element keeps its /Alt (the OBJR alone is dropped)", async () => {
    const bytes = await file((doc, [page]) => {
      const ctx = doc.context;
      const link = annot(doc, page!, {
        Subtype: 'Link',
        Rect: UNDER,
        StructParent: 0,
        Contents: PDFString.of('LINKCONTENTS'),
        A: { S: 'URI', URI: PDFString.of('https://example.invalid/LINKURI') },
      });
      const elem = ctx.register(
        ctx.obj({
          Type: 'StructElem',
          S: 'Link',
          Alt: PDFString.of('LINKALTSECRET'),
          K: [{ Type: 'OBJR', Obj: link, Pg: page!.ref }],
        } as never),
      );
      doc.catalog.set(
        PDFName.of('StructTreeRoot'),
        ctx.register(
          ctx.obj({ Type: 'StructTreeRoot', K: [elem], ParentTree: { Nums: [0, elem] } } as never),
        ),
      );
    });
    await goneOrRefused(bytes, ['LINKCONTENTS', 'LINKURI', 'LINKALTSECRET']);
  });

  it('HELD (text-only in general): /ActualText in the structure tree', async () => {
    const bytes = await file((doc, [page]) => {
      const ctx = doc.context;
      page!.node.set(
        PDFName.of('Contents'),
        ctx.register(ctx.stream(enc.encode(`/Span <</MCID 0>> BDC ${SECRET} EMC\n${KEEP}`))),
      );
      page!.node.set(PDFName.of('StructParents'), ctx.obj(0));
      const elem = ctx.register(
        ctx.obj({
          Type: 'StructElem',
          S: 'Span',
          ActualText: PDFString.of('ACTUALTEXTSECRET'),
          Pg: page!.ref,
          K: 0,
        } as never),
      );
      doc.catalog.set(
        PDFName.of('StructTreeRoot'),
        ctx.register(
          ctx.obj({
            Type: 'StructTreeRoot',
            K: [elem],
            ParentTree: { Nums: [0, [elem]] },
          } as never),
        ),
      );
    });
    // Held: tagged text is text Edit PDF won't remove, so the text-only way refuses.
    expect(await goneOrRefused(bytes, ['ACTUALTEXTSECRET'])).toBe('refused');
  });
});

describe('OVERCLAIM: refusals the ADR promises that rest on /Kids alone', () => {
  it("a field's second widget on another page, not in /Kids, keeps its appearance of the value", async () => {
    // ADR: refused "when the field keeps a widget outside the box (on this page or another)".
    // With /Kids listing only the widget under the box, the op accepts; the other widget loses
    // its /Parent and keeps an appearance drawing the value. (Shown outside the box, so the
    // value is not secret from the user; the claim is still wider than the check.)
    const bytes = await file((doc, [page, page2]) => {
      const ctx = doc.context;
      const field = ctx.register(
        ctx.obj({ FT: 'Tx', T: PDFString.of('ssn'), V: PDFString.of('VALUE2SECRET') }),
      );
      const w = annot(doc, page!, { Subtype: 'Widget', Parent: field, Rect: UNDER });
      annot(doc, page2!, {
        Subtype: 'Widget',
        Parent: field,
        Rect: AWAY,
        AP: { N: appearance(doc, 'VALUE2SECRET') },
      });
      (ctx.lookup(field) as PDFDict).set(PDFName.of('Kids'), ctx.obj([w]));
      acroForm(doc, [field]);
    }, 2);
    await goneOrRefused(bytes, ['VALUE2SECRET']);
  });
});

describe('HELD: attacks that were removed or refused', () => {
  it('page /Rotate 90 and /UserUnit 2: a link under the box only once rotated', async () => {
    const bytes = await file((doc, [page]) => {
      page!.node.set(PDFName.of('Rotate'), doc.context.obj(90));
      page!.node.set(PDFName.of('UserUnit'), doc.context.obj(2));
      annot(doc, page!, {
        Subtype: 'Link',
        Rect: [80, 695, 150, 710],
        A: { S: 'URI', URI: PDFString.of('ROTLINKSECRET') },
      });
    });
    // Rotated 90 clockwise, displayed (from top-left) x = user y, y = user x.
    const box = { x: 690 / 792, y: 65 / 612, width: 30 / 792, height: 140 / 612 };
    expect(await goneOrRefused(bytes, ['ROTLINKSECRET'], box)).toBe('removed');
  });

  it('the same annotation listed twice in /Annots', async () => {
    const bytes = await file((doc, [page]) => {
      const a = annot(doc, page!, {
        Subtype: 'Text',
        Rect: UNDER,
        Contents: PDFString.of('TWICESECRET'),
      });
      addToAnnots(page!, a);
    });
    expect(await goneOrRefused(bytes, ['TWICESECRET'])).toBe('removed');
  });

  it('the same annotation listed on two pages refuses', async () => {
    const bytes = await file((doc, [page, page2]) => {
      const a = annot(doc, page!, {
        Subtype: 'Text',
        Rect: UNDER,
        Contents: PDFString.of('TWOPAGESECRET'),
      });
      addToAnnots(page2!, a);
    }, 2);
    expect(await goneOrRefused(bytes, ['TWOPAGESECRET'])).toBe('refused');
  });

  it('a /Parent chain that loops', async () => {
    const bytes = await file((doc, [page]) => {
      const ctx = doc.context;
      const f = ctx.register(ctx.obj({ FT: 'Tx', T: PDFString.of('f') }));
      const g = ctx.register(ctx.obj({ T: PDFString.of('g'), Parent: f, Kids: [f] } as never));
      (ctx.lookup(f) as PDFDict).set(PDFName.of('Parent'), g);
      const w = annot(doc, page!, {
        Subtype: 'Widget',
        Parent: f,
        Rect: UNDER,
        Contents: PDFString.of('LOOPSECRET'),
      });
      (ctx.lookup(f) as PDFDict).set(PDFName.of('Kids'), ctx.obj([w]));
      acroForm(doc, [g]);
    });
    await goneOrRefused(bytes, ['LOOPSECRET']);
  });

  it('/Kids holding a non-dictionary', async () => {
    const bytes = await file((doc, [page]) => {
      const ctx = doc.context;
      const f = ctx.register(
        ctx.obj({ FT: 'Tx', T: PDFString.of('f'), V: PDFString.of('KIDSSECRET') }),
      );
      const w = annot(doc, page!, { Subtype: 'Widget', Parent: f, Rect: UNDER });
      (ctx.lookup(f) as PDFDict).set(
        PDFName.of('Kids'),
        ctx.obj([w, 5, null, PDFString.of('x')] as never),
      );
      acroForm(doc, [f]);
    });
    expect(await goneOrRefused(bytes, ['KIDSSECRET'])).toBe('refused');
  });

  it('/V as an indirect stream, /RV, FreeText /RC and /DS, /Contents on a widget and a link', async () => {
    const bytes = await file((doc, [page]) => {
      const ctx = doc.context;
      const v = ctx.register(ctx.stream(enc.encode('VSTREAMSECRET')));
      const f = ctx.register(
        ctx.obj({
          FT: 'Tx',
          T: PDFString.of('f'),
          V: v,
          RV: PDFString.of('<p>RVSECRET</p>'),
        } as never),
      );
      const w = annot(doc, page!, {
        Subtype: 'Widget',
        Parent: f,
        Rect: UNDER,
        Contents: PDFString.of('WCONTSECRET'),
      });
      (ctx.lookup(f) as PDFDict).set(PDFName.of('Kids'), ctx.obj([w]));
      acroForm(doc, [f]);
      annot(doc, page!, {
        Subtype: 'FreeText',
        Rect: UNDER,
        RC: ctx.register(ctx.stream(enc.encode('<body>RCSECRET</body>'))),
        DS: PDFString.of('font: DSSECRET'),
      });
      annot(doc, page!, { Subtype: 'Link', Rect: UNDER, Contents: PDFString.of('LCONTSECRET') });
    });
    expect(
      await goneOrRefused(bytes, [
        'VSTREAMSECRET',
        'RVSECRET',
        'WCONTSECRET',
        'RCSECRET',
        'DSSECRET',
        'LCONTSECRET',
      ]),
    ).toBe('refused'); // narrowed after this review: a widget or FreeText... any field needs a picture
  });

  it('/OpenAction naming the removed annotation (Rendition /AN), /OC on it', async () => {
    const bytes = await file((doc, [page]) => {
      const ctx = doc.context;
      const ocg = ctx.register(ctx.obj({ Type: 'OCG', Name: PDFString.of('layer') }));
      doc.catalog.set(
        PDFName.of('OCProperties'),
        ctx.obj({ OCGs: [ocg], D: { OFF: [ocg] } } as never),
      );
      const screen = annot(doc, page!, {
        Subtype: 'Screen',
        Rect: UNDER,
        OC: ocg,
        T: PDFString.of('SCREENSECRET'),
      });
      doc.catalog.set(
        PDFName.of('OpenAction'),
        ctx.obj({ S: 'Rendition', OP: 0, AN: screen } as never),
      );
    });
    // Narrowed after this review: media and other kinds need the picture way.
    expect(await goneOrRefused(bytes, ['SCREENSECRET'])).toBe('refused');
  });

  it("a pop-up's /Parent is a widget of a field with another widget outside the box", async () => {
    const bytes = await file((doc, [page]) => {
      const ctx = doc.context;
      const f = ctx.register(
        ctx.obj({ FT: 'Tx', T: PDFString.of('f'), V: PDFString.of('POPFIELDSECRET') }),
      );
      const w1 = annot(doc, page!, { Subtype: 'Widget', Parent: f, Rect: AWAY });
      const w2 = annot(doc, page!, { Subtype: 'Widget', Parent: f, Rect: [300, 300, 350, 320] });
      (ctx.lookup(f) as PDFDict).set(PDFName.of('Kids'), ctx.obj([w1, w2]));
      annot(doc, page!, { Subtype: 'Popup', Parent: w1, Rect: UNDER });
      acroForm(doc, [f]);
    });
    expect(await goneOrRefused(bytes, ['POPFIELDSECRET'])).toBe('refused');
  });

  it('a field reachable only through an older revision’s /AcroForm (/Prev)', async () => {
    const base = await file((doc, [page]) => {
      const ctx = doc.context;
      const f = ctx.register(
        ctx.obj({ FT: 'Tx', T: PDFString.of('f'), V: PDFString.of('PREVFIELDSECRET') }),
      );
      const w = annot(doc, page!, { Subtype: 'Widget', Parent: f, Rect: UNDER });
      (ctx.lookup(f) as PDFDict).set(PDFName.of('Kids'), ctx.obj([w]));
      acroForm(doc, [f]);
    });
    // New revision: the /AcroForm no longer lists the field; the widget still names it.
    const doc = await PDFDocument.load(base);
    const formRef = doc.catalog.get(PDFName.of('AcroForm')) as PDFRef;
    const text = new TextDecoder('latin1').decode(base);
    const prev = Number(/startxref\s+(\d+)/.exec(text.slice(text.lastIndexOf('startxref')))![1]);
    const size = doc.context.largestObjectNumber + 1;
    const obj = `${formRef.objectNumber} 0 obj\n<< /Fields [] >>\nendobj\n`;
    const off = String(base.length).padStart(10, '0');
    const tail = `xref\n${formRef.objectNumber} 1\n${off} 00000 n \ntrailer\n<< /Size ${size} /Root ${String(doc.context.trailerInfo.Root)} /Prev ${prev} >>\nstartxref\n${base.length + obj.length}\n%%EOF\n`;
    const bytes = new Uint8Array([...base, ...enc.encode(obj + tail)]);
    // Narrowed after this review: a widget under the box needs the picture way.
    await expect(redact(bytes)).rejects.toMatchObject({ code: 'invalid_input' });
  });
});

describe('DOCUMENTED LIMITS (shared objects stay): confirmed', () => {
  it("the page's /AA open action is the removed link's action: its URI stays", async () => {
    const bytes = await file((doc, [page]) => {
      const ctx = doc.context;
      const act = ctx.register(ctx.obj({ S: 'URI', URI: PDFString.of('PAGEAASECRET') }));
      annot(doc, page!, { Subtype: 'Link', Rect: UNDER, A: act });
      page!.node.set(PDFName.of('AA'), ctx.obj({ O: act }));
    });
    const out = await redact(bytes);
    const survived = (await rawText(out.bytes)).includes('PAGEAASECRET');
    expect(survived).toBe(true);
  });

  it('an attachment also listed in /Names /EmbeddedFiles stays', async () => {
    const bytes = await file((doc, [page]) => {
      const ctx = doc.context;
      const data = ctx.register(ctx.stream(enc.encode('EFSECRET'), { Type: 'EmbeddedFile' }));
      const fs = ctx.register(
        ctx.obj({ Type: 'Filespec', F: PDFString.of('a.txt'), EF: { F: data } } as never),
      );
      annot(doc, page!, { Subtype: 'FileAttachment', Rect: UNDER, FS: fs });
      doc.catalog.set(
        PDFName.of('Names'),
        ctx.obj({ EmbeddedFiles: { Names: [PDFString.of('a.txt'), fs] } } as never),
      );
    });
    // Narrowed after this review: an attachment under the box needs the picture way (which
    // drops the annotation; the file listed in /Names stays, as attachments are out of reach).
    await expect(redact(bytes)).rejects.toMatchObject({ code: 'invalid_input' });
  });
});
