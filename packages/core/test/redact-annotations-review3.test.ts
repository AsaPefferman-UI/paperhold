// Third independent review of ADR 0009 amendment 1 (annotations under a text-only redaction
// box), after the scope was narrowed to links and standalone comments. Each attack puts a secret
// where an annotation under the box carries it, redacts the text-only way, and requires a refusal
// or saved bytes (qpdf, streams uncompressed) without it. Helpers are copied from the earlier
// review files.
import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFName,
  type PDFPage,
  PDFRef,
  PDFString,
  PDFHexString,
  StandardFonts,
} from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { runOp } from '../src/dispatch.ts';
import {
  annotationsUnder,
  padRect,
  removeAnnotations,
  verifyAnnotationsGone,
} from '../src/content/redact.ts';
import { sweepUnreachable } from '../src/content/remove.ts';
import type { EditItem, EditResult } from '../src/ops/edit.ts';
import type { InspectTextResult, PageTextInfo } from '../src/ops/inspect-text.ts';
import { noopCtx, openWithPdfjs } from './helpers.ts';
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

function formXObject(doc: PDFDocument, content: string, resources: Record<string, unknown> = {}) {
  const ctx = doc.context;
  return ctx.register(
    ctx.stream(enc.encode(content), {
      Type: 'XObject',
      Subtype: 'Form',
      BBox: [0, 0, 70, 15],
      Resources: resources,
    } as never),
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

/** pdf.js's view of page 1's annotations: subtype, rect and link URL. */
async function pdfjsAnnots(bytes: Uint8Array) {
  const task = openWithPdfjs(bytes);
  const doc = await task.promise;
  const list = await (await doc.getPage(1)).getAnnotations();
  await task.destroy();
  return list.map((a: { subtype: string; rect: number[]; url?: string; unsafeUrl?: string }) => ({
    subtype: a.subtype,
    rect: a.rect,
    url: a.unsafeUrl ?? a.url,
  }));
}

const overlapsUnder = (r: number[]) =>
  r[0]! < UNDER[2]! && UNDER[0]! < r[2]! && r[1]! < UNDER[3]! && UNDER[1]! < r[3]!;

describe('BREAKS: a secret survives a text-only redaction the op accepted', () => {
  it('R3-B1: /Annots names the link with a wrong generation; pdf.js still shows it under the box', async () => {
    // pdf-lib's lookup is exact on the generation, so pageAnnotations sees `N 3 R` as dangling
    // ("a dangling reference is nothing") and plans nothing. pdf.js ignores the generation of an
    // object kept in an object stream (fetchCompressed never compares ref.gen), and the op always
    // saves with object streams, so in the saved file pdf.js resolves `N 3 R` to the link: it is
    // on the page, under the box, with its URI. The structure tree's OBJR (`N 0 R`, as a tagged
    // file has) keeps the object reachable, so the sweep keeps it; the value check excludes the
    // URI because "the rest of the file still holds" it. Every check passes.
    const bytes = await file(
      (doc, [page]) => {
        const ctx = doc.context;
        const link = annot(
          doc,
          page!,
          {
            Subtype: 'Link',
            Rect: UNDER,
            StructParent: 0,
            A: { S: 'URI', URI: PDFString.of('https://example.invalid/GENSECRET') },
          },
          false,
        );
        page!.node.set(PDFName.of('Annots'), ctx.obj([PDFRef.of(link.objectNumber, 3)]));
        const elem = ctx.register(
          ctx.obj({
            Type: 'StructElem',
            S: 'Link',
            K: [{ Type: 'OBJR', Obj: link, Pg: page!.ref }],
          } as never),
        );
        doc.catalog.set(
          PDFName.of('StructTreeRoot'),
          ctx.register(
            ctx.obj({
              Type: 'StructTreeRoot',
              K: [elem],
              ParentTree: { Nums: [0, elem] },
            } as never),
          ),
        );
      },
      1,
      true,
    );
    // The input: pdf.js shows the link under the box.
    const before = await pdfjsAnnots(bytes);
    expect(before.some((a) => a.subtype === 'Link' && overlapsUnder(a.rect))).toBe(true);
    const out = await redact(bytes); // accepted
    const after = await pdfjsAnnots(out.bytes);
    // Documents the break: the link is still under the box in the saved file, URI and all.
    const left = after.filter((a) => a.subtype === 'Link' && overlapsUnder(a.rect));
    expect(left, `pdf.js still shows ${JSON.stringify(left)}`).toEqual([]);
    expect(await rawText(out.bytes)).not.toContain('GENSECRET');
  });

  it('R3-B1b: the same with a plain (uncompressed) input object: the op keeps it and the output resolves it', async () => {
    const bytes = await file((doc, [page]) => {
      const ctx = doc.context;
      const link = annot(
        doc,
        page!,
        {
          Subtype: 'Link',
          Rect: UNDER,
          StructParent: 0,
          A: { S: 'URI', URI: PDFString.of('https://example.invalid/GENSECRET') },
        },
        false,
      );
      page!.node.set(PDFName.of('Annots'), ctx.obj([PDFRef.of(link.objectNumber, 3)]));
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
    await goneOrRefused(bytes, ['GENSECRET']);
  });
});

describe('HOLDS: what a standalone link or comment leads to goes with it', () => {
  it('link actions: JavaScript string and stream, /Next chain, Launch, GoToR with an embedded file, /AA, /PA', async () => {
    const bytes = await file((doc, [page]) => {
      const ctx = doc.context;
      const js = ctx.register(ctx.stream(enc.encode('app.alert("JSSTREAMSECRET")')));
      const ef = ctx.register(ctx.stream(enc.encode('EMBEDDEDSECRET'), { Type: 'EmbeddedFile' }));
      annot(doc, page!, {
        Subtype: 'Link',
        Rect: UNDER,
        A: {
          S: 'JavaScript',
          JS: PDFString.of('app.alert("JSSTRINGSECRET")'),
          Next: [
            { S: 'JavaScript', JS: js },
            {
              S: 'Launch',
              F: PDFString.of('LAUNCHSECRET.exe'),
              Win: { F: PDFString.of('WINSECRET') },
            },
            {
              S: 'GoToR',
              F: { Type: 'Filespec', F: PDFString.of('GOTORSECRET.pdf'), EF: { F: ef } },
              D: [0, 'Fit'],
            },
          ],
        },
        AA: { E: { S: 'URI', URI: PDFString.of('https://example.invalid/AASECRET') } },
        PA: { S: 'URI', URI: PDFString.of('https://example.invalid/PASECRET') },
        NM: PDFString.of('NMSECRET'),
        Contents: PDFString.of('LINKCONTENTSSECRET'),
      });
    });
    expect(
      await goneOrRefused(bytes, [
        'JSSTRINGSECRET',
        'JSSTREAMSECRET',
        'LAUNCHSECRET',
        'WINSECRET',
        'GOTORSECRET',
        'EMBEDDEDSECRET',
        'AASECRET',
        'PASECRET',
        'NMSECRET',
        'LINKCONTENTSSECRET',
      ]),
    ).toBe('removed');
  });

  it('comment appearance: form XObject whose resources hold a nested form, an image and a font with the secret', async () => {
    const bytes = await file((doc, [page]) => {
      const ctx = doc.context;
      const inner = formXObject(doc, 'BT /H 9 Tf (NESTEDFORMSECRET) Tj ET', {
        Font: { H: ctx.obj({ Type: 'Font', Subtype: 'Type1', BaseFont: 'Helvetica' }) },
      });
      const img = ctx.register(
        ctx.stream(enc.encode('IMAGEBYTESSECRET'), {
          Type: 'XObject',
          Subtype: 'Image',
          Width: 4,
          Height: 4,
          ColorSpace: 'DeviceGray',
          BitsPerComponent: 8,
        } as never),
      );
      const ap = formXObject(doc, '/Fm1 Do /Im1 Do', { XObject: { Fm1: inner, Im1: img } });
      annot(doc, page!, {
        Subtype: 'FreeText',
        Rect: UNDER,
        AP: { N: ap },
        RC: PDFString.of('<body><p>RCSECRET</p></body>'),
        DS: PDFString.of('font: DSSECRET'),
        T: PDFString.of('AUTHORSECRET'),
        Subj: PDFString.of('SUBJSECRET'),
        NM: PDFString.of('NMSECRET'),
        Contents: PDFHexString.fromText('UTF16SECRET'),
      });
    });
    expect(
      await goneOrRefused(bytes, [
        'NESTEDFORMSECRET',
        'IMAGEBYTESSECRET',
        'RCSECRET',
        'DSSECRET',
        'AUTHORSECRET',
        'SUBJSECRET',
        'NMSECRET',
      ]),
    ).toBe('removed');
  });

  it("the second review's FreeText /RC /DS and link /Contents case, without the widget it was bundled with", async () => {
    // review2's combined test became "refused" because a widget was in it; this keeps the
    // FreeText and link part covered on the accepted path.
    const bytes = await file((doc, [page]) => {
      const ctx = doc.context;
      annot(doc, page!, {
        Subtype: 'FreeText',
        Rect: UNDER,
        RC: ctx.register(ctx.stream(enc.encode('<body>RCSTREAMSECRET</body>'))),
        DS: PDFString.of('font: DSSECRET'),
      });
      annot(doc, page!, { Subtype: 'Link', Rect: UNDER, Contents: PDFString.of('LCONTSECRET') });
    });
    expect(await goneOrRefused(bytes, ['RCSTREAMSECRET', 'DSSECRET', 'LCONTSECRET'])).toBe(
      'removed',
    );
  });

  it('a tagged link whose element /K holds both text MCIDs and the OBJR, with /ActualText', async () => {
    const bytes = await file((doc, [page]) => {
      const ctx = doc.context;
      page!.node.set(
        PDFName.of('Contents'),
        ctx.register(ctx.stream(enc.encode(`/Link <</MCID 0>> BDC ${SECRET} EMC\n${KEEP}`))),
      );
      const link = annot(doc, page!, {
        Subtype: 'Link',
        Rect: UNDER,
        StructParent: 1,
        A: { S: 'URI', URI: PDFString.of('https://example.invalid/MIXEDURI') },
      });
      const elem = ctx.register(
        ctx.obj({
          Type: 'StructElem',
          S: 'Link',
          Pg: page!.ref,
          ActualText: PDFString.of('MIXEDACTUALSECRET'),
          K: [0, { Type: 'OBJR', Obj: link, Pg: page!.ref }],
        } as never),
      );
      page!.node.set(PDFName.of('StructParents'), ctx.obj(0));
      doc.catalog.set(
        PDFName.of('StructTreeRoot'),
        ctx.register(
          ctx.obj({
            Type: 'StructTreeRoot',
            K: [elem],
            ParentTree: { Nums: [0, [elem], 1, elem] },
          } as never),
        ),
      );
    });
    await goneOrRefused(bytes, ['MIXEDURI', 'MIXEDACTUALSECRET']);
  });

  it('a tagged link without MCIDs: /Alt, /E, /T and the attribute-free element', async () => {
    const bytes = await file((doc, [page]) => {
      const ctx = doc.context;
      const link = annot(doc, page!, {
        Subtype: 'Link',
        Rect: UNDER,
        StructParent: 0,
        A: { S: 'URI', URI: PDFString.of('https://example.invalid/TAGURI') },
      });
      const objr = ctx.register(ctx.obj({ Type: 'OBJR', Obj: link } as never));
      const elem = ctx.register(
        ctx.obj({
          Type: 'StructElem',
          S: 'Link',
          Alt: PDFString.of('ALTSECRET'),
          E: PDFString.of('EXPANSIONSECRET'),
          T: PDFString.of('TITLESECRET'),
          K: objr,
        } as never),
      );
      doc.catalog.set(
        PDFName.of('StructTreeRoot'),
        ctx.register(
          ctx.obj({ Type: 'StructTreeRoot', K: elem, ParentTree: { Nums: [0, elem] } } as never),
        ),
      );
    });
    expect(
      await goneOrRefused(bytes, ['TAGURI', 'ALTSECRET', 'EXPANSIONSECRET', 'TITLESECRET']),
    ).toBe('removed');
  });

  it('Caret and Ink comments go; their contents with them', async () => {
    const bytes = await file((doc, [page]) => {
      annot(doc, page!, { Subtype: 'Caret', Rect: UNDER, Contents: PDFString.of('CARETSECRET') });
      annot(doc, page!, {
        Subtype: 'Ink',
        Rect: UNDER,
        InkList: [[81, 700, 120, 705]],
        Contents: PDFString.of('INKSECRET'),
      });
    });
    expect(await goneOrRefused(bytes, ['CARETSECRET', 'INKSECRET'])).toBe('removed');
  });

  it('a /Subtype name written with # escapes (/L#69nk) is a link to pdf.js and to the op', async () => {
    const bytes = await file((doc, [page]) => {
      annot(doc, page!, {
        Subtype: PDFName.of('L#69nk'),
        Rect: UNDER,
        A: { S: 'URI', URI: PDFString.of('https://example.invalid/ESCAPEDSECRET') },
      });
    });
    await goneOrRefused(bytes, ['ESCAPEDSECRET']);
  });
});

describe('HOLDS: refused kinds', () => {
  for (const [name, extra] of [
    ['Sound with an audio stream', { Subtype: 'Sound' }],
    ['FileAttachment', { Subtype: 'FileAttachment' }],
    ['an unknown subtype', { Subtype: 'Linkish' }],
    ['Popup alone', { Subtype: 'Popup' }],
    ['a link with a /Parent that is a dictionary without /Subtype', { Subtype: 'Link' }],
  ] as const) {
    it(`${name} is refused`, async () => {
      const bytes = await file((doc, [page]) => {
        const ctx = doc.context;
        const data = ctx.register(ctx.stream(enc.encode('KINDSECRET'), { R: 8000 } as never));
        const fields: Record<string, unknown> = {
          ...extra,
          Rect: UNDER,
          Contents: PDFString.of('KINDSECRET'),
        };
        if (name.startsWith('Sound')) fields.Sound = data;
        if (name.startsWith('FileAttachment'))
          fields.FS = { Type: 'Filespec', F: PDFString.of('x'), EF: { F: data } };
        if (name.startsWith('a link with'))
          fields.Parent = ctx.register(ctx.obj({ T: PDFString.of('grp') } as never));
        annot(doc, page!, fields);
      });
      expect(await goneOrRefused(bytes, ['KINDSECRET'])).toBe('refused');
    });
  }
});

describe('VALUE CHECK: what it compares (unit level, doctored output)', () => {
  async function removed(uri: string) {
    const bytes = await file((doc, [page]) => {
      annot(doc, page!, { Subtype: 'Link', Rect: UNDER, A: { S: 'URI', URI: PDFString.of(uri) } });
    });
    const doc = await PDFDocument.load(bytes);
    const page = doc.getPages()[0]!;
    const areas = [padRect([70, 690, 200, 714], 1)];
    const plan = annotationsUnder(doc, page, areas);
    expect(plan.locked).toBe(null);
    const r = removeAnnotations(doc, page, 0, plan, areas);
    sweepUnreachable(doc.context);
    return { doc, r };
  }
  const check = async (doc: PDFDocument, r: ReturnType<typeof removeAnnotations>) => {
    const out = await PDFDocument.load(await doc.save({ useObjectStreams: true }));
    try {
      verifyAnnotationsGone(out, r);
      return 'passed';
    } catch {
      return 'caught';
    }
  };

  it('control: the exact string, re-encoded as UTF-16BE hex, is caught', async () => {
    const { doc, r } = await removed('UNITSECRET');
    doc.catalog.set(PDFName.of('X'), PDFHexString.fromText('UNITSECRET'));
    expect(await check(doc, r)).toBe('caught');
  });

  it('blind spot: the same words as a name, inside a longer string, split in two, or in a content stream', async () => {
    const { doc, r } = await removed('UNITSECRET');
    const ctx = doc.context;
    doc.catalog.set(PDFName.of('N'), PDFName.of('UNITSECRET'));
    doc.catalog.set(PDFName.of('S'), PDFString.of('see UNITSECRET here'));
    doc.catalog.set(PDFName.of('P'), ctx.obj([PDFString.of('UNIT'), PDFString.of('SECRET')]));
    doc.catalog.set(PDFName.of('C'), ctx.register(ctx.stream(enc.encode('(UNITSECRET) Tj'))));
    // Not a leak by itself (the op did not write these); it shows the check is whole-value
    // equality on strings and streams, not "a copy ... under any encoding".
    expect(await check(doc, r)).toBe('passed');
  });

  it('blind spot: a value the rest of the file holds (an unrelated kept link) is excluded from the scan', async () => {
    // A link away from the box holds the same URI. The link is removed correctly here; but the
    // exclusion means the check would also pass if the link itself were kept (see R3-B1).
    const bytes = await file((doc, [page]) => {
      annot(doc, page!, {
        Subtype: 'Link',
        Rect: UNDER,
        A: { S: 'URI', URI: PDFString.of('https://example.invalid/INFOSECRET') },
      });
      // An unrelated kept link, away from the box, runs the same address.
      annot(doc, page!, {
        Subtype: 'Link',
        Rect: AWAY,
        A: { S: 'URI', URI: PDFString.of('https://example.invalid/INFOSECRET') },
      });
    });
    const out = await redact(bytes);
    const after = await pdfjsAnnots(out.bytes);
    expect(after.filter((a) => a.subtype === 'Link' && overlapsUnder(a.rect))).toEqual([]);
    // The copy in the kept link stays, as the ADR says other places are not touched.
    expect(await rawText(out.bytes)).toContain('INFOSECRET');
  });
});
