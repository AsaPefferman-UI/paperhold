// Whether pdf-lib and pdf.js would read different versions of some object in a file.
//
// pdf-lib ignores the cross-reference table: it reads every "N G obj" in byte order and the last
// definition of an object wins. pdf.js follows the cross-reference table (and the /Prev chain
// of incremental updates). In a well-formed file with incremental updates the two agree,
// because each update appends both the new definition and a table pointing to it. A doctored
// file can make them disagree; then the editor would show (and pdf.js check) one version of a
// page while core edits another. Removal is refused for such a file.
//
// `versionsDisagree` (the older check) reads the table only when an object number has two
// headers. `readersDisagree` compares every object the document reaches with the table, and
// refuses whatever it can't compare: an unreadable table, bytes before the header, a header it
// doesn't count. How pdf.js reads a damaged file is not modelled; such files are refused, and
// the editor then compares what pdf.js shows of the original and of the saved file.
import {
  PDFArray,
  PDFContext,
  PDFDict,
  PDFHexString,
  PDFName,
  PDFNull,
  PDFNumber,
  PDFInvalidObject,
  type PDFObject,
  PDFObjectParser,
  PDFRawStream,
  PDFRef,
  PDFStream,
  PDFString,
} from 'pdf-lib';
import { decodeChecked, decodeMismatch, inflateCapped, oneByteShort } from './page.ts';
import { PDFJS_STANDARD_FONT_NAMES } from './pdfjs-standard-fonts.ts';
import { Tokenizer, type Token } from './tokenizer.ts';
import {
  pdfjsEndstreamAt,
  pdfLibStreamData,
  pdfjsHeader,
  pdfjsHexString,
  pdfjsObjStmHeader,
  pdfjsObject,
  pdfjsStreamData,
  pdfjsXrefTable,
  type PdfjsValue,
} from './pdfjs-syntax.ts';

/** Sections followed along /Prev, at most. */
const MAX_SECTIONS = 1000;

interface Entry {
  /** 0 free, 1 at a byte offset, 2 inside an object stream (offset = the stream's number). */
  type: 0 | 1 | 2;
  offset: number;
  /** Type 1: the generation. Type 2: the index within the object stream. */
  third: number;
}

interface Table {
  entries: Map<number, Entry>;
  /** Where each cross-reference stream section's object header starts. */
  streams: number[];
  /** /Root of the newest section, as "N G". */
  root: string | null;
}

const isDigit = (c: number) => c >= 0x30 && c <= 0x39;
/** JavaScript's \s, for bytes read as latin1: tab, LF, VT, FF, CR, space and no-break space. */
const isSpace = (c: number) => c === 0x20 || (c >= 0x09 && c <= 0x0d) || c === 0xa0;
/** JavaScript's \w. */
const isWord = (c: number) =>
  isDigit(c) || (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a) || c === 0x5f;

/**
 * Byte offsets of every "N G obj" header, by object number, in file order: what the regular
 * expression /(?<![\w.+-])(\d{1,10})\s+(\d{1,5})\s*obj\b/g finds in the file read as latin1.
 * No white space is needed before `obj`: pdf-lib and pdf.js both read `10 0obj` as a header
 * (review 16 I). A header split by a comment is `strayHeader`'s.
 * Scanned as bytes from each "obj" backwards: decoding a 200 MB file to text and running the
 * expression over it took most of a second, on every inspect and every save.
 */
export function definitions(bytes: Uint8Array): Map<number, number[]> {
  const out = new Map<number, number[]>();
  for (let p = bytes.indexOf(0x6f); p !== -1; p = bytes.indexOf(0x6f, p + 1)) {
    // "obj", not followed by a word character.
    if (bytes[p + 1] !== 0x62 || bytes[p + 2] !== 0x6a) continue;
    if (p + 3 < bytes.length && isWord(bytes[p + 3]!)) continue;
    // Backwards: spaces, the generation (1-5 digits), spaces, the number (1-10 digits). Each
    // run is taken whole, as the expression must: a digit run is bounded by spaces or by a
    // character that is not part of a number.
    let i = p - 1;
    if (i < 0 || !(isSpace(bytes[i]!) || isDigit(bytes[i]!))) continue;
    while (i >= 0 && isSpace(bytes[i]!)) i--;
    let digits = 0;
    for (; i >= 0 && isDigit(bytes[i]!) && digits <= 5; i--) digits++;
    if (digits === 0 || digits > 5 || i < 0 || !isSpace(bytes[i]!)) continue;
    while (i >= 0 && isSpace(bytes[i]!)) i--;
    digits = 0;
    for (; i >= 0 && isDigit(bytes[i]!) && digits <= 10; i--) digits++;
    if (digits === 0 || digits > 10) continue;
    if (i >= 0) {
      const c = bytes[i]!;
      if (isWord(c) || c === 0x2e || c === 0x2b || c === 0x2d) continue;
    }
    const start = i + 1;
    let num = 0;
    for (let k = start; k < start + digits; k++) num = num * 10 + bytes[k]! - 0x30;
    const list = out.get(num);
    if (list) list.push(start);
    else out.set(num, [start]);
  }
  return out;
}

/**
 * The offset of an "obj" keyword that a reader could take as an object header but `definitions`
 * doesn't count, or null: one right after digits that don't make a counted header (a
 * generation of 6 or more digits, a number of 11 or more), or one on the line after a comment
 * (pdf.js skips comments between a header's tokens, so `3 0 %x` + newline + `obj` is a header to
 * it). Other "obj" words (in text, after letters) are not headers to anyone.
 */
export function strayHeader(bytes: Uint8Array): number | null {
  const counted = new Set<number>();
  for (const list of definitions(bytes).values()) for (const at of list) counted.add(at);
  for (let p = bytes.indexOf(0x6f); p !== -1; p = bytes.indexOf(0x6f, p + 1)) {
    if (bytes[p + 1] !== 0x62 || bytes[p + 2] !== 0x6a) continue;
    if (p + 3 < bytes.length && isWord(bytes[p + 3]!)) continue;
    if (p > 0 && isWord(bytes[p - 1]!)) continue; // "endobj", or a longer word
    let i = p - 1;
    let lines = 0;
    while (i >= 0 && isSpace(bytes[i]!)) {
      if (bytes[i] === 0x0a || bytes[i] === 0x0d) lines++;
      i--;
    }
    if (i < 0) continue;
    if (isDigit(bytes[i]!)) {
      // The header `definitions` would count ends here: find where its number starts.
      let k = i;
      while (k >= 0 && isDigit(bytes[k]!)) k--;
      while (k >= 0 && isSpace(bytes[k]!)) k--;
      let start = k;
      while (start >= 0 && isDigit(bytes[start]!)) start--;
      if (!counted.has(start + 1)) return p;
      continue;
    }
    if (lines > 0) {
      // Does the line that ends at i hold a comment?
      for (let k = i; k >= 0 && bytes[k] !== 0x0a && bytes[k] !== 0x0d; k--) {
        if (bytes[k] === 0x25) return p;
      }
    }
  }
  return null;
}

/** Whether the file starts with its header, as pdf-lib and pdf.js count offsets alike. */
const startsWithHeader = (bytes: Uint8Array) =>
  bytes.length >= 5 &&
  bytes[0] === 0x25 &&
  bytes[1] === 0x50 &&
  bytes[2] === 0x44 &&
  bytes[3] === 0x46 &&
  bytes[4] === 0x2d;

const latin1 = (bytes: Uint8Array, from: number, to: number) =>
  new TextDecoder('latin1').decode(bytes.subarray(Math.max(0, from), Math.min(bytes.length, to)));

/** The newest entry for each object, following the table chain from the last startxref. */
function crossReferences(bytes: Uint8Array): Map<number, Entry> | null {
  return readTables(bytes)?.entries ?? null;
}

function readTables(bytes: Uint8Array): Table | null {
  const tail = latin1(bytes, bytes.length - 2048, bytes.length);
  const found = [...tail.matchAll(/startxref\s+(\d+)/g)].at(-1);
  if (!found) return null;
  const entries = new Map<number, Entry>();
  const table: Table = { entries, streams: [], root: null };
  const set = (num: number, e: Entry) => {
    if (!entries.has(num)) entries.set(num, e);
  };
  const setRoot = (root: string) => {
    if (table.root === null) table.root = root;
  };
  const visited = new Set<number>();
  const queue = [Number(found[1])];
  while (queue.length > 0) {
    const offset = queue.shift()!;
    if (visited.has(offset)) continue;
    if (visited.size >= MAX_SECTIONS || offset >= bytes.length) return null;
    visited.add(offset);
    // As pdf.js's readXRef: "xref" starts a table, "num gen obj" a stream.
    const header = pdfjsHeader(bytes, offset);
    if (header) {
      table.streams.push(offset);
      if (!readStream(bytes, header.body, set, queue, setRoot)) return null;
    } else if (!readTable(bytes, offset, set, queue, setRoot)) {
      return null;
    }
  }
  return table;
}

/**
 * A classic "xref" table and its trailer, read with the mirror of pdf.js's parser
 * (`pdfjsXrefTable`), so what pdf.js doesn't read as /Prev, /XRefStm or /Root (in a string,
 * say: review 8) isn't taken as one. A /Prev or /XRefStm that is not a direct integer is
 * refused: pdf.js would resolve a reference, with the table not yet read.
 */
function readTable(
  bytes: Uint8Array,
  offset: number,
  set: (num: number, e: Entry) => void,
  queue: number[],
  setRoot: (root: string) => void,
): boolean {
  const table = pdfjsXrefTable(bytes, offset);
  if (!table) return false;
  for (const e of table.entries) {
    // pdf.js throws on a table whose object 0 is in use.
    if (e.num === 0 && !e.free) return false;
    set(
      e.num,
      e.free ? { type: 0, offset: 0, third: 0 } : { type: 1, offset: e.offset, third: e.gen },
    );
  }
  return trailerLinks(table.trailer, queue, setRoot, true);
}

/** /Root, /Prev and (for a classic trailer) /XRefStm from a trailer read by the mirror. */
function trailerLinks(
  dict: Map<string, PdfjsValue>,
  queue: number[],
  setRoot: (root: string) => void,
  classic: boolean,
): boolean {
  const root = dict.get('Root');
  if (root && typeof root === 'object' && 'ref' in root) setRoot(root.ref);
  const int = (v: PdfjsValue | undefined) => typeof v === 'number' && Number.isInteger(v) && v >= 0;
  const stm = dict.get('XRefStm');
  if (classic && stm !== undefined) {
    if (!int(stm)) return false;
    // A hybrid file's /XRefStm lists the objects in object streams. pdf.js (XRef.readXRef)
    // adds it to the END of its queue, then /Prev, and keeps the first entry it reads for a
    // number (review 9).
    queue.push(stm as number);
  }
  const prev = dict.get('Prev');
  if (prev !== undefined) {
    if (!int(prev)) return false;
    queue.push(prev as number);
  }
  return true;
}

/** At most this many decoded bytes are read from one cross-reference stream. */
const MAX_XREF_BYTES = 64 * 1024 * 1024;

/** Undo PNG predictors (10-15) row by row: each row starts with its filter type. */
function unpredict(data: Uint8Array, columns: number): Uint8Array | null {
  const row = columns + 1;
  if (columns <= 0 || data.length % row !== 0) return null;
  const rows = data.length / row;
  const out = new Uint8Array(rows * columns);
  for (let r = 0; r < rows; r++) {
    const type = data[r * row]!;
    for (let c = 0; c < columns; c++) {
      const raw = data[r * row + 1 + c]!;
      const left = c > 0 ? out[r * columns + c - 1]! : 0;
      const up = r > 0 ? out[(r - 1) * columns + c]! : 0;
      const upLeft = r > 0 && c > 0 ? out[(r - 1) * columns + c - 1]! : 0;
      let v: number;
      if (type === 0) v = raw;
      else if (type === 1) v = raw + left;
      else if (type === 2) v = raw + up;
      else if (type === 3) v = raw + ((left + up) >> 1);
      else if (type === 4) {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - upLeft);
        v = raw + (pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft);
      } else return null;
      out[r * columns + c] = v & 255;
    }
  }
  return out;
}

/**
 * A cross-reference stream object whose body starts at `body`. Its dictionary is read with the
 * mirror of pdf.js's parser (review 8: pdf-lib's reading could differ), and every value used
 * must be direct: pdf.js would resolve a reference with the table not yet read. The data are
 * /Length bytes after the line that holds `stream`, and `endstream` must follow, so pdf.js
 * doesn't search for the end itself.
 */
function readStream(
  bytes: Uint8Array,
  body: number,
  set: (num: number, e: Entry) => void,
  queue: number[],
  setRoot: (root: string) => void,
): boolean {
  const read = pdfjsObject(bytes, body);
  if (!read || read.streamAt === undefined) return false;
  const value = read.value;
  if (typeof value !== 'object' || value === null || !('dict' in value)) return false;
  const dict = new Map(value.dict);
  const name = (v: PdfjsValue | undefined) =>
    v && typeof v === 'object' && 'name' in v ? v.name : undefined;
  const int = (v: PdfjsValue | undefined) =>
    typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : undefined;
  const ints = (key: string) => {
    const a = dict.get(key);
    if (!Array.isArray(a)) return null;
    const out = a.map((v) => int(v) ?? NaN);
    return out.every((v) => !Number.isNaN(v)) ? out : null;
  };
  if (name(dict.get('Type')) !== 'XRef') return false;
  const w = ints('W');
  if (!w || w.length !== 3 || w.some((v) => v > 8)) return false;
  const size = int(dict.get('Size'));
  const index = dict.has('Index') ? ints('Index') : size !== undefined ? [0, size] : null;
  if (!index || index.length % 2 !== 0) return false;
  const length = int(dict.get('Length'));
  if (length === undefined) return false;
  const start = pdfjsStreamData(bytes, read.streamAt);
  if (start + length > bytes.length || !pdfjsEndstreamAt(bytes, start + length)) return false;
  let data = bytes.subarray(start, start + length);
  // pdf.js reads /F and /DP before /Filter and /DecodeParms: refuse rather than guess.
  if (dict.has('F') || dict.has('DP')) return false;
  const filter = dict.get('Filter');
  if (filter !== undefined) {
    const one = Array.isArray(filter) && filter.length === 1 ? filter[0] : filter;
    if (name(one) !== 'FlateDecode') return false;
    try {
      data = inflateCapped(data, MAX_XREF_BYTES);
    } catch {
      return false;
    }
  }
  let parms = dict.get('DecodeParms');
  // One filter in an array takes its parameters from an array too.
  if (Array.isArray(filter) && Array.isArray(parms) && parms.length === 1) parms = parms[0];
  if (parms !== undefined && parms !== null) {
    if (typeof parms !== 'object' || !('dict' in parms)) return false;
    const p = new Map(parms.dict);
    // unpredict handles one 8-bit colour per sample, as xref streams use.
    // pdf.js reads /BPC before /BitsPerComponent: both, when there, must be 8.
    const colors = p.get('Colors');
    if (colors !== undefined && colors !== 1) return false;
    for (const key of ['BPC', 'BitsPerComponent']) {
      if (p.get(key) !== undefined && p.get(key) !== 8) return false;
    }
    const predictor = p.get('Predictor');
    const columns = p.get('Columns');
    if (predictor !== undefined && int(predictor) === undefined) return false;
    if (columns !== undefined && int(columns) === undefined) return false;
    const pr = int(predictor) ?? 1;
    // pdf.js refuses predictors other than 1, 2 and 10-15 (and rebuilds its table).
    if (pr >= 10 && pr <= 15) {
      const un = unpredict(data, int(columns) ?? 1);
      if (!un) return false;
      data = un;
    } else if (pr !== 1) return false;
  }
  const width = w[0]! + w[1]! + w[2]!;
  let at = 0;
  const field = (n: number, fallback: number) => {
    if (n === 0) return fallback;
    let v = 0;
    for (let k = 0; k < n; k++) v = v * 256 + data[at++]!;
    return v;
  };
  for (let i = 0; i < index.length; i += 2) {
    for (let k = 0; k < index[i + 1]!; k++) {
      if (at + width > data.length) return false;
      const type = field(w[0]!, 1);
      const second = field(w[1]!, 0);
      const third = field(w[2]!, 0);
      set(
        index[i]! + k,
        type === 1
          ? { type: 1, offset: second, third }
          : type === 2
            ? { type: 2, offset: second, third }
            : { type: 0, offset: 0, third: 0 },
      );
    }
  }
  return trailerLinks(dict, queue, setRoot, false);
}

/**
 * True when some object is defined more than once and the cross-reference table does not
 * point to the definition pdf-lib keeps (the last one in the file).
 */
export function versionsDisagree(bytes: Uint8Array): boolean {
  const defs = definitions(bytes);
  const twice = [...defs].filter(([, list]) => list.length > 1);
  if (twice.length === 0) return false;
  const table = crossReferences(bytes);
  if (!table) return false;
  const last = (num: number) => defs.get(num)?.at(-1) ?? -1;
  for (const [num, list] of twice) {
    const e = table.get(num);
    if (!e || e.type === 0) return true;
    if (e.type === 1 && e.offset !== list.at(-1)) return true;
    // In an object stream: pdf-lib keeps that version only if the stream comes later.
    if (e.type === 2 && last(e.offset) < list.at(-1)!) return true;
  }
  return false;
}

/** Objects compared at most; past it the file counts as disagreeing. */
const MAX_COMPARED = 1_000_000;

/**
 * An object stream as both readers see it: the decoded data pdf-lib parses each member from
 * (to its end), and, per member, the bytes pdf.js parses it from (XRef.fetchCompressed: up to
 * the next member's offset; the last member to the end of the decoded data, or, for a stream
 * with no filter, to the end of the FILE, `Stream.makeSubStream` with no length).
 */
type Pack =
  | {
      data: Uint8Array;
      first: number;
      nums: number[];
      offsets: number[];
      /** pdf.js's source for the last member: the bytes and where the decoded data start. */
      tail: [Uint8Array, number];
    }
  | { problem: string }
  | null;

/**
 * pdf.js's object for `num`, read where the table says: null when it can't be read there, or
 * a problem when its object stream may decode differently in pdf.js (`decodeMismatch`) or
 * pdf.js reads its members differently. The object stream is decoded with pdf-lib's own
 * decoder, which is what pdf-lib read, so a mismatch must be refused rather than compared.
 * `src` is where pdf-lib parses the object; `pdfjs` is the source pdf.js parses it from.
 */
function tableObject(
  bytes: Uint8Array,
  table: Table,
  num: number,
  ctx: PDFContext,
  packs: Map<number, Pack>,
):
  | { gen: number; obj: PDFObject; src: [Uint8Array, number]; pdfjs: [Uint8Array, number] }
  | { problem: string }
  | null {
  const e = table.entries.get(num);
  if (!e || e.type === 0) return null;
  if (e.type === 1) {
    const plain = plainAt(bytes, e.offset, num, e.third, ctx);
    return plain && { ...plain, pdfjs: plain.src };
  }
  let pack = packs.get(e.offset);
  if (pack === undefined) {
    pack = readPack(bytes, table, e.offset, ctx);
    packs.set(e.offset, pack);
  }
  if (pack && 'problem' in pack) return pack;
  if (!pack || pack.nums[e.third] !== num) return null;
  const i = e.third;
  const at = pack.first + pack.offsets[i]!;
  const pdfjs: [Uint8Array, number] =
    i < pack.nums.length - 1
      ? [pack.data.subarray(at, pack.first + pack.offsets[i + 1]!), 0]
      : [pack.tail[0], pack.tail[1] + at];
  try {
    return {
      gen: 0,
      obj: PDFObjectParser.forBytes(pack.data.subarray(at), ctx).parseObject(),
      src: [pack.data, at],
      pdfjs,
    };
  } catch {
    return null;
  }
}

/** Object stream `holderNum`, decoded, with its header as pdf.js reads it (see `Pack`). */
function readPack(bytes: Uint8Array, table: Table, holderNum: number, ctx: PDFContext): Pack {
  const holder = table.entries.get(holderNum);
  // pdf.js (fetchCompressed) always fetches the object stream as generation 0, and throws
  // "Inconsistent generation" for every member when the table says otherwise (review 9).
  if (holder?.type === 1 && holder.third !== 0) {
    return { problem: `its object stream ${holderNum} has generation ${holder.third}, not 0` };
  }
  const raw =
    holder?.type === 1 ? plainAt(bytes, holder.offset, holderNum, holder.third, ctx) : null;
  if (!raw || !(raw.obj instanceof PDFRawStream)) return null;
  const why = decodeMismatch(ctx, raw.obj.dict);
  if (why) return { problem: `its object stream ${holderNum} ${why}` };
  // /First and /N as pdf.js reads them (direct integers; a reference is refused).
  const read = pdfjsObject(raw.src[0], raw.src[1]);
  const value = read?.value;
  if (!read || read.streamAt === undefined || typeof value !== 'object' || value === null) {
    return null;
  }
  if (!('dict' in value)) return null;
  const dict = new Map(value.dict);
  const first = dict.get('First');
  const n = dict.get('N');
  if (typeof first !== 'number' || !Number.isInteger(first) || first < 0) return null;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 0) return null;
  const data = decodeChecked(ctx, raw.obj);
  if (!data) return null;
  const header = pdfjsObjStmHeader(data, n);
  // pdf.js throws for every member of the stream.
  if (!header) return null;
  // pdf.js reads the first member at /First plus its offset; before the data, it throws.
  if (n > 0 && first + header.offsets[0]! < 0) {
    return { problem: `its object stream ${holderNum} puts its first object before its data` };
  }
  for (let i = 0; i + 1 < n; i++) {
    // pdf.js throws on a negative length, for every member; an empty one reads nothing.
    if (header.offsets[i + 1]! <= header.offsets[i]!) {
      return { problem: `its object stream ${holderNum} lists offsets out of order` };
    }
  }
  if (new Set(header.nums).size !== header.nums.length) {
    return { problem: `its object stream ${holderNum} lists an object twice` };
  }
  let tail: [Uint8Array, number] = [data, 0];
  if (!dict.has('Filter') && !dict.has('F')) {
    // No filter: pdf.js's last member runs on into the file. pdf-lib's data must be the bytes
    // there, or the two read different streams.
    const start = pdfjsStreamData(raw.src[0], read.streamAt);
    const there = raw.src[0].subarray(start, start + data.length);
    if (
      raw.src[0] !== bytes ||
      there.length !== data.length ||
      there.some((b, k) => b !== data[k])
    ) {
      return { problem: `its object stream ${holderNum} is not where pdf.js reads it` };
    }
    tail = [bytes, start];
  }
  return { data, first, nums: header.nums, offsets: header.offsets, tail };
}

/**
 * Why pdf.js may read pdf-lib's rewrite of the object whose source starts at `start` other than
 * it read the source, or null. pdf-lib re-serializes every object it doesn't copy
 * (dictionaries, arrays, names, numbers, keywords, and every stream's dictionary) in its own
 * spelling, so a token the two read differently changes the download for pdf.js (review 6:
 * `/G#6a`, `[truefalse]`; review 7: `[8 0 R0]`, a reference only pdf-lib sees). Rather than
 * list such tokens, this reads the source with a mirror of pdf.js's lexer and parser
 * (`pdfjsObject`), parses it with pdf-lib, serializes what pdf-lib read, and reads that with the
 * mirror too: the two readings must be the same. For a stream only the dictionary is compared,
 * without /Length (pdf-lib writes the data's length; `lengthProblem` checks it was the same),
 * and pdf-lib is given only the bytes before the keyword `stream`, so it doesn't copy the data.
 * Numbers may differ in the last bits: pdf.js and pdf-lib turn decimals into doubles slightly
 * differently. `pdfjs` is the source pdf.js reads, when it is not pdf-lib's: an object stream
 * member pdf.js reads only up to the next member, or past the stream's end (review 8).
 */
export function syntaxProblem(
  bytes: Uint8Array,
  start: number,
  pdfjs: [Uint8Array, number] = [bytes, start],
): string | null {
  const theirs = pdfjsObject(pdfjs[0], pdfjs[1]);
  if (!theirs) return "pdf.js can't read it";
  const same = pdfjs[0] === bytes && pdfjs[1] === start;
  // A stream is only read from where pdf-lib reads it (an object stream holds no streams).
  if (theirs.streamAt !== undefined && !same) return 'a stream inside an object stream';
  const end = theirs.streamAt ?? bytes.length;
  let obj: PDFObject;
  try {
    obj = PDFObjectParser.forBytes(bytes.subarray(start, end), PDFContext.create()).parseObject();
  } catch {
    return "pdf-lib can't read it";
  }
  const out = new Uint8Array(obj.sizeInBytes());
  obj.copyBytesInto(out, 0);
  const ours = pdfjsObject(out, 0);
  const strip = (v: PdfjsValue): PdfjsValue =>
    theirs.streamAt !== undefined && typeof v === 'object' && v !== null && 'dict' in v
      ? { dict: v.dict.filter(([k]) => k !== 'Length') }
      : v;
  const before = strip(theirs.value);
  const after = ours && ours.streamAt === undefined ? strip(ours.value) : undefined;
  if (after === undefined || !sameValue(before, after)) {
    return `pdf.js would read pdf-lib's rewrite of it differently (${describeDifference(before, after)})`;
  }
  return null;
}

/** Two readings are the same, numbers within rounding. */
function sameValue(a: PdfjsValue, b: PdfjsValue): boolean {
  if (typeof a === 'number' || typeof b === 'number') {
    return (
      typeof a === 'number' &&
      typeof b === 'number' &&
      (a === b || Math.abs(a - b) <= 1e-12 * Math.max(1, Math.abs(a)))
    );
  }
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return a === b;
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((x, i) => sameValue(x, b[i]!))
    );
  }
  if ('dict' in a || 'dict' in b) {
    return (
      'dict' in a &&
      'dict' in b &&
      a.dict.length === b.dict.length &&
      a.dict.every(([k, v], i) => b.dict[i]![0] === k && sameValue(v, b.dict[i]![1]))
    );
  }
  return JSON.stringify(a) === JSON.stringify(b);
}

/** A short pointer to where two readings first differ, for whoever debugs a refusal. */
function describeDifference(a: PdfjsValue, b: PdfjsValue | undefined): string {
  const x = JSON.stringify(a) ?? 'nothing';
  const y = JSON.stringify(b) ?? 'nothing';
  let i = 0;
  while (i < x.length && x[i] === y[i]) i++;
  const from = Math.max(0, i - 20);
  return `${x.slice(from, i + 30)} vs ${y.slice(from, i + 30)}`;
}

/**
 * The object written "num gen obj" at `offset`, or null. The header is read as pdf.js reads it
 * (`pdfjsHeader`: whitespace and comments before and between the tokens; "obj.5" or "obj5"
 * refused).
 */
function plainAt(
  bytes: Uint8Array,
  offset: number,
  num: number,
  gen: number,
  ctx: PDFContext,
): { gen: number; obj: PDFObject; src: [Uint8Array, number] } | null {
  const head = pdfjsHeader(bytes, offset);
  if (!head || head.num !== num || head.gen !== gen) return null;
  try {
    const obj = PDFObjectParser.forBytes(bytes.subarray(head.body), ctx).parseObject();
    return { gen, obj, src: [bytes, head.body] };
  } catch {
    return null;
  }
}

function roundTrips(obj: PDFObject, ctx: PDFContext): boolean {
  try {
    // Serializing a stream sets its /Length in place, so write a copy.
    const copy = obj.clone(ctx);
    const out = new Uint8Array(copy.sizeInBytes());
    copy.copyBytesInto(out, 0);
    const parser = PDFObjectParser.forBytes(out, ctx);
    const again = parser.parseObject();
    // The whole of it must be that one object (pdf-lib's reader wants "endobj" right after).
    const rest = parser as unknown as {
      skipWhitespaceAndComments(): void;
      bytes: { done(): boolean };
    };
    rest.skipWhitespaceAndComments();
    return rest.bytes.done() && sameObject(copy, again);
  } catch {
    return false;
  }
}

function sameObject(a: PDFObject, b: PDFObject): boolean {
  if (a instanceof PDFRawStream || b instanceof PDFRawStream) {
    if (!(a instanceof PDFRawStream && b instanceof PDFRawStream)) return false;
    if (a.dict.toString() !== b.dict.toString()) return false;
    const x = a.contents;
    const y = b.contents;
    if (x.length !== y.length) return false;
    for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false;
    return true;
  }
  return a.toString() === b.toString();
}

/**
 * Why pdf.js and pdf-lib could end a stream in different places, or null. pdf.js takes the
 * data length from /Length (direct or indirect) and stops there; pdf-lib 1.17 ignores an
 * indirect /Length and scans for "endstream", counting a "stream" keyword inside the data as
 * nesting. They agree only when /Length resolves to a non-negative integer equal to the data
 * pdf-lib kept.
 */
export function lengthProblem(ctx: PDFContext, stream: PDFRawStream): string | null {
  const raw = stream.dict.get(PDFName.of('Length'));
  const length = raw instanceof PDFRef ? ctx.lookup(raw) : raw;
  if (!(length instanceof PDFNumber)) return '/Length is not a number';
  const n = length.asNumber();
  if (!Number.isInteger(n) || n < 0) return `/Length ${n} is not a whole number of bytes`;
  // LibreOffice's Flate streams ending in 0x0D, which pdf-lib takes for a line end, decode the
  // same in both readers (`oneByteShort`).
  if (n !== stream.contents.length && !oneByteShort(ctx, stream)) {
    return `/Length says ${n} bytes but ${stream.contents.length} were read`;
  }
  return null;
}

/**
 * Why pdf.js and pdf-lib could read the stream of the object whose body starts at `body`
 * differently, or null (not a stream to pdf.js: `syntaxProblem` compares what each reads
 * there). Every stream either reader parses goes through this one check: every object header
 * in the file, object streams and cross-reference streams included, which `readersDisagree`
 * otherwise reaches only through the table (review 15 H). The two must:
 * - start the data at the same byte (pdf-lib after `stream` and SP CR LF, CR LF, CR or LF if
 *   there; pdf.js after the next line end: review 14 F);
 * - take the same length (`lengthProblem`: pdf-lib ignores an indirect /Length and scans for
 *   `endstream`, counting a `stream` keyword in the data as nesting);
 * - find `endstream` right after it (pdf.js otherwise searches for the keyword itself);
 * - decode it alike when pdf-lib decodes it (an object stream: `decodeMismatch`).
 * An indirect /Length's object number is added to `lengths`, so it is compared too.
 */
export function streamProblem(
  bytes: Uint8Array,
  body: number,
  ctx: PDFContext,
  holder: boolean,
  lengths: number[],
): string | null {
  const theirs = pdfjsObject(bytes, body);
  if (!theirs || theirs.streamAt === undefined) return null;
  const at = theirs.streamAt;
  const start = pdfjsStreamData(bytes, at);
  if (pdfLibStreamData(bytes, at) !== start) {
    return 'its data starts at another byte for pdf.js (no line end right after `stream`)';
  }
  let obj: PDFObject;
  try {
    obj = PDFObjectParser.forBytes(bytes.subarray(body), ctx).parseObject();
  } catch {
    return "pdf-lib can't read it";
  }
  if (!(obj instanceof PDFRawStream)) return 'pdf-lib does not read a stream there';
  const raw = obj.dict.get(PDFName.of('Length'));
  if (raw instanceof PDFRef) lengths.push(raw.objectNumber);
  const length = lengthProblem(ctx, obj);
  if (length) return length;
  const n = (ctx.lookup(raw) as PDFNumber).asNumber();
  if (!pdfjsEndstreamAt(bytes, start + n)) return '`endstream` does not follow its /Length';
  if (holder || obj.dict.lookup(PDFName.of('Type')) === PDFName.of('ObjStm')) {
    const why = decodeMismatch(ctx, obj.dict);
    if (why) return why;
  }
  return null;
}

/**
 * Why pdf.js and pdf-lib could list different pages, or null. pdf.js trusts each /Pages node's
 * /Count to skip subtrees and treats any kid without /Kids as a page; pdf-lib walks every kid
 * and keeps only /Type /Page leaves. They agree only on a strict tree: every kid an indirect
 * /Page or /Pages, each node reached once, and each /Count equal to the leaves under it.
 */
export function pageTreeProblem(ctx: PDFContext, root: PDFRef): string | null {
  const catalog = ctx.lookup(root);
  if (!(catalog instanceof PDFDict)) return 'the catalog is not a dictionary';
  const top = catalog.get(PDFName.of('Pages'));
  if (!(top instanceof PDFRef)) return 'the catalog names no page tree';
  const seen = new Set<string>();
  let steps = 0;
  /** Leaves under `ref`, or a reason. */
  const leaves = (ref: PDFRef, depth: number): number | string => {
    const key = `${ref.objectNumber} ${ref.generationNumber}`;
    if (seen.has(key)) return `page tree node ${key} is reached twice`;
    seen.add(key);
    if (++steps > MAX_COMPARED || depth > 64) return 'the page tree is too large to compare';
    const node = ctx.lookup(ref);
    if (!(node instanceof PDFDict)) return `page tree node ${key} is not a dictionary`;
    const type = node.get(PDFName.of('Type'));
    const kids = node.get(PDFName.of('Kids'));
    if (type === PDFName.of('Page')) {
      if (kids !== undefined) return `page ${key} also has /Kids`;
      const why = inheritedProblem(ctx, ref, node);
      return why ? `page ${key} ${why}` : 1;
    }
    if (type !== PDFName.of('Pages')) return `page tree node ${key} is neither /Page nor /Pages`;
    const list = kids instanceof PDFRef ? ctx.lookup(kids) : kids;
    if (!(list instanceof PDFArray)) return `page tree node ${key} has no /Kids array`;
    let total = 0;
    for (const kid of list.asArray()) {
      if (!(kid instanceof PDFRef))
        return `page tree node ${key} has a kid that is not a reference`;
      const n = leaves(kid, depth + 1);
      if (typeof n === 'string') return n;
      total += n;
    }
    const count = node.get(PDFName.of('Count'));
    const c = count instanceof PDFRef ? ctx.lookup(count) : count;
    if (!(c instanceof PDFNumber) || c.asNumber() !== total) {
      return `page tree node ${key} says /Count ${c instanceof PDFNumber ? c.asNumber() : '?'} but has ${total} pages`;
    }
    return total;
  };
  const n = leaves(top, 0);
  return typeof n === 'string' ? n : null;
}

/** Keys pdf.js reads up a page's /Parent chain (`Page.#getInheritableProperty`). */
const INHERITED = ['Resources', 'MediaBox', 'CropBox', 'Rotate', 'Annots'] as const;

/**
 * Why pdf.js may read a page's inheritable entries otherwise than pdf-lib, or null. pdf.js walks
 * the page and then its /Parent chain (`getInheritableProperty`), stopping at an object met
 * before; it takes the first entry that is present, even `null`, and MERGES /Resources key by
 * key across the chain (`Dict.merge`, top level). pdf-lib skips `null` and takes the first
 * /Resources whole, and reads /Annots only from the page. Refused (reviews of #57 and #68):
 * - /Annots anywhere up the chain, whether or not the page has its own, so an edit that empties
 *   the page's own can't uncover one;
 * - an inheritable entry set to `null` anywhere on the chain (pdf.js stops at it);
 * - a /Resources up the chain with a top-level key the first one lacks (pdf.js merges it in:
 *   a font, picture or graphics state only pdf.js would use, and one that a drawing pdf-lib adds
 *   to the page's own /Resources would hide again);
 * - a /MediaBox or /CropBox pdf.js finds and rejects as empty or unreadable (it then uses
 *   Letter or the media box; pdf-lib and core use the entry).
 */
function inheritedProblem(ctx: PDFContext, ref: PDFRef, page: PDFDict): string | null {
  const visited = new Set<string>([String(ref)]);
  const chain: PDFDict[] = [page];
  let raw: PDFObject | undefined = page.get(PDFName.of('Parent'));
  while (raw !== undefined) {
    if (chain.length > 64) return 'has too long a /Parent chain to check';
    if (raw instanceof PDFRef) {
      if (visited.has(String(raw))) break;
      visited.add(String(raw));
    }
    const up = ctx.lookup(raw);
    if (!(up instanceof PDFDict)) break;
    chain.push(up);
    raw = up.get(PDFName.of('Parent'));
  }
  for (const key of INHERITED) {
    const name = PDFName.of(key);
    const found: PDFObject[] = [];
    for (const [k, node] of chain.entries()) {
      const v = node.get(name, true); // pdf-lib hides `null` unless asked
      if (v === undefined) continue;
      if (key === 'Annots' && k > 0) {
        return 'inherits /Annots from its page tree, which pdf.js reads as the page’s annotations and pdf-lib does not';
      }
      const value = v instanceof PDFRef ? ctx.lookup(v) : v;
      if (value === undefined || value === PDFNull) {
        return `has /${key} set to null on its page tree, where pdf.js stops and pdf-lib reads on`;
      }
      found.push(value);
    }
    if (key === 'Resources' && found[0] instanceof PDFDict) {
      const first = found[0];
      for (const other of found.slice(1)) {
        if (!(other instanceof PDFDict) || other === first) continue;
        for (const [k] of other.entries()) {
          if (!first.has(k)) {
            return `takes /Resources ${k.toString()} from its page tree, which pdf.js merges into the page’s and pdf-lib does not`;
          }
        }
      }
    }
    if ((key === 'MediaBox' || key === 'CropBox') && found.length > 0) {
      const box = found[0];
      const n =
        box instanceof PDFArray && box.size() === 4
          ? box.asArray().map((x) => {
              const v = x instanceof PDFRef ? ctx.lookup(x) : x;
              return v instanceof PDFNumber ? v.asNumber() : NaN;
            })
          : [];
      if (
        n.length !== 4 ||
        !n.every(Number.isFinite) ||
        Math.abs(n[2]! - n[0]!) <= 0 ||
        Math.abs(n[3]! - n[1]!) <= 0
      ) {
        return `has an empty or unreadable /${key}, which pdf.js replaces and pdf-lib uses`;
      }
    }
  }
  return null;
}

/** Colour space names pdf.js resolves without the page's resources (ColorSpaceUtils.#parse). */
const DEVICE_SPACES = new Set([
  'G',
  'DeviceGray',
  'RGB',
  'DeviceRGB',
  'DeviceRGBA',
  'CMYK',
  'DeviceCMYK',
  'Pattern',
]);

/** Font subtypes pdf.js loads as fonts of their own (a CID font only through a Type 0). */
const FONT_SUBTYPES = new Set(['Type0', 'Type1', 'MMType1', 'TrueType', 'Type3', 'OpenType']);

/** A resource a Type 3 glyph names: the operator and the name (a colour space for cs/CS). */
interface GlyphUse {
  op: string;
  name: string;
}

/**
 * The resources a Type 3 glyph procedure names: the operand of `Do`, `gs`, `Tf`, `sh`, a
 * pattern for `scn`/`SCN`, a non-device colour space for `cs`/`CS` or an inline image's /CS
 * (op `BI`), or a /Properties name for `BDC`/`DP`. Read with the content tokenizer, so names in
 * strings, comments and inline image data don't count. Null when the data can't be read
 * surely (junk, an inline image whose end is uncertain, too many tokens).
 */
function glyphUses(data: Uint8Array): GlyphUse[] | null {
  const tok = new Tokenizer(data);
  const operands: Token[] = [];
  const uses: GlyphUse[] = [];
  const name = (t: Token | undefined) => (t?.type === 'name' ? t.value : undefined);
  const note = (op: string, n: string | undefined) => {
    if (n !== undefined) uses.push({ op, name: n });
  };
  try {
    for (let t = tok.next(), steps = 0; t; t = tok.next()) {
      if (++steps > 1_000_000) return null;
      if (t.type === 'junk') return null;
      if (t.type === 'inlineImage') {
        if (!t.certain) return null;
        // The image dictionary: BI <key value>* ID. Only a named colour space uses resources.
        const head = new Tokenizer(data.subarray(t.start + 2, t.end));
        let key: string | undefined;
        for (let u = head.next(); u && !(u.type === 'op' && u.value === 'ID'); u = head.next()) {
          if (key === undefined) {
            key = name(u) ?? '';
            continue;
          }
          if (key === 'CS' || key === 'ColorSpace') {
            if (u.type === 'arrayStart') return null;
            if (u.type === 'name' && !DEVICE_SPACES.has(u.value)) note('BI', u.value);
          }
          key = undefined;
        }
        continue;
      }
      if (t.type !== 'op') {
        operands.push(t);
        continue;
      }
      const last = name(operands[operands.length - 1]);
      switch (t.value) {
        case 'Do':
        case 'gs':
        case 'sh':
        case 'scn':
        case 'SCN':
        case 'BDC':
        case 'DP':
          note(t.value, last);
          break;
        case 'Tf':
          note('Tf', name(operands[operands.length - 2]));
          break;
        case 'cs':
        case 'CS':
          if (last !== undefined && !DEVICE_SPACES.has(last)) note(t.value, last);
          break;
      }
      operands.length = 0;
    }
  } catch {
    return null;
  }
  return uses;
}

/**
 * What a font file starts as, by `getFontFileType`'s tests in pdf.js 6.5 (TrueType, a
 * TrueType collection, OpenType, Type 1, CFF), or null when it starts as none of them, is
 * empty or can't be decoded: pdf.js then draws the font with a system font. A file that starts
 * right may still fail to parse further in; that is not modelled.
 */
export function fontFileKind(ctx: PDFContext, file: PDFRawStream): string | null {
  // Decoded as pdf.js would, or not at all (review 16 J): an LZW file with an array of
  // parameters is empty to pdf.js, so it counts as not embedded.
  const b = decodeChecked(ctx, file);
  if (!b) return null;
  if (b.length < 4) return null;
  const tag = String.fromCharCode(b[0]!, b[1]!, b[2]!, b[3]!);
  if (tag === '\x00\x01\x00\x00' || tag === 'true') return 'TrueType';
  if (tag === 'ttcf') return 'TrueType collection';
  if (tag === 'OTTO') return 'OpenType';
  if (tag.startsWith('%!') || (b[0] === 0x80 && b[1] === 0x01)) return 'Type 1';
  if (b[0]! >= 1 && b[3]! >= 1 && b[3]! <= 4) return 'CFF';
  return null;
}

/**
 * Why pdf.js could draw a page differently depending on which pages it drew first, or null.
 * pdf.js 6.5 keeps caches for the whole document whose result depends on the context an
 * object or name was first met in (reviews 9 and 10). A viewer draws pages in any order, and
 * an edit changes what the other pages reach, so these shapes are refused rather than
 * modelled (ADR 0009 lists every cache and what covers it):
 *
 * - `hasBlendModes`'s `nonBlendModesSet`: every object a page's check walks without finding a
 *   blend mode is cached as "none", whatever role it played. An object met both as an
 *   ExtGState and as a resources dictionary (page, form or content stream) is refused.
 * - a page content stream with its own /Resources: pdf.js merges them into the page's
 *   (`#getMergedResources`); core and pdf-lib ignore them, and core's rewrite drops them. Each
 *   page's /Contents is checked directly, however else the stream is reached.
 * - font aliasing (`descriptor.fontAliases`): fonts sharing a /FontDescriptor and
 *   `preEvaluateFont`'s hash may be drawn with whichever was loaded first. Two different font
 *   dictionaries sharing a descriptor and a FirstChar-LastChar are refused (the /Encoding is
 *   left out: pdf.js hashes its spellings alike, review 11). A font is whatever a font
 *   position names, /Type unread: a /Font map, an ExtGState's /Font, a Type 0's descendant.
 * - `systemFontCache`, keyed by the font's name: the first font of a name to guess its
 *   fallback (serif, sans-serif, monospace) gives it to every later one. Two different fonts
 *   that may reach the cache under one name (no font file, or one pdf.js can't read,
 *   `fontFileKind`, and not one of pdf.js's standard names; /FontName and /BaseFont both
 *   count) are refused.
 * - Type 3 glyphs are built once for the document (`loadType3Data`): without /Resources with
 *   the loading page's, so a glyph naming any resource is refused; with them, with the first
 *   loader's circular-reference set and `ignoreErrors: false`, so a glyph that loads a font,
 *   or draws a form, graphics state, pattern or shading reaching one, is refused.
 * - `globalColorSpaceCache`: every colour space parsed through a reference is cached by it,
 *   nested ones included (`#subParse`: an Indexed or Pattern base, a Separation or DeviceN
 *   alternate, an ICC /Alternate). Any reference inside a colour space (resources, an image's,
 *   a shading's, a group's /CS) that leads to a non-device name is refused, as is an image's
 *   own named colour space (images are decoded once for the document, `globalImageCache`).
 */
export function orderProblem(ctx: PDFContext, root: PDFRef): string | null {
  const asGState = new Set<string>();
  const asResources = new Set<string>();
  /** Font dictionaries (as text) by descriptor, and by system-font name with their class. */
  const byDescriptor = new Map<string, Set<string>>();
  const bySystemName = new Map<string, Set<string>>();
  const seen = new Set<PDFObject>();
  const key = (r: PDFRef) => `${r.objectNumber} ${r.generationNumber}`;
  const look = (o: PDFObject | undefined) => (o instanceof PDFRef ? ctx.lookup(o) : o);
  const dictOf = (o: PDFObject | undefined) => {
    const v = look(o);
    return v instanceof PDFDict ? v : v instanceof PDFStream ? v.dict : undefined;
  };
  const nameOf = (o: PDFObject | undefined) => {
    const v = look(o);
    return v instanceof PDFName ? v.decodeText() : undefined;
  };
  /**
   * Why a colour space value would be cached with a meaning from one page's resources, or
   * null. `cached`: the value was reached through a reference (or is an image's), so a name
   * in it is resolved once for the document.
   */
  const colourSpaceProblem = (
    cs: PDFObject | undefined,
    cached: boolean,
    depth = 0,
  ): string | null => {
    if (depth > 32) return 'a colour space is nested too deeply';
    if (cs instanceof PDFRef) {
      const v = ctx.lookup(cs);
      return v === undefined ? null : colourSpaceProblem(v, true, depth + 1);
    }
    if (cs instanceof PDFName) {
      return cached && !DEVICE_SPACES.has(cs.decodeText())
        ? `a colour space cached by object names /${cs.decodeText()} from the page's resources`
        : null;
    }
    if (cs instanceof PDFArray && cs.size() > 0) {
      const family = nameOf(cs.get(0));
      const parts =
        family === 'Indexed' || family === 'I' || family === 'Pattern'
          ? [cs.get(1)]
          : family === 'Separation' || family === 'DeviceN'
            ? [cs.get(2)]
            : family === 'ICCBased'
              ? [dictOf(cs.get(1))?.get(PDFName.of('Alternate'))]
              : [];
      // The family itself may be a reference (to a name): cached too.
      if (cs.get(0) instanceof PDFRef) parts.push(cs.get(0));
      for (const p of parts) {
        const why = colourSpaceProblem(p, cached, depth + 1);
        if (why) return why;
      }
    }
    return null;
  };
  const decoded = (o: PDFObject | undefined): Uint8Array | null => {
    const p = look(o);
    if (!(p instanceof PDFRawStream)) return null;
    return decodeChecked(ctx, p);
  };
  /** Whether anything `o` reaches is a font, or a font map (a step limit counts as yes). */
  const reachesFont = (o: PDFObject | undefined): boolean => {
    const stack: (PDFObject | undefined)[] = [o];
    const met = new Set<PDFObject>();
    for (let steps = 0; stack.length > 0; steps++) {
      if (steps > 100_000) return true;
      const v = stack.pop();
      if (v === undefined || met.has(v)) continue;
      met.add(v);
      if (v instanceof PDFRef) stack.push(ctx.lookup(v));
      else if (v instanceof PDFArray) stack.push(...v.asArray());
      else {
        const d = v instanceof PDFDict ? v : v instanceof PDFStream ? v.dict : undefined;
        if (!d) continue;
        if (d.has(PDFName.of('Font')) || nameOf(d.get(PDFName.of('Type'))) === 'Font') return true;
        for (const [k, x] of d.entries()) if (k.decodeText() !== 'Parent') stack.push(x);
      }
    }
    return false;
  };
  /**
   * Why a Type 3 font's glyphs could be built differently depending on where the font was first
   * loaded, or null. `loadType3Data` builds the glyphs once for the document (`fontCache`):
   * without /Resources with the loading page's resources, so no glyph may name a resource; with
   * them, still with the first loader's circular-reference set and with `ignoreErrors: false`
   * for the fonts the glyphs load (a broken one becomes an ErrorFont, cached for the document;
   * review 11). Both need a font on the glyph's way: a form is skipped as circular only when
   * the font was first met inside it, so the form reaches the font. So a glyph may not load a
   * font (`Tf`), nor draw a form, graphics state, pattern or shading that reaches a font.
   * Images, paths, colours and fontless forms stay allowed: pdfTeX's bitmap fonts and
   * Chromium's colour emoji (a form of shadings per glyph) draw that way.
   */
  const type3Problem = (dict: PDFDict): string | null => {
    const resources = dictOf(dict.get(PDFName.of('Resources')));
    const kinds: Record<string, string> = {
      Do: 'XObject',
      gs: 'ExtGState',
      scn: 'Pattern',
      SCN: 'Pattern',
      sh: 'Shading',
    };
    const procs = dictOf(dict.get(PDFName.of('CharProcs')));
    for (const [, proc] of procs?.entries() ?? []) {
      const data = decoded(proc);
      const uses = data ? glyphUses(data) : null;
      if (!uses) return 'a Type 3 font has a glyph that can’t be read';
      for (const u of uses) {
        if (!resources) return 'a Type 3 font without /Resources names a resource in a glyph';
        if (u.op === 'Tf') return 'a Type 3 font’s glyph loads a font';
        const kind = kinds[u.op];
        if (kind === undefined) continue;
        const entry = dictOf(resources.get(PDFName.of(kind)))?.get(PDFName.of(u.name));
        if (entry === undefined || reachesFont(entry)) {
          return 'a Type 3 font’s glyph draws something that loads a font';
        }
      }
    }
    return null;
  };
  /** Each font dictionary met (pdf.js loads whatever a font position names, /Type unread). */
  const fontsDone = new Set<PDFDict>();
  const fontRole = (dict: PDFDict): string | null => {
    if (fontsDone.has(dict)) return null;
    fontsDone.add(dict);
    const subtype = nameOf(dict.get(PDFName.of('Subtype')));
    let font: PDFDict | undefined = dict;
    if (subtype === 'Type0') {
      // pdf.js reads /DescendantFonts as an array's first entry, or the font itself.
      const d = look(dict.get(PDFName.of('DescendantFonts')));
      font = d instanceof PDFArray ? dictOf(d.size() > 0 ? d.get(0) : undefined) : dictOf(d);
    }
    if (!font) return null;
    const text = dict.toString();
    const descriptorRaw = font.get(PDFName.of('FontDescriptor'));
    const descriptor = dictOf(descriptorRaw);
    if (descriptorRaw instanceof PDFRef) {
      // pdf.js's alias key is the descriptor plus `preEvaluateFont`'s hash. Fonts whose
      // FirstChar-LastChar (as pdf.js defaults them) differ hash differently and are never
      // aliased (pdfLaTeX and Chromium share descriptors that way, review 10's sweep). The
      // /Encoding is left out of the key (review 11: pdf.js hashes a name, a reference and a
      // dictionary's values as text, so different spellings can hash alike).
      const int = (o: PDFObject | undefined, fallback: number) => {
        const v = look(o);
        return v instanceof PDFNumber && Number.isInteger(v.asNumber()) ? v.asNumber() : fallback;
      };
      const composite = subtype === 'Type0';
      const first = int(font.get(PDFName.of('FirstChar')), 0);
      const last = int(font.get(PDFName.of('LastChar')), composite ? 0xffff : 0xff);
      const alias = `${key(descriptorRaw)} ${first}-${last}`;
      const group = byDescriptor.get(alias) ?? new Set<string>();
      group.add(text);
      byDescriptor.set(alias, group);
      if (group.size > 1) return `two different fonts share font descriptor ${key(descriptorRaw)}`;
    }
    if (subtype === 'Type3') return type3Problem(dict);
    // systemFontCache: keyed by the name pdf.js settles on, the subset prefix stripped. The
    // first font of a name to guess its fallback (serif, sans-serif or monospace, from the
    // widths, the flags and the name) gives it to every later one. That class is not modelled:
    // two different fonts that may reach the cache under one name are refused (review 11).
    // A font reaches it when its file is missing or empty and its name is not one of pdf.js's
    // standard fonts (drawn from the app's own data). Both /FontName and /BaseFont count as
    // its name (pdf.js picks one of them).
    const file = ['FontFile', 'FontFile2', 'FontFile3']
      .map((k) => look(descriptor?.get(PDFName.of(k))))
      .find((f) => f !== undefined);
    // A file pdf.js can't read falls back to a system font too (review 12): only a file that
    // starts as a font program pdf.js recognises counts as embedded.
    if (file instanceof PDFRawStream && fontFileKind(ctx, file) !== null) return null;
    const names = new Set<string>();
    for (const n of [
      fontName(ctx, descriptor?.get(PDFName.of('FontName'))),
      fontName(ctx, font.get(PDFName.of('BaseFont'))),
    ]) {
      if (n === undefined) continue;
      const normal = n.replaceAll(/[,_]/g, '-').replaceAll(/\s/g, '');
      if (PDFJS_STANDARD_FONT_NAMES.has(normal)) continue;
      for (const k of systemNames(n)) names.add(k);
    }
    for (const name of names) {
      const group = bySystemName.get(name) ?? new Set<string>();
      group.add(text);
      bySystemName.set(name, group);
      if (group.size > 1) {
        return `two different fonts named ${name} are not embedded (pdf.js gives them one fallback)`;
      }
    }
    return null;
  };
  // Walked with a stack: outline chains can be thousands of objects deep.
  const stack: PDFObject[] = [root];
  while (stack.length > 0) {
    const o = stack.pop()!;
    if (seen.has(o)) continue;
    seen.add(o);
    if (o instanceof PDFRef) {
      const v = ctx.lookup(o);
      if (v) stack.push(v);
      continue;
    }
    if (o instanceof PDFArray) {
      for (const v of o.asArray()) stack.push(v);
      continue;
    }
    const dict = o instanceof PDFDict ? o : o instanceof PDFStream ? o.dict : undefined;
    if (!dict) continue;
    const type = nameOf(dict.get(PDFName.of('Type')));
    const subtype = nameOf(dict.get(PDFName.of('Subtype')));
    if (type === 'Page') {
      // Every stream the page draws as content, however else it is reached.
      const contents = look(dict.get(PDFName.of('Contents')));
      const list =
        contents instanceof PDFArray ? contents.asArray() : [dict.get(PDFName.of('Contents'))];
      for (const c of list) {
        const s = look(c);
        if (s instanceof PDFStream && s.dict.has(PDFName.of('Resources'))) {
          return 'a content stream has its own /Resources, which pdf.js merges into the page’s';
        }
      }
    }
    if (type === 'Font' && subtype && FONT_SUBTYPES.has(subtype)) {
      const why = fontRole(dict);
      if (why) return why;
    }
    for (const [k, v] of dict.entries()) {
      const name = k.decodeText();
      if (name === 'Resources' && v instanceof PDFRef) asResources.add(key(v));
      if (name === 'Font') {
        // A font position, whatever the font's /Type says: a /Font map (resources, a form
        // field's /DR) or an ExtGState's [font size]. A Type 0's descendant is read in fontRole.
        const value = look(v);
        const targets =
          value instanceof PDFArray
            ? [value.size() > 0 ? value.get(0) : undefined]
            : value instanceof PDFDict
              ? value.values()
              : [];
        for (const t of targets) {
          const f = dictOf(t);
          const why = f ? fontRole(f) : null;
          if (why) return why;
        }
      }
      if (name === 'ExtGState') {
        const states = dictOf(v);
        for (const [, st] of states?.entries() ?? []) {
          if (st instanceof PDFRef) asGState.add(key(st));
        }
      }
      if (name === 'ColorSpace' || name === 'CS') {
        const value = look(v);
        let why: string | null;
        if (value instanceof PDFDict) {
          // A resources /ColorSpace map: each entry is a colour space.
          why = null;
          for (const [, cs] of value.entries()) why ??= colourSpaceProblem(cs, false);
        } else {
          // An image's colour space is resolved once for the document (globalImageCache).
          why = colourSpaceProblem(v, subtype === 'Image');
        }
        if (why) return why;
      }
      if (name !== 'Parent' && name !== 'P') stack.push(v);
    }
  }
  for (const r of asGState) {
    if (asResources.has(r)) {
      return `object ${r.split(' ')[0]} is both a graphics state and a resources dictionary`;
    }
  }
  return null;
}

/**
 * Why pdf-lib's reading of the file (every "N G obj" in byte order, the last one kept, plus
 * every object stream) and the cross-reference table pdf.js follows could give different objects,
 * or null when they agree on everything the document reaches. Compares, for each object number
 * the document reaches from /Root: that pdf-lib has exactly one definition (no other generation,
 * reached or not), that the table lists it in use, at an offset holding that same object with
 * that generation or at that index of an object stream, and that the two are the same object.
 * Also that both take /Root from the same place. Run on what pdf-lib parsed, before anything
 * changes it. An object pdf-lib could not parse, or one that would not read back the same once
 * saved, is a disagreement.
 *
 * The objects themselves are parsed by pdf-lib on both sides, so the comparison can't see a
 * token pdf.js reads differently. The known ways are refused separately: a stream length
 * pdf-lib ignores (`lengthProblem`), an object stream pdf.js decodes differently
 * (`decodeMismatch`), a page tree the two walk differently (`pageTreeProblem`), and object
 * source pdf.js's lexer reads differently (`syntaxProblem`).
 *
 * What this can't compare is refused rather than guessed: a table it can't read, a newest
 * trailer without /Root, bytes before `%PDF-` (pdf.js counts offsets from the header), and an
 * "obj" keyword `definitions` doesn't count (`strayHeader`). This does not model how pdf.js
 * reads a damaged file. It is a first gate; the editor's proof (proof.ts) compares what pdf.js
 * shows and draws of the original and of the saved file.
 */
export function readersDisagree(bytes: Uint8Array, ctx: PDFContext): string | null {
  const mine = new Map<number, [PDFRef, PDFObject]>();
  for (const [ref, obj] of ctx.enumerateIndirectObjects()) {
    if (mine.has(ref.objectNumber)) return `object ${ref.objectNumber} is defined more than once`;
    mine.set(ref.objectNumber, [ref, obj]);
  }
  if (!startsWithHeader(bytes)) return 'something comes before the %PDF- header';
  const stray = strayHeader(bytes);
  if (stray !== null) return `an object header at byte ${stray} can be read in more than one way`;
  const table = readTables(bytes);
  if (!table) return "the cross-reference table can't be read";
  if (table.root === null) return 'the newest trailer names no /Root';
  const root = ctx.trailerInfo.Root;
  if (!(root instanceof PDFRef)) return 'the document has no /Root reference';
  if (table.root !== `${root.objectNumber} ${root.generationNumber}`) {
    return 'the cross-reference table names a different /Root';
  }
  // Every stream either reader parses, one way (`streamProblem`).
  const holders = new Set(
    [...table.entries.values()].filter((e) => e.type === 2).map((e) => e.offset),
  );
  const lengths: number[] = [];
  const checked = new Set<number>();
  const streamAt = (num: number, body: number): string | null => {
    if (checked.has(body)) return null;
    checked.add(body);
    const why = streamProblem(bytes, body, ctx, holders.has(num), lengths);
    return why && `stream ${num}: ${why}`;
  };
  // Found two ways, so neither scan alone decides what is checked (review 16 I): every header
  // in the file, as pdf-lib's sequential parse may meet it; and every object the tables name
  // (in-use entries, object streams' holders, the cross-reference streams themselves), as
  // pdf.js reaches them.
  const offsets: number[] = [...definitions(bytes).values()].flat();
  for (const e of table.entries.values()) {
    if (e.type === 1) offsets.push(e.offset);
    else if (e.type === 2) {
      const h = table.entries.get(e.offset);
      if (h?.type === 1) offsets.push(h.offset);
    }
  }
  offsets.push(...table.streams);
  for (const offset of offsets) {
    const head = pdfjsHeader(bytes, offset);
    if (!head) continue;
    const why = streamAt(head.num, head.body);
    if (why) return why;
  }
  const tree = pageTreeProblem(ctx, root);
  if (tree) return tree;
  const order = orderProblem(ctx, root);
  if (order) return order;
  const packs = new Map<number, Pack>();
  const seen = new Set<number>();
  const queue: number[] = [root.objectNumber, ...lengths];
  const info = ctx.trailerInfo.Info;
  if (info instanceof PDFRef) queue.push(info.objectNumber);
  const visit = (o: PDFObject | undefined) => {
    if (o instanceof PDFRef) queue.push(o.objectNumber);
    else if (o instanceof PDFDict) for (const [, v] of o.entries()) visit(v);
    else if (o instanceof PDFArray) for (const v of o.asArray()) visit(v);
    else if (o instanceof PDFStream) visit(o.dict);
  };
  while (queue.length > 0) {
    const num = queue.pop()!;
    if (seen.has(num)) continue;
    seen.add(num);
    if (seen.size > MAX_COMPARED) return 'the file is too large to compare';
    const kept = mine.get(num);
    const listed = table.entries.get(num);
    if (!kept) {
      if (listed && listed.type !== 0) return `object ${num} is listed but not read`;
      continue; // nothing to either reader
    }
    // pdf-lib keeps an object it can't parse as raw bytes; pdf.js may read something there.
    if (kept[1] instanceof PDFInvalidObject) return `object ${num} can't be read`;
    const theirs = tableObject(bytes, table, num, ctx, packs);
    if (!theirs) return `object ${num} is not where the cross-reference table says`;
    if ('problem' in theirs) return `object ${num}: ${theirs.problem}`;
    if (theirs.src[0] === bytes) {
      const why = streamAt(num, theirs.src[1]);
      if (why) return why;
    }
    if (theirs.gen !== kept[0].generationNumber) {
      return `object ${num} has another generation in the cross-reference table`;
    }
    if (!sameObject(kept[1], theirs.obj)) return `object ${num} differs from the one listed`;
    const syntax = syntaxProblem(theirs.src[0], theirs.src[1], theirs.pdfjs);
    if (syntax) return `object ${num}: ${syntax}`;
    // What is saved must read back as the same object, or the output's readers may disagree.
    if (!roundTrips(kept[1], ctx)) return `object ${num} would not read back the same once saved`;
    visit(kept[1]);
  }
  return null;
}

/**
 * A font's name as pdf.js reads it: a name, or a string (translateFont turns a string /FontName
 * or /BaseFont into a name, and keys its system-font cache by it; review 13).
 */
function fontName(ctx: PDFContext, o: PDFObject | undefined): string | undefined {
  const v = o instanceof PDFRef ? ctx.lookup(o) : o;
  if (v instanceof PDFName) return v.decodeText();
  // pdf.js keeps a string's bytes one per character (no PDFDocEncoding or UTF-16), and makes a
  // name of them (review 14 D: `(Foo\240)` is "Foo" once U+00A0 is stripped as whitespace).
  if (v instanceof PDFString) {
    let out = '';
    for (const b of v.asBytes()) out += String.fromCharCode(b);
    return out;
  }
  // A hex string as pdf.js's lexer reads it (review 15 G: `<46 6F 6F>` is Foo).
  if (v instanceof PDFHexString) return pdfjsHexString(v.asString());
  return undefined;
}

/**
 * The keys under which pdf.js may cache a font named `name` in systemFontCache:
 * getFontSubstitution strips a subset prefix (for TrueType and Type1 only) and then
 * normalizes (`,` and `_` to `-`, whitespace, U+00A0 included, removed). Both the stripped
 * and unstripped forms, and the older strip-after-normalizing form, are returned, so two
 * fonts pdf.js may cache alike always share one.
 */
function systemNames(name: string): string[] {
  const norm = (n: string) => n.replaceAll(/[,_]/g, '-').replaceAll(/\s/g, '');
  const strip = (n: string) => n.replace(/^[A-Z]{6}\+/, '');
  return [...new Set([norm(name), norm(strip(name)), strip(norm(name))])];
}

/** The standard 14 fonts' names. */
const STANDARD_14 = new Set([
  'Times-Roman',
  'Times-Bold',
  'Times-Italic',
  'Times-BoldItalic',
  'Helvetica',
  'Helvetica-Bold',
  'Helvetica-Oblique',
  'Helvetica-BoldOblique',
  'Courier',
  'Courier-Bold',
  'Courier-Oblique',
  'Courier-BoldOblique',
  'Symbol',
  'ZapfDingbats',
]);

/** A font a picture check met: its descriptor, its names, and whether it has a font file. */
interface MetFont {
  dict: PDFDict;
  descriptor: PDFDict | undefined;
  names: string[];
  noFile: boolean;
}

/**
 * Why turning `pictured` pages into pictures could change how pdf.js draws them or the other
 * pages, or null. pdf.js keeps font caches for the whole document (`fontAliases` by
 * descriptor, `systemFontCache` by name, Type 3 glyphs built once), so a page drawn after
 * another can get that page's font. Turning a page into a picture changes which pages load
 * which fonts first; rather than model those caches (reviews 9 to 12), strict rules hold
 * between each pictured page and the rest of the document (every other page, and whatever
 * else the catalog reaches):
 *
 * 1. no font the pictured page reaches shares a /FontDescriptor with a different font the
 *    rest reaches;
 * 2. none shares a name (/FontName or /BaseFont, the subset prefix stripped) with one, unless
 *    the name is one of the standard 14 and neither has any font file;
 * 3. no Type 3 font the pictured page reaches has a glyph that loads a font (`Tf`), names a
 *    resource it lacks, or draws something that reaches a font or a form without /Resources
 *    (drawn with its caller's resources).
 *
 * A font name may be a name or a string (pdf.js reads both). A widget on the pictured page
 * brings the fonts of its field's /DR (inherited through /Parent) and the form's /DR: with no
 * appearance stream, the viewer draws it from its /DA with them (review 13). Rule 2 reads no
 * font file: a file that starts as a font program and then fails to parse falls back to a
 * system font, so a file is no proof of being embedded.
 *
 * The same font object on both sides is no problem: only different objects are conflated.
 */
export function pictureProblem(ctx: PDFContext, root: PDFRef, pictured: PDFDict[]): string | null {
  const look = (o: PDFObject | undefined) => (o instanceof PDFRef ? ctx.lookup(o) : o);
  const dictOf = (o: PDFObject | undefined) => {
    const v = look(o);
    return v instanceof PDFDict ? v : v instanceof PDFStream ? v.dict : undefined;
  };
  const nameOf = (o: PDFObject | undefined) => {
    const v = look(o);
    return v instanceof PDFName ? v.decodeText() : undefined;
  };
  const isPage = (d: PDFDict) => {
    const t = nameOf(d.get(PDFName.of('Type')));
    return t === 'Page' || t === 'Pages';
  };
  const describe = (dict: PDFDict): MetFont => {
    let font: PDFDict | undefined = dict;
    if (nameOf(dict.get(PDFName.of('Subtype'))) === 'Type0') {
      const d = look(dict.get(PDFName.of('DescendantFonts')));
      font = d instanceof PDFArray ? dictOf(d.size() > 0 ? d.get(0) : undefined) : dictOf(d);
    }
    const descriptor = dictOf(font?.get(PDFName.of('FontDescriptor')));
    const noFile = ['FontFile', 'FontFile2', 'FontFile3'].every(
      (k) => descriptor?.get(PDFName.of(k)) === undefined,
    );
    const names = new Set<string>();
    for (const o of [
      descriptor?.get(PDFName.of('FontName')),
      dict.get(PDFName.of('BaseFont')),
      font?.get(PDFName.of('BaseFont')),
    ]) {
      const n = fontName(ctx, o);
      if (n === undefined) continue;
      for (const k of systemNames(n)) names.add(k);
    }
    return { dict, descriptor, names: [...names], noFile };
  };
  /**
   * The fonts whatever `starts` reach, as font positions name them: a /Font map's entries, an
   * ExtGState's [font size], or a dictionary of /Type /Font. `skip`: pages not entered. With
   * `onePage`, no page but a start is entered (a link's destination is not drawn). Null past
   * the step limit.
   */
  const fontsOf = (
    starts: PDFObject[],
    skip: Set<PDFDict>,
    onePage: boolean,
  ): Map<PDFDict, MetFont> | null => {
    const fonts = new Map<PDFDict, MetFont>();
    const note = (o: PDFObject | undefined) => {
      const d = dictOf(o);
      if (d && !fonts.has(d)) fonts.set(d, describe(d));
    };
    const stack: (PDFObject | undefined)[] = [...starts];
    const met = new Set<PDFObject>();
    const first = new Set(starts.map((s) => dictOf(s)));
    for (let steps = 0; stack.length > 0; steps++) {
      if (steps > 2_000_000) return null;
      const v = stack.pop();
      if (v === undefined || met.has(v)) continue;
      met.add(v);
      if (v instanceof PDFRef) {
        stack.push(ctx.lookup(v));
        continue;
      }
      if (v instanceof PDFArray) {
        stack.push(...v.asArray());
        continue;
      }
      const d = v instanceof PDFDict ? v : v instanceof PDFStream ? v.dict : undefined;
      if (!d || skip.has(d) || (onePage && isPage(d) && !first.has(d))) continue;
      if (nameOf(d.get(PDFName.of('Type'))) === 'Font') note(d);
      for (const [k, x] of d.entries()) {
        const key = k.decodeText();
        if (key === 'Parent' || key === 'P') continue;
        if (key === 'Font') {
          const value = look(x);
          if (value instanceof PDFArray) note(value.size() > 0 ? value.get(0) : undefined);
          else if (value instanceof PDFDict) for (const f of value.values()) note(f);
        }
        stack.push(x);
      }
    }
    return fonts;
  };
  /** Whether what `o` reaches loads a font, or is a form drawn with its caller's resources. */
  const unsafeForGlyph = (o: PDFObject | undefined): boolean => {
    const stack: (PDFObject | undefined)[] = [o];
    const met = new Set<PDFObject>();
    for (let steps = 0; stack.length > 0; steps++) {
      if (steps > 100_000) return true;
      const v = stack.pop();
      if (v === undefined || met.has(v)) continue;
      met.add(v);
      if (v instanceof PDFRef) stack.push(ctx.lookup(v));
      else if (v instanceof PDFArray) stack.push(...v.asArray());
      else {
        const d = v instanceof PDFDict ? v : v instanceof PDFStream ? v.dict : undefined;
        if (!d) continue;
        if (d.has(PDFName.of('Font')) || nameOf(d.get(PDFName.of('Type'))) === 'Font') return true;
        if (
          v instanceof PDFStream &&
          nameOf(d.get(PDFName.of('Subtype'))) === 'Form' &&
          !(dictOf(d.get(PDFName.of('Resources'))) instanceof PDFDict)
        ) {
          return true;
        }
        for (const [k, x] of d.entries()) if (k.decodeText() !== 'Parent') stack.push(x);
      }
    }
    return false;
  };
  const kinds: Record<string, string> = {
    Do: 'XObject',
    gs: 'ExtGState',
    scn: 'Pattern',
    SCN: 'Pattern',
    sh: 'Shading',
    cs: 'ColorSpace',
    CS: 'ColorSpace',
    BI: 'ColorSpace',
    BDC: 'Properties',
    DP: 'Properties',
  };
  const type3Problem = (dict: PDFDict): string | null => {
    const resources = dictOf(dict.get(PDFName.of('Resources')));
    for (const [, proc] of dictOf(dict.get(PDFName.of('CharProcs')))?.entries() ?? []) {
      const p = look(proc);
      let data: Uint8Array | null = null;
      if (p instanceof PDFRawStream) data = decodeChecked(ctx, p);
      const uses = data ? glyphUses(data) : null;
      if (!uses) return 'a Type 3 font has a glyph that can’t be read';
      for (const u of uses) {
        if (u.op === 'Tf') return 'a Type 3 font’s glyph loads a font';
        const kind = kinds[u.op];
        const entry = kind
          ? dictOf(resources?.get(PDFName.of(kind)))?.get(PDFName.of(u.name))
          : undefined;
        if (entry === undefined) return 'a Type 3 font’s glyph names a resource it doesn’t have';
        if (unsafeForGlyph(entry)) {
          return 'a Type 3 font’s glyph draws something that loads a font or uses other resources';
        }
      }
    }
    return null;
  };

  const pages = new Set(pictured);
  const rest = fontsOf([root], pages, false);
  if (!rest) return 'the file is too complex to check';
  const own = new Map<PDFDict, Map<PDFDict, MetFont>>();
  for (const page of pictured) {
    const start: PDFObject[] = [page];
    // A widget with no appearance (with /NeedAppearances) is drawn by the viewer from its /DA,
    // loading the font from its field's /DR (inherited through /Parent) and the form's /DR:
    // with a widget on the page, those fonts are the page's own too (review 13).
    const annots = look(page.get(PDFName.of('Annots')));
    const widgets = (annots instanceof PDFArray ? annots.asArray() : [])
      .map((a) => dictOf(a))
      .filter(
        (d): d is PDFDict =>
          d !== undefined &&
          (nameOf(d.get(PDFName.of('Subtype'))) === 'Widget' || d.has(PDFName.of('FT'))),
      );
    if (widgets.length > 0) {
      const form = dictOf(dictOf(root)?.get(PDFName.of('AcroForm')));
      const dr = form?.get(PDFName.of('DR'));
      if (dr) start.push(dr);
      for (const w of widgets) {
        for (let f: PDFDict | undefined = w, n = 0; f && n < 64; n++) {
          const own = f.get(PDFName.of('DR'));
          if (own) start.push(own);
          f = dictOf(f.get(PDFName.of('Parent')));
        }
      }
    }
    // Inherited attributes (resources, most of all) are drawn as the page's own.
    for (let up = dictOf(page.get(PDFName.of('Parent'))), n = 0; up && n < 64; n++) {
      const inherited = up.get(PDFName.of('Resources'));
      if (inherited) start.push(inherited);
      up = dictOf(up.get(PDFName.of('Parent')));
    }
    const fonts = fontsOf(start, new Set(), true);
    if (!fonts) return 'the file is too complex to check';
    own.set(page, fonts);
  }
  for (const page of pictured) {
    const mine = own.get(page)!;
    const others = new Map(rest);
    for (const [p, fonts] of own) if (p !== page) for (const [d, f] of fonts) others.set(d, f);
    const byDescriptor = new Map<PDFDict, PDFDict[]>();
    const byName = new Map<string, MetFont[]>();
    for (const f of others.values()) {
      if (f.descriptor)
        byDescriptor.set(f.descriptor, [...(byDescriptor.get(f.descriptor) ?? []), f.dict]);
      for (const n of f.names) byName.set(n, [...(byName.get(n) ?? []), f]);
    }
    for (const f of mine.values()) {
      if (f.descriptor && (byDescriptor.get(f.descriptor) ?? []).some((g) => g !== f.dict)) {
        return 'a font on the page shares its font descriptor with a different font elsewhere';
      }
      for (const n of f.names) {
        for (const g of byName.get(n) ?? []) {
          if (g.dict === f.dict) continue;
          if (STANDARD_14.has(n) && f.noFile && g.noFile) continue;
          return `a font on the page shares the name ${n} with a different font elsewhere`;
        }
      }
      if (nameOf(f.dict.get(PDFName.of('Subtype'))) === 'Type3') {
        const why = type3Problem(f.dict);
        if (why) return why;
      }
    }
  }
  return null;
}
