// Edit text route 2 (ADR 0010): installed fonts. prepareFont finds and checks one face; edit
// embeds a subset of it and draws the words. Liberation Sans (SIL OFL, shipped with pdf.js)
// stands in for an installed font.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { PDFDict, PDFDocument, PDFName, PDFRawStream, StandardFonts } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { embedRefusal, faceOffsets, readFace } from '../src/content/sfnt.ts';
import { runOp } from '../src/dispatch.ts';
import type { EditItem, EditResult } from '../src/ops/edit.ts';
import type { InspectTextResult, PageTextInfo } from '../src/ops/inspect-text.ts';
import type { PreparedFontInfo } from '../src/ops/prepare-font.ts';
import type { OpContext } from '../src/protocol.ts';
import { pageTexts, renderPage } from './helpers.ts';
import { qpdf } from './qpdf.ts';
import { nodeHarfbuzz } from './services.ts';

const ctx: OpContext = { progress: () => {}, services: { harfbuzz: nodeHarfbuzz } };
const enc = new TextEncoder();
const buf = (b: Uint8Array) => b.slice().buffer as ArrayBuffer;
const LIBERATION = new Uint8Array(
  readFileSync(
    createRequire(import.meta.url).resolve('pdfjs-dist/standard_fonts/LiberationSans-Regular.ttf'),
  ),
);
const PS = 'LiberationSans';

/** A copy of a font file with `OS/2.fsType` set to `fsType`. */
function withFsType(font: Uint8Array, fsType: number): Uint8Array {
  const out = font.slice();
  const view = new DataView(out.buffer);
  for (let i = 0; i < view.getUint16(4); i++) {
    const at = 12 + i * 16;
    if (String.fromCharCode(...out.subarray(at, at + 4)) === 'OS/2') {
      view.setUint16(view.getUint32(at + 8) + 8, fsType);
    }
  }
  return out;
}

/** A copy of a font file with one table tag renamed (e.g. to hide its TrueType outlines). */
function renameTable(font: Uint8Array, from: string, to: string): Uint8Array {
  const out = font.slice();
  const view = new DataView(out.buffer);
  for (let i = 0; i < view.getUint16(4); i++) {
    const at = 12 + i * 16;
    if (String.fromCharCode(...out.subarray(at, at + 4)) === from) {
      out.set(enc.encode(to), at);
    }
  }
  return out;
}

/** A two-face collection (.ttc): `second` renamed so the faces can be told apart. */
function collection(font: Uint8Array): Uint8Array {
  const header = 12 + 2 * 4;
  const shifted = (shift: number) => {
    const f = font.slice();
    const view = new DataView(f.buffer);
    for (let i = 0; i < view.getUint16(4); i++) {
      const at = 12 + i * 16;
      view.setUint32(at + 8, view.getUint32(at + 8) + shift);
    }
    return f;
  };
  const first = shifted(header);
  const second = shifted(header + font.length);
  const out = new Uint8Array(header + 2 * font.length);
  const view = new DataView(out.buffer);
  out.set(enc.encode('ttcf'));
  view.setUint32(4, 0x00010000);
  view.setUint32(8, 2);
  view.setUint32(12, header);
  view.setUint32(16, header + font.length);
  out.set(first, header);
  out.set(second, header + font.length);
  return out;
}

async function prepare(font: Uint8Array, postscriptName = PS) {
  const out = await runOp(
    'prepareFont',
    { font: { name: 'font.ttf', bytes: buf(font) }, postscriptName },
    ctx,
  );
  return { data: out.data as PreparedFontInfo, file: out.files[0]?.bytes };
}

async function onePage(content: string): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([612, 792]);
  page.node.set(
    PDFName.of('Contents'),
    doc.context.register(doc.context.stream(enc.encode(content))),
  );
  page.node.set(PDFName.of('Resources'), doc.context.obj({ Font: { F1: font.ref } }));
  return doc.save({ useObjectStreams: false });
}

async function edit(
  bytes: Uint8Array,
  edits: EditItem[],
  fonts: Uint8Array[] | undefined,
  context = ctx,
) {
  const out = await runOp(
    'edit',
    { file: { name: 'in.pdf', bytes: buf(bytes) }, images: [], edits, fonts: fonts?.map(buf) },
    context,
  );
  return { bytes: out.files[0]!.bytes, data: out.data as EditResult };
}

async function inspect(bytes: Uint8Array): Promise<PageTextInfo[]> {
  const out = await runOp('inspectText', { file: { name: 'in.pdf', bytes: buf(bytes) } }, ctx);
  return (out.data as InspectTextResult).pages;
}

type TextEdit = Extract<EditItem, { kind: 'text' }>;
const text = (t: string, installed?: { font: number; scale?: number }): TextEdit => ({
  kind: 'text',
  page: 0,
  x: 0.1,
  y: 0.1,
  text: t,
  font: 'sans',
  bold: false,
  italic: false,
  size: 12,
  color: '#000000',
  ...(installed ? { installed } : {}),
});

async function rawText(bytes: Uint8Array): Promise<string> {
  const r = await qpdf(
    ['--qdf', '--object-streams=disable', '--stream-data=uncompress', '/in.pdf', '/out.pdf'],
    { 'in.pdf': bytes },
    ['out.pdf'],
  );
  expect(r.code === 0 || r.code === 3, r.stderr).toBe(true);
  return new TextDecoder('latin1').decode(r.files['out.pdf']);
}

describe('sfnt reader', () => {
  it('reads names, permissions, metrics and the character map', () => {
    const face = readFace(LIBERATION);
    expect(face).toMatchObject({
      postscriptName: PS,
      family: 'Liberation Sans',
      fsType: 0,
      trueType: true,
      unitsPerEm: 2048,
      bold: false,
      italic: false,
    });
    const gid = face.cmap.get('A'.codePointAt(0)!)!;
    expect(Math.round((face.advance(gid) * 1000) / face.unitsPerEm)).toBe(667);
    expect(embedRefusal(face)).toBeNull();
  });

  it('refuses fonts that don’t allow editable embedding, or have no TrueType outlines', () => {
    const refusal = (f: number) => embedRefusal(readFace(withFsType(LIBERATION, f)));
    expect(refusal(0x0002)).toBe('restricted'); // Restricted
    expect(refusal(0x0004)).toBe('restricted'); // Preview & Print
    expect(refusal(0x0008)).toBeNull(); // Editable
    expect(refusal(0x0108)).toBe('restricted'); // Editable, but no subsetting
    expect(refusal(0x0208)).toBe('restricted'); // Bitmap only
    expect(embedRefusal(readFace(renameTable(LIBERATION, 'glyf', 'xxxx')))).toBe('not-truetype');
  });

  it('finds every face of a collection', () => {
    const ttc = collection(LIBERATION);
    const offsets = faceOffsets(ttc);
    expect(offsets).toHaveLength(2);
    expect(readFace(ttc, offsets[1]).postscriptName).toBe(PS);
  });

  it('throws a RangeError on damaged data, never reads outside the file', () => {
    expect(() => readFace(LIBERATION.subarray(0, 300))).toThrow(RangeError);
    expect(() => readFace(new Uint8Array(64))).toThrow(RangeError);
  });
});

describe('prepareFont', () => {
  it('returns a standalone font with every character and its width', async () => {
    const { data, file } = await prepare(LIBERATION);
    expect(data).toMatchObject({ ok: true, postscriptName: PS, family: 'Liberation Sans' });
    if (!data.ok) return;
    expect(data.chars).toContain('A');
    expect(data.chars).toContain('€');
    expect(data.chars).not.toContain('\n');
    expect(data.widths[data.chars.indexOf('A')]).toBe(667);
    const face = readFace(file!);
    expect(face.postscriptName).toBe(PS);
    expect(face.cmap.size).toBeGreaterThanOrEqual(data.chars.length);
  });

  it('picks the named face out of a collection', async () => {
    const { data, file } = await prepare(collection(LIBERATION));
    expect(data.ok).toBe(true);
    expect(faceOffsets(file!)).toEqual([0]);
  });

  it('says why a font can’t be used', async () => {
    expect((await prepare(LIBERATION, 'Other')).data).toEqual({ ok: false, reason: 'not-found' });
    expect((await prepare(withFsType(LIBERATION, 2))).data).toEqual({
      ok: false,
      reason: 'restricted',
    });
    expect((await prepare(renameTable(LIBERATION, 'glyf', 'xxxx'))).data).toEqual({
      ok: false,
      reason: 'not-truetype',
    });
    expect((await prepare(new Uint8Array(100))).data).toEqual({ ok: false, reason: 'damaged' });
    // A named instance of a variable font isn't named in the file: say so, not "not found".
    const variable = renameTable(LIBERATION, 'gasp', 'fvar');
    expect(readFace(variable).variable).toBe(true);
    expect((await prepare(variable, 'LiberationSans-Bold')).data).toEqual({
      ok: false,
      reason: 'variable',
    });
    expect((await prepare(new Uint8Array(25 * 1024 * 1024 + 1))).data).toEqual({
      ok: false,
      reason: 'too-large',
    });
  });

  it('needs the platform’s HarfBuzz', async () => {
    await expect(
      runOp(
        'prepareFont',
        { font: { name: 'f.ttf', bytes: buf(LIBERATION) }, postscriptName: PS },
        { progress: () => {} },
      ),
    ).rejects.toMatchObject({ code: 'unsupported' });
  });
});

describe('edit with an installed font', () => {
  it('embeds a subset of the font and draws the words, searchable', async () => {
    const { file } = await prepare(LIBERATION);
    const input = await onePage('BT /F1 12 Tf 72 700 Td (Keep me) Tj ET');
    const words = 'Grüße – Ωmega 3€';
    const out = await edit(input, [text(words, { font: 0 })], [file!]);
    expect(await pageTexts(out.bytes)).toEqual([expect.stringContaining(words)]);
    expect((await pageTexts(out.bytes))[0]).toContain('Keep me');

    const doc = await PDFDocument.load(out.bytes);
    const fonts = doc.getPage(0).node.Resources()!.lookup(PDFName.of('Font'), PDFDict);
    const local = fonts
      .keys()
      .map((k) => fonts.lookup(k, PDFDict))
      .find((f) => f.get(PDFName.of('Subtype')) === PDFName.of('Type0'))!;
    expect(local.lookup(PDFName.of('BaseFont'))!.toString()).toMatch(
      /^\/[A-Z]{6}\+LiberationSans$/,
    );
    const cid = doc.context.lookup(
      (local.lookup(PDFName.of('DescendantFonts')) as unknown as { get(i: number): never }).get(0),
      PDFDict,
    );
    const descriptor = cid.lookup(PDFName.of('FontDescriptor'), PDFDict);
    const program = descriptor.lookup(PDFName.of('FontFile2')) as PDFRawStream;
    // Only the glyphs drawn (and .notdef), not the whole font.
    expect(program.getContents().length).toBeLessThan(file!.length / 2);
  });

  it('draws real glyphs where the box is, as a reader shows them', async () => {
    const { file } = await prepare(LIBERATION);
    const input = await onePage('');
    const out = await edit(input, [{ ...text('MMMMMMMM', { font: 0 }), size: 40 }], [file!]);
    const { width, data } = await renderPage(out.bytes, 1, 1);
    // The box's top-left is (10%, 10%) of 612 x 792; its first baseline is 0.718 em below.
    const dark = (x0: number, y0: number, x1: number, y1: number) => {
      let n = 0;
      for (let y = y0; y < y1; y++)
        for (let x = x0; x < x1; x++) if (data[(y * width + x) * 4]! < 128) n++;
      return n;
    };
    expect(dark(62, 80, 250, 108)).toBeGreaterThan(1000); // the Ms
    expect(dark(62, 115, 250, 160)).toBe(0); // nothing below the baseline
  });

  it('squeezes only when asked', async () => {
    const { file } = await prepare(LIBERATION);
    const input = await onePage('BT /F1 12 Tf 72 700 Td (x) Tj ET');
    expect(
      await rawText((await edit(input, [text('Wide', { font: 0, scale: 92 })], [file!])).bytes),
    ).toMatch(/92 Tz/);
    expect(
      await rawText((await edit(input, [text('Wide', { font: 0 })], [file!])).bytes),
    ).not.toMatch(/ Tz/);
  });

  it('replaces a line: the old words are gone and the new ones are drawn', async () => {
    const { file } = await prepare(LIBERATION);
    const input = await onePage(
      'BT /F1 12 Tf 72 700 Td (Total due: $511.98) Tj ET BT /F1 12 Tf 72 680 Td (Keep this) Tj ET',
    );
    const [page] = await inspect(input);
    const out = await edit(
      input,
      [
        { kind: 'removeText', page: 0, hash: page!.hash, runs: [page!.runs[0]!.id] },
        text('Total due: ¥98,000', { font: 0 }),
      ],
      [file!],
    );
    const [words] = await pageTexts(out.bytes);
    expect(words).not.toContain('511.98');
    expect(words).toContain('Total due: ¥98,000');
    expect(words).toContain('Keep this');
    expect(out.data.removed).toEqual([{ page: 0, runs: 1 }]);
  });

  it('refuses characters the font can’t show, and invalid requests', async () => {
    const { file } = await prepare(LIBERATION);
    const input = await onePage('BT /F1 12 Tf 72 700 Td (x) Tj ET');
    await expect(edit(input, [text('漢字', { font: 0 })], [file!])).rejects.toMatchObject({
      code: 'invalid_input',
      message: expect.stringContaining('can’t show “漢”, “字”'),
    });
    for (const installed of [{ font: 1 }, { font: 0, scale: 80 }, { font: -1 }, null]) {
      await expect(
        edit(input, [{ ...text('a'), installed } as unknown as EditItem], [file!]),
      ).rejects.toMatchObject({ code: 'invalid_input' });
    }
    // A collection must be cut down to one face by prepareFont first.
    await expect(edit(input, [text('a', { font: 0 })], [collection(file!)])).rejects.toMatchObject({
      code: 'invalid_input',
    });
    await expect(
      edit(input, [text('a', { font: 0 })], [withFsType(file!, 2)]),
    ).rejects.toMatchObject({ message: expect.stringContaining('doesn’t allow') });
    await expect(edit(input, [text('a', { font: 0 })], undefined)).rejects.toMatchObject({
      code: 'invalid_input',
      message: expect.stringContaining('A font is missing.'),
    });
  });

  it('allows at most 8 fonts in one save', async () => {
    const { file } = await prepare(LIBERATION);
    const input = await onePage('BT /F1 12 Tf 72 700 Td (x) Tj ET');
    const many = Array.from({ length: 9 }, (_, i) => text(`a${i}`, { font: i }));
    await expect(edit(input, many, Array(9).fill(file!))).rejects.toMatchObject({
      message: expect.stringContaining('the limit is 8'),
    });
  });

  it('loads HarfBuzz only when an installed font is used', async () => {
    let loads = 0;
    const counting: OpContext = {
      progress: () => {},
      services: {
        harfbuzz: () => {
          loads++;
          return nodeHarfbuzz();
        },
      },
    };
    const input = await onePage('BT /F1 12 Tf 72 700 Td (x) Tj ET');
    await edit(input, [text('Standard')], [], counting);
    expect(loads).toBe(0);
    const { file } = await prepare(LIBERATION);
    await edit(input, [text('Local', { font: 0 })], [file!], counting);
    expect(loads).toBe(1);
  });
});
