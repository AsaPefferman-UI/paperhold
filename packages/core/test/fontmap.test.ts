// ADR 0010 route 1: which characters a font already in the file can show.
import { PDFDict, PDFDocument, StandardFonts } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import {
  encodeInFont,
  fontFacts,
  fsTypeAllowsEditing,
  parseToUnicode,
  readFsType,
} from '../src/content/fontmap.ts';
import { interpret } from '../src/content/interpreter.ts';
import { readFont } from '../src/content/page.ts';

const enc = new TextEncoder();
const cmap = (body: string) =>
  enc.encode(
    `/CIDInit /ProcSet findresource begin 12 dict begin begincmap\n${body}\nendcmap end end`,
  );

/** A minimal sfnt with only an OS/2 table carrying `fsType`. */
function sfnt(fsType: number): Uint8Array {
  const b = new Uint8Array(12 + 16 + 16);
  const v = new DataView(b.buffer);
  v.setUint32(0, 0x00010000);
  v.setUint16(4, 1);
  b.set(enc.encode('OS/2'), 12);
  v.setUint32(12 + 8, 28);
  v.setUint32(12 + 12, 16);
  v.setUint16(28 + 8, fsType);
  return b;
}

/** An sfnt from tables (tag -> bytes), with no checksums. */
function sfntOf(tables: Record<string, Uint8Array>): Uint8Array {
  const tags = Object.keys(tables);
  let offset = 12 + tags.length * 16;
  const size = offset + tags.reduce((n, t) => n + tables[t]!.length, 0);
  const b = new Uint8Array(size);
  const v = new DataView(b.buffer);
  v.setUint32(0, 0x00010000);
  v.setUint16(4, tags.length);
  tags.forEach((tag, i) => {
    const at = 12 + i * 16;
    b.set(enc.encode(tag), at);
    v.setUint32(at + 8, offset);
    v.setUint32(at + 12, tables[tag]!.length);
    b.set(tables[tag]!, offset);
    offset += tables[tag]!.length;
  });
  return b;
}

/**
 * A TrueType subset: glyph lengths by id (0 = left out, or an empty glyph such as a space),
 * short loca, fsType 8.
 */
function trueType(lengths: number[]): Uint8Array {
  const head = new Uint8Array(54);
  const maxp = new Uint8Array(6);
  new DataView(maxp.buffer).setUint16(4, lengths.length);
  const loca = new Uint8Array((lengths.length + 1) * 2);
  let at = 0;
  lengths.forEach((n, i) => {
    new DataView(loca.buffer).setUint16(i * 2, at / 2);
    at += n;
  });
  new DataView(loca.buffer).setUint16(lengths.length * 2, at / 2);
  const os2 = new Uint8Array(10);
  new DataView(os2.buffer).setUint16(8, 8);
  return sfntOf({ 'OS/2': os2, head, maxp, loca, glyf: new Uint8Array(at) });
}

describe('parseToUnicode', () => {
  it('reads bfchar, bfrange with a base and with an array', () => {
    const map = parseToUnicode(
      cmap(`2 beginbfchar\n<0003> <0020>\n<0010> <D83DDE00>\nendbfchar
2 beginbfrange\n<0020> <0022> <0041>\n<0030> <0031> [<0066006C> <00E9>]\nendbfrange`),
      2,
    );
    expect(map.get(3)).toBe(' ');
    expect(map.get(0x10)).toBe('😀');
    expect([map.get(0x20), map.get(0x21), map.get(0x22)]).toEqual(['A', 'B', 'C']);
    expect(map.get(0x30)).toBe('fl');
    expect(map.get(0x31)).toBe('é');
  });

  it('ignores codes of the wrong length, lone surrogates and ranges that carry over a byte', () => {
    const map = parseToUnicode(
      cmap(`2 beginbfchar\n<41> <0041>\n<0042> <D800>\nendbfchar
1 beginbfrange\n<0001> <0003> <00FE>\nendbfrange`),
      2,
    );
    expect(map.has(0x41)).toBe(false);
    expect(map.has(0x42)).toBe(false);
    expect(map.get(1)).toBe('þ');
    expect(map.get(2)).toBe('ÿ');
    expect(map.has(3)).toBe(false);
  });
});

describe('fsType', () => {
  it('reads OS/2 fsType', () => {
    expect(readFsType(sfnt(8))).toBe(8);
    expect(readFsType(new Uint8Array(4))).toBeUndefined();
  });

  it('allows installable and editable fonts only', () => {
    expect(fsTypeAllowsEditing(0)).toBe(true);
    expect(fsTypeAllowsEditing(8)).toBe(true);
    expect(fsTypeAllowsEditing(0x0108)).toBe(true);
    expect(fsTypeAllowsEditing(2)).toBe(false);
    expect(fsTypeAllowsEditing(4)).toBe(false);
    expect(fsTypeAllowsEditing(0x0204)).toBe(false);
  });
});

describe('fontFacts', () => {
  it('maps WinAnsi characters for a standard font that is not embedded', async () => {
    const doc = await PDFDocument.create();
    const ref = (await doc.embedFont(StandardFonts.Helvetica)).ref;
    await doc.flush();
    const dict = doc.context.lookup(ref, PDFDict);
    const facts = fontFacts(doc.context, dict, readFont(doc.context, dict));
    expect(facts).toMatchObject({ name: 'Helvetica', embedded: 'none', refuse: null });
    expect(facts.codes.get('A')).toBe(65);
    expect(facts.codes.get('€')).toBe(128);
    expect(encodeInFont(facts, 'Né 12')).toEqual({ codes: [78, 233, 32, 49, 50] });
    expect(encodeInFont(facts, 'Ω!')).toEqual({ missing: ['Ω'] });
  });

  /** A Type0 Identity-H font with an embedded TrueType program and the given ToUnicode. */
  function type0(
    doc: PDFDocument,
    toUnicode: string | null,
    fsType = 8,
    program = sfnt(fsType),
  ): PDFDict {
    const ctx = doc.context;
    const descriptor = ctx.obj({
      Type: 'FontDescriptor',
      FontName: 'ABCDEF+Demo',
      Flags: 32,
      FontFile2: ctx.register(ctx.stream(program)),
    });
    const cid = ctx.obj({
      Type: 'Font',
      Subtype: 'CIDFontType2',
      BaseFont: 'ABCDEF+Demo',
      FontDescriptor: ctx.register(descriptor),
      DW: 600,
      W: [5, [0]],
    });
    return ctx.obj({
      Type: 'Font',
      Subtype: 'Type0',
      BaseFont: 'ABCDEF+Demo',
      Encoding: 'Identity-H',
      DescendantFonts: [ctx.register(cid)],
      ...(toUnicode ? { ToUnicode: ctx.register(ctx.stream(cmap(toUnicode))) } : {}),
    });
  }

  it('keeps only characters with exactly one code, one character and a width', async () => {
    const doc = await PDFDocument.create();
    const dict = type0(
      doc,
      `5 beginbfchar\n<0001> <0041>\n<0002> <0042>\n<0003> <0042>\n<0004> <00660069>\n<0005> <0043>\nendbfchar`,
    );
    // The program has no glyph table, so only codes the page shows are trusted.
    const facts = fontFacts(
      doc.context,
      dict,
      readFont(doc.context, dict),
      new Set([1, 2, 3, 4, 5]),
    );
    expect(facts).toMatchObject({ name: 'Demo', embedded: 'truetype', fsType: 8, refuse: null });
    // B has two codes, "fi" is a ligature, C has width 0.
    expect([...facts.codes]).toEqual([['A', 1]]);
  });

  it('in a subset whose glyphs can’t be checked, trusts only codes the page shows', async () => {
    const doc = await PDFDocument.create();
    const dict = type0(doc, `2 beginbfchar\n<0001> <0041>\n<0002> <0042>\nendbfchar`);
    const info = readFont(doc.context, dict);
    expect([...fontFacts(doc.context, dict, info, new Set([2])).codes]).toEqual([['B', 2]]);
    expect(fontFacts(doc.context, dict, info, new Set()).refuse).toBe('no-characters');
    expect(fontFacts(doc.context, dict, info, undefined).refuse).toBe('no-characters');
  });

  it('in a TrueType subset, keeps only characters whose glyph is in the program', async () => {
    const doc = await PDFDocument.create();
    // Glyph 1 (A) has an outline; 2 (B) was left out of the subset; 3 (space) is empty.
    const dict = type0(
      doc,
      `3 beginbfchar\n<0001> <0041>\n<0002> <0042>\n<0003> <0020>\nendbfchar`,
      8,
      trueType([4, 4, 0, 0]),
    );
    const facts = fontFacts(doc.context, dict, readFont(doc.context, dict), new Set());
    expect(facts.refuse).toBeNull();
    expect([...facts.codes].sort()).toEqual([
      [' ', 3],
      ['A', 1],
    ]);
  });

  it('refuses an embedded font without ToUnicode, or one whose licence forbids editing', async () => {
    const doc = await PDFDocument.create();
    const none = type0(doc, null);
    expect(fontFacts(doc.context, none, readFont(doc.context, none)).refuse).toBe('no-unicode-map');
    const restricted = type0(doc, `1 beginbfchar\n<0001> <0041>\nendbfchar`, 2);
    expect(fontFacts(doc.context, restricted, readFont(doc.context, restricted))).toMatchObject({
      refuse: 'font-licence',
      fsType: 2,
    });
  });
});

describe('interpret: font, scale and uniform', () => {
  const info = {
    codeLength: 1 as const,
    width: () => 500,
    ascent: 800,
    descent: -200,
    family: 'sans' as const,
    bold: false,
    italic: false,
  };
  const res = {
    font: () => info,
    propertiesReplaceText: () => false,
    form: () => undefined,
  };
  const runs = (content: string) => interpret(enc.encode(content), res).runs;

  it('names the font and scaling where the chain starts', () => {
    const [run] = runs('BT /F2 12 Tf 90 Tz 72 700 Td (Hello) Tj ET');
    expect(run).toMatchObject({ font: 'F2', scale: 0.9, uniform: true });
  });

  it('is not uniform when the font, size or spacing changes inside the chain', () => {
    expect(runs('BT /F1 12 Tf 72 700 Td (a) Tj /F2 12 Tf (b) Tj ET')[0]!.uniform).toBe(false);
    expect(runs('BT /F1 12 Tf 72 700 Td (a) Tj 2 Tc (b) Tj ET')[0]!.uniform).toBe(false);
    expect(runs('BT /F1 12 Tf 72 700 Td (a) Tj (b) Tj ET')[0]!.uniform).toBe(true);
  });

  it('is not uniform when the colour or render mode changes inside the chain', () => {
    expect(runs('BT /F1 12 Tf 72 700 Td (a) Tj 1 0 0 rg (b) Tj ET')[0]!.uniform).toBe(false);
    expect(runs('BT /F1 12 Tf 72 700 Td (a) Tj 1 Tr (b) Tj ET')[0]!.uniform).toBe(false);
  });

  it('records the codes each font shows', () => {
    const used = interpret(
      enc.encode('BT /F1 12 Tf 72 700 Td (ab) Tj /F2 9 Tf (c) Tj ET'),
      res,
    ).used;
    expect([...used.get('F1')!]).toEqual([97, 98]);
    expect([...used.get('F2')!]).toEqual([99]);
  });
});
