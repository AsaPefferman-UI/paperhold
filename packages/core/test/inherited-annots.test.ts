// /Annots inherited from the page tree (review of #57, B1). pdf.js reads a page's annotations as
// an inheritable property (up the /Parent chain), pdf-lib and core only from the page itself.
// A link or comment on a /Pages node was shown by pdf.js under a text-only Redact box, unseen
// by core, and kept in the download. The first gate now refuses such a file for every removal.
import {
  PDFArray,
  type PDFDict,
  PDFDocument,
  PDFName,
  type PDFPage,
  PDFString,
  StandardFonts,
} from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { readersDisagree } from '../src/content/versions.ts';
import { runOp } from './run-op.ts';
import type { EditItem } from '../src/ops/edit.ts';
import type { InspectTextResult } from '../src/ops/inspect-text.ts';
import { noopCtx, openWithPdfjs } from './helpers.ts';

const enc = new TextEncoder();
const buf = (b: Uint8Array) => b.slice().buffer as ArrayBuffer;
const SECRET = 'BT /F1 14 Tf 72 700 Td (SECRET 4711) Tj ET';
const KEEP = 'BT /F1 14 Tf 72 500 Td (Keep this line) Tj ET';
// User space x 70..200, y 688..712.
const OVER_SECRET = { x: 70 / 612, y: 80 / 792, width: 130 / 612, height: 24 / 792 };
const UNDER = [80, 695, 150, 710];

async function file(build: (doc: PDFDocument, page: PDFPage) => void): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const ctx = doc.context;
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([612, 792]);
  page.node.set(PDFName.of('Contents'), ctx.register(ctx.stream(enc.encode(`${SECRET}\n${KEEP}`))));
  page.node.set(PDFName.of('Resources'), ctx.obj({ Font: { F1: font.ref } }) as PDFDict);
  build(doc, page);
  return doc.save({ useObjectStreams: false });
}

const link = (doc: PDFDocument) =>
  doc.context.register(
    doc.context.obj({
      Type: 'Annot',
      Subtype: 'Link',
      Rect: UNDER,
      A: { S: 'URI', URI: PDFString.of('https://example.invalid/INHERITED') },
    } as never),
  );
const comment = (doc: PDFDocument) =>
  doc.context.register(
    doc.context.obj({
      Type: 'Annot',
      Subtype: 'Square',
      Rect: UNDER,
      Contents: PDFString.of('INHERITEDCOMMENT'),
    } as never),
  );
const pagesRoot = (page: PDFPage) =>
  page.doc.context.lookup(page.node.get(PDFName.of('Parent'))) as PDFDict;

/** A link (or comment) only on the /Pages root. */
const inheritedLink = () =>
  file((doc, page) => pagesRoot(page).set(PDFName.of('Annots'), doc.context.obj([link(doc)])));
const inheritedComment = () =>
  file((doc, page) => pagesRoot(page).set(PDFName.of('Annots'), doc.context.obj([comment(doc)])));

const gate = async (bytes: Uint8Array) =>
  readersDisagree(bytes, (await PDFDocument.load(bytes, { updateMetadata: false })).context);

async function inspect(bytes: Uint8Array) {
  const out = await runOp('inspectText', { file: { name: 'in.pdf', bytes: buf(bytes) } }, noopCtx);
  return (out.data as InspectTextResult).pages;
}

async function edit(bytes: Uint8Array, edits: EditItem[]) {
  return runOp('edit', { file: { name: 'in.pdf', bytes: buf(bytes) }, images: [], edits }, noopCtx);
}

describe('/Annots inherited from the page tree', () => {
  it('pdf.js shows the inherited link on the page; pdf-lib and core see none', async () => {
    const bytes = await inheritedLink();
    const task = openWithPdfjs(bytes);
    const list = await (await (await task.promise).getPage(1)).getAnnotations();
    await task.destroy();
    expect(list.map((a) => a.url)).toEqual(['https://example.invalid/INHERITED']);
    const doc = await PDFDocument.load(bytes);
    expect(doc.getPage(0).node.get(PDFName.of('Annots'))).toBeUndefined();
  });

  it('the first gate refuses it, naming the page tree', async () => {
    expect(await gate(await inheritedLink())).toMatch(/inherits \/Annots from its page tree/);
    expect(await gate(await inheritedComment())).toMatch(/inherits \/Annots from its page tree/);
  });

  it('a text-only Redact box over the inherited link is refused', async () => {
    for (const bytes of [await inheritedLink(), await inheritedComment()]) {
      const info = await inspect(bytes);
      await expect(
        edit(bytes, [{ kind: 'redact', page: 0, hash: info[0]!.hash, ...OVER_SECRET }]),
      ).rejects.toMatchObject({ code: 'invalid_input' });
    }
  });

  it('so is removing text', async () => {
    const bytes = await inheritedLink();
    const info = await inspect(bytes);
    const edits: EditItem[] = [
      { kind: 'removeText', page: 0, hash: info[0]!.hash, runs: [info[0]!.runs[0]!.id] },
    ];
    await expect(edit(bytes, edits)).rejects.toMatchObject({ code: 'invalid_input' });
  });

  it('also when the page has /Annots of its own (emptying them would uncover the inherited)', async () => {
    const bytes = await file((doc, page) => {
      page.node.set(PDFName.of('Annots'), doc.context.obj([comment(doc)]));
      pagesRoot(page).set(PDFName.of('Annots'), doc.context.obj([link(doc)]));
    });
    expect(await gate(bytes)).toMatch(/inherits \/Annots from its page tree/);
  });

  it('also when /Parent leads outside the page tree, as pdf.js follows it', async () => {
    const bytes = await file((doc, page) => {
      const ctx = doc.context;
      const tree = pagesRoot(page);
      // The page's /Parent names a stand-in that holds /Annots and leads on to the real root.
      const standIn = ctx.register(
        ctx.obj({
          Type: 'Pages',
          Annots: [link(doc)],
          Parent: page.node.get(PDFName.of('Parent')),
        } as never),
      );
      page.node.set(PDFName.of('Parent'), standIn);
      expect(tree.get(PDFName.of('Kids'))).toBeInstanceOf(PDFArray);
    });
    expect(await gate(bytes)).toMatch(/inherits \/Annots from its page tree/);
  });

  it('a /Parent loop ends the walk as pdf.js ends it, and a page with only its own /Annots passes', async () => {
    const own = await file((doc, page) => {
      page.node.set(PDFName.of('Annots'), doc.context.obj([link(doc)]));
    });
    expect(await gate(own)).toBe(null);
    const loop = await file((doc, page) => {
      const root = pagesRoot(page);
      root.set(PDFName.of('Parent'), page.node.get(PDFName.of('Parent'))!);
    });
    expect(await gate(loop)).toBe(null);
  });
});
