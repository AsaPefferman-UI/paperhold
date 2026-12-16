// Whether pdf-lib and pdf.js would read different versions of some object in a file.
//
// pdf-lib ignores the cross-reference table: it reads every "N G obj" in byte order and the last
// definition of an object wins. pdf.js follows the cross-reference table (and the /Prev chain
// of incremental updates). In a well-formed file with incremental updates the two agree,
// because each update appends both the new definition and a table pointing to it. A doctored
// file can make them disagree; then the editor would show (and pdf.js check) one version of a
// page while core edits another. Removal is refused for such a file.
//
// Only objects defined more than once can disagree, so the table is read only when there are
// duplicates. An unreadable table means pdf.js rebuilds it by scanning the file, keeping the
// last definition like pdf-lib, so that is not a disagreement.
import {
  PDFArray,
  PDFContext,
  PDFDict,
  PDFName,
  PDFNumber,
  PDFObjectParser,
  PDFRawStream,
} from 'pdf-lib';
import { inflateCapped } from './page.ts';

/** Sections followed along /Prev, at most. */
const MAX_SECTIONS = 1000;

interface Entry {
  /** 0 free, 1 at a byte offset, 2 inside an object stream (offset = the stream's number). */
  type: 0 | 1 | 2;
  offset: number;
}

const isDigit = (c: number) => c >= 0x30 && c <= 0x39;
/** JavaScript's \s, for bytes read as latin1: tab, LF, VT, FF, CR, space and no-break space. */
const isSpace = (c: number) => c === 0x20 || (c >= 0x09 && c <= 0x0d) || c === 0xa0;
/** JavaScript's \w. */
const isWord = (c: number) =>
  isDigit(c) || (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a) || c === 0x5f;

/**
 * Byte offsets of every "N G obj" header, by object number, in file order: what the regular
 * expression /(?<![\w.+-])(\d{1,10})\s+(\d{1,5})\s+obj\b/g finds in the file read as latin1.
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
    if (i < 0 || !isSpace(bytes[i]!)) continue;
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

const latin1 = (bytes: Uint8Array, from: number, to: number) =>
  new TextDecoder('latin1').decode(bytes.subarray(Math.max(0, from), Math.min(bytes.length, to)));

/** The newest entry for each object, following the table chain from the last startxref. */
function crossReferences(bytes: Uint8Array): Map<number, Entry> | null {
  const tail = latin1(bytes, bytes.length - 2048, bytes.length);
  const found = [...tail.matchAll(/startxref\s+(\d+)/g)].at(-1);
  if (!found) return null;
  const entries = new Map<number, Entry>();
  const set = (num: number, e: Entry) => {
    if (!entries.has(num)) entries.set(num, e);
  };
  const visited = new Set<number>();
  const queue = [Number(found[1])];
  while (queue.length > 0) {
    const offset = queue.shift()!;
    if (visited.has(offset)) continue;
    if (visited.size >= MAX_SECTIONS || offset >= bytes.length) return null;
    visited.add(offset);
    const head = latin1(bytes, offset, offset + 64);
    if (head.startsWith('xref')) {
      if (!readTable(bytes, offset, set, queue)) return null;
    } else if (/^\d+\s+\d+\s+obj\b/.test(head)) {
      if (!readStream(bytes, offset, set, queue)) return null;
    } else {
      return null;
    }
  }
  return entries;
}

/** A classic "xref" table and its trailer. */
function readTable(
  bytes: Uint8Array,
  offset: number,
  set: (num: number, e: Entry) => void,
  queue: number[],
): boolean {
  const line = /\s*(\d+)\s+(\d+)\s*[\r\n]/y;
  const entry = /(\d{10})\s(\d{5})\s([nf])/y;
  // Read in windows: a section is 20 bytes per entry.
  const text = latin1(bytes, offset + 4, offset + 4 + 64 * 1024 * 1024);
  let pos = 0;
  for (;;) {
    line.lastIndex = pos;
    const sub = line.exec(text);
    if (!sub) break;
    pos = line.lastIndex;
    const first = Number(sub[1]);
    const count = Number(sub[2]);
    for (let k = 0; k < count; k++) {
      while (pos < text.length && /\s/.test(text[pos]!)) pos++;
      entry.lastIndex = pos;
      const e = entry.exec(text);
      if (!e) return false;
      pos = entry.lastIndex;
      set(first + k, e[3] === 'n' ? { type: 1, offset: Number(e[1]) } : { type: 0, offset: 0 });
    }
  }
  const rest = text.slice(pos, pos + 4096);
  if (!/^\s*trailer/.test(rest)) return false;
  const trailer = rest.slice(0, rest.search(/startxref|\bxref\b/) >>> 0 || rest.length);
  // A hybrid file's /XRefStm lists the objects in object streams; newer than /Prev.
  const stm = /\/XRefStm\s+(\d+)/.exec(trailer);
  if (stm) queue.unshift(Number(stm[1]));
  const prev = /\/Prev\s+(\d+)/.exec(trailer);
  if (prev) queue.push(Number(prev[1]));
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

/** A cross-reference stream object. */
function readStream(
  bytes: Uint8Array,
  offset: number,
  set: (num: number, e: Entry) => void,
  queue: number[],
): boolean {
  const head = /^\d+\s+\d+\s+obj\b/.exec(latin1(bytes, offset, offset + 64))!;
  try {
    const parser = PDFObjectParser.forBytes(
      bytes.subarray(offset + head[0].length),
      PDFContext.create(),
    );
    const stream = parser.parseObject();
    if (!(stream instanceof PDFRawStream)) return false;
    const dict = stream.dict;
    if (dict.get(PDFName.of('Type')) !== PDFName.of('XRef')) return false;
    const ints = (key: string) => {
      const a = dict.get(PDFName.of(key));
      if (!(a instanceof PDFArray)) return null;
      const out = a.asArray().map((v) => (v instanceof PDFNumber ? v.asNumber() : NaN));
      return out.every((v) => Number.isInteger(v) && v >= 0) ? out : null;
    };
    const w = ints('W');
    if (!w || w.length !== 3 || w.some((v) => v > 8)) return false;
    const size = dict.get(PDFName.of('Size'));
    const index = ints('Index') ?? (size instanceof PDFNumber ? [0, size.asNumber()] : null);
    if (!index || index.length % 2 !== 0) return false;
    let data = stream.contents;
    const filter = dict.get(PDFName.of('Filter'));
    const flate = PDFName.of('FlateDecode');
    if (
      filter === flate ||
      (filter instanceof PDFArray && filter.size() === 1 && filter.get(0) === flate)
    ) {
      data = inflateCapped(data, MAX_XREF_BYTES);
    } else if (filter !== undefined) return false;
    const parms = dict.get(PDFName.of('DecodeParms'));
    if (parms instanceof PDFDict) {
      const predictor = parms.get(PDFName.of('Predictor'));
      const columns = parms.get(PDFName.of('Columns'));
      const p = predictor instanceof PDFNumber ? predictor.asNumber() : 1;
      if (p >= 10) {
        const un = unpredict(data, columns instanceof PDFNumber ? columns.asNumber() : 1);
        if (!un) return false;
        data = un;
      } else if (p !== 1) return false;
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
        field(w[2]!, 0);
        set(
          index[i]! + k,
          type === 1
            ? { type: 1, offset: second }
            : type === 2
              ? { type: 2, offset: second }
              : { type: 0, offset: 0 },
        );
      }
    }
    const prev = dict.get(PDFName.of('Prev'));
    if (prev instanceof PDFNumber) queue.push(prev.asNumber());
    return true;
  } catch {
    return false;
  }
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
