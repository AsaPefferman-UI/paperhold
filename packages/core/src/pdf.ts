import { PDFDocument } from 'pdf-lib';
import { checkRefs, type RefReport } from './content/refs.ts';
import { readersDisagree } from './content/versions.ts';
import { PdfToolsError } from './errors.ts';
import { DEFAULT_LIMITS } from './limits.ts';

const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46, 0x2d]; // %PDF-

/** The header may be preceded by junk; the spec allows it within the first 1024 bytes. */
export function looksLikePdf(bytes: Uint8Array): boolean {
  const end = Math.min(bytes.length - PDF_MAGIC.length, 1024);
  outer: for (let i = 0; i <= end; i++) {
    for (let j = 0; j < PDF_MAGIC.length; j++) if (bytes[i + j] !== PDF_MAGIC[j]) continue outer;
    return true;
  }
  return false;
}

/** More objects than any real PDF under the 1 GB size limit has. */
const MAX_XREF_ENTRIES = 10_000_000;

/**
 * Reject structures that make pdf-lib's parser spin for minutes on a tiny file (found by the
 * fuzzer): cross-reference streams with absurd or negative field widths (`/W`, a negative width
 * loops forever) or entry counts (`/Index`, or `/Size` when there is no `/Index`: pdf-lib then
 * walks every one of them however short the stream is).
 * Only cross-reference stream dictionaries (`/Type /XRef`) are checked: fonts use `/W` too,
 * for glyph widths, and must not be mistaken for one. Each dictionary is read from its `obj`
 * keyword to its `stream` keyword. Scans in overlapping chunks so large files are not decoded
 * to one huge string. NUL is whitespace in PDF syntax (pdf-lib and pdf.js skip it), so every
 * pattern allows it wherever it allows a space: `/W [ 999999999 2 2\0]` slipped past `\s`.
 * This is a first filter that gives a clear message, not the guard: regexes can't follow name
 * escapes, comments, indirect values or every number form. patches/pdf-lib@1.17.1.patch makes
 * pdf-lib's loader read only the trailer of a cross-reference stream (no entries), and bounds
 * the entry loop by the decoded data for any other caller. Neither limits how much a compressed
 * stream may decode to.
 */
export function preflight(bytes: Uint8Array): void {
  const CHUNK = 4 * 1024 * 1024;
  const WINDOW = 4096; // how far a dictionary may reach either side of its /Type entry
  const OVERLAP = 2 * WINDOW;
  const decoder = new TextDecoder('latin1');
  const ws = String.raw`[\s\0]`; // PDF whitespace (a superset is safe: it only checks more)
  const xref = new RegExp(String.raw`\/Type${ws}*\/XRef\b`, 'g');
  const num = String.raw`([-+]?(?:\d+\.?\d*|\.\d+))`;
  const widths = new RegExp(String.raw`\/W${ws}*\[${ws}*${num}${ws}+${num}${ws}+${num}${ws}*\]`);
  const index = new RegExp(String.raw`\/Index${ws}*\[((?:\d|${ws}){1,2000})\]`);
  const size = new RegExp(String.raw`\/Size${ws}+(\d{1,20})`);
  const invalid = () =>
    new PdfToolsError('damaged', 'This PDF has an invalid cross-reference table.');
  for (let start = 0; start < bytes.length; start += CHUNK) {
    const text = decoder.decode(
      bytes.subarray(start, Math.min(bytes.length, start + CHUNK + OVERLAP)),
    );
    for (const m of text.matchAll(xref)) {
      const at = m.index;
      const obj = text.lastIndexOf('obj', at);
      const stream = text.indexOf('stream', at);
      const dict = text.slice(
        obj >= 0 && at - obj <= WINDOW ? obj : Math.max(0, at - WINDOW),
        stream >= 0 && stream - at <= WINDOW ? stream : at + WINDOW,
      );
      const w = widths.exec(dict);
      if (w && [w[1], w[2], w[3]].map(Number).some((x) => !Number.isInteger(x) || x < 0 || x > 8))
        throw invalid();
      const s = size.exec(dict);
      if (s && Number(s[1]) > MAX_XREF_ENTRIES) throw invalid();
      const ix = index.exec(dict);
      if (ix) {
        const nums = ix[1]!
          .split(/[\s\0]+/)
          .filter(Boolean)
          .map(Number);
        let total = 0;
        for (let i = 1; i < nums.length; i += 2) total += nums[i]!;
        if (total > MAX_XREF_ENTRIES) throw invalid();
      }
    }
  }
}

export interface LoadOptions {
  maxPages?: number;
  /**
   * Report the references pdf-lib can't resolve exactly (a wrong generation, or a missing
   * object), which pdf.js may read differently (content/refs.ts). Nothing is changed.
   */
  onRefs?: (report: RefReport) => void;
  /**
   * Compare what pdf-lib parsed with the cross-reference table pdf.js follows, before anything
   * changes it (content/versions.ts), and report why they disagree, or null.
   */
  onReaders?: (disagreement: string | null) => void;
}

/**
 * Parse untrusted bytes with pdf-lib, mapping every failure to a typed error.
 * Encrypted files are refused: pdf-lib cannot decrypt, and silently writing
 * garbled output would be worse than a clear message.
 */
export async function loadPdf(
  input: Uint8Array | ArrayBuffer,
  { maxPages = DEFAULT_LIMITS.maxPages, onRefs, onReaders }: LoadOptions = {},
): Promise<PDFDocument> {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (!looksLikePdf(bytes)) throw new PdfToolsError('damaged', 'This file is not a PDF.');
  preflight(bytes);
  let doc: PDFDocument;
  try {
    // pdf-lib's EncryptedPDFError breaks `instanceof` (ES5 output), so check the flag instead.
    doc = await PDFDocument.load(bytes, { updateMetadata: false, ignoreEncryption: true });
  } catch {
    throw new PdfToolsError('damaged');
  }
  if (doc.isEncrypted) throw new PdfToolsError('encrypted');
  if (onReaders) {
    let why: string | null;
    try {
      why = readersDisagree(bytes, doc.context);
    } catch {
      why = 'the file could not be compared with its cross-reference table';
    }
    onReaders(why);
  }
  if (onRefs) {
    let report: RefReport;
    try {
      report = checkRefs(doc.context);
    } catch {
      report = { wrongGeneration: 0, missing: 0, tooLarge: true };
    }
    onRefs(report);
  }
  let count: number;
  try {
    count = doc.getPageCount();
  } catch {
    throw new PdfToolsError('damaged');
  }
  if (count === 0) throw new PdfToolsError('damaged', 'This PDF has no readable pages.');
  if (count > maxPages) {
    throw new PdfToolsError(
      'too_many_pages',
      `This PDF has ${count} pages. The limit is ${maxPages}.`,
    );
  }
  return doc;
}

/** Save with object streams for smaller output and a fixed producer (no version fingerprinting of users). */
/**
 * Set Producer and Creator. When the file's /Info can't be read, pdf-lib makes a new one and
 * the old object is left unreferenced, so callers that sweep do this first.
 */
export function stampMetadata(doc: PDFDocument): void {
  doc.setProducer('pdf-tools');
  doc.setCreator('pdf-tools');
}

export async function savePdf(doc: PDFDocument): Promise<Uint8Array> {
  stampMetadata(doc);
  return doc.save({ useObjectStreams: true });
}

/** Run pdf-lib work on an untrusted document; any untyped failure means the file is malformed. */
export async function guard<T>(work: () => Promise<T> | T): Promise<T> {
  try {
    return await work();
  } catch (err) {
    if (err instanceof PdfToolsError) throw err;
    if (err instanceof RangeError) throw new PdfToolsError('too_large');
    throw new PdfToolsError('damaged', 'This PDF is damaged or uses a structure we cannot read.');
  }
}

/** Prefix typed errors with the file they came from, so batch failures say which file broke. */
export async function forFile<T>(name: string, work: () => Promise<T>): Promise<T> {
  try {
    return await guard(work);
  } catch (err) {
    if (err instanceof PdfToolsError) throw new PdfToolsError(err.code, `${name}: ${err.message}`);
    throw err;
  }
}
