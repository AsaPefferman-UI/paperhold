// Redact area's text-only box on a page watermarked with the Watermark tool. pdf-lib wraps a
// page it draws on in "q" and "Q" streams; painting the box wraps the page again, with streams
// of the same bytes, and 1.6.0's check took those for old copies of the page.
import { PDFDocument, PDFName, StandardFonts } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { runOp } from '../src/dispatch.ts';
import type { InspectTextResult } from '../src/ops/inspect-text.ts';
import { noopCtx, pageTexts } from './helpers.ts';

const enc = new TextEncoder();
const buf = (b: Uint8Array) => b.slice().buffer as ArrayBuffer;
const SECRET =
  'BT /F1 14 Tf 72 700 Td (SECRET 4711) Tj ET BT /F1 14 Tf 72 500 Td (Keep this) Tj ET';

async function page(
  extra?: (doc: PDFDocument, content: ReturnType<PDFDocument['context']['register']>) => void,
) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const p = doc.addPage([612, 792]);
  const content = doc.context.register(doc.context.stream(enc.encode(SECRET)));
  p.node.set(PDFName.of('Contents'), content);
  p.node.set(PDFName.of('Resources'), doc.context.obj({ Font: { F1: font.ref } }));
  extra?.(doc, content);
  return doc.save();
}
async function watermarked(bytes: Uint8Array) {
  const out = await runOp(
    'watermark',
    {
      file: { name: 'in.pdf', bytes: buf(bytes) },
      text: 'CONFIDENTIAL',
      fontSize: 48,
      opacity: 0.3,
      angle: 45,
      color: 'gray',
    },
    noopCtx,
  );
  return out.files[0]!.bytes;
}
async function redactSecret(bytes: Uint8Array) {
  const file = { name: 'in.pdf', bytes: buf(bytes) };
  const info = ((await runOp('inspectText', { file }, noopCtx)).data as InspectTextResult)
    .pages[0]!;
  const run = info.runs.find((r) => r.box.y < 0.15 && Math.abs(r.size - 14) < 0.01)!; // SECRET, at 700 pt
  const b = run.box;
  const out = await runOp(
    'edit',
    {
      file,
      images: [],
      edits: [
        {
          kind: 'redact',
          page: 0,
          hash: info.hash,
          x: b.x - 0.002,
          y: b.y - 0.002,
          width: b.width + 0.004,
          height: b.height + 0.004,
        },
      ],
    },
    noopCtx,
  );
  return out.files[0]!.bytes;
}

describe('Redact area on a watermarked page', () => {
  it('the box is painted and the line removed; the watermark stays', async () => {
    const bytes = await watermarked(await page());
    const out = await redactSecret(bytes);
    const [text] = await pageTexts(out);
    expect(text).not.toContain('SECRET');
    expect(text).toContain('Keep this');
    expect(text).toContain('CONFIDENTIAL');
  });

  it('a real copy of the old content kept elsewhere in the file is still refused', async () => {
    // The page's content stream is also a form's (an annotation appearance's) content.
    const bytes = await watermarked(
      await page((doc) => {
        const ap = doc.context.register(
          doc.context.stream(enc.encode(SECRET), {
            Type: 'XObject',
            Subtype: 'Form',
            BBox: [0, 0, 612, 792],
          }),
        );
        const annot = doc.context.register(
          doc.context.obj({
            Type: 'Annot',
            Subtype: 'Stamp',
            Rect: [400, 400, 500, 500],
            AP: { N: ap },
          }),
        );
        doc.getPages()[0]!.node.set(PDFName.of('Annots'), doc.context.obj([annot]));
      }),
    );
    await expect(redactSecret(bytes)).rejects.toThrow(
      /an old copy of the page is still in the file/,
    );
  });

  /**
   * A page drawn as [prefix, the secret line, "Q"], with a stamp whose appearance holds a
   * byte-identical copy of the prefix stream.
   */
  async function wrapped(prefix: string) {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const ctx = doc.context;
    const p = doc.addPage([612, 792]);
    const part = (ops: string) => ctx.register(ctx.stream(enc.encode(ops)));
    p.node.set(PDFName.of('Contents'), ctx.obj([part(prefix), part(SECRET), part('Q')]));
    p.node.set(
      PDFName.of('Resources'),
      ctx.obj({ Font: { F1: font.ref }, ExtGState: { GS0: { ca: 1 } } }),
    );
    const ap = ctx.register(
      ctx.stream(enc.encode(prefix), {
        Type: 'XObject',
        Subtype: 'Form',
        BBox: [0, 0, 10, 10],
        Resources: { ExtGState: { GS0: { ca: 1 } } },
      }),
    );
    const annot = ctx.register(
      ctx.obj({ Type: 'Annot', Subtype: 'Stamp', Rect: [400, 400, 410, 410], AP: { N: ap } }),
    );
    p.node.set(PDFName.of('Annots'), ctx.obj([annot]));
    return doc.save();
  }

  it('a copy of an old stream that holds nothing removed is no copy of what goes', async () => {
    // Only the old streams a cut overlaps are forbidden: the prefix stays on the page as it was.
    for (const prefix of ['q /GS0 gs', 'q 1 0 0 1 0 0 cm', 'q\n0 g', 'q', 'q % saved\n']) {
      const out = await redactSecret(await wrapped(prefix));
      const [text] = await pageTexts(out);
      expect(text, prefix).not.toContain('SECRET');
      expect(text, prefix).toContain('Keep this');
      expect(new TextDecoder('latin1').decode(out), prefix).not.toContain('SECRET 4711');
    }
  });

  it('a copy of the old stream the removed line was in, alone or inside another, is refused', async () => {
    // The whole old stream (the secret line and the kept one), alone or with more around it.
    for (const copy of [SECRET, `q\n${SECRET}`, `0 g ${SECRET} Q`]) {
      const doc = await PDFDocument.load(await wrapped('q'));
      const ctx = doc.context;
      const ap = ctx.register(
        ctx.stream(enc.encode(copy), { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 10, 10] }),
      );
      const annot = ctx.register(
        ctx.obj({ Type: 'Annot', Subtype: 'Stamp', Rect: [0, 0, 10, 10], AP: { N: ap } }),
      );
      doc.getPages()[0]!.node.set(PDFName.of('Annots'), ctx.obj([annot]));
      await expect(redactSecret(await doc.save()), copy).rejects.toThrow(
        /an old copy of the page is still in the file/,
      );
    }
  });
});
