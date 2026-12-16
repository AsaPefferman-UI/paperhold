// Redact area, third independent review: places where core (pdf-lib and its own content
// reader) and pdf.js read a file differently. Each built a page where pdf.js draws the secret
// under the box while core's checks passed with it still in the file. Each now refuses, or
// removes it. The editor also checks with pdf.js's own pixels (see Edit.tsx go()).
import { describe, expect, it } from 'vitest';
import { runOp } from './run-op.ts';
import type { EditArgs, EditItem, EditResult } from '../src/ops/edit.ts';
import type { InspectTextResult, PageTextInfo } from '../src/ops/inspect-text.ts';
import { noopCtx, pageTexts, renderPage } from './helpers.ts';
import { qpdf } from './qpdf.ts';

const buf = (b: Uint8Array) => b.slice().buffer as ArrayBuffer;
const latin = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));

async function inspect(bytes: Uint8Array): Promise<PageTextInfo[]> {
  const out = await runOp('inspectText', { file: { name: 'in.pdf', bytes: buf(bytes) } }, noopCtx);
  return (out.data as InspectTextResult).pages;
}
async function edit(
  bytes: Uint8Array,
  edits: EditItem[],
  images: ArrayBuffer[] = [],
  pages?: EditArgs['pages'],
) {
  const out = await runOp(
    'edit',
    { file: { name: 'in.pdf', bytes: buf(bytes) }, images, edits, ...(pages ? { pages } : {}) },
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
const box = (x1: number, y1: number, x2: number, y2: number) => ({
  x: x1 / 612,
  y: (792 - y2) / 792,
  width: (x2 - x1) / 612,
  height: (y2 - y1) / 792,
});
async function darkest(bytes: Uint8Array, b: ReturnType<typeof box>, page = 1) {
  const r = await renderPage(bytes, page, 1);
  let min = 255;
  for (let y = Math.ceil(b.y * r.height); y < Math.floor((b.y + b.height) * r.height); y++) {
    for (let x = Math.ceil(b.x * r.width); x < Math.floor((b.x + b.width) * r.width); x++) {
      const i = (y * r.width + x) * 4;
      const a = r.data[i + 3]! / 255;
      const v = Math.min(r.data[i]!, r.data[i + 1]!, r.data[i + 2]!) * a + 255 * (1 - a);
      min = Math.min(min, v);
    }
  }
  return min;
}

/** A hand-written PDF: objects given as strings (body after "N 0 obj"), with a correct xref. */
function rawPdf(objects: string[]): Uint8Array {
  let out = '%PDF-1.7\n%\xe2\xe3\xcf\xd3\n';
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const o of offsets) out += `${String(o).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return latin(out);
}

const IMG = 'IMGSECRET!!!'.repeat(4); // 4x4 RGB, dark-ish greys

describe('review 3: parser differentials', () => {
  it('refuses content whose /Length is longer than what pdf-lib read (a fake endstream)', async () => {
    const content =
      'BT /F1 12 Tf 72 750 Td (Header) Tj ET\n% endstream\nq 150 0 0 40 300 685 cm /Im1 Do Q\n';
    const bytes = rawPdf([
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 7 0 R >> /XObject << /Im1 6 0 R >> >> >>',
      `<< /Length 5 0 R >>\nstream\n${content}\nendstream`,
      `${content.length + 1}`,
      `<< /Type /XObject /Subtype /Image /Width 4 /Height 4 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length ${IMG.length} >>\nstream\n${IMG}\nendstream`,
      '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    ]);
    const b = box(310, 690, 440, 720);
    // pdf.js (the editor's view) draws the image under the box.
    expect(await darkest(bytes, b)).toBeLessThan(200);
    const [info] = await inspect(bytes);
    await expect(
      edit(bytes, [{ kind: 'redact', page: 0, hash: info!.hash, ...b }]),
      // 1.6.1: the first gate refuses the mismatched /Length before the content check does.
    ).rejects.toThrow(/can’t be removed|read in more than one way/);
  });
});

async function pdfjsPageCount(bytes: Uint8Array) {
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const task = getDocument({ data: bytes.slice(), verbosity: 0 });
  const n = (await task.promise).numPages;
  await task.destroy();
  return n;
}
/** The pages as pdf.js finds them, as the editor sends them with an edit. */
async function pdfjsPages(bytes: Uint8Array, wanted: number[]): Promise<EditArgs['pages']> {
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const task = getDocument({ data: bytes.slice(), verbosity: 0 });
  const doc = await task.promise;
  const refs: [number, number, number][] = [];
  for (const p of wanted) {
    const r = (await doc.getPage(p + 1)).ref!;
    refs.push([p, r.num, r.gen]);
  }
  const count = doc.numPages;
  await task.destroy();
  return { count, refs };
}
/** Render a pdf.js page to a PNG with black boxes, as the editor's renderPicture does. */
async function picture(bytes: Uint8Array, boxes: ReturnType<typeof box>[], page = 1) {
  const r = await renderPage(bytes, page, 100 / 72);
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

describe('review 3: page tree differential', () => {
  // Page A has no /Type: pdf.js counts it as a page (a dict without /Kids), pdf-lib skips it.
  const doc = () => {
    const a = 'q 150 0 0 40 300 685 cm /Im1 Do Q';
    const b = 'BT /F1 12 Tf 72 750 Td (Page B) Tj ET';
    return rawPdf([
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>',
      '<< /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 5 0 R /Resources << /XObject << /Im1 7 0 R >> >> >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 6 0 R /Resources << /Font << /F1 8 0 R >> >> >>',
      `<< /Length ${a.length} >>\nstream\n${a}\nendstream`,
      `<< /Length ${b.length} >>\nstream\n${b}\nendstream`,
      `<< /Type /XObject /Subtype /Image /Width 4 /Height 4 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length ${IMG.length} >>\nstream\n${IMG}\nendstream`,
      '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    ]);
  };
  const b = box(310, 690, 440, 720);

  it('refuses to edit when pdf.js finds other pages than core (a page with no /Type)', async () => {
    const bytes = doc();
    expect(await pdfjsPageCount(bytes)).toBe(2);
    const pages = await inspect(bytes);
    expect(pages.length).toBe(1); // core sees only page B
    expect(await darkest(bytes, b, 1)).toBeLessThan(200); // the editor shows the image on page 1
    // The editor sends the pages as pdf.js found them; core refuses.
    const seen = await pdfjsPages(bytes, [0]);
    await expect(
      edit(bytes, [{ kind: 'redact', page: 0, hash: pages[0]!.hash, ...b }], [], seen),
    ).rejects.toThrow(/read in more than one way/);
  });

  it('refuses to picture a page when pdf.js finds other pages than core', async () => {
    const bytes = doc();
    const pages = await inspect(bytes);
    await expect(
      edit(
        bytes,
        [{ kind: 'redactPage', page: 0, hash: pages[0]!.hash, image: 0, boxes: [b] }],
        [await picture(bytes, [b], 1)],
        await pdfjsPages(bytes, [0]),
      ),
    ).rejects.toThrow(/read in more than one way/);
  });

  it('edits when pdf.js and core agree on the pages', async () => {
    const bytes = rawPdf([
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
      '<< /Length 39 >>\nstream\nBT /F1 14 Tf 300 700 Td (SECRET) Tj ET\nendstream',
      '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    ]);
    const [info] = await inspect(bytes);
    const t = box(296, 692, 390, 716);
    const out = await edit(
      bytes,
      [{ kind: 'redact', page: 0, hash: info!.hash, ...t }],
      [],
      await pdfjsPages(bytes, [0]),
    );
    expect((await pageTexts(out.bytes))[0]).not.toContain('SECRET');
  });

  it('leaves text-only boxes unpainted in the editor’s check copy', async () => {
    const bytes = rawPdf([
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
      '<< /Length 39 >>\nstream\nBT /F1 14 Tf 300 700 Td (SECRET) Tj ET\nendstream',
      '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    ]);
    const [info] = await inspect(bytes);
    const t = box(296, 692, 390, 716);
    const out = await runOp(
      'edit',
      {
        file: { name: 'in.pdf', bytes: buf(bytes) },
        images: [],
        edits: [{ kind: 'redact', page: 0, hash: info!.hash, ...t }],
        unpainted: true,
      },
      noopCtx,
    );
    // Nothing is drawn under the box: the text is gone and no black box covers the place.
    expect(await darkest(out.files[0]!.bytes, t)).toBe(255);
  });
});

describe('review 3: content the interpreter reads differently from pdf.js', () => {
  const page = (content: string, extra = '') =>
    rawPdf([
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> /XObject << /Im1 6 0 R >> ${extra} >> >>`,
      `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
      '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
      `<< /Type /XObject /Subtype /Image /Width 4 /Height 4 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length ${IMG.length} >>\nstream\n${IMG}\nendstream`,
    ]);

  it('refuses sc with more operands than the colour space takes (readers pick different ones)', async () => {
    // Stands for text turned into outlines: a filled path.
    const bytes = page('/DeviceGray cs 0 1 sc 100 690 200 30 re f');
    const b = box(120, 695, 280, 715);
    expect(await darkest(bytes, b)).toBeLessThan(60); // pdf.js paints it black
    const [info] = await inspect(bytes);
    await expect(
      edit(bytes, [{ kind: 'redact', page: 0, hash: info!.hash, ...b }]),
    ).rejects.toThrow(/can’t be removed/);
  });

  it('refuses an inline image whose data holds an EI pdf.js would stop at', async () => {
    // 1x1 gray unfiltered image: core reads exactly 64 data bytes (W 64), pdf.js stops at " EI".
    const hidden = ' EI q 150 0 0 40 300 685 cm /Im1 Do Q ';
    const data = hidden.padEnd(64, ' ');
    const content = `q 1 0 0 1 0 0 cm BI /W 64 /H 1 /BPC 8 /CS /G ID ${data}EI Q`;
    const bytes = page(content);
    const b = box(310, 690, 440, 720);
    expect(await darkest(bytes, b)).toBeLessThan(200); // pdf.js draws the image there
    const [info] = await inspect(bytes);
    await expect(
      edit(bytes, [{ kind: 'redact', page: 0, hash: info!.hash, ...b }]),
    ).rejects.toThrow(/can’t be removed/);
  });
});

describe('review 3: picture way, pruning', () => {
  it('does not count a name in another page’s comment as a use', async () => {
    const draw = 'q 150 0 0 40 72 685 cm /Im1 Do Q';
    const two = 'BT /F1 12 Tf 72 700 Td (Page two) Tj ET % /Im1';
    const bytes = rawPdf([
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 5 0 R /Resources 7 0 R >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 6 0 R /Resources 7 0 R >>',
      `<< /Length ${draw.length} >>\nstream\n${draw}\nendstream`,
      `<< /Length ${two.length} >>\nstream\n${two}\nendstream`,
      '<< /Font << /F1 8 0 R >> /XObject << /Im1 9 0 R >> >>',
      '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
      `<< /Type /XObject /Subtype /Image /Width 4 /Height 4 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length ${IMG.length} >>\nstream\n${IMG}\nendstream`,
    ]);
    const b = box(60, 680, 260, 730);
    const [info] = await inspect(bytes);
    const out = await edit(
      bytes,
      [{ kind: 'redactPage', page: 0, hash: info!.hash, image: 0, boxes: [b] }],
      [await picture(bytes, [b], 1)],
    );
    expect(out.data.pictures).toEqual([0]);
    // Page 2 never draws the image, but it stays in the file.
    expect(two).not.toContain('Do'); // page 2 draws no image
    expect(await rawText(out.bytes)).not.toContain('IMGSECRET');
    expect((await pageTexts(out.bytes))[1]).toContain('Page two');
  });
});

describe('review 4: fourth independent review', () => {
  const page = (content: string, font: string, extra = '') =>
    rawPdf([
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> ${extra} >> >>`,
      `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
      font,
    ]);
  const refuses = async (bytes: Uint8Array, b: ReturnType<typeof box>) => {
    const [info] = await inspect(bytes);
    await expect(
      edit(bytes, [{ kind: 'redact', page: 0, hash: info!.hash, ...b }]),
    ).rejects.toThrow(/can’t be removed/);
  };

  it('refuses text using codes /Widths does not give (pdf.js takes them as 0 wide)', async () => {
    const bytes = page(
      'BT /F1 14 Tf 72 700 Td [(WWWWWWWWWWWWWWWWWWWW) 18880] TJ (SECRET) Tj ET',
      '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /FirstChar 32 /LastChar 32 /Widths [278] >>',
    );
    const b = box(60, 690, 140, 720);
    expect(await darkest(bytes, b)).toBeLessThan(60);
    await refuses(bytes, b);
  });

  it('counts a white fill inside marked content with /ActualText as paint', async () => {
    const bytes = page(
      '/Span << /ActualText (SECRETALT) >> BDC 1 1 1 rg 100 690 200 30 re f EMC',
      '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    );
    await refuses(bytes, box(120, 695, 280, 715));
  });
});
