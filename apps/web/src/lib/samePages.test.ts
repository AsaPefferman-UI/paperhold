import { PDFDict, PDFDocument, PDFName, PDFString, StandardFonts } from 'pdf-lib';
import { getDocument, type PDFDocumentProxy } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { describe, expect, it } from 'vitest';
import { changedPages } from './samePages.ts';

const enc = new TextEncoder();

/**
 * Two pages sharing one resources dictionary (LibreOffice's shape): a font, an image, a graphics
 * state, and colour space CS0, an Indexed space whose base is CS1. Page 1 writes "SECRET"; page 2
 * writes, draws the image and fills in CS0.
 */
async function file(change?: (doc: PDFDocument, r: PDFDict) => void): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const ctx = doc.context;
  // Not Helvetica: pdf.js draws a missing font as Helvetica, so losing that one changes nothing.
  const font = (await doc.embedFont(StandardFonts.Courier)).ref;
  const image = ctx.register(
    ctx.stream(new Uint8Array([255, 0, 0, 0, 0, 255, 0, 255, 0, 255, 255, 255]), {
      Type: 'XObject',
      Subtype: 'Image',
      Width: 2,
      Height: 2,
      ColorSpace: 'DeviceRGB',
      BitsPerComponent: 8,
    }),
  );
  const rRef = ctx.register(
    ctx.obj({
      Font: ctx.register(ctx.obj({ F1: font })),
      XObject: ctx.register(ctx.obj({ Im1: image })),
      ExtGState: ctx.register(ctx.obj({ GS1: ctx.register(ctx.obj({ ca: 0.5 })) })),
      ColorSpace: ctx.register(
        ctx.obj({
          CS0: ctx.register(
            ctx.obj(['Indexed', 'CS1', 1, PDFString.of('\xff\x00\x00\x00\xff\x00')]),
          ),
          CS1: ctx.register(ctx.obj(['CalRGB', { WhitePoint: [0.9505, 1, 1.089] }])),
        }),
      ),
    }),
  );
  const pages = [
    'BT /F1 14 Tf 72 700 Td (SECRET) Tj ET',
    'BT /F1 12 Tf 72 700 Td (Page two) Tj ET q 100 0 0 100 72 400 cm /Im1 Do Q /GS1 gs /CS0 cs 1 sc 72 200 100 100 re f',
  ];
  for (const ops of pages) {
    const page = doc.addPage([612, 792]);
    page.node.set(PDFName.of('Contents'), ctx.register(ctx.stream(enc.encode(ops))));
    page.node.set(PDFName.of('Resources'), rRef);
  }
  change?.(doc, ctx.lookup(rRef, PDFDict));
  return doc.save();
}
const open = (bytes: Uint8Array): Promise<PDFDocumentProxy> =>
  getDocument({ data: bytes.slice(), verbosity: 0 }).promise;
const sub = (doc: PDFDocument, r: PDFDict, kind: string) =>
  doc.context.lookup(r.get(PDFName.of(kind)), PDFDict);

async function changed(change: (doc: PDFDocument, r: PDFDict) => void): Promise<number[]> {
  const a = await open(await file());
  const b = await open(await file(change));
  try {
    return await changedPages(a, b, [1]);
  } finally {
    await a.loadingTask.destroy();
    await b.loadingTask.destroy();
  }
}

describe('changedPages: other pages drawn before and after', () => {
  it('the same file: nothing changed', async () => {
    expect(await changed(() => {})).toEqual([]);
  });

  it('page 1 changed, so fonts and images load in another order: page 2 is the same', async () => {
    expect(
      await changed((doc) => {
        const p1 = doc.getPages()[0]!;
        p1.node.set(
          PDFName.of('Contents'),
          doc.context.register(doc.context.stream(enc.encode('0 0 1 rg 10 10 50 50 re f'))),
        );
        p1.node.set(PDFName.of('Resources'), doc.context.obj({}));
      }),
    ).toEqual([]);
  });

  it.each([
    ['its image', 'XObject', 'Im1'],
    ['its font', 'Font', 'F1'],
    ['its graphics state', 'ExtGState', 'GS1'],
    ['the base of its Indexed colour space', 'ColorSpace', 'CS1'],
  ])('page 2 lost %s: changed', async (_what, kind, name) => {
    expect(await changed((doc, r) => sub(doc, r, kind).delete(PDFName.of(name)))).toEqual([1]);
  });

  it('a page the other file lacks counts as changed', async () => {
    const a = await open(await file());
    const one = await PDFDocument.create();
    one.addPage();
    const b = await open(await one.save());
    try {
      expect(await changedPages(a, b, [1])).toEqual([1]);
    } finally {
      await a.loadingTask.destroy();
      await b.loadingTask.destroy();
    }
  });
});
