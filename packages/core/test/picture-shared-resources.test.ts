// Redact area: the independent review's attacks (ADR 0009, review gate). Each one built a page
// where the secret is visible under the box (checked by rendering it with pdf.js) and, before
// the fixes, came out of a successful redaction with the secret still in the file. Each now
// either removes the secret or refuses.
import { PDFDict, PDFDocument, PDFName, StandardFonts } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { runOp } from '../src/dispatch.ts';
import type { EditItem, EditResult } from '../src/ops/edit.ts';
import type { InspectTextResult, PageTextInfo } from '../src/ops/inspect-text.ts';
import { noopCtx, pageTexts, renderPage } from './helpers.ts';
import { qpdf } from './qpdf.ts';

const enc = new TextEncoder();
const buf = (b: Uint8Array) => b.slice().buffer as ArrayBuffer;

async function inspect(bytes: Uint8Array): Promise<PageTextInfo[]> {
  const out = await runOp('inspectText', { file: { name: 'in.pdf', bytes: buf(bytes) } }, noopCtx);
  return (out.data as InspectTextResult).pages;
}
async function edit(bytes: Uint8Array, edits: EditItem[], images: ArrayBuffer[] = []) {
  const out = await runOp(
    'edit',
    { file: { name: 'in.pdf', bytes: buf(bytes) }, images, edits },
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
async function picture(
  bytes: Uint8Array,
  boxes: { x: number; y: number; width: number; height: number }[],
  dpi = 100,
  page = 1,
): Promise<ArrayBuffer> {
  const r = await renderPage(bytes, page, dpi / 72);
  const data = new Uint8ClampedArray(r.data);
  for (let i = 0; i < data.length; i += 4) {
    const a = data[i + 3]! / 255;
    for (let c = 0; c < 3; c++) data[i + c] = Math.round(data[i + c]! * a + 255 * (1 - a));
    data[i + 3] = 255;
  }
  const { createCanvas } = await import('@napi-rs/canvas');
  const canvas = createCanvas(r.width, r.height);
  const g = canvas.getContext('2d');
  const img = g.createImageData(r.width, r.height);
  img.data.set(data);
  g.putImageData(img, 0, 0);
  g.fillStyle = '#000000';
  for (const b of boxes) {
    const x1 = Math.floor(b.x * r.width);
    const y1 = Math.floor(b.y * r.height);
    g.fillRect(
      x1,
      y1,
      Math.ceil((b.x + b.width) * r.width) - x1,
      Math.ceil((b.y + b.height) * r.height) - y1,
    );
  }
  return new Uint8Array(await canvas.encode('png')).buffer as ArrayBuffer;
}
/** Darkest pixel (min of r,g,b) inside a fractional box of the rendered page. */

// LibreOffice (Impress, and Writer pages with transparent objects) gives the page tree node, the
// page and every transparency-group form one resources dictionary. Turning the page into a
// picture empties that dictionary of the old page's names, but the page tree node still points
// at it, and 1.6.0's leftover check counted the emptied dictionary as old content ("something
// only the old page drew is still in the file"). These cover the fix, and that it hides nothing.
describe('picture way: resources shared with the page tree and transparency groups', () => {
  const B = { x: 0.1, y: 0.08, width: 0.5, height: 0.06 };
  /** A stream whose bytes spell `marker`, so a surviving copy shows in the raw file. */
  const marked = (doc: PDFDocument, marker: string, dict: Record<string, unknown>) =>
    doc.context.register(doc.context.stream(enc.encode(marker.repeat(4)), dict as never));
  const image = (doc: PDFDocument, marker: string) =>
    marked(doc, marker, {
      Type: 'XObject',
      Subtype: 'Image',
      Width: 4,
      Height: 4,
      ColorSpace: 'DeviceRGB',
      BitsPerComponent: 8,
    });
  const content = (doc: PDFDocument, ops: string) =>
    doc.context.register(doc.context.stream(enc.encode(ops)));
  const PAGE1 =
    'q 150 40 0 0 72 685 cm /Im1 Do Q /GS1 gs /Tr1 Do BT /F1 14 Tf 72 600 Td (SECRET 4711) Tj ET';

  /**
   * LibreOffice's shape: one indirect resources dictionary R (with an indirect /Font map) on
   * the page tree node, on page 1 and as the /Resources of page 1's transparency form Tr1.
   * `mid`: R sits on an intermediate /Pages node instead, and page 1 has no /Resources.
   * `second`: a page 2 that draws "Page two" in F1 from R. `ownXObjects`: page 2 has its own
   * resources, sharing R's indirect /XObject dictionary and drawing Im2 from it. `junk`: R also
   * holds a stream under a key that is not a resource type.
   */
  async function file(o: {
    mid?: boolean;
    second?: boolean;
    ownXObjects?: boolean;
    junk?: boolean;
  }) {
    const doc = await PDFDocument.create();
    const ctx = doc.context;
    const font = (await doc.embedFont(StandardFonts.Helvetica)).ref;
    const fonts = ctx.register(ctx.obj({ F1: font }));
    const xobjects = ctx.register(ctx.obj({ Im1: image(doc, 'IMGSECRET!!!') }));
    const resources = ctx.register(
      ctx.obj({
        Font: fonts,
        XObject: xobjects,
        ExtGState: { GS1: ctx.register(ctx.obj({ CA: 0.6, ca: 0.6 })) },
        ProcSet: ['PDF', 'Text', 'ImageC'],
        ...(o.junk ? { Junk: marked(doc, 'JUNKSECRET!!', {}) } : {}),
      }),
    );
    const form = marked(doc, 'FORMSECRET', {
      Type: 'XObject',
      Subtype: 'Form',
      BBox: [0, 0, 612, 792],
      Resources: resources,
      Group: { S: 'Transparency', CS: 'DeviceRGB', K: true },
    });
    (ctx.lookup(xobjects) as PDFDict).set(PDFName.of('Tr1'), form);
    const p1 = doc.addPage([612, 792]);
    p1.node.set(PDFName.of('Contents'), content(doc, PAGE1));
    const root = ctx.lookup(p1.node.get(PDFName.of('Parent'))) as PDFDict;
    let p2: ReturnType<typeof doc.addPage> | undefined;
    if (o.second || o.ownXObjects) {
      p2 = doc.addPage([612, 792]);
      const draw = o.ownXObjects ? 'q 100 30 0 0 72 600 cm /Im2 Do Q ' : '';
      p2.node.set(
        PDFName.of('Contents'),
        content(doc, `${draw}BT /F1 12 Tf 72 700 Td (Page two) Tj ET`),
      );
      if (o.ownXObjects) {
        (ctx.lookup(xobjects) as PDFDict).set(PDFName.of('Im2'), image(doc, 'KEEPIMG!!!!!'));
        p2.node.set(PDFName.of('Resources'), ctx.obj({ Font: fonts, XObject: xobjects }));
      } else p2.node.set(PDFName.of('Resources'), resources);
    }
    if (o.mid) {
      // Root /Pages -> intermediate /Pages (holding R) -> page 1 (and page 2), no own /Resources.
      const kids = root.get(PDFName.of('Kids'));
      const midRef = ctx.register(
        ctx.obj({
          Type: 'Pages',
          Parent: ctx.getObjectRef(root) ?? root,
          Kids: kids,
          Count: p2 ? 2 : 1,
          Resources: resources,
        }),
      );
      root.set(PDFName.of('Kids'), ctx.obj([midRef]));
      for (const p of [p1, p2]) {
        if (!p) continue;
        p.node.set(PDFName.of('Parent'), midRef);
        if (p === p1) p.node.delete(PDFName.of('Resources'));
      }
    } else {
      p1.node.set(PDFName.of('Resources'), resources);
      root.set(PDFName.of('Resources'), resources);
    }
    return doc.save({ useObjectStreams: false });
  }

  const pictured = async (bytes: Uint8Array) => {
    const [info] = await inspect(bytes);
    return edit(
      bytes,
      [{ kind: 'redactPage', page: 0, hash: info!.hash, image: 0, boxes: [B] }],
      [await picture(bytes, [B])],
    );
  };

  it("LibreOffice's shape, one page: the page is pictured and nothing of it is left", async () => {
    const bytes = await file({});
    const raw = await rawText(bytes);
    for (const m of ['IMGSECRET', 'FORMSECRET', 'SECRET 4711']) expect(raw).toContain(m);
    const out = await pictured(bytes);
    expect(out.data.pictures).toEqual([0]);
    const after = await rawText(out.bytes);
    for (const m of ['IMGSECRET', 'FORMSECRET', 'SECRET 4711']) expect(after).not.toContain(m);
    expect((await pageTexts(out.bytes))[0]!.trim()).toBe('');
  });

  it('shared with page 2: what only page 1 drew is removed from the shared dictionary', async () => {
    const out = await pictured(await file({ second: true }));
    const after = await rawText(out.bytes);
    expect(after).not.toContain('IMGSECRET');
    expect(after).not.toContain('FORMSECRET');
    expect(after).not.toContain('SECRET 4711');
    expect((await pageTexts(out.bytes))[1]).toContain('Page two');
  });

  it("an indirect sub-dictionary shared with page 2's own resources keeps only page 2's image", async () => {
    const bytes = await file({ ownXObjects: true });
    const out = await pictured(bytes);
    const after = await rawText(out.bytes);
    expect(after).not.toContain('IMGSECRET');
    expect(after).not.toContain('FORMSECRET');
    expect(after).toContain('KEEPIMG');
    expect((await pageTexts(out.bytes))[1]).toContain('Page two');
  });

  it('inherited from an intermediate /Pages node, with and without a page 2', async () => {
    for (const second of [false, true]) {
      const out = await pictured(await file({ mid: true, second }));
      const after = await rawText(out.bytes);
      expect(after).not.toContain('IMGSECRET');
      expect(after).not.toContain('FORMSECRET');
      if (second) expect((await pageTexts(out.bytes))[1]).toContain('Page two');
    }
  });

  it('a stream under another key of the shared dictionary is still a leftover: refused', async () => {
    // Only dictionaries the pruning emptied are exempt; the stream stays reachable through the
    // page tree node, so the check must still refuse rather than keep it.
    await expect(pictured(await file({ junk: true }))).rejects.toThrow(
      /something only the old page drew is still in the file/,
    );
  });
});
