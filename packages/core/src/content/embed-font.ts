// Embedding a subset of an installed TrueType font as a Type0 (CIDFontType2, Identity-H) font,
// for Edit text route 2 (ADR 0010). Glyph ids are the codes; /ToUnicode maps them back so the
// words can be searched and copied, and /W gives the widths readers position them with.
import { PDFDocument, PDFHexString, PDFName, PDFRef, PDFString } from 'pdf-lib';
import { PdfToolsError } from '../errors.ts';
import { readFace, type SfntFace } from './sfnt.ts';

export interface EmbeddedFont {
  ref: PDFRef;
  /** Hex string of glyph ids for `text`; throws if any character isn't in the subset. */
  encode(text: string): PDFHexString;
  /** Width of `text` in text space units per point of size (1 = one em). */
  width(text: string): number;
}

const hex4 = (n: number) => n.toString(16).toUpperCase().padStart(4, '0');

const utf16Hex = (ch: string) => {
  let out = '';
  for (let i = 0; i < ch.length; i++) out += hex4(ch.charCodeAt(i));
  return out;
};

/** Six capital letters from the subset's contents, as PDF subset names need (`ABCDEF+Name`). */
function subsetTag(name: string, gids: number[]): string {
  let h = 2166136261;
  for (const c of `${name}|${gids.join(',')}`) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  let tag = '';
  for (let i = 0; i < 6; i++) {
    tag += String.fromCharCode(65 + ((h >>> 0) % 26));
    h = Math.imul(h ^ i, 16777619);
  }
  return tag;
}

function toUnicodeCMap(entries: [number, string][]): string {
  const blocks: string[] = [];
  for (let i = 0; i < entries.length; i += 100) {
    const chunk = entries.slice(i, i + 100);
    blocks.push(
      `${chunk.length} beginbfchar\n${chunk.map(([g, c]) => `<${hex4(g)}> <${utf16Hex(c)}>`).join('\n')}\nendbfchar`,
    );
  }
  return [
    '/CIDInit /ProcSet findresource begin',
    '12 dict begin',
    'begincmap',
    '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def',
    '/CMapName /Adobe-Identity-UCS def',
    '/CMapType 2 def',
    '1 begincodespacerange',
    '<0000> <FFFF>',
    'endcodespacerange',
    ...blocks,
    'endcmap',
    'CMapName currentdict /CMap defineresource pop',
    'end',
    'end',
  ].join('\n');
}

/**
 * Embed `subset` (a standalone TrueType font from `subsetFont`) in `doc`. Every character in
 * `chars` must map to a glyph in it, or a typed error is thrown before anything is added.
 */
export function embedSubset(
  doc: PDFDocument,
  subset: Uint8Array,
  chars: Set<string>,
): EmbeddedFont {
  let face: SfntFace;
  try {
    face = readFace(subset);
  } catch {
    throw new PdfToolsError('invalid_input', 'The font could not be read, so it can’t be used.');
  }
  if (!face.trueType) {
    throw new PdfToolsError('unsupported', 'Only TrueType fonts can be added to a PDF.');
  }
  const gidOf = new Map<string, number>();
  for (const ch of chars) {
    const gid = face.cmap.get(ch.codePointAt(0)!);
    if (gid === undefined) {
      throw new PdfToolsError('invalid_input', `The font has no character for “${ch}”.`);
    }
    gidOf.set(ch, gid);
  }
  const em = 1000 / face.unitsPerEm;
  const scaled = (v: number) => Math.round(v * em);
  const entries = [...gidOf].map(([ch, gid]) => [gid, ch] as [number, string]);
  entries.sort((a, b) => a[0] - b[0]);
  const gids = entries.map(([g]) => g);
  const ps = (face.postscriptName || 'Font').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 60) || 'Font';
  const baseFont = PDFName.of(`${subsetTag(ps, gids)}+${ps}`);
  const ctx = doc.context;

  const fontFile = ctx.flateStream(subset, { Length1: subset.length });
  const flags = 4 | (face.fixedPitch ? 1 : 0) | (face.italic || face.italicAngle !== 0 ? 64 : 0);
  const descriptor = ctx.obj({
    Type: 'FontDescriptor',
    FontName: baseFont,
    Flags: flags,
    FontBBox: face.bbox.map(scaled),
    ItalicAngle: face.italicAngle,
    Ascent: scaled(face.ascent),
    Descent: scaled(face.descent),
    CapHeight: scaled(face.capHeight),
    StemV: face.bold ? 120 : 80,
    FontFile2: ctx.register(fontFile),
  });
  const widths: (number | number[])[] = [];
  for (const g of gids) widths.push(g, [scaled(face.advance(g))]);
  const cidFont = ctx.obj({
    Type: 'Font',
    Subtype: 'CIDFontType2',
    BaseFont: baseFont,
    CIDSystemInfo: {
      Registry: PDFString.of('Adobe'),
      Ordering: PDFString.of('Identity'),
      Supplement: 0,
    },
    FontDescriptor: ctx.register(descriptor),
    W: widths,
    DW: 0,
    CIDToGIDMap: 'Identity',
  });
  const toUnicode = ctx.flateStream(new TextEncoder().encode(toUnicodeCMap(entries)));
  const type0 = ctx.obj({
    Type: 'Font',
    Subtype: 'Type0',
    BaseFont: baseFont,
    Encoding: 'Identity-H',
    DescendantFonts: [ctx.register(cidFont)],
    ToUnicode: ctx.register(toUnicode),
  });
  const ref = ctx.register(type0);

  return {
    ref,
    encode(text) {
      let out = '';
      for (const ch of text) {
        const gid = gidOf.get(ch);
        if (gid === undefined) {
          throw new PdfToolsError('invalid_input', `The font has no character for “${ch}”.`);
        }
        out += hex4(gid);
      }
      return PDFHexString.of(out);
    },
    width(text) {
      let w = 0;
      for (const ch of text) w += scaled(face.advance(gidOf.get(ch) ?? 0));
      return w / 1000;
    },
  };
}
