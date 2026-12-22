// Reads a page's content streams and resources from pdf-lib objects for the interpreter.
// Decoding is capped (a "zip bomb" stream cannot allocate more than the cap), resource lookups
// are depth-capped and cycle-safe, and nothing here throws on malformed input: problems become
// a refusal reason, so one odd page never fails the file.
import { FlateCapError, FlateFormatError, pdfjsInflate, zlibHeader } from './flate.ts';
import {
  type PDFContext,
  type PDFDocument,
  PDFArray,
  PDFDict,
  PDFName,
  PDFNumber,
  type PDFObject,
  type PDFPage,
  PDFRawStream,
  PDFRef,
  PDFStream,
  StandardFontEmbedder,
  StandardFonts,
  decodePDFRawStream,
} from 'pdf-lib';
import {
  type FontInfo,
  type Interpretation,
  interpret,
  type Matrix,
  type Reason,
  type Resources,
} from './interpreter.ts';

/** Decoded content per page, at most. */
export const MAX_CONTENT_BYTES = 32 * 1024 * 1024;
/** Any other stream `decodeChecked` decodes (object streams, glyphs, font files), at most. */
const MAX_DECODED_BYTES = 128 * 1024 * 1024;

/**
 * 'conflicting-versions': the file defines some object twice and its cross-reference table
 * points to the other definition, so PDF readers may not agree on which page is shown.
 */
export type PageReason = Reason | 'content-filter' | 'no-content' | 'conflicting-versions';

export interface PageContent {
  /** The page's decoded content streams, joined with a newline; null when unreadable. */
  content: Uint8Array | null;
  /** The indirect content streams, in order (empty when /Contents is direct or missing). */
  refs: PDFRef[];
  /** Each content stream decoded, in order (the parts of `content`). */
  streams: Uint8Array[];
  /** Why no text on the page can be removed, if so. */
  refuse: PageReason | null;
}

const lookup = (ctx: PDFContext, v: PDFObject | undefined): PDFObject | undefined => {
  try {
    return v === undefined ? undefined : ctx.lookup(v);
  } catch {
    return undefined;
  }
};
const num = (ctx: PDFContext, v: PDFObject | undefined): number | undefined => {
  const o = lookup(ctx, v);
  return o instanceof PDFNumber ? o.asNumber() : undefined;
};
const nameOf = (ctx: PDFContext, v: PDFObject | undefined): string | undefined => {
  const o = lookup(ctx, v);
  return o instanceof PDFName ? o.decodeText() : undefined;
};
const dictOf = (ctx: PDFContext, v: PDFObject | undefined): PDFDict | undefined => {
  const o = lookup(ctx, v);
  if (o instanceof PDFDict) return o;
  if (o instanceof PDFStream) return o.dict;
  return undefined;
};
const get = (d: PDFDict | undefined, key: string) => d?.get(PDFName.of(key));

/** Flate data pdf.js's FlateStream refuses: a bad method, FCHECK or FDICT. */
export class FlateHeaderError extends Error {}

/**
 * Inflate zlib data with pdf.js's own FlateStream logic (`flate.ts`, review 18 L), refusing
 * output beyond `cap` (`FlateCapError`). Data without a header FlateStream accepts throws
 * `FlateHeaderError`: pdf.js reads nothing there, so it is never read as raw deflate (review
 * 17 K). Data pdf.js would read only in part, or into bytes the data doesn't define, throws
 * `FlateFormatError`. A missing or wrong checksum is read as pdf.js reads it (never checked).
 * Empty data is empty, as pdf.js reads a /Length 0 stream.
 */
export function inflateCapped(data: Uint8Array, cap: number): Uint8Array {
  if (data.length === 0) return data;
  if (!zlibHeader(data)) throw new FlateHeaderError('no zlib header pdf.js accepts');
  return pdfjsInflate(data, cap);
}

/**
 * Whether plain Flate data is complete without its last byte: its deflate data ends in a final
 * block before it, so the byte is part of the checksum, which pdf.js never reads. pdf-lib drops
 * a last byte 0x0D before "endstream" as if it were a line end (LibreOffice writes such streams).
 */
function deflateCompleteBefore(data: Uint8Array): boolean {
  if (!zlibHeader(data)) return false;
  try {
    inflateCapped(data, MAX_CONTENT_BYTES);
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether pdf-lib read a stream one byte short of its /Length only because the stream is plain
 * Flate data ending in 0x0D, which pdf-lib takes for a line end: the deflate data is complete
 * without that byte (it is part of the checksum, which pdf.js never reads), so both readers
 * decode the same content.
 */
export function oneByteShort(ctx: PDFContext, stream: PDFRawStream): boolean {
  const len = num(ctx, get(stream.dict, 'Length'));
  const filter = nameOf(ctx, get(stream.dict, 'Filter'));
  return (
    len === stream.contents.length + 1 &&
    (filter === 'FlateDecode' || filter === 'Fl') &&
    !stream.dict.has(PDFName.of('DecodeParms')) &&
    deflateCompleteBefore(stream.contents)
  );
}

/**
 * Why pdf.js might decode this stream other than pdf-lib (and core) do, or null. pdf.js reads
 * `/F` before `/Filter` and `/DP` before `/DecodeParms`, and reverses PNG and TIFF predictors;
 * pdf-lib 1.17 reads neither key and applies no predictor. A /Predictor of 1 is no predictor.
 */
export function decodeMismatch(ctx: PDFContext, dict: PDFDict): string | null {
  if (dict.has(PDFName.of('F')) || dict.has(PDFName.of('DP'))) {
    return 'uses /F or /DP, which pdf.js reads and pdf-lib does not';
  }
  const raw = ctx.lookup(dict.get(PDFName.of('DecodeParms')));
  const filter = ctx.lookup(dict.get(PDFName.of('Filter')));
  // One filter with an array of parameters: pdf-lib passes the array on, which LZW reads as no
  // parameters; pdf.js passes it to the filter, which fails on it (review 15). Several filters
  // with one dictionary: pdf-lib looks it up by index, pdf.js uses none.
  if (filter instanceof PDFName && raw instanceof PDFArray) {
    return 'has an array of /DecodeParms for one filter, which pdf.js and pdf-lib read differently';
  }
  if (filter instanceof PDFArray && raw !== undefined && !(raw instanceof PDFArray)) {
    return 'has one /DecodeParms for several filters, which pdf.js and pdf-lib read differently';
  }
  const all = raw instanceof PDFArray ? raw.asArray().map((p) => ctx.lookup(p)) : [raw];
  for (const p of all) {
    if (!(p instanceof PDFDict)) continue;
    // LZW's /EarlyChange: pdf-lib takes a number, else 1; pdf.js takes whatever is there.
    const early = ctx.lookup(p.get(PDFName.of('EarlyChange')));
    if (
      early !== undefined &&
      !(early instanceof PDFNumber && (early.asNumber() === 0 || early.asNumber() === 1))
    ) {
      return 'has an /EarlyChange other than 0 or 1';
    }
    const predictor = ctx.lookup(p.get(PDFName.of('Predictor')));
    if (
      predictor !== undefined &&
      !(predictor instanceof PDFNumber && predictor.asNumber() === 1)
    ) {
      return 'has a /Predictor, which pdf.js applies and pdf-lib does not';
    }
  }
  return null;
}

/**
 * A stream decoded as pdf.js decodes it (Flate with pdf.js's own decoder, `inflateCapped`;
 * LZW, ASCII85, ASCIIHex, RunLength with pdf-lib's), or null
 * when pdf-lib can't decode it or pdf.js might decode it differently (`decodeMismatch`: a
 * predictor, /F or /DP, parameters of another shape). Every decode core does of file data that
 * is not `decodeStream` goes through this (review 16 J: a /Predictor 10 glyph, its row breaks
 * read as NUL by pdf-lib, hid a `Tf` from the Type 3 rules).
 */
export function decodeChecked(ctx: PDFContext, stream: PDFRawStream): Uint8Array | null {
  try {
    const last = beforeLastFlate(ctx, stream);
    if (!last) return null;
    return last.flate ? inflateCapped(last.data, MAX_DECODED_BYTES) : last.data;
  } catch {
    return null;
  }
}

/**
 * `decodeChecked` for data of any length: hands the decoded bytes to `sink` in pieces, each valid
 * only during the call, without holding them all. Only data under another filter is still limited.
 * False when the stream can't be read; what the sink got by then must not be used. What the sink
 * throws is thrown.
 */
export function decodePieces(
  ctx: PDFContext,
  stream: PDFStream,
  sink: (piece: Uint8Array) => void,
): boolean {
  let last: { data: Uint8Array; flate: boolean } | null;
  if (stream instanceof PDFRawStream) {
    try {
      last = beforeLastFlate(ctx, stream);
    } catch {
      return false;
    }
  } else {
    const all = decodeStream(ctx, stream, Infinity); // made by pdf-lib in memory
    last = typeof all === 'string' ? null : { data: all, flate: false };
  }
  if (!last) return false;
  const { data, flate } = last;
  if (!flate || data.length === 0) {
    for (let i = 0; i < data.length; i += 1 << 20) sink(data.subarray(i, i + (1 << 20)));
    return true;
  }
  try {
    pdfjsInflate(data, Infinity, sink);
    return true;
  } catch (err) {
    if (err instanceof FlateFormatError) return false;
    throw err;
  }
}

/** A stream decoded up to its last filter, if that is Flate, else in full. Null or throws: can't. */
function beforeLastFlate(
  ctx: PDFContext,
  stream: PDFRawStream,
): { data: Uint8Array; flate: boolean } | null {
  if (decodeMismatch(ctx, stream.dict)) return null;
  const filter = lookup(ctx, get(stream.dict, 'Filter'));
  const parms = lookup(ctx, get(stream.dict, 'DecodeParms'));
  const steps: [PDFObject | undefined, PDFObject | undefined][] =
    filter instanceof PDFArray
      ? filter
          .asArray()
          .map((f, i) => [
            lookup(ctx, f),
            parms instanceof PDFArray ? lookup(ctx, parms.get(i)) : undefined,
          ])
      : filter === undefined
        ? []
        : [[filter, parms]];
  let data = stream.contents;
  for (const [i, [f, p]] of steps.entries()) {
    if (!(f instanceof PDFName)) return null;
    const name = f.decodeText();
    if (name === 'FlateDecode' || name === 'Fl') {
      if (i === steps.length - 1) return { data, flate: true };
      // pdf.js's decoder, not pdf-lib's port of an older one (review 18 L).
      data = inflateCapped(data, MAX_DECODED_BYTES);
      continue;
    }
    const one = ctx.obj({}) as unknown as PDFDict;
    one.set(PDFName.of('Filter'), f);
    if (p instanceof PDFDict) one.set(PDFName.of('DecodeParms'), p);
    data = decodePDFRawStream(PDFRawStream.of(one, data)).decode();
  }
  return { data, flate: false };
}

/** A stream's decoded bytes, or a reason it can't be read. */
export function decodeStream(
  ctx: PDFContext,
  stream: PDFStream,
  budget: number,
): Uint8Array | 'content-filter' | 'too-complex' | 'malformed' {
  let raw: Uint8Array;
  if (stream instanceof PDFRawStream) raw = stream.contents;
  else {
    // Streams pdf-lib created itself (only in documents built in memory).
    const s = stream as PDFStream & { getUnencodedContents?: () => Uint8Array };
    if (!s.getUnencodedContents) return 'malformed';
    return s.getUnencodedContents();
  }
  const filters = lookup(ctx, get(stream.dict, 'Filter'));
  const list: string[] = [];
  if (filters instanceof PDFArray) {
    for (let i = 0; i < filters.size(); i++) {
      const f = nameOf(ctx, filters.get(i));
      if (!f) return 'content-filter';
      list.push(f);
    }
  } else if (filters instanceof PDFName) list.push(filters.decodeText());
  else if (filters !== undefined) return 'content-filter';
  // A predictor on a content stream is legal but unheard of; refuse rather than guess. So are
  // /F and /DP, which pdf.js would read instead of /Filter and /DecodeParms.
  if (decodeMismatch(ctx, stream.dict)) return 'content-filter';
  if (list.length === 0) return raw.length > budget ? 'too-complex' : raw;
  if (list.length > 1 || (list[0] !== 'FlateDecode' && list[0] !== 'Fl')) return 'content-filter';
  try {
    return inflateCapped(raw, budget);
  } catch (err) {
    return err instanceof FlateCapError ? 'too-complex' : 'malformed';
  }
}

/** Read and decode a page's /Contents. */
export function readContent(page: PDFPage): PageContent {
  const ctx = page.doc.context;
  const contents = page.node.get(PDFName.of('Contents'));
  const items: PDFObject[] = [];
  const refs: PDFRef[] = [];
  const top = contents instanceof PDFRef ? lookup(ctx, contents) : contents;
  const parts: Uint8Array[] = [];
  if (top === undefined) {
    return { content: new Uint8Array(0), refs, streams: parts, refuse: 'no-content' };
  }
  if (top instanceof PDFArray) {
    for (let i = 0; i < top.size(); i++) {
      const e = top.get(i);
      items.push(e);
    }
  } else {
    items.push(contents!);
  }
  let total = 0;
  for (const item of items) {
    if (item instanceof PDFRef) refs.push(item);
    const stream = lookup(ctx, item);
    if (!(stream instanceof PDFStream)) {
      if (stream === undefined) continue; // a dangling reference draws nothing
      return { content: null, refs, streams: parts, refuse: 'malformed' };
    }
    // A content stream that also calls itself an image or XObject is not one we can trust to
    // be checked like page content: refuse it.
    if (
      stream.dict.has(PDFName.of('Subtype')) ||
      nameOf(ctx, get(stream.dict, 'Type')) === 'XObject'
    ) {
      return { content: null, refs, streams: parts, refuse: 'malformed' };
    }
    // pdf-lib cuts a stream whose /Length is not a direct number at the first "endstream";
    // other readers read /Length bytes. If that is more than pdf-lib read, they see content we
    // don't (a fake "endstream" in a comment hides the rest from us).
    if (stream instanceof PDFRawStream) {
      const len = num(ctx, get(stream.dict, 'Length'));
      if (len !== undefined && len > stream.contents.length && !oneByteShort(ctx, stream)) {
        return { content: null, refs, streams: parts, refuse: 'malformed' };
      }
    }
    const bytes = decodeStream(ctx, stream, MAX_CONTENT_BYTES - total);
    if (typeof bytes === 'string') return { content: null, refs, streams: parts, refuse: bytes };
    parts.push(bytes);
    total += bytes.length + 1;
    if (total > MAX_CONTENT_BYTES) {
      return { content: null, refs, streams: parts, refuse: 'too-complex' };
    }
  }
  // Streams are joined with a newline, as viewers concatenate them (an operator may be split
  // across two streams, so they are read as one).
  const out = new Uint8Array(Math.max(0, total - 1));
  let at = 0;
  parts.forEach((p, i) => {
    if (i > 0) out[at++] = 10;
    out.set(p, at);
    at += p.length;
  });
  return { content: out, refs, streams: parts, refuse: null };
}

// ---------- Fonts ----------

const STANDARD: Record<string, StandardFonts> = {
  helvetica: StandardFonts.Helvetica,
  'helvetica-bold': StandardFonts.HelveticaBold,
  'helvetica-oblique': StandardFonts.HelveticaOblique,
  'helvetica-boldoblique': StandardFonts.HelveticaBoldOblique,
  arial: StandardFonts.Helvetica,
  arialmt: StandardFonts.Helvetica,
  'arial,bold': StandardFonts.HelveticaBold,
  'arial-boldmt': StandardFonts.HelveticaBold,
  'times-roman': StandardFonts.TimesRoman,
  'times-bold': StandardFonts.TimesRomanBold,
  'times-italic': StandardFonts.TimesRomanItalic,
  'times-bolditalic': StandardFonts.TimesRomanBoldItalic,
  timesnewroman: StandardFonts.TimesRoman,
  timesnewromanpsmt: StandardFonts.TimesRoman,
  courier: StandardFonts.Courier,
  'courier-bold': StandardFonts.CourierBold,
  'courier-oblique': StandardFonts.CourierOblique,
  'courier-boldoblique': StandardFonts.CourierBoldOblique,
  couriernew: StandardFonts.Courier,
  symbol: StandardFonts.Symbol,
  zapfdingbats: StandardFonts.ZapfDingbats,
};

/** Width of a code in a standard font with no /Widths (code read as Latin-1). */
function standardWidth(font: StandardFonts): (code: number) => number {
  let embedder: StandardFontEmbedder | undefined;
  try {
    embedder = StandardFontEmbedder.for(
      font as unknown as Parameters<typeof StandardFontEmbedder.for>[0],
    );
  } catch {
    return () => 500;
  }
  const cache = new Map<number, number>();
  return (code) => {
    let w = cache.get(code);
    if (w === undefined) {
      try {
        w =
          code >= 32 && (code < 127 || code >= 160)
            ? embedder.widthOfTextAtSize(String.fromCharCode(code), 1000)
            : 500;
      } catch {
        w = 500;
      }
      cache.set(code, w);
    }
    return w;
  };
}

/** Family, weight and slant from the font's name and descriptor flags. */
function style(base: string, flags: number, weight: number | undefined, italicAngle: number) {
  const name = base.replace(/^[A-Z]{6}\+/, '').toLowerCase();
  const family: FontInfo['family'] =
    flags & 1 || /courier|mono|consol|menlo|inconsolata|typewriter|cmtt|lmmono/.test(name)
      ? 'mono'
      : flags & 2 ||
          /times|serif|roman|georgia|garamond|cambria|book|minion|palatino|baskerville|cmr|lmroman|nimbusrom|caslon|didot|bodoni/.test(
            name,
          )
        ? 'serif'
        : 'sans';
  const bold =
    (flags & 262144) !== 0 ||
    (weight !== undefined && weight >= 600) ||
    /bold|black|heavy|semibold|demi|cmbx/.test(name);
  const italic = (flags & 64) !== 0 || italicAngle !== 0 || /italic|oblique|cmti|cmsl/.test(name);
  return { family, bold, italic };
}

const MAX_WIDTH_ENTRIES = 65_536;

export function readFont(ctx: PDFContext, dict: PDFDict): FontInfo {
  const subtype = nameOf(ctx, get(dict, 'Subtype'));
  const base = nameOf(ctx, get(dict, 'BaseFont')) ?? '';
  let descriptorOwner = dict;
  let codeLength: 1 | 2 = 1;
  let refuse: Reason | undefined;
  let guessed = false;
  let width: (code: number) => number;

  if (subtype === 'Type0') {
    codeLength = 2;
    const enc = lookup(ctx, get(dict, 'Encoding'));
    if (enc instanceof PDFName) {
      const e = enc.decodeText();
      if (e === 'Identity-V') refuse = 'vertical-text';
      else if (e !== 'Identity-H') refuse = e.endsWith('-V') ? 'vertical-text' : 'font-encoding';
    } else if (enc instanceof PDFStream) {
      refuse = num(ctx, get(enc.dict, 'WMode')) === 1 ? 'vertical-text' : 'font-encoding';
    } else refuse = 'font-encoding';
    const descendants = lookup(ctx, get(dict, 'DescendantFonts'));
    const cid = descendants instanceof PDFArray ? dictOf(ctx, descendants.get(0)) : undefined;
    if (cid) descriptorOwner = cid;
    // Read as pdf.js reads it (rounded up), so both place the text alike.
    const dw = Math.ceil(num(ctx, get(cid, 'DW')) ?? 1000);
    const widths = new Map<number, number>();
    const w = lookup(ctx, get(cid, 'W'));
    if (w instanceof PDFArray) {
      let i = 0;
      while (i < w.size() && widths.size < MAX_WIDTH_ENTRIES) {
        const first = num(ctx, w.get(i));
        const next = lookup(ctx, w.get(i + 1));
        // pdf.js stops at the first start code that is not a whole number.
        if (first === undefined || !Number.isInteger(first)) break;
        if (next instanceof PDFArray) {
          for (let k = 0; k < next.size() && widths.size < MAX_WIDTH_ENTRIES; k++) {
            const v = num(ctx, next.get(k));
            if (v !== undefined) widths.set(first + k, v);
          }
          i += 2;
        } else {
          const last = num(ctx, next);
          const v = num(ctx, w.get(i + 2));
          if (last === undefined || v === undefined) break;
          for (let c = first; c <= last && widths.size < MAX_WIDTH_ENTRIES; c++) widths.set(c, v);
          i += 3;
        }
      }
    }
    width = (code) => widths.get(code) ?? dw;
  } else {
    // Type 3 glyphs are drawn by procedures that may paint anywhere: their extent is unknown.
    if (subtype === 'Type3') {
      refuse = 'type3-font';
      guessed = true;
    }
    const first = num(ctx, get(dict, 'FirstChar')) ?? 0;
    const arr = lookup(ctx, get(dict, 'Widths'));
    const descriptor = dictOf(ctx, get(dict, 'FontDescriptor'));
    const missing = num(ctx, get(descriptor, 'MissingWidth'));
    const standard = STANDARD[base.replace(/^[A-Z]{6}\+/, '').toLowerCase()];
    const fallback = standard ? standardWidth(standard) : () => missing ?? 500;
    if (arr instanceof PDFArray && subtype !== 'Type3') {
      const widths: number[] = [];
      for (let i = 0; i < Math.min(arr.size(), 256); i++) widths.push(num(ctx, arr.get(i)) ?? NaN);
      width = (code) => {
        const v = widths[code - first];
        // A code /Widths doesn't give: pdf.js uses /MissingWidth, else 0. With no
        // /MissingWidth the width is unknown (NaN): the run is placed as pdf.js places it but
        // can't be relied on for redaction.
        return v !== undefined && Number.isFinite(v) ? v : (missing ?? NaN);
      };
    } else {
      width = fallback;
      // pdf.js and other readers then use the font program's own widths, which may be wider.
      if (!standard && subtype !== 'Type3') guessed = true;
    }
  }

  const descriptor = dictOf(ctx, get(descriptorOwner, 'FontDescriptor'));
  const flags = num(ctx, get(descriptor, 'Flags')) ?? 0;
  let ascent = num(ctx, get(descriptor, 'Ascent')) ?? 0;
  let descent = num(ctx, get(descriptor, 'Descent')) ?? 0;
  if (!(ascent >= 400 && ascent <= 1500)) ascent = 800;
  if (!(descent <= 0 && descent >= -600)) descent = -200;
  if (descent === 0) descent = -200;
  const s = style(
    base,
    flags,
    num(ctx, get(descriptor, 'FontWeight')),
    num(ctx, get(descriptor, 'ItalicAngle')) ?? 0,
  );
  return {
    codeLength,
    width,
    ascent,
    descent,
    ...(refuse ? { refuse } : {}),
    ...(guessed ? { guessed } : {}),
    ...s,
  };
}

/**
 * Steps allowed in each pass over a structure tree (the walk down /K, the /ParentTree, and the
 * second walk from the elements it names); past it every MCID counts as described. Each pass
 * gets its own budget so a large, well-formed tree (a long Word export) is read in full.
 */
export const MAX_STRUCT_NODES = 1_000_000;

/** Whether a dictionary carries text that describes or replaces its content. */
const describes = (d: PDFDict) =>
  d.has(PDFName.of('Alt')) || d.has(PDFName.of('ActualText')) || d.has(PDFName.of('E'));

/**
 * Per page (by ref), the marked-content ids that a structure element with /Alt, /ActualText or
 * /E covers: removing their text would leave that description in the file. 'all' when the tree
 * is too big to walk. MCIDs whose page is not given are kept under ANY_PAGE.
 *
 * Malformed trees are read generously: any dictionary with an /MCID counts as a marked-content
 * reference (with or without /Type /MCR), and elements are found both from /K down and from the
 * /ParentTree, which maps each page's MCIDs straight to their elements.
 */
const ANY_PAGE = '*';
const altCache = new WeakMap<PDFDocument, Map<string, Set<number>> | 'all'>();

function describedMcids(doc: PDFDocument): Map<string, Set<number>> | 'all' {
  const hit = altCache.get(doc);
  if (hit) return hit;
  const ctx = doc.context;
  const out = new Map<string, Set<number>>();
  // An MCID whose page is unknown (no /Pg on the element or its parents) counts on every page.
  const add = (pg: PDFObject | string | undefined, mcid: number) => {
    const key = pg instanceof PDFRef ? String(pg) : typeof pg === 'string' ? pg : ANY_PAGE;
    let set = out.get(key);
    if (!set) out.set(key, (set = new Set()));
    set.add(mcid);
  };
  let result: Map<string, Set<number>> | 'all' = out;
  let steps = 0;
  const step = () => {
    if (++steps > MAX_STRUCT_NODES) throw new TooBig();
  };
  const nextPass = () => {
    steps = 0;
  };
  try {
    const root = dictOf(ctx, doc.catalog.get(PDFName.of('StructTreeRoot')));
    // Each element is walked at most twice: once undescribed, and again if the /ParentTree shows
    // it is described after all (its own /K may list MCIDs the tree's array leaves out).
    const seen = new Map<string, boolean>();
    type Item = { node: PDFObject | undefined; alt: boolean; pg: PDFObject | string | undefined };
    const stack: Item[] = [{ node: get(root, 'K'), alt: false, pg: undefined }];
    const walk = () => {
      while (stack.length > 0) {
        step();
        const { node, alt, pg } = stack.pop()!;
        if (node instanceof PDFRef) {
          const key = String(node);
          const was = seen.get(key);
          if (was === true || (was === false && !alt)) continue;
          seen.set(key, alt);
        }
        const v = lookup(ctx, node);
        if (v instanceof PDFNumber) {
          if (alt) add(pg, v.asNumber());
        } else if (v instanceof PDFArray) {
          for (let i = 0; i < v.size(); i++) stack.push({ node: v.get(i), alt, pg });
        } else if (v instanceof PDFDict) {
          const type = nameOf(ctx, get(v, 'Type'));
          if (type === 'OBJR') continue;
          const ownPg = get(v, 'Pg') ?? pg;
          const described = alt || describes(v);
          const mcid = num(ctx, get(v, 'MCID'));
          if (mcid !== undefined && described) add(ownPg, mcid);
          if (type !== 'MCR') stack.push({ node: get(v, 'K'), alt: described, pg: ownPg });
        }
      }
    };
    walk();
    nextPass();

    // Whether an element or one of its ancestors (by /P) describes its content, memoized.
    const ancestry = new Map<string, boolean>();
    const describedUp = (node: PDFObject | undefined): boolean => {
      const path: string[] = [];
      let answer = false;
      for (let cur = node, depth = 0; depth < 1000; depth++) {
        step();
        const key = cur instanceof PDFRef ? String(cur) : null;
        if (key !== null) {
          const known = ancestry.get(key);
          if (known !== undefined) {
            answer = known;
            break;
          }
          if (path.includes(key)) break;
          path.push(key);
        }
        const d = dictOf(ctx, cur);
        if (!d || d === root || nameOf(ctx, get(d, 'Type')) === 'StructTreeRoot') break;
        if (describes(d)) {
          answer = true;
          break;
        }
        cur = get(d, 'P');
      }
      for (const key of path) ancestry.set(key, answer);
      return answer;
    };

    // The page each /StructParents value belongs to.
    const pageOf = new Map<number, string>();
    for (const page of doc.getPages()) {
      const sp = num(ctx, page.node.get(PDFName.of('StructParents')));
      if (sp !== undefined) pageOf.set(sp, String(page.ref));
    }

    // The /ParentTree is a number tree: /Nums [key value ...] and /Kids. A value that is an
    // array lists, by MCID, the element that owns each marked-content sequence on the page.
    const trees: PDFObject[] = [];
    const parentTree = get(root, 'ParentTree');
    if (parentTree) trees.push(parentTree);
    const treeSeen = new Set<string>();
    const queued = new Set<string>();
    while (trees.length > 0) {
      step();
      const t = trees.pop()!;
      if (t instanceof PDFRef) {
        if (treeSeen.has(String(t))) continue;
        treeSeen.add(String(t));
      }
      const d = dictOf(ctx, t);
      if (!d) continue;
      const kids = lookup(ctx, get(d, 'Kids'));
      if (kids instanceof PDFArray) for (let i = 0; i < kids.size(); i++) trees.push(kids.get(i));
      const nums = lookup(ctx, get(d, 'Nums'));
      if (!(nums instanceof PDFArray)) continue;
      for (let i = 0; i + 1 < nums.size(); i += 2) {
        step();
        const key = num(ctx, nums.get(i));
        const value = nums.get(i + 1);
        const list = lookup(ctx, value);
        const elements = list instanceof PDFArray ? list.asArray() : [value];
        elements.forEach((element, mcid) => {
          step();
          const up = describedUp(element);
          const page = list instanceof PDFArray && key !== undefined ? pageOf.get(key) : undefined;
          if (list instanceof PDFArray && up) add(page, mcid);
          // Walk the element's own /K too: it may list MCIDs the array does not. An element owns
          // many MCIDs; queue it once.
          const e = dictOf(ctx, element);
          if (!e) return;
          if (element instanceof PDFRef) {
            const key = String(element);
            if (queued.has(key)) return;
            queued.add(key);
          }
          stack.push({ node: element, alt: up, pg: get(e, 'Pg') ?? page });
        });
      }
    }
    nextPass();
    walk();
  } catch {
    result = 'all';
  }
  altCache.set(doc, result);
  return result;
}

class TooBig extends Error {}

/** The interpreter's view of a page's (inherited) resources, cached per font object. */
export function pageResources(page: PDFPage): Resources {
  const ctx = page.doc.context;
  let resources: PDFDict | undefined;
  try {
    resources = page.node.Resources();
  } catch {
    resources = undefined;
  }
  const sub = (key: string) => dictOf(ctx, get(resources, key));
  const fonts = sub('Font');
  const props = sub('Properties');
  const states = sub('ExtGState');
  const xobjects = sub('XObject');
  const cache = new Map<string, FontInfo | undefined>();
  return {
    font(name) {
      if (cache.has(name)) return cache.get(name);
      let info: FontInfo | undefined;
      try {
        const d = dictOf(ctx, get(fonts, name));
        info = d ? readFont(ctx, d) : undefined;
      } catch {
        info = undefined;
      }
      cache.set(name, info);
      return info;
    },
    propertiesReplaceText(name) {
      const d = dictOf(ctx, get(props, name));
      return !!d && describes(d);
    },
    propertiesMcid(name) {
      const id = num(ctx, get(dictOf(ctx, get(props, name)), 'MCID'));
      return id !== undefined && Number.isInteger(id) ? id : null;
    },
    mcidAltText(mcid) {
      const described = describedMcids(page.doc);
      return (
        described === 'all' ||
        !!described.get(String(page.ref))?.has(mcid) ||
        !!described.get(ANY_PAGE)?.has(mcid)
      );
    },
    extGState(name) {
      const raw = get(states, name);
      // A name the page's resources don't have: other readers may find it elsewhere.
      if (raw === undefined) return 'unreadable';
      const d = dictOf(ctx, raw);
      if (!d) return 'unreadable';
      const bm = lookup(ctx, get(d, 'BM'));
      const bmName =
        bm instanceof PDFName ? bm.decodeText() : bm instanceof PDFArray ? '' : 'Normal';
      const smask = lookup(ctx, get(d, 'SMask'));
      const identity = (v: PDFObject | undefined) =>
        v === undefined || (v instanceof PDFName && v.decodeText() === 'Identity');
      // pdf.js takes /TR2 over /TR: either one set to something else may change colours.
      const tr = [lookup(ctx, get(d, 'TR')), lookup(ctx, get(d, 'TR2'))].find((v) => !identity(v));
      return {
        font: d.has(PDFName.of('Font')),
        blends:
          (bmName !== 'Normal' && bmName !== 'Compatible') ||
          (smask !== undefined && !(smask instanceof PDFName && smask.decodeText() === 'None')) ||
          tr !== undefined,
      };
    },
    isImage(name) {
      const x = lookup(ctx, get(xobjects, name));
      return x instanceof PDFStream && nameOf(ctx, get(x.dict, 'Subtype')) === 'Image';
    },
    form(name) {
      const x = lookup(ctx, get(xobjects, name));
      if (!(x instanceof PDFStream) || nameOf(ctx, get(x.dict, 'Subtype')) !== 'Form') {
        return undefined;
      }
      const numbers = (key: string, n: number) => {
        const a = lookup(ctx, get(x.dict, key));
        if (!(a instanceof PDFArray) || a.size() !== n) return undefined;
        const out = Array.from({ length: n }, (_, i) => num(ctx, a.get(i)) ?? NaN);
        return out.every(Number.isFinite) ? out : undefined;
      };
      const bbox = numbers('BBox', 4) as [number, number, number, number] | undefined;
      if (!bbox) return undefined;
      const matrix = (numbers('Matrix', 6) as Matrix | undefined) ?? [1, 0, 0, 1, 0, 0];
      return { bbox, matrix };
    },
  };
}

export interface PageText extends PageContent {
  interpretation: Interpretation;
}

/** Decode and interpret one page. Never throws for malformed content. */
export function readPageText(page: PDFPage): PageText {
  const content = readContent(page);
  const empty: Interpretation = {
    runs: [],
    refuse: null,
    forms: [],
    paints: [],
    spans: [],
    used: new Map(),
  };
  if (!content.content) return { ...content, interpretation: empty };
  let interpretation: Interpretation;
  try {
    interpretation = interpret(content.content, pageResources(page));
  } catch {
    return { ...content, refuse: 'malformed', interpretation: empty };
  }
  return { ...content, interpretation };
}

/** SHA-256 of bytes, as hex. */
export async function sha256(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
