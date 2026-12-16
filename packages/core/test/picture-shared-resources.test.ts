// Redact area: the independent review's attacks (ADR 0009, review gate). Each one built a page
// where the secret is visible under the box (checked by rendering it with pdf.js) and, before
// the fixes, came out of a successful redaction with the secret still in the file. Each now
// either removes the secret or refuses.
import { PDFDict, PDFDocument, PDFName, StandardFonts } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { runOp } from './run-op.ts';
import { READ_TWO_WAYS } from '../src/proof.ts';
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
        // Every top-level key of R, so pdf.js merges nothing from the page tree (the first
        // gate refuses a page that would take a key from it, review of #68).
        const r = ctx.lookup(resources) as PDFDict;
        p2.node.set(
          PDFName.of('Resources'),
          ctx.obj({
            Font: fonts,
            XObject: xobjects,
            ExtGState: r.get(PDFName.of('ExtGState')),
            ProcSet: r.get(PDFName.of('ProcSet')),
          } as never),
        );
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

// pdf-lib drops a stream's last byte 0x0D before "endstream" as a line end, so /Length is one
// more than what it read. Only plain Flate data complete without that byte is read (pdf.js
// stops at the deflate data's final block); anything else stays unreadable.
describe('content one byte shorter than its /Length', () => {
  const raw = (data: Uint8Array, filter: string) => {
    const head = `%PDF-1.7\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R >>\nendobj\n4 0 obj\n<< ${filter}/Length 5 0 R >>\nstream\n`;
    // An indirect /Length (as LibreOffice writes): pdf-lib reads to "endstream" and drops the
    // "\r\n" before it, though /Length counts the 0x0D as data.
    const tail = `\r\nendstream\nendobj\n5 0 obj\n${data.length + 1}\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n`;
    const out = new Uint8Array(head.length + data.length + tail.length);
    out.set(enc.encode(head), 0);
    out.set(data, head.length);
    out.set(enc.encode(tail), head.length + data.length);
    return out;
  };
  const read = async (bytes: Uint8Array) => {
    const { readContent } = await import('../src/content/page.ts');
    const doc = await PDFDocument.load(bytes);
    const c = readContent(doc.getPages()[0]!);
    return c.content === null ? c.refuse : new TextDecoder().decode(c.content);
  };
  const ops = 'BT /F1 12 Tf 72 700 Td (Hello) Tj ET';

  it('complete Flate data is read', async () => {
    const { zlibSync } = await import('fflate');
    expect(await read(raw(zlibSync(enc.encode(ops)), '/Filter /FlateDecode '))).toBe(ops);
  });

  it('Flate data cut inside the deflate data, and unfiltered content, are still refused', async () => {
    const { zlibSync } = await import('fflate');
    const z = zlibSync(enc.encode(ops));
    expect(await read(raw(z.subarray(0, z.length - 6), '/Filter /FlateDecode '))).toBe('malformed');
    expect(await read(raw(enc.encode(ops), ''))).toBe('malformed');
  });
});

// "Drawn by another page" is read from what it draws, through forms, Type 3 glyphs, tiling
// patterns and soft masks, each with its own resources (review of #66). Page 1 draws Im1 and
// SECRET 4711; page 2 shares one resources dictionary R with it.
describe('picture way: what another page draws, read from its content', () => {
  const B = { x: 0.1, y: 0.08, width: 0.5, height: 0.06 };
  const img = (doc: PDFDocument, marker: string) =>
    doc.context.register(
      doc.context.stream(enc.encode(marker.repeat(4)), {
        Type: 'XObject',
        Subtype: 'Image',
        Width: 4,
        Height: 4,
        ColorSpace: 'DeviceRGB',
        BitsPerComponent: 8,
      }),
    );
  /** `extra(doc, R, im1)` adds what page 2 draws with to R; page 2 runs `ops`. */
  async function shared(
    ops: string,
    extra: (doc: PDFDocument, R: PDFDict, im1: ReturnType<typeof img>) => void,
  ) {
    const doc = await PDFDocument.create();
    const ctx = doc.context;
    const font = (await doc.embedFont(StandardFonts.Helvetica)).ref;
    const im1 = img(doc, 'IMGSECRET!!!');
    const R = ctx.obj({ Font: { F1: font }, XObject: { Im1: im1 } }) as PDFDict;
    extra(doc, R, im1);
    const Rref = ctx.register(R);
    const p1 = doc.addPage([612, 792]);
    p1.node.set(
      PDFName.of('Contents'),
      ctx.register(
        ctx.stream(
          enc.encode('q 150 40 0 0 72 685 cm /Im1 Do Q BT /F1 14 Tf 72 600 Td (SECRET 4711) Tj ET'),
        ),
      ),
    );
    p1.node.set(PDFName.of('Resources'), Rref);
    const p2 = doc.addPage([612, 792]);
    p2.node.set(
      PDFName.of('Contents'),
      ctx.register(ctx.stream(enc.encode(`${ops} BT /F1 12 Tf 72 700 Td (Page two) Tj ET`))),
    );
    p2.node.set(PDFName.of('Resources'), Rref);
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
  const keeps = async (bytes: Uint8Array) => {
    const out = await pictured(bytes);
    expect(out.data.pictures).toEqual([0]);
    expect(await rawText(out.bytes)).toContain('IMGSECRET'); // page 2 draws it
    expect((await pageTexts(out.bytes))[1]).toContain('Page two');
    expect(await rawText(out.bytes)).not.toContain('SECRET 4711');
  };
  const form = (doc: PDFDocument, ops: string, extra: Record<string, unknown> = {}) =>
    doc.context.register(
      doc.context.stream(enc.encode(ops), {
        Type: 'XObject',
        Subtype: 'Form',
        BBox: [0, 0, 612, 792],
        ...extra,
      } as never),
    );

  it('an image page 2 draws through a tiling pattern stays', async () => {
    await keeps(
      await shared('/Pattern cs /P1 scn 0 0 100 100 re f', (doc, R, im1) => {
        R.set(
          PDFName.of('Pattern'),
          doc.context.obj({
            P1: doc.context.register(
              doc.context.stream(enc.encode('q 10 0 0 10 0 0 cm /Im Do Q'), {
                PatternType: 1,
                PaintType: 1,
                TilingType: 1,
                BBox: [0, 0, 10, 10],
                XStep: 10,
                YStep: 10,
                Resources: { XObject: { Im: im1 } },
              } as never),
            ),
          }),
        );
      }),
    );
  });

  it('an image page 2 draws in a soft mask group stays', async () => {
    await keeps(
      await shared('/GS2 gs 0 0 100 100 re f', (doc, R) => {
        R.set(
          PDFName.of('ExtGState'),
          doc.context.obj({
            GS2: {
              SMask: {
                S: 'Luminosity',
                G: form(doc, 'q 10 0 0 10 0 0 cm /Im1 Do Q', {
                  Group: { S: 'Transparency', CS: 'DeviceRGB' },
                }),
              },
            },
          }),
        );
      }),
    );
  });

  it('a Type 3 glyph without resources (borrowing page 2’s) is refused by the first gate', async () => {
    // pdf.js builds Type 3 glyphs once for the document, with the resources of the page that
    // loaded the font first, so this shape draws differently by page order: the first gate
    // refuses any removal from it (1.6.1, orderProblem), before the picture way reads it.
    const refused = pictured(
      await shared('BT /T3 20 Tf 72 300 Td (a) Tj ET', (doc, R) => {
        (doc.context.lookup(R.get(PDFName.of('Font'))) as PDFDict).set(
          PDFName.of('T3'),
          doc.context.obj({
            Type: 'Font',
            Subtype: 'Type3',
            FontBBox: [0, 0, 1000, 1000],
            FontMatrix: [0.001, 0, 0, 0.001, 0, 0],
            CharProcs: {
              a: doc.context.register(
                doc.context.stream(enc.encode('1000 0 d0 q 1000 0 0 1000 0 0 cm /Im1 Do Q')),
              ),
            },
            Encoding: { Type: 'Encoding', Differences: [97, 'a'] },
            FirstChar: 97,
            LastChar: 97,
            Widths: [1000],
          }),
        );
      }),
    );
    await expect(refused).rejects.toThrow(READ_TWO_WAYS);
  });

  it('a form with its own /Im1 does not keep page 1’s Im1', async () => {
    const bytes = await shared('/Fm Do', (doc, R) => {
      (doc.context.lookup(R.get(PDFName.of('XObject'))) as PDFDict).set(
        PDFName.of('Fm'),
        form(doc, 'q 10 0 0 10 0 0 cm /Im1 Do Q', {
          Resources: { XObject: { Im1: img(doc, 'OTHERIMG!!!!') } },
        }),
      );
    });
    const out = await pictured(bytes);
    const raw = await rawText(out.bytes);
    expect(raw).not.toContain('IMGSECRET');
    expect(raw).toContain('OTHERIMG');
  });

  it('page 2 content that can’t be read, sharing page 1’s image: refused', async () => {
    // A filter core doesn't decode: what page 2 draws can't be told, and it may draw Im1.
    const doc = await PDFDocument.load(await shared('', () => undefined));
    const c = doc.context.lookup(doc.getPages()[1]!.node.get(PDFName.of('Contents'))) as PDFDict;
    (c instanceof PDFDict ? c : (c as unknown as { dict: PDFDict }).dict).set(
      PDFName.of('Filter'),
      PDFName.of('LZWDecode'),
    );
    await expect(pictured(await doc.save({ useObjectStreams: false }))).rejects.toThrow(
      /shares images, fonts or other parts with a page that can’t be read/,
    );
  });
});
