// A bounded reader for installed font files (ADR 0010, route 2): which faces a file holds, and
// for one face its names, embedding permissions, metrics, character map and advance widths.
// Font files are untrusted input even from the user's own system: every read is range-checked
// and anything out of range throws a RangeError, which callers turn into a refusal.

/** One face of a font file, as Edit text needs it. Metrics are in the font's own units. */
export interface SfntFace {
  postscriptName: string;
  family: string;
  /** `OS/2.fsType`, or 0 when the face has no OS/2 table (no restrictions declared). */
  fsType: number;
  /** TrueType outlines (`glyf`); false for CFF-based OpenType. */
  trueType: boolean;
  /** A variable font (`fvar`): only its default instance is named, and is what gets embedded. */
  variable: boolean;
  unitsPerEm: number;
  ascent: number;
  descent: number;
  capHeight: number;
  bbox: [number, number, number, number];
  italicAngle: number;
  fixedPitch: boolean;
  bold: boolean;
  italic: boolean;
  numGlyphs: number;
  /** Code point → glyph id, for every mapped code point (at most `MAX_MAPPED`). */
  cmap: Map<number, number>;
  /** Advance width of a glyph, in font units. */
  advance(gid: number): number;
}

/** Most code points read from one face's character map. */
export const MAX_MAPPED = 65_536;
/** Most faces read from one collection (`.ttc`). */
const MAX_FACES = 256;

const fail = (why: string): never => {
  throw new RangeError(why);
};

/** A well-formed face beyond the reader's limits (thrown instead of a plain RangeError). */
export class FontTooLarge extends RangeError {}
const tooLarge = (why: string): never => {
  throw new FontTooLarge(why);
};

class Reader {
  readonly bytes: Uint8Array;
  readonly view: DataView;
  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  private check(at: number, n: number) {
    if (!Number.isInteger(at) || at < 0 || at + n > this.bytes.length) fail('outside the file');
  }
  u8(at: number) {
    this.check(at, 1);
    return this.view.getUint8(at);
  }
  u16(at: number) {
    this.check(at, 2);
    return this.view.getUint16(at);
  }
  i16(at: number) {
    this.check(at, 2);
    return this.view.getInt16(at);
  }
  u32(at: number) {
    this.check(at, 4);
    return this.view.getUint32(at);
  }
  i32(at: number) {
    this.check(at, 4);
    return this.view.getInt32(at);
  }
  tag(at: number) {
    this.check(at, 4);
    return String.fromCharCode(...this.bytes.subarray(at, at + 4));
  }
}

/** Offsets of the faces in a font file: one for a plain font, several for a collection. */
export function faceOffsets(bytes: Uint8Array): number[] {
  const r = new Reader(bytes);
  if (r.tag(0) !== 'ttcf') return [0];
  const count = r.u32(8);
  if (count === 0 || count > MAX_FACES) fail('bad collection');
  return Array.from({ length: count }, (_, i) => r.u32(12 + i * 4));
}

function tables(r: Reader, at: number): Map<string, { offset: number; length: number }> {
  const version = r.u32(at);
  // 0x00010000 TrueType, 'OTTO' CFF, 'true' old Apple TrueType.
  if (version !== 0x00010000 && version !== 0x4f54544f && version !== 0x74727565) {
    fail('not a font');
  }
  const count = r.u16(at + 4);
  const out = new Map<string, { offset: number; length: number }>();
  for (let i = 0; i < count; i++) {
    const rec = at + 12 + i * 16;
    const offset = r.u32(rec + 8);
    const length = r.u32(rec + 12);
    if (offset + length > r.bytes.length) fail('table outside the file');
    out.set(r.tag(rec), { offset, length });
  }
  return out;
}

/** A name table string (Windows Unicode or Mac Roman), preferring English. */
function readName(r: Reader, name: { offset: number } | undefined, id: number): string {
  if (!name) return '';
  const count = r.u16(name.offset + 2);
  const strings = name.offset + r.u16(name.offset + 4);
  let best = '';
  let bestScore = -1;
  for (let i = 0; i < count; i++) {
    const rec = name.offset + 6 + i * 12;
    if (r.u16(rec + 6) !== id) continue;
    const platform = r.u16(rec);
    const encoding = r.u16(rec + 2);
    const language = r.u16(rec + 4);
    const length = r.u16(rec + 8);
    const at = strings + r.u16(rec + 10);
    let s = '';
    let score: number;
    if (platform === 3 && (encoding === 1 || encoding === 10 || encoding === 0)) {
      for (let k = 0; k + 1 < length; k += 2) s += String.fromCharCode(r.u16(at + k));
      score = language === 0x409 ? 3 : 2;
    } else if (platform === 1 && encoding === 0) {
      for (let k = 0; k < length; k++) s += String.fromCharCode(r.u8(at + k));
      score = language === 0 ? 1 : 0;
    } else continue;
    if (score > bestScore) {
      best = s;
      bestScore = score;
    }
  }
  return best;
}

/** The best Unicode subtable of `cmap`, read into a code point → glyph map. */
function readCmap(r: Reader, cmap: { offset: number } | undefined, numGlyphs: number) {
  const out = new Map<number, number>();
  if (!cmap) return out;
  const count = r.u16(cmap.offset + 2);
  const subtables = new Map<string, number>();
  for (let i = 0; i < count; i++) {
    const rec = cmap.offset + 4 + i * 8;
    subtables.set(`${r.u16(rec)}/${r.u16(rec + 2)}`, cmap.offset + r.u32(rec + 4));
  }
  const at =
    subtables.get('3/10') ??
    subtables.get('0/4') ??
    subtables.get('3/1') ??
    subtables.get('0/3') ??
    subtables.get('0/6');
  if (at === undefined) return out;
  // Every code point visited counts, mapped or not: ranges are bounded by work, not by output.
  let budget = 4 * MAX_MAPPED;
  const put = (code: number, gid: number) => {
    if (--budget < 0) tooLarge('character map too large');
    if (gid <= 0 || gid >= numGlyphs || code > 0x10ffff) return;
    if (code >= 0xd800 && code <= 0xdfff) return;
    if (out.size >= MAX_MAPPED) tooLarge('too many characters');
    out.set(code, gid);
  };
  const format = r.u16(at);
  if (format === 4) {
    const seg2 = r.u16(at + 6);
    const ends = at + 14;
    const starts = ends + seg2 + 2;
    const deltas = starts + seg2;
    const ranges = deltas + seg2;
    for (let i = 0; i < seg2; i += 2) {
      const end = r.u16(ends + i);
      const start = r.u16(starts + i);
      const delta = r.u16(deltas + i);
      const range = r.u16(ranges + i);
      if (start > end) continue;
      for (let c = start; c <= end && c !== 0xffff; c++) {
        if (range === 0) put(c, (c + delta) & 0xffff);
        else {
          const g = r.u16(ranges + i + range + (c - start) * 2);
          if (g !== 0) put(c, (g + delta) & 0xffff);
        }
      }
    }
  } else if (format === 12) {
    const groups = r.u32(at + 12);
    for (let i = 0; i < groups; i++) {
      const g = at + 16 + i * 12;
      const start = r.u32(g);
      const end = r.u32(g + 4);
      const gid = r.u32(g + 8);
      if (start > end || end > 0x10ffff) continue;
      for (let c = start; c <= end; c++) put(c, gid + (c - start));
    }
  } else if (format === 6) {
    const first = r.u16(at + 6);
    const n = r.u16(at + 8);
    for (let i = 0; i < n; i++) put(first + i, r.u16(at + 10 + i * 2));
  }
  return out;
}

/** Read the face at `offset` (from `faceOffsets`). Throws a RangeError on damaged data. */
export function readFace(bytes: Uint8Array, offset = 0): SfntFace {
  const r = new Reader(bytes);
  const t = tables(r, offset);
  const need = (tag: string) => t.get(tag) ?? fail(`no ${tag} table`);
  const head = need('head');
  const hhea = need('hhea');
  const maxp = need('maxp');
  const hmtx = need('hmtx');
  const unitsPerEm = r.u16(head.offset + 18);
  if (unitsPerEm < 16 || unitsPerEm > 16384) fail('bad unitsPerEm');
  const bbox: [number, number, number, number] = [
    r.i16(head.offset + 36),
    r.i16(head.offset + 38),
    r.i16(head.offset + 40),
    r.i16(head.offset + 42),
  ];
  const macStyle = r.u16(head.offset + 44);
  const numGlyphs = r.u16(maxp.offset + 4);
  if (numGlyphs === 0) fail('no glyphs');
  const hMetrics = r.u16(hhea.offset + 34);
  if (hMetrics === 0 || hMetrics > numGlyphs) fail('bad hhea');
  if (hMetrics * 4 > hmtx.length) fail('short hmtx');
  const os2 = t.get('OS/2');
  const post = t.get('post');
  const name = t.get('name');
  const fsType = os2 ? r.u16(os2.offset + 8) : 0;
  const selection = os2 ? r.u16(os2.offset + 62) : 0;
  const os2Version = os2 ? r.u16(os2.offset) : 0;
  const ascent = r.i16(hhea.offset + 4);
  const descent = r.i16(hhea.offset + 6);
  const capHeight = os2 && os2Version >= 2 && os2.length >= 90 ? r.i16(os2.offset + 88) : ascent;
  const italicAngle = post ? r.i32(post.offset + 4) / 65536 : 0;
  const fixedPitch = post ? r.u32(post.offset + 12) !== 0 : false;
  const family = readName(r, name, 16) || readName(r, name, 1);
  return {
    postscriptName: readName(r, name, 6),
    family,
    fsType,
    trueType: t.has('glyf') && t.has('loca'),
    variable: t.has('fvar'),
    unitsPerEm,
    ascent,
    descent,
    capHeight,
    bbox,
    italicAngle,
    fixedPitch,
    bold: (selection & 0x20) !== 0 || (macStyle & 1) !== 0,
    italic: (selection & 0x1) !== 0 || (macStyle & 2) !== 0,
    numGlyphs,
    cmap: readCmap(r, t.get('cmap'), numGlyphs),
    advance: (gid: number) =>
      gid >= 0 && gid < numGlyphs ? r.u16(hmtx.offset + Math.min(gid, hMetrics - 1) * 4) : 0,
  };
}

/**
 * Why a face can't be embedded in a document, or null. Editable embedding (bit 3) or no
 * restriction at all is required; "no subsetting" (bit 8) and bitmap-only (bit 9) are refused,
 * and so are faces without TrueType outlines (Paperhold embeds TrueType only).
 */
export function embedRefusal(face: SfntFace): 'restricted' | 'not-truetype' | null {
  const f = face.fsType;
  const usage = f & 0x000f;
  if (usage !== 0 && (f & 0x0008) === 0) return 'restricted';
  if (f & 0x0300) return 'restricted';
  if (!face.trueType) return 'not-truetype';
  return null;
}
