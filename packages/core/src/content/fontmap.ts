// Edit text, route 1 (ADR 0010): which characters a font already in the file can show, and
// with which code. A character is available only when exactly one code maps to it, that code
// maps to exactly that one character, its width is known and non-zero, and, in an embedded
// subset, the glyph is known to be there: checked in a TrueType program's glyph table, or
// otherwise the code is shown on the page itself (a /ToUnicode map or /Widths array may list
// glyphs the subset left out).
import {
  type PDFContext,
  PDFArray,
  PDFDict,
  PDFName,
  type PDFObject,
  PDFRef,
  PDFStream,
  StandardFontEmbedder,
  StandardFonts,
} from 'pdf-lib';
import type { FontInfo } from './interpreter.ts';
import { decodeStream } from './page.ts';

/** Why a font can't take new text in place. */
export type InPlaceReason =
  'no-unicode-map' | 'font-encoding' | 'font-licence' | 'font-unreadable' | 'no-characters';

export interface FontFacts {
  /** The font's name without the subset prefix ("ABCDEF+"). */
  name: string;
  embedded: 'none' | 'type1' | 'truetype' | 'cff' | 'opentype';
  /** OS/2 fsType of an embedded TrueType/OpenType program, when it has one. */
  fsType?: number;
  /** Character -> code, for every available character. Empty when `refuse` is set. */
  codes: Map<string, number>;
  /** Null when new text can be written in this font; otherwise why not. */
  refuse: InPlaceReason | null;
  /** Bytes per code: 1 for simple fonts, 2 for Identity-H. */
  codeLength: 1 | 2;
  /** Advance of a code in thousandths of the font size. */
  width(code: number): number;
  /** A subset whose glyphs couldn't be checked: only codes shown on the page count. */
  pageOnly?: boolean;
}

/** Bytes read from a /ToUnicode CMap or a font program, at most. */
const MAX_MAP_BYTES = 1 << 20;
const MAX_PROGRAM_BYTES = 25 << 20;
/** Codes read from a /ToUnicode CMap, at most (a bfrange is counted code by code). */
const MAX_MAPPINGS = 65_536;
/** Characters reported to the editor per font, at most. */
export const MAX_AVAILABLE = 4_096;

const lookup = (ctx: PDFContext, v: PDFObject | undefined) =>
  v instanceof PDFRef ? ctx.lookup(v) : v;
const get = (d: PDFDict | undefined, key: string) => d?.get(PDFName.of(key));
const nameOf = (ctx: PDFContext, v: PDFObject | undefined) => {
  const o = lookup(ctx, v);
  return o instanceof PDFName ? o.decodeText() : undefined;
};
const dictOf = (ctx: PDFContext, v: PDFObject | undefined) => {
  const o = lookup(ctx, v);
  return o instanceof PDFDict ? o : o instanceof PDFStream ? o.dict : undefined;
};

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const hexBytes = (hex: string) => {
  const clean = hex.replace(/\s+/g, '');
  const out: number[] = [];
  for (let i = 0; i + 1 < clean.length; i += 2) out.push(parseInt(clean.slice(i, i + 2), 16));
  if (clean.length % 2 === 1) out.push(parseInt(clean.slice(-1) + '0', 16));
  return out;
};
const hexNumber = (hex: string) => hexBytes(hex).reduce((n, b) => n * 256 + b, 0);
/** A destination string: UTF-16BE bytes. Null when it isn't valid UTF-16. */
const utf16 = (bytes: number[]): string | null => {
  if (bytes.length === 0 || bytes.length % 2 === 1) return null;
  const units: number[] = [];
  for (let i = 0; i < bytes.length; i += 2) units.push(bytes[i]! * 256 + bytes[i + 1]!);
  const s = String.fromCharCode(...units);
  return LONE_SURROGATE.test(s) ? null : s;
};

/**
 * Code -> text from a /ToUnicode CMap (bfchar and bfrange). Codes of `codeLength` bytes only;
 * anything else in the map (codespace, cidrange, comments) is ignored.
 */
export function parseToUnicode(data: Uint8Array, codeLength: 1 | 2): Map<number, string> {
  const text = new TextDecoder('latin1').decode(data);
  const out = new Map<number, string>();
  const hexLen = codeLength * 2;
  const okCode = (h: string) => h.replace(/\s+/g, '').length === hexLen;
  const add = (code: number, s: string | null) => {
    if (s !== null && out.size < MAX_MAPPINGS) out.set(code, s);
  };
  for (const block of text.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const m of block[1]!.matchAll(/<([0-9A-Fa-f\s]*)>\s*<([0-9A-Fa-f\s]*)>/g)) {
      if (okCode(m[1]!)) add(hexNumber(m[1]!), utf16(hexBytes(m[2]!)));
    }
  }
  for (const block of text.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    const body = block[1]!;
    const entry = /<([0-9A-Fa-f\s]*)>\s*<([0-9A-Fa-f\s]*)>\s*(?:<([0-9A-Fa-f\s]*)>|\[([^\]]*)\])/g;
    for (const m of body.matchAll(entry)) {
      if (!okCode(m[1]!) || !okCode(m[2]!)) continue;
      const lo = hexNumber(m[1]!);
      const hi = hexNumber(m[2]!);
      if (hi < lo || hi - lo >= MAX_MAPPINGS) continue;
      if (m[3] !== undefined) {
        const base = hexBytes(m[3]);
        if (base.length === 0) continue;
        for (let c = lo; c <= hi && out.size < MAX_MAPPINGS; c++) {
          // The last byte counts up; a carry out of it is not defined, so stop there.
          const last = base[base.length - 1]! + (c - lo);
          if (last > 255) break;
          add(c, utf16([...base.slice(0, -1), last]));
        }
      } else {
        const dests = [...m[4]!.matchAll(/<([0-9A-Fa-f\s]*)>/g)].map((d) => d[1]!);
        for (let c = lo; c <= hi && c - lo < dests.length; c++)
          add(c, utf16(hexBytes(dests[c - lo]!)));
      }
    }
  }
  return out;
}

/** OS/2 fsType from an sfnt (TrueType/OpenType) program; undefined without an OS/2 table. */
export function readFsType(program: Uint8Array): number | undefined {
  if (program.length < 12) return undefined;
  const view = new DataView(program.buffer, program.byteOffset, program.byteLength);
  const tables = view.getUint16(4);
  for (let i = 0; i < tables; i++) {
    const at = 12 + i * 16;
    if (at + 16 > program.length) return undefined;
    const tag = String.fromCharCode(...program.subarray(at, at + 4));
    if (tag !== 'OS/2') continue;
    const offset = view.getUint32(at + 8);
    if (offset + 10 > program.length) return undefined;
    return view.getUint16(offset + 8);
  }
  return undefined;
}

/**
 * Whether an fsType lets a document be edited with the font: installable (0) or editable (8).
 * Restricted (2) and Preview & Print (4) on their own are refused. Bits above 3 (no subsetting,
 * bitmap only) don't matter here: route 1 reuses the program already in the file.
 */
export const fsTypeAllowsEditing = (fsType: number) => {
  const usage = fsType & 0x000f;
  if (usage & 0x0008) return true;
  return usage === 0;
};

/** Code -> character for a standard font with WinAnsiEncoding (or StandardEncoding's ASCII). */
function standardCodes(winAnsi: boolean): Map<number, string> {
  const out = new Map<number, string>();
  const encoding = StandardFontEmbedder.for(
    StandardFonts.Helvetica as unknown as Parameters<typeof StandardFontEmbedder.for>[0],
  ).encoding;
  for (const cp of encoding.supportedCodePoints) {
    const { code } = encoding.encodeUnicodeCodePoint(cp);
    // StandardEncoding agrees with WinAnsi on printable ASCII except the two quotes.
    if (!winAnsi && (code < 0x20 || code > 0x7e || code === 0x27 || code === 0x60)) continue;
    out.set(code, String.fromCodePoint(cp));
  }
  return out;
}

const STANDARD_NAMES = new Set(
  Object.values(StandardFonts)
    .filter((f) => f !== StandardFonts.Symbol && f !== StandardFonts.ZapfDingbats)
    .map((f) => f.toLowerCase()),
);

const usable = (s: string) => {
  const cps = [...s];
  if (cps.length !== 1) return false; // ligatures and multi-character glyphs
  const cp = cps[0]!.codePointAt(0)!;
  if (cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) return false;
  if ((cp >= 0xe000 && cp <= 0xf8ff) || cp >= 0xf0000) return false; // private use
  return true;
};

/** An sfnt's tables, by tag. */
function sfntTables(p: Uint8Array): Map<string, { offset: number; length: number }> {
  const view = new DataView(p.buffer, p.byteOffset, p.byteLength);
  const out = new Map<string, { offset: number; length: number }>();
  const count = view.getUint16(4);
  for (let i = 0; i < count; i++) {
    const at = 12 + i * 16;
    const tag = String.fromCharCode(...p.subarray(at, at + 4));
    const offset = view.getUint32(at + 8);
    const length = view.getUint32(at + 12);
    if (offset + length > p.length) throw new RangeError('table outside the program');
    out.set(tag, { offset, length });
  }
  return out;
}

/**
 * Whether a TrueType program has an outline (or an empty glyph) for each glyph id, from its
 * loca table: a subset keeps the ids of glyphs it left out, with no data. Throws if unreadable.
 */
function glyphTable(p: Uint8Array): (gid: number) => 'outline' | 'empty' | 'none' {
  const view = new DataView(p.buffer, p.byteOffset, p.byteLength);
  const t = sfntTables(p);
  const head = t.get('head');
  const maxp = t.get('maxp');
  const loca = t.get('loca');
  if (!head || !maxp || !loca || !t.get('glyf')) throw new RangeError('not a glyf font');
  const long = view.getInt16(head.offset + 50) === 1;
  const glyphs = view.getUint16(maxp.offset + 4);
  const at = (g: number) =>
    long ? view.getUint32(loca.offset + g * 4) : view.getUint16(loca.offset + g * 2) * 2;
  return (gid) => {
    if (gid <= 0 || gid >= glyphs) return 'none';
    return at(gid + 1) > at(gid) ? 'outline' : 'empty';
  };
}

/** Glyph id for a code in a TrueType cmap subtable (formats 0, 4, 6 and 12); 0 when none. */
function cmapLookup(p: Uint8Array): (platform: number, encoding: number, code: number) => number {
  const view = new DataView(p.buffer, p.byteOffset, p.byteLength);
  const cmap = sfntTables(p).get('cmap');
  const subtables = new Map<string, number>();
  if (cmap) {
    const count = view.getUint16(cmap.offset + 2);
    for (let i = 0; i < count; i++) {
      const at = cmap.offset + 4 + i * 8;
      subtables.set(
        `${view.getUint16(at)}/${view.getUint16(at + 2)}`,
        cmap.offset + view.getUint32(at + 4),
      );
    }
  }
  return (platform, encoding, code) => {
    const at = subtables.get(`${platform}/${encoding}`);
    if (at === undefined) return 0;
    const format = view.getUint16(at);
    if (format === 0) return code < 256 ? p[at + 6 + code]! : 0;
    if (format === 6) {
      const first = view.getUint16(at + 6);
      const count = view.getUint16(at + 8);
      return code >= first && code < first + count
        ? view.getUint16(at + 10 + (code - first) * 2)
        : 0;
    }
    if (format === 4) {
      const seg2 = view.getUint16(at + 6);
      const ends = at + 14;
      const starts = ends + seg2 + 2;
      const deltas = starts + seg2;
      const ranges = deltas + seg2;
      for (let i = 0; i < seg2; i += 2) {
        if (view.getUint16(ends + i) < code) continue;
        const start = view.getUint16(starts + i);
        if (start > code) return 0;
        const delta = view.getUint16(deltas + i);
        const range = view.getUint16(ranges + i);
        if (range === 0) return (code + delta) & 0xffff;
        const g = view.getUint16(ranges + i + range + (code - start) * 2);
        return g === 0 ? 0 : (g + delta) & 0xffff;
      }
      return 0;
    }
    if (format === 12) {
      const groups = view.getUint32(at + 12);
      for (let i = 0; i < groups; i++) {
        const g = at + 16 + i * 12;
        const start = view.getUint32(g);
        if (code >= start && code <= view.getUint32(g + 4)) {
          return view.getUint32(g + 8) + (code - start);
        }
      }
    }
    return 0;
  };
}

/**
 * For an embedded TrueType program: whether the glyph a code draws is in it, or null when that
 * can't be told (then only codes shown on the page are trusted).
 */
function trueTypeHas(
  ctx: PDFContext,
  program: Uint8Array,
  subtype: string | undefined,
  owner: PDFDict,
): ((code: number, ch: string) => boolean) | null {
  try {
    const glyph = glyphTable(program);
    let gidOf: (code: number, ch: string) => number;
    if (subtype === 'Type0') {
      const map = lookup(ctx, get(owner, 'CIDToGIDMap'));
      if (map === undefined || (map instanceof PDFName && map.decodeText() === 'Identity')) {
        gidOf = (code) => code;
      } else if (map instanceof PDFStream) {
        const bytes = decodeStream(ctx, map, MAX_MAP_BYTES);
        if (typeof bytes === 'string') return null;
        gidOf = (code) =>
          2 * code + 1 < bytes.length ? (bytes[2 * code]! << 8) | bytes[2 * code + 1]! : 0;
      } else return null;
    } else {
      const cmap = cmapLookup(program);
      // As viewers look a simple TrueType font's codes up: the symbol cmap (either code range),
      // the Mac Roman one, then Unicode.
      gidOf = (code, ch) =>
        cmap(3, 0, code) ||
        cmap(3, 0, 0xf000 + code) ||
        cmap(1, 0, code) ||
        cmap(3, 1, ch.codePointAt(0)!);
    }
    return (code, ch) => {
      const g = glyph(gidOf(code, ch));
      return g === 'outline' || (g === 'empty' && /^\s$/u.test(ch));
    };
  } catch {
    return null;
  }
}

/** Font facts by font dictionary, so a font used on many pages is read once. */
const factsCache = new WeakMap<PDFDict, FontFacts>();

/**
 * Facts about a font dictionary for Edit text in place, given the codes shown with it on the
 * page (`used`). Never throws.
 */
export function fontFacts(
  ctx: PDFContext,
  dict: PDFDict,
  info: FontInfo,
  used?: ReadonlySet<number>,
): FontFacts {
  let facts = factsCache.get(dict);
  if (!facts) {
    facts = readFacts(ctx, dict, info);
    factsCache.set(dict, facts);
  }
  if (facts.refuse || !facts.pageOnly) return facts;
  const codes = new Map([...facts.codes].filter(([, code]) => used?.has(code)));
  return codes.size > 0 ? { ...facts, codes } : { ...facts, codes, refuse: 'no-characters' };
}

/** Facts about a font dictionary, before the page's own codes are applied. */
function readFacts(ctx: PDFContext, dict: PDFDict, info: FontInfo): FontFacts {
  const base = nameOf(ctx, get(dict, 'BaseFont')) ?? '';
  const name = base.replace(/^[A-Z]{6}\+/, '');
  const facts: FontFacts = {
    name,
    embedded: 'none',
    codes: new Map(),
    refuse: null,
    codeLength: info.codeLength,
    width: info.width,
  };
  try {
    const subtype = nameOf(ctx, get(dict, 'Subtype'));
    let owner = dict;
    if (subtype === 'Type0') {
      const d = lookup(ctx, get(dict, 'DescendantFonts'));
      const cid = d instanceof PDFArray ? dictOf(ctx, d.get(0)) : undefined;
      if (cid) owner = cid;
    }
    const descriptor = dictOf(ctx, get(owner, 'FontDescriptor'));
    let program: PDFStream | undefined;
    for (const [key, kind] of [
      ['FontFile', 'type1'],
      ['FontFile2', 'truetype'],
      ['FontFile3', 'cff'],
    ] as const) {
      const p = lookup(ctx, get(descriptor, key));
      if (p instanceof PDFStream) {
        program = p;
        facts.embedded =
          kind === 'cff' && nameOf(ctx, get(p.dict, 'Subtype')) === 'OpenType' ? 'opentype' : kind;
        break;
      }
    }
    if (info.refuse) return { ...facts, refuse: 'font-encoding' };
    let sfnt: Uint8Array | undefined;
    if (facts.embedded === 'truetype' || facts.embedded === 'opentype') {
      const bytes = decodeStream(ctx, program!, MAX_PROGRAM_BYTES);
      if (typeof bytes === 'string') return { ...facts, refuse: 'font-unreadable' };
      sfnt = bytes;
      const fsType = readFsType(bytes);
      if (fsType !== undefined) {
        facts.fsType = fsType;
        if (!fsTypeAllowsEditing(fsType)) return { ...facts, refuse: 'font-licence' };
      }
    }

    let forward: Map<number, string>;
    const toUnicode = lookup(ctx, get(dict, 'ToUnicode'));
    if (toUnicode instanceof PDFStream) {
      const bytes = decodeStream(ctx, toUnicode, MAX_MAP_BYTES);
      if (typeof bytes === 'string') return { ...facts, refuse: 'no-unicode-map' };
      forward = parseToUnicode(bytes, info.codeLength);
    } else if (
      facts.embedded === 'none' &&
      subtype !== 'Type0' &&
      STANDARD_NAMES.has(name.toLowerCase())
    ) {
      const enc = lookup(ctx, get(dict, 'Encoding'));
      const encName =
        enc instanceof PDFName ? enc.decodeText() : enc === undefined ? 'Standard' : null;
      if (encName !== 'WinAnsiEncoding' && encName !== 'Standard') {
        return { ...facts, refuse: 'font-encoding' };
      }
      forward = standardCodes(encName === 'WinAnsiEncoding');
    } else {
      return { ...facts, refuse: 'no-unicode-map' };
    }

    // A subset may list glyphs it left out: check each in the program, or trust the page.
    let has: ((code: number, ch: string) => boolean) | null = null;
    if (facts.embedded !== 'none' && /^[A-Z]{6}\+/.test(base)) {
      if (facts.embedded === 'truetype' && sfnt) has = trueTypeHas(ctx, sfnt, subtype, owner);
      if (!has) facts.pageOnly = true;
    }
    const byChar = new Map<string, number[]>();
    for (const [code, s] of forward) {
      if (!usable(s)) continue;
      if (has && !has(code, s)) continue;
      const w = info.width(code);
      if (!Number.isFinite(w) || w <= 0) continue;
      const list = byChar.get(s) ?? [];
      list.push(code);
      byChar.set(s, list);
    }
    for (const [ch, codes] of byChar) {
      if (codes.length === 1 && facts.codes.size < MAX_AVAILABLE) facts.codes.set(ch, codes[0]!);
    }
    // A space is often drawn by spacing, not a glyph: one that has no code can still be written
    // only if the font has it, so it is not invented here.
    if (facts.codes.size === 0) return { ...facts, codes: new Map(), refuse: 'no-characters' };
    return facts;
  } catch {
    return { ...facts, codes: new Map(), refuse: 'font-unreadable' };
  }
}

/** Codes for `text` in this font, or the characters it can't show. */
export function encodeInFont(
  facts: FontFacts,
  text: string,
): { codes: number[] } | { missing: string[] } {
  const codes: number[] = [];
  const missing = new Set<string>();
  for (const ch of text) {
    const code = facts.codes.get(ch);
    if (code === undefined) missing.add(ch);
    else codes.push(code);
  }
  return missing.size > 0 ? { missing: [...missing] } : { codes };
}
